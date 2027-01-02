#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { getHarnessHome, loadConfig, defaultConfig, writeConfig } from "../config.js";
import { ensureDir } from "../utils/fs.js";
import { stripTerminalControls } from "../client/terminal.js";

import { VERSION } from "../version.js";

import { resolveWorkerOptions } from "../client/config.js";
import { WorkerApiClient } from "../client/api.js";
import { startClientTUI } from "../client/tui.js";
import { runTask } from "../client/runner.js";
import { openDatabase } from "../db.js";
import { OpenAICompatibleProvider } from "../providers/openai-compatible.js";
import { EmbeddingsProvider } from "../providers/embeddings.js";
import { estimateTokens, messageTokens, messageText } from "../utils/tokens.js";
import { AgentRuntime } from "../agent/runtime.js";
import { createClientCredential, hasActiveClientCredentials, revokeClientCredential, DEFAULT_CLIENT_SCOPES, PAPERCLIP_SCOPES, ADMIN_SCOPES } from "../worker/auth.js";
import { startWorkerService } from "../worker/service.js";
import { MCPClientHub } from "../mcp/client.js";
import { startMCPServer } from "../mcp/server.js";
import { indexKnowledge } from "../knowledge/indexer.js";
import { searchKnowledge } from "../knowledge/search.js";
import { approveProposal, listProposals } from "../knowledge/proposals.js";
import { loadSkills } from "../skills/loader.js";
import { HarnessEvolution } from "../evolution/engine.js";
import { startTUI } from "../tui.js";

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const command = argv[0] ?? "tui";
  const args = argv.slice(1);
  const home = getHarnessHome();

  if (["help", "--help", "-h"].includes(command)) return help();
  if (["--version", "-v", "version"].includes(command)) { console.log(VERSION); return; }
  if (command === "init") {
    const target = args[0] ? path.resolve(args[0]) : home;
    await initWorkspace(target);
    if (target !== home) console.log("Set HARNESS_HOME to " + target + " before running Harness from that location.");
    return;
  }
  if (command === "setup") {
    await initWorkspace(home, true);
    const config = loadConfig(home);
    await setupWizard(home, config);
    return;
  }

  if (["tui", "chat", "client"].includes(command)) {
    validateArgs(args, ["--session", "--url", "--worker-url", "--socket", "--worker-socket", "--token-env"]);
    const resolved = resolveWorkerOptions(home, args);
    const selectedSession = argValue(args, "--session");
    await startClientTUI(new WorkerApiClient(resolved), {
      ...(selectedSession ? { sessionId: selectedSession } : {}),
      statePath: path.join(home, "state", "client-state.json"),
    });
    return;
  }
  if (command === "run") {
    const valueFlags = ["--session", "--instructions", "--agent", "--url", "--worker-url", "--socket", "--worker-socket", "--token-env"];
    const booleanFlags = ["--json"];
    validateArgs(args, valueFlags, booleanFlags);
    const task = positionalArgs(args, valueFlags, booleanFlags).join(" ").trim();
    if (!task) throw new Error('Usage: harness run "your task" [--agent build|plan|general] [--session ID] [--instructions TEXT] [--url URL | --socket PATH] [--token-env NAME] [--json]');
    const resolved = resolveWorkerOptions(home, args);
    const json = hasFlag(args, "--json");
    const result = await runTask(new WorkerApiClient(resolved), task, {
      ...(argValue(args, "--session") ? { sessionId: argValue(args, "--session")! } : {}),
      ...(argValue(args, "--agent") ? { agent: argValue(args, "--agent")! } : {}),
      ...(argValue(args, "--instructions") ? { clientInstructions: argValue(args, "--instructions")! } : {}),
      onRunAccepted: run => { if (!json) console.error("[worker run " + stripTerminalControls(run.id) + " accepted]"); },
      onText: text => { if (!json) stdout.write(stripTerminalControls(text)); },
      onTool: (name, state) => { if (!json) console.error("\n[tool " + stripTerminalControls(name) + " · " + stripTerminalControls(state) + "]"); },
      onApproval: details => { if (!json) console.error("\n[approval required · " + stripTerminalControls(typeof details["action"] === "string" ? details["action"] : "Worker action") + " · " + stripTerminalControls(typeof details["scope"] === "string" ? details["scope"] : "unspecified scope") + "]"); },
      onConnection: (connected, error, attempt) => { if (!json && !connected) console.error("[worker disconnected · retry " + attempt + "] " + stripTerminalControls(error instanceof Error ? error.message : String(error))); },
    });
    if (json) {
      console.log(JSON.stringify({ session: result.session, run: result.run }, null, 2));
    } else {
      console.log("\n\n[run " + stripTerminalControls(result.run.id) + " · " + (stripTerminalControls(result.run.state ?? "unknown")) + " · session " + stripTerminalControls(result.session.id) + "]");
    }
    return;
  }

  await initWorkspace(home, true);
  const config = loadConfig(home);

  // Static imports keep the pkg-packaged ESM binary working (pkg cannot resolve dynamic import callbacks).
  const db = await openDatabase(config.paths.state);

  const provider = new OpenAICompatibleProvider(config.model.baseUrl, config.model.apiKey, config.model.name, config.model.temperature, config.model.maxOutputTokens);
  const mcp = new MCPClientHub();
  const embeddings = new EmbeddingsProvider(config);

  try {
    switch (command) {
      case "worker": {
        if (args[0] === "token" && args[1] === "create") {
          const profile = args[2] ?? "tui";
          if (profile !== "tui" && profile !== "paperclip" && profile !== "admin") {
            throw new Error("Usage: harness worker token create <tui|paperclip|admin> [label]");
          }
          const label = args.slice(3).join(" ").trim() || profile;
          const scopes = profile === "paperclip" ? PAPERCLIP_SCOPES : profile === "admin" ? ADMIN_SCOPES : DEFAULT_CLIENT_SCOPES;
          const credential = createClientCredential(config.paths.state, label, scopes);
          console.log("Credential ID: " + credential.id);
          console.log("Profile: " + profile);
          console.log("Scopes: " + credential.scopes.join(", "));
          console.log("Bearer token (shown once; store it securely): " + credential.token);
          return;
        }
        if (args[0] === "token" && args[1] === "revoke") {
          if (!args[2]) throw new Error("Usage: harness worker token revoke <credential-id>");
          if (!revokeClientCredential(config.paths.state, args[2])) throw new Error("Credential not found or already revoked.");
          console.log("Revoked Worker credential " + args[2] + ".");
          return;
        }
        if (args[0] === "start") {
          validateArgs(args.slice(1), ["--host", "--port"]);
          const host = argValue(args, "--host");
          const portRaw = argValue(args, "--port");
          if (host) config.worker.httpHost = host.trim();
          if (portRaw !== undefined) {
            const port = Number(portRaw);
            if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid --port: must be an integer between 1 and 65535.");
            config.worker.httpPort = port;
          }
          await mcp.connectConfigured(config.mcp.servers);
          const service = await startWorkerService(config, db, provider, mcp);
          const listenHost = config.worker.httpHost;
          const loopback = listenHost === "localhost" || listenHost === "::1" || listenHost === "127.0.0.1" || listenHost.startsWith("127.");
          const tls = !loopback && Boolean(config.worker.tlsCertFile && config.worker.tlsKeyFile);
          console.log("Harness Worker " + VERSION);
          console.log("Listen: " + service.httpAddress + " (" + (tls ? "tls" : "plain") + ", " + (loopback ? "loopback" : "remote") + ")");
          console.log("Health: " + service.httpAddress + "/v1/health");
          console.log("Unix socket: " + service.socketPath);
          if (!hasActiveClientCredentials(config.paths.state)) {
            console.log("No worker credentials found. Create one: harness worker token create tui");
          }
          console.log("Press Ctrl+C to stop.");
          try {
            await new Promise<void>(resolve => {
              const stop = () => resolve();
              process.once("SIGINT", stop);
              process.once("SIGTERM", stop);
            });
          } finally {
            await service.close();
          }
          return;
        }
        throw new Error("Usage: harness worker start [--host HOST] [--port PORT] | harness worker token create <tui|paperclip|admin> [label] | harness worker token revoke <credential-id>");
      }
      case "tui":
      case "chat":
        await mcp.connectConfigured(config.mcp.servers);
        const selectedSession = argValue(args, "--session");
        await startTUI(config, db, provider, mcp, selectedSession ? { sessionId: selectedSession } : {});
        return;
      case "status": {
        const sessions = db.listSessions(5);
        const pending = (await listProposals(db)).filter(item => item.status === "pending").length;
        const skills = await loadSkills(path.join(config.paths.workspace, "skills"));
        const docs = db.raw.prepare("SELECT source,COUNT(*) AS count FROM documents WHERE status='active' GROUP BY source").all() as Array<{ source: string; count: number }>;
        console.log(
          "Harness " + VERSION +
          "\nHome: " + home +
          "\nModel: " + config.model.name + " (" + config.model.baseUrl + ")" +
          "\nEmbeddings: " + (embeddings.enabled ? config.embeddings.model : "disabled (FTS5 only)") +
          "\nContext budget: " + config.context.maxTokens +
          "\nTool mode: " + config.agent.toolMode +
          "\nShell: " + (config.agent.allowShell ? "enabled" : "disabled") +
          "\nSkills: " + skills.length +
          "\nPending proposals: " + pending +
          "\nIndexed documents: " + (docs.map(d => d.source + "=" + d.count).join(", ") || "none") +
          "\nRecent sessions: " + sessions.length,
        );
        return;
      }
      case "config": {
        const configPath = await (async () => {
          for (const name of ["config.json", "harness.config.json"]) {
            try { await fs.access(path.join(home, name)); return path.join(home, name); } catch {}
          }
          return "(none; defaults)";
        })();
        const redacted = {
          ...config,
          model: { ...config.model, apiKey: config.model.apiKey ? "***" : "" },
          embeddings: { ...config.embeddings, apiKey: config.embeddings.apiKey ? "***" : "" },
        };
        console.log("Home: " + home + "\nConfig: " + configPath + "\n" + JSON.stringify(redacted, null, 2));
        return;
      }
      case "doctor": {
        const checks: string[] = [];
        const ok = (msg: string) => checks.push("ok  " + msg);
        const bad = (msg: string) => checks.push("ERR " + msg);
        ok("Home: " + home);
        try { loadConfig(home); ok("Config parses"); } catch (e) { bad("Config: " + (e instanceof Error ? e.message : String(e))); }
        for (const p of [config.paths.raw, config.paths.wiki, config.paths.aiOut, config.paths.state, config.paths.workspace]) {
          try { await fs.access(p); ok("Exists: " + p); } catch { bad("Missing: " + p + " (run `harness init`)"); }
        }
        try { db.raw.prepare("SELECT 1").get(); ok("SQLite state database opens"); } catch (e) { bad("SQLite: " + (e instanceof Error ? e.message : String(e))); }
        console.log(checks.join("\n"));
        if (checks.some(c => c.startsWith("ERR "))) process.exitCode = 1;
        return;
      }
      case "index": {
        const result = await indexKnowledge(config, db, embeddings);
        console.log("Indexed " + result.files + " files into " + result.chunks + " chunks. Embedded " + result.embeddedChunks + ". Skipped " + result.skipped + ".");
        return;
      }
      case "search": {
        const filterFlags = ["--language", "--version", "--topic", "--type"];
        validateArgs(args, filterFlags, ["--include-unverified"]);
        const query = args.filter((arg, index) => arg !== "--include-unverified" && !filterFlags.includes(arg) && !filterFlags.includes(args[index - 1] ?? "")).join(" ").trim();
        if (!query) throw new Error("Usage: harness search <query> [--language rust] [--version stable] [--topic loops]");
        const filters = Object.fromEntries(filterFlags.map(flag => [flag.slice(2), argValue(args, flag)]).filter((entry): entry is [string, string] => Boolean(entry[1]))) as import("../types.js").KnowledgeFilters;
        let vector: number[] | undefined;
        if (embeddings.enabled) {
          try { vector = (await embeddings.embed([query]))?.[0]; }
          catch (error) { console.error("[search] Semantic search unavailable; using FTS5: " + (error instanceof Error ? error.message : String(error))); }
        }
        console.log(JSON.stringify(searchKnowledge(db, query, 10, args.includes("--include-unverified"), vector, filters), null, 2));
        return;
      }
      case "run": {
        validateArgs(args, ["--session"]);
        const task = positionalArgs(args, ["--session"]).join(" ").trim();
        if (!task) throw new Error('Usage: harness run "your task" [--session ID]');
        await mcp.connectConfigured(config.mcp.servers);
        const result = await new AgentRuntime(config, db, provider, mcp).run(task, argValue(args, "--session"));
        console.log(result.text);
        console.log("\n[session " + result.sessionId + " · " + result.toolCalls + " tool calls" + (result.promptTokens ? " · " + result.promptTokens + " prompt tokens" : "") + "]");
        return;
      }
      case "sessions": console.table(db.listSessions(30)); return;
      case "context": {
        const sessionId = args[0] ?? db.listSessions(1)[0]?.id;
        if (!sessionId) { console.log("No sessions yet."); return; }
        const history = db.getMessages(sessionId);
        const summary = db.latestSummary(sessionId);
        const promptTokens = messageTokens(history.map(row => row.message));
        const lastUser = [...history].reverse().find(row => row.message.role === "user");
        console.log(
          "Session: " + sessionId +
          "\nMessages stored: " + history.length +
          "\nTranscript estimate: " + promptTokens + " tokens" +
          "\nContext budget: " + config.context.maxTokens +
          "\nOutput reserve: " + config.context.reserveOutputTokens +
          "\nEffective input budget: " + (config.context.maxTokens - config.context.reserveOutputTokens) +
          "\nLatest durable summary: " + (summary ? summary.content.length + " chars through message #" + summary.through_message_id : "none") +
          "\nLatest user message: " + (lastUser ? "#" + lastUser.id + ", " + estimateTokens(messageText(lastUser.message.content)) + " estimated tokens" : "none"),
        );
        return;
      }
      case "proposals": {
        if (args[0] === "approve") {
          if (!args[1]) throw new Error("Usage: harness proposals approve <id>");
          console.log("Promoted to wiki: " + await approveProposal(config, db, args[1]));
          console.log("Run harness index to refresh retrieval.");
        } else console.table(await listProposals(db));
        return;
      }
      case "memory": {
        if (args[0] === "add") {
          const content = args.slice(1).join(" ").trim();
          if (!content) throw new Error("Usage: harness memory add <note>");
          console.log("Saved memory #" + db.addMemory(content, "manual", 4) + ".");
        } else if (args[0] === "search") console.table(db.searchMemories(args.slice(1).join(" "), 15));
        else throw new Error("Usage: harness memory <add|search> ...");
        return;
      }
      case "skills": {
        const skills = await loadSkills(path.join(config.paths.workspace, "skills"));
        console.table(skills.map(skill => ({ name: skill.name, description: skill.description, path: path.relative(config.paths.workspace, skill.path) })));
        return;
      }
      case "mcp": {
        if (args[0] === "server") {
          console.error("Harness MCP knowledge server starting on stdio.");
          await startMCPServer(config, db, embeddings);
        } else if (args[0] === "list") console.log(JSON.stringify(config.mcp.servers, null, 2));
        else throw new Error("Usage: harness mcp <server|list>");
        return;
      }
      case "evolve": {
        const engine = new HarnessEvolution(config, db, provider);
        if (args[0] === "list") { console.table(engine.list()); return; }
        if (args[0] === "adopt") {
          if (!args[1]) throw new Error("Usage: harness evolve adopt <id>");
          await engine.adopt(args[1]);
          console.log("Adopted " + args[1] + "; it will affect future sessions.");
          return;
        }
        const task = args.join(" ").trim();
        if (!task) throw new Error('Usage: harness evolve "task to improve"');
        const id = await engine.propose(task);
        console.log("1/3 PROPOSE: candidate " + id);
        await engine.probe(id, task);
        console.log("2/3 PROBE: baseline and candidate prompts compared on the same task.");
        const composition = await engine.compose(id);
        console.log("3/3 COMPOSE: review-ready, not adopted automatically.\n\n" + composition + "\n\nReview ~/.harness/state/evolution/" + id + ".md, then run: harness evolve adopt " + id);
        return;
      }
      default:
        help();
    }
  } finally {
    await mcp.close();
    db.close();
  }
}

