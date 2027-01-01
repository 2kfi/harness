import * as readline from "node:readline";
import { stdin, stdout } from "node:process";
import { randomUUID } from "node:crypto";
import type { HarnessConfig } from "./config.js";
import type { HarnessDB } from "./db.js";
import type { OpenAICompatibleProvider } from "./providers/openai-compatible.js";
import type { ChatMessage } from "./types.js";
import { messageText } from "./utils/tokens.js";
import { AgentRuntime } from "./agent/runtime.js";
import { MCPClientHub } from "./mcp/client.js";
import { indexKnowledge } from "./knowledge/indexer.js";
import { searchKnowledge } from "./knowledge/search.js";
import { listProposals } from "./knowledge/proposals.js";
import { createBuiltinTools } from "./agent/tools.js";
import { EmbeddingsProvider } from "./providers/embeddings.js";

interface DisplayLine { role: "user" | "assistant" | "tool" | "system"; text: string }
const SPIN = ["◐", "◓", "◑", "◒"];
const HELP = [
  "/help                Show this help",
  "/new                 Start a fresh session",
  "/sessions            List recent sessions",
  "/session <id>        Switch to a saved session",
  "/index               Index RAW/, wiki/, and AI_out/",
  "/search <query>      Search your local knowledge",
  "/memory <note>       Save a durable note",
  "/proposals           Review pending AI_out notes",
  "/model               Show current model endpoint",
  "/status              Show context, storage, and tool status",
  "/config              Show the config location",
  "/clear               Clear the visible conversation",
  "/quit                Exit Harness",
  "",
  "Enter sends · Ctrl+J inserts a newline · Page Up/Down scrolls",
];

