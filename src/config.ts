import fs from "node:fs";
import path from "node:path";

export interface HarnessConfig {
  model: {
    baseUrl: string;
    name: string;
    apiKey: string;
    temperature: number;
    maxOutputTokens: number;
  };
  embeddings: { baseUrl: string; model: string; apiKey: string };
  context: {
    maxTokens: number;
    reserveOutputTokens: number;
    retrievalTokens: number;
    recentMessages: number;
    compactAtRatio: number;
  };
  agent: { maxToolRounds: number; maxToolOutputChars: number; allowShell: boolean; toolMode: "auto" | "native" | "json" };
  paths: { raw: string; wiki: string; aiOut: string; state: string; workspace: string };
  mcp: { servers: Record<string, MCPServerConfig> };
}

export interface MCPServerConfig {
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

const bool = (value: string | undefined, fallback: boolean) => value === undefined ? fallback : value.toLowerCase() === "true";
const number = (value: string | undefined, fallback: number) => value === undefined ? fallback : Number.isFinite(Number(value)) ? Number(value) : fallback;

export function defaultConfig(root = process.cwd()): HarnessConfig {
  return {
    model: {
      baseUrl: process.env["HARNESS_BASE_URL"] ?? "http://127.0.0.1:11434/v1",
      name: process.env["HARNESS_MODEL"] ?? "qwen3.5:0.8b",
      apiKey: process.env["HARNESS_API_KEY"] ?? "",
      temperature: 0.2,
      maxOutputTokens: number(process.env["HARNESS_MAX_OUTPUT_TOKENS"], 1024),
    },
    embeddings: {
      baseUrl: process.env["HARNESS_EMBEDDING_BASE_URL"] ?? "",
      model: process.env["HARNESS_EMBEDDING_MODEL"] ?? "",
      apiKey: process.env["HARNESS_EMBEDDING_API_KEY"] ?? "",
    },
    context: {
      maxTokens: number(process.env["HARNESS_CONTEXT_TOKENS"], 8192),
      reserveOutputTokens: 1024,
      retrievalTokens: 1600,
      recentMessages: 10,
      compactAtRatio: 0.78,
    },
    agent: {
      maxToolRounds: 8,
      maxToolOutputChars: 7000,
      allowShell: bool(process.env["HARNESS_ALLOW_SHELL"], false),
      toolMode: process.env["HARNESS_TOOL_MODE"] === "json" || process.env["HARNESS_TOOL_MODE"] === "native" ? process.env["HARNESS_TOOL_MODE"] : "auto",
    },
    paths: {
      raw: path.join(root, "RAW"),
      wiki: path.join(root, "wiki"),
      aiOut: path.join(root, "AI_out"),
      state: path.join(root, ".harness"),
      workspace: root,
    },
    mcp: { servers: {} },
  };
}

export function loadConfig(root = process.cwd()): HarnessConfig {
  loadDotEnv(root);
  const base = defaultConfig(root);
  const configPath = path.join(root, "harness.config.json");
  if (!fs.existsSync(configPath)) return base;
  const user = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<HarnessConfig>;
  return {
    ...base,
    ...user,
    model: { ...base.model, ...user.model },
    embeddings: { ...base.embeddings, ...user.embeddings },
    context: { ...base.context, ...user.context },
    agent: { ...base.agent, ...user.agent },
    paths: { ...base.paths, ...user.paths },
    mcp: { ...base.mcp, ...user.mcp },
  };
}

function loadDotEnv(root: string): void {
  const file = path.join(root, ".env");
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1]!;
    if (process.env[key] !== undefined) continue;
    let value = match[2]!.trim();
    if (value.startsWith("\"") && value.endsWith("\"")) {
      try { value = JSON.parse(value) as string; } catch { value = value.slice(1, -1); }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    process.env[key] = value;
  }
}