async function setupWizard(root: string, initial: ReturnType<typeof loadConfig>): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Run harness setup from an interactive terminal.");
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ask = async (label: string, current: string): Promise<string> => {
    const answer = (await rl.question(label + " [" + current + "]: ")).trim();
    return answer || current;
  };
  try {
    console.log("\nHarness setup\nYour settings and local data stay under " + root + ".\n");
    const baseUrl = await ask("OpenAI-compatible endpoint", initial.model.baseUrl);
    const model = await ask("Model name", initial.model.name);
    const apiKey = await ask("API key (leave empty for local endpoints)", initial.model.apiKey);
    const contextText = await ask("Context window in tokens", String(initial.context.maxTokens));
    const toolMode = await ask("Tool mode (auto/native/json)", initial.agent.toolMode);
    const selectedToolMode: typeof initial.agent.toolMode = toolMode === "native" ? "native" : toolMode === "json" ? "json" : "auto";
    const config = {
      ...initial,
      model: { ...initial.model, baseUrl, name: model, apiKey },
      context: { ...initial.context, maxTokens: Math.max(1024, Number(contextText) || initial.context.maxTokens) },
      agent: { ...initial.agent, toolMode: selectedToolMode },
    };
    writeConfig(root, config);
    console.log("\nSaved " + path.join(root, "config.json"));
    console.log("Next: start your model server, then run harness.");
  } finally {
    rl.close();
  }
}