export async function startTUI(
  config: HarnessConfig,
  db: HarnessDB,
  provider: OpenAICompatibleProvider,
  mcp: MCPClientHub,
  options: { sessionId?: string } = {},
): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("The Harness TUI needs an interactive terminal. Use harness run for non-interactive use.");
  }

  const runtime = new AgentRuntime(config, db, provider, mcp);
  const embeddings = new EmbeddingsProvider(config);
  const history: string[] = [];
  let historyIndex = 0;
  let input = "";
  let cursor = 0;
  let sessionId = options.sessionId ?? db.listSessions(1)[0]?.id ?? randomUUID().slice(0, 12);
  let display: DisplayLine[] = [];
  let status = "Ready";
  let busy = false;
  let shouldExit = false;
  let exitAfterResponse = false;
  let scrollOffset = 0;
  let spinner = 0;
  const rawBefore = stdin.isRaw;

  db.createSession(sessionId, "Harness session");
  reloadDisplay();

  function reloadDisplay(): void {
    display = db.getMessages(sessionId).map(row => displayMessage(row.message)).filter((item): item is DisplayLine => Boolean(item));
  }

  function color(code: string, value: string): string {
    if (process.env["NO_COLOR"] || !stdout.isTTY) return value;
    return "\u001b[" + code + "m" + value + "\u001b[0m";
  }

  function fitLine(text: string, width: number): string {
    if (text.length <= width) return text;
    return text.slice(0, Math.max(0, width - 1)) + "…";
  }

  function wrapText(text: string, width: number): string[] {
    const lines: string[] = [];
    for (const raw of text.split("\n")) {
      if (raw.length === 0) { lines.push(""); continue; }
      let remaining = raw;
      while (remaining.length > width) {
        let split = remaining.lastIndexOf(" ", width);
        if (split < Math.floor(width * 0.55)) split = width;
        lines.push(remaining.slice(0, split));
        remaining = remaining.slice(split).replace(/^\s+/, "");
      }
      lines.push(remaining);
    }
    return lines;
  }

  function render(): void {
    const width = Math.max(40, Math.min(stdout.columns ?? 80, 160));
    const height = Math.max(12, stdout.rows ?? 24);
    const contentWidth = width - 4;
    const bodyHeight = Math.max(3, height - 11);
    const allLines: string[] = [];
    for (const item of display) {
      const name = item.role === "user" ? color("36;1", "you") :
        item.role === "assistant" ? color("32;1", "harness") :
        item.role === "tool" ? color("33;1", "tool") : color("2", "info");
      allLines.push("  " + name);
      allLines.push(...wrapText(item.text || "(empty)", contentWidth).map(line => "  " + line));
      allLines.push("");
    }
    const end = Math.max(0, allLines.length - scrollOffset);
    const start = Math.max(0, end - bodyHeight);
    const visible = allLines.slice(start, end);
    const pad = Math.max(0, bodyHeight - visible.length);
    const inputLines = input.split("\n");
    const shownInput = inputLines.slice(-3);
    const cursorBefore = input.slice(0, cursor);
    const beforeLines = cursorBefore.split("\n");
    const cursorLine = Math.max(0, shownInput.length - Math.min(3, inputLines.length)) + Math.max(0, beforeLines.length - 1 - (inputLines.length - shownInput.length));
    const cursorColumn = (beforeLines.at(-1) ?? "").length;
    const promptRows = Math.max(1, shownInput.length);

    const output: string[] = [];
    output.push(color("1;36", " Harness 0.2.0 ") + color("2", "  small models · local knowledge · tools"));
    output.push(color("2", "─".repeat(width)));
    output.push(" " + color("36;1", "model") + " " + fitLine(config.model.name, 24) + "  " + color("2", "·") + "  " +
      color("36;1", "session") + " " + sessionId + "  " + color("2", "·") + "  " +
      color("36;1", "home") + " " + fitLine(config.paths.workspace, Math.max(12, width - 67)));
    output.push(color("2", "─".repeat(width)));
    output.push(...Array(pad).fill(""));
    output.push(...visible);
    output.push(color("2", "─".repeat(width)));
    output.push(" " + color("36;1", "›") + " " + shownInput.join("\n   "));
    if (promptRows < 3) output.push(...Array(3 - promptRows).fill(""));
    output.push(color("2", "─".repeat(width)));
    const state = busy ? SPIN[spinner % SPIN.length] + " " + status : status;
    output.push(" " + color("2", state));
    output.push(color("2", fitLine(" Enter send  Ctrl+J newline  PgUp/PgDn scroll  /help commands", width)));
    stdout.write("\u001b[?25l\u001b[2J\u001b[H" + output.slice(0, height).join("\n"));
    const promptTop = height - 6;
    const row = Math.min(height - 3, promptTop + cursorLine + 1);
    const col = Math.min(width, 4 + cursorColumn);
    stdout.write("\u001b[" + row + ";" + col + "H\u001b[?25h");
  }

  async function runCommand(raw: string): Promise<void> {
    const command = raw.trim();
    if (!command) return;
    if (!command.startsWith("/")) {
      history.push(command);
      historyIndex = history.length;
      busy = true; status = "Thinking"; scrollOffset = 0;
      display.push({ role: "user", text: command });
      render();
      try {
        const result = await runtime.run(command, sessionId);
        status = result.toolCalls ? "Done · " + result.toolCalls + " tool call(s)" : "Done";
      } catch (error) {
        status = "Error · " + (error instanceof Error ? error.message : String(error));
        db.saveMessage(sessionId, { role: "assistant", content: status });
      } finally {
        busy = false;
        reloadDisplay();
        render();
      }
      if (exitAfterResponse) shouldExit = true;
      return;
    }

    const split = command.slice(1).split(/\s+/);
    const verb = (split.shift() ?? "").toLowerCase();
    const argument = split.join(" ");
    try {
      switch (verb) {
        case "help": display.push({ role: "system", text: HELP.join("\n") }); status = "Help"; break;
        case "quit": case "exit": shouldExit = true; break;
        case "clear": display = []; status = "Screen cleared"; break;
        case "new":
          sessionId = randomUUID().slice(0, 12);
          db.createSession(sessionId, "New session");
          reloadDisplay();
          status = "New session " + sessionId;
          break;
        case "sessions": {
          const rows = db.listSessions(12);
          display.push({ role: "system", text: rows.map(row => row.id + "  " + row.title + "  " + row.updated_at).join("\n") || "No saved sessions." });
          status = rows.length + " recent sessions";
          break;
        }
        case "session":
          if (!argument) throw new Error("Usage: /session <id>");
          if (!db.listSessions(1000).some(row => row.id === argument)) throw new Error("Unknown session: " + argument);
          sessionId = argument; reloadDisplay(); status = "Session " + sessionId; break;
        case "index": {
          busy = true; status = "Indexing local knowledge"; render();
          const result = await indexKnowledge(config, db, embeddings);
          display.push({ role: "system", text: "Indexed " + result.files + " files · " + result.chunks + " chunks · " + result.embeddedChunks + " embeddings · " + result.skipped + " skipped." });
          status = "Index complete"; busy = false; break;
        }
        case "search": {
          if (!argument) throw new Error("Usage: /search <query>");
          const results = searchKnowledge(db, argument, 6, false);
          display.push({ role: "system", text: results.map(item => "[" + item.source + "] " + item.title + "\n" + item.path + "\n" + item.text.slice(0, 500)).join("\n\n") || "No matches." });
          status = "Found " + results.length + " references"; break;
        }
        case "memory":
          if (!argument) throw new Error("Usage: /memory <note>");
          status = "Saved memory #" + db.addMemory(argument, "tui", 3); break;
        case "proposals": {
          const pending = (await listProposals(db)).filter(item => item.status === "pending");
          display.push({ role: "system", text: pending.map(item => item.id + "  " + item.title + "\n" + item.path).join("\n\n") || "No pending proposals." });
          status = pending.length + " pending proposal(s)"; break;
        }
        case "model":
          display.push({ role: "system", text: "Model: " + config.model.name + "\nEndpoint: " + config.model.baseUrl + "\nTool mode: " + config.agent.toolMode + "\nEmbeddings: " + (config.embeddings.model || "off") });
          status = "Model settings"; break;
        case "config":
          display.push({ role: "system", text: "Config: " + configPath() + "\nData: " + config.paths.workspace + "\nDatabase: " + config.paths.state + "/harness.sqlite" });
          status = "Configuration paths"; break;
        case "status": {
          const docs = db.raw.prepare("SELECT source,COUNT(*) AS count FROM documents WHERE status='active' GROUP BY source").all() as Array<{ source: string; count: number }>;
          const sessions = db.listSessions(1000).length;
          const memories = Number((db.raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n);
          display.push({ role: "system", text: "Model: " + config.model.name + "\nContext: " + config.context.maxTokens + " tokens\nTools: " +
            (createBuiltinTools(config, db, sessionId, embeddings).length + mcp.listTools().length) + "\nSkills: " + config.paths.workspace + "/skills\nIndexed: " +
            (docs.map(row => row.source + "=" + row.count).join(", ") || "none") + "\nSessions: " + sessions + " · Memories: " + memories });
          status = "Status"; break;
        }
        default: throw new Error("Unknown command: /" + verb + ". Type /help.");
      }
    } catch (error) {
      status = error instanceof Error ? error.message : String(error);
      busy = false;
    }
    scrollOffset = 0;
    render();
  }

  function configPath(): string { return config.paths.workspace + "/config.json"; }

  function onKeypress(str: string, key: readline.Key): void {
    if (key.ctrl && key.name === "c") {
      if (busy) { exitAfterResponse = true; status = "Will exit after the current response"; render(); }
      else shouldExit = true;
    } else if (busy) {
      return;
    } else if (key.ctrl && key.name === "j") {
      input = input.slice(0, cursor) + "\n" + input.slice(cursor); cursor++;
    } else if (key.ctrl && key.name === "u") {
      input = ""; cursor = 0;
    } else if (key.ctrl && key.name === "a") {
      cursor = input.lastIndexOf("\n", cursor - 1) + 1;
    } else if (key.ctrl && key.name === "e") {
      const end = input.indexOf("\n", cursor); cursor = end < 0 ? input.length : end;
    } else if (key.ctrl && key.name === "w") {
      const left = input.slice(0, cursor).replace(/\s+$/, "");
      const next = left.replace(/\S+$/, "");
      input = next + input.slice(cursor); cursor = next.length;
    } else if (key.name === "return") {
      const current = input; input = ""; cursor = 0;
      void runCommand(current);
    } else if (key.name === "backspace") {
      if (cursor > 0) { input = input.slice(0, cursor - 1) + input.slice(cursor); cursor--; }
    } else if (key.name === "delete") {
      if (cursor < input.length) input = input.slice(0, cursor) + input.slice(cursor + 1);
    } else if (key.name === "left") cursor = Math.max(0, cursor - 1);
    else if (key.name === "right") cursor = Math.min(input.length, cursor + 1);
    else if (key.name === "home") cursor = input.lastIndexOf("\n", cursor - 1) + 1;
    else if (key.name === "end") { const end = input.indexOf("\n", cursor); cursor = end < 0 ? input.length : end; }
    else if (key.name === "pageup") scrollOffset = Math.min(display.length * 20, scrollOffset + Math.max(5, (stdout.rows ?? 24) - 10));
    else if (key.name === "pagedown") scrollOffset = Math.max(0, scrollOffset - Math.max(5, (stdout.rows ?? 24) - 10));
    else if (key.name === "up" && cursor === input.length && !input.includes("\n") && history.length) {
      historyIndex = Math.max(0, historyIndex - 1); input = history[historyIndex] ?? ""; cursor = input.length;
    } else if (key.name === "down" && cursor === input.length && !input.includes("\n") && history.length) {
      historyIndex = Math.min(history.length, historyIndex + 1); input = history[historyIndex] ?? ""; cursor = input.length;
    } else if (str && !key.ctrl && !key.meta && key.name !== "escape") {
      input = input.slice(0, cursor) + str + input.slice(cursor); cursor += str.length;
    } else if (key.name === "escape") {
      input = ""; cursor = 0;
    }
    render();
  }

  readline.emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on("keypress", onKeypress);
  stdout.on("resize", render);
  stdout.write("\u001b[?1049h");
  const timer = setInterval(() => { if (busy) { spinner++; render(); } }, 120);
  render();

  try {
    while (!shouldExit) await new Promise(resolve => setTimeout(resolve, 80));
  } finally {
    clearInterval(timer);
    stdin.off("keypress", onKeypress);
    stdout.off("resize", render);
    stdin.setRawMode(rawBefore ?? false);
    stdout.write("\u001b[?25h\u001b[?1049l");
  }
}

function displayMessage(message: ChatMessage): DisplayLine | undefined {
  if (message.role === "tool") return { role: "tool", text: (message.name ?? "tool") + "\n" + messageText(message.content) };
  if (message.role === "assistant" && message.tool_calls?.length) {
    return { role: "tool", text: "Calling " + message.tool_calls.map(call => call.function.name).join(", ") };
  }
  if (message.role === "system") return undefined;
  return { role: message.role, text: messageText(message.content) };
}
