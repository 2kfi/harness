export type HarnessTextAction =
  | { action: "tool"; name: string; arguments: Record<string, unknown> }
  | { action: "final"; answer: string };

/** Parse only Harness' explicit envelope; ordinary JSON in a model answer is left alone. */
export function parseHarnessTextAction(content: string | null): HarnessTextAction | undefined {
  if (!content) return undefined;
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!cleaned.startsWith("{") || !cleaned.endsWith("}")) return undefined;
  try {
    const value: unknown = JSON.parse(cleaned);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (record["harness_action"] === "final" && typeof record["answer"] === "string") {
      return { action: "final", answer: record["answer"] };
    }
    if (record["harness_action"] === "tool" && typeof record["name"] === "string" && record["name"].trim()) {
      let args: unknown = record["arguments"] ?? {};
      if (typeof args === "string") args = JSON.parse(args);
      if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
      return { action: "tool", name: record["name"], arguments: args as Record<string, unknown> };
    }
    return undefined;
  } catch { return undefined; }
}

/** Compact catalogue for text-only tool calling. Keep it small enough for tiny context windows. */
export function renderToolProtocol(
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
  maxChars = 3200,
): string {
  const header = `\n\nTOOL PROTOCOL: Call one tool using {"harness_action":"tool","name":"...","arguments":{}}. Finish using {"harness_action":"final","answer":"..."}. Use exact names and fields below. One action per reply.\nTOOLS:\n`;
  const lines: string[] = [];
  let used = header.length;
  for (const tool of tools.slice(0, 32)) {
    const schema = tool.parameters;
    const properties = schema["properties"] && typeof schema["properties"] === "object"
      ? Object.entries(schema["properties"] as Record<string, unknown>).slice(0, 12).map(([key, value]) => {
        const type = value && typeof value === "object" ? (value as Record<string, unknown>)["type"] : undefined;
        return `${key}${typeof type === "string" ? `:${type}` : ""}`;
      }).join(", ")
      : "";
    const required = Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).filter((item): item is string => typeof item === "string").slice(0, 8) : [];
    const line = `- ${tool.name}: ${tool.description.replace(/\s+/g, " ").slice(0, 150)}\n  Args: ${properties || "object"}${required.length ? `; required: ${required.join(",")}` : ""}\n`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length;
  }
  if (tools.length > lines.length) lines.push(`- [${tools.length - lines.length} more tools omitted from this compact catalogue; prefer the tools listed above.]\n`);
  return `${header}${lines.join("")}`.slice(0, maxChars);
}