async function initWorkspace(root: string, seed = true): Promise<void> {
  for (const dir of ["RAW", "wiki", "AI_out", "state", "skills"]) await ensureDir(path.join(root, dir));
  const configPath = path.join(root, "config.json");
  try { await fs.access(configPath); }
  catch {
    try { await fs.access(path.join(root, "harness.config.json")); }
    catch { writeConfig(root, defaultConfig(root)); }
  }

  if (seed) {
    const starterDocs: Record<string, string> = {
      "wiki/programming/python/loops.md": "---\nlanguage: python\nversion: 3.x\ntopic: loops\ntype: syntax_reference\n---\n\n# Python loops\n\n\`\`\`python\nfor item in items:\n    print(item)\n\nwhile condition:\n    do_work()\n\`\`\`\n\nPython uses indentation to delimit suites. Loops support break, continue, and an optional else clause.\n",
      "wiki/programming/go/loops.md": "---\nlanguage: go\nversion: 1.x\ntopic: loops\ntype: syntax_reference\n---\n\n# Go loops\n\n\`\`\`go\nfor i := 0; i < 5; i++ {\n    fmt.Println(i)\n}\n\nfor condition { work() }\n\nfor index, value := range values {\n    fmt.Println(index, value)\n}\n\`\`\`\n",
      "wiki/programming/rust/loops.md": "---\nlanguage: rust\nversion: stable\ntopic: loops\ntype: syntax_reference\n---\n\n# Rust loops\n\n\`\`\`rust\nfor value in values.iter() {\n    println!(\"{value}\");\n}\nwhile condition { work(); }\nlet result = loop { break 42; };\n\`\`\`\n",
      "wiki/programming/c/loops.md": "---\nlanguage: c\nversion: c11+\ntopic: loops\ntype: syntax_reference\n---\n\n# C loops\n\n\`\`\`c\nfor (size_t i = 0; i < count; i++) { process(items[i]); }\nwhile (condition) { work(); }\ndo { work(); } while (condition);\n\`\`\`\n",
      "wiki/programming/cpp/loops.md": "---\nlanguage: cpp\nversion: c++20\ntopic: loops\ntype: syntax_reference\n---\n\n# C++ loops\n\n\`\`\`cpp\nfor (const auto& item : items) { process(item); }\nwhile (condition) { work(); }\n\`\`\`\n",
      "wiki/programming/javascript/loops.md": "---\nlanguage: javascript\nversion: es2022+\ntopic: loops\ntype: syntax_reference\n---\n\n# JavaScript loops\n\n\`\`\`javascript\nfor (const item of items) { process(item); }\nwhile (condition) { work(); }\n\`\`\`\n",
      "wiki/programming/typescript/loops.md": "---\nlanguage: typescript\nversion: typescript-5+\ntopic: loops\ntype: syntax_reference\n---\n\n# TypeScript loops\n\n\`\`\`typescript\nfor (const user of users) { console.log(user.id); }\n\`\`\`\n",
    };
    for (const [relative, content] of Object.entries(starterDocs)) {
      const target = path.join(root, relative);
      try { await fs.access(target); } catch {
        await ensureDir(path.dirname(target));
        await fs.writeFile(target, content, "utf8");
      }
    }
    const skills = [
      { name: "research-and-verify", text: "---\nname: research-and-verify\ndescription: Retrieve exact references and verify technical claims\n---\n\n1. Search wiki for a curated version-matched reference.\n2. Check RAW when details are missing or conflicting.\n3. Treat AI_out as unverified.\n4. Prefer exact identifiers and minimal examples.\n5. State sources and uncertainty.\n" },
      { name: "coding-task", text: "---\nname: coding-task\ndescription: Make focused code changes with inspection and validation\n---\n\n1. Inspect project files and conventions.\n2. Search the knowledge base when syntax is uncertain.\n3. Make the smallest coherent change.\n4. Run relevant tests or compiler checks.\n5. Report changed paths and exact validation results.\n" },
    ];
    for (const skill of skills) {
      const dir = path.join(root, "skills", skill.name);
      await ensureDir(dir);
      const target = path.join(dir, "SKILL.md");
      try { await fs.access(target); } catch { await fs.writeFile(target, skill.text, "utf8"); }
    }
  }
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
  return value;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function positionalArgs(args: string[], valueFlags: string[], booleanFlags: string[] = []): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (valueFlags.includes(arg)) {
      if (args[index + 1] === undefined || args[index + 1]!.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      index++;
      continue;
    }
    if (booleanFlags.includes(arg)) continue;
    if (arg.startsWith("--")) throw new Error(`Unknown flag: ${arg}`);
    result.push(arg);
  }
  return result;
}

function validateArgs(args: string[], valueFlags: string[], booleanFlags: string[] = []): void {
  const allowed = new Set([...valueFlags, ...booleanFlags]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) continue;
    if (!allowed.has(arg)) throw new Error(`Unknown flag: ${arg}`);
    if (valueFlags.includes(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      index++;
    }
  }
}

function help(): void {
  console.log(
    "Harness " + VERSION + " — a local-first agent runtime for small models\n\n" +
    "Usage:\n" +
    "  harness                            Open the Worker-connected TUI\n" +
    "  harness client [--socket PATH | --url URL] [--token-env NAME] [--session ID]  Connect to a Worker\n" +
    "  harness setup                      Configure model and context\n" +
    "  harness init [directory]           Initialize a Harness home\n" +
    "  harness run \"<task>\" [--agent A] [--session ID] [--instructions TEXT] [--url URL | --socket PATH] [--token-env NAME] [--json]\n" +
    "                                     Submit one task to the Worker\n" +
    "  harness status                     Show runtime status\n" +
    "  harness doctor                     Check home, config, and local state\n" +
    "  harness config                     Show resolved config (secrets redacted)\n" +
    "  harness index                      Index local knowledge\n" +
    "  harness search <query>             Search references\n" +
    "  harness sessions                   List recent sessions\n" +
    "  harness context [session-id]       Inspect context use\n" +
    "  harness proposals [approve ID]     Review/promote AI_out proposals\n" +
    "  harness memory add|search ...      Persistent notes\n" +
    "  harness skills                     List SKILL.md files\n" +
    "  harness mcp server|list            MCP server or configured clients\n" +
    "  harness worker start [--host H] [--port P]  Start the headless Worker API\n" +
    "  harness worker token create <tui|paperclip|admin> [label]  Create a scoped bearer credential\n" +
    "  harness worker token revoke <id>   Revoke a bearer credential\n" +
    "  harness evolve <task>              Propose → Probe → Compose improvement\n\n" +
    "Home: " + getHarnessHome() + "\n" +
    "Override with HARNESS_HOME. Config: ~/.harness/config.json"
  );
}

