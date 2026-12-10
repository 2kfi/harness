#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { OpenAICompatibleProvider } from "../providers/openai-compatible.js";
import { EmbeddingsProvider } from "../providers/embeddings.js";
import { estimateTokens, messageTokens } from "../utils/tokens.js";
import { AgentRuntime } from "../agent/runtime.js";
import { MCPClientHub } from "../mcp/client.js";
import { startMCPServer } from "../mcp/server.js";
import { indexKnowledge } from "../knowledge/indexer.js";
import { searchKnowledge } from "../knowledge/search.js";
import { approveProposal, listProposals } from "../knowledge/proposals.js";
import { loadSkills } from "../skills/loader.js";
import { HarnessEvolution } from "../evolution/engine.js";
import { ensureDir } from "../utils/fs.js";

const VERSION = "0.1.0";

async function main(): Promise<void> {
  const [command = "help", ...args] = process.argv.slice(2);
  const cwd = process.cwd();
  if (["help", "--help", "-h"].includes(command)) return help();
  if (["--version", "-v"].includes(command)) { console.log(VERSION); return; }
  if (command === "init") return initWorkspace(cwd);

  const config = loadConfig(cwd);
  const db = await openDatabase(config.paths.state);
  const provider = new OpenAICompatibleProvider(config.model.baseUrl, config.model.apiKey, config.model.name, config.model.temperature, config.model.maxOutputTokens);
  const mcp = new MCPClientHub();
  const embeddings = new EmbeddingsProvider(config);
  try {
    switch (command) {
      case "status": {
        const sessions = db.listSessions(5);
        const pending = (await listProposals(db)).filter(item => item.status === "pending").length;
        const skills = await loadSkills(path.join(cwd, "skills"));
        const docs = db.raw.prepare("SELECT source,COUNT(*) AS count FROM documents WHERE status='active' GROUP BY source").all() as Array<{ source: string; count: number }>;
        console.log(`Harness ${VERSION}\nModel: ${config.model.name} (${config.model.baseUrl})\nEmbeddings: ${embeddings.enabled ? config.embeddings.model : "disabled (FTS5 only)"}\nContext budget: ${config.context.maxTokens}\nTool mode: ${config.agent.toolMode}\nShell: ${config.agent.allowShell ? "enabled" : "disabled"}\nSkills: ${skills.length}\nPending proposals: ${pending}\nIndexed documents: ${docs.map(d => `${d.source}=${d.count}`).join(", ") || "none"}\nRecent sessions: ${sessions.length}`);
        return;
      }
      case "index": {
        const result = await indexKnowledge(config, db, embeddings);
        console.log(`Indexed ${result.files} files into ${result.chunks} chunks. Embedded ${result.embeddedChunks}. Skipped ${result.skipped}.`);
        return;
      }
      case "search": {
        const filterFlags = ["--language", "--version", "--topic", "--type"];
        const query = args.filter((arg, index) => arg !== "--include-unverified" && !filterFlags.includes(arg) && !filterFlags.includes(args[index - 1] ?? ""))
          .join(" ").trim();
        if (!query) throw new Error("Usage: harness search <query> [--language rust] [--version stable] [--topic loops] [--type syntax_reference]");
        const filters = Object.fromEntries(filterFlags.map(flag => [flag.slice(2), argValue(args, flag)]).filter((entry): entry is [string, string] => Boolean(entry[1]))) as import("../types.js").KnowledgeFilters;
        let vector: number[] | undefined;
        if (embeddings.enabled) {
          try { vector = (await embeddings.embed([query]))?.[0]; }
          catch (error) { console.error(`[search] Semantic search unavailable; using FTS5: ${error instanceof Error ? error.message : String(error)}`); }
        }
        console.log(JSON.stringify(searchKnowledge(db, query, 10, args.includes("--include-unverified"), vector, filters), null, 2));
        return;
      }
      case "chat": {
        await mcp.connectConfigured(config.mcp.servers);
        await interactiveChat(config, db, provider, mcp, argValue(args, "--session") ?? randomUUID().slice(0, 12));
        return;
      }
      case "run": {
        const task = positionalArgs(args, ["--session"]).join(" ").trim();
        if (!task) throw new Error('Usage: harness run "your task"');
        await mcp.connectConfigured(config.mcp.servers);
        const result = await new AgentRuntime(config, db, provider, mcp).run(task, argValue(args, "--session"));
        console.log(result.text);
        console.log(`\n[session ${result.sessionId} · ${result.toolCalls} tool calls${result.promptTokens ? ` · ${result.promptTokens} prompt tokens` : ""}]`);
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
        console.log(`Session: ${sessionId}\nMessages stored: ${history.length}\nTranscript estimate: ${promptTokens} tokens\nContext budget: ${config.context.maxTokens}\nOutput reserve: ${config.context.reserveOutputTokens}\nEffective input budget: ${config.context.maxTokens - config.context.reserveOutputTokens}\nLatest durable summary: ${summary ? `${summary.content.length} chars through message #${summary.through_message_id}` : "none"}\nLatest user message: ${lastUser ? `#${lastUser.id}, ${estimateTokens(lastUser.message.content ?? "")} estimated tokens` : "none"}`);
        return;
      }
      case "proposals": {
        if (args[0] === "approve") {
          if (!args[1]) throw new Error("Usage: harness proposals approve <id>");
          console.log(`Promoted to wiki: ${await approveProposal(config, db, args[1])}`);
          console.log("Run `harness index` to refresh retrieval.");
        } else console.table(await listProposals(db));
        return;
      }
      case "memory": {
        if (args[0] === "add") {
          const content = args.slice(1).join(" ").trim();
          if (!content) throw new Error("Usage: harness memory add <note>");
          console.log(`Saved memory #${db.addMemory(content, "manual", 4)}.`);
        } else if (args[0] === "search") console.table(db.searchMemories(args.slice(1).join(" "), 15));
        else throw new Error("Usage: harness memory <add|search> ...");
        return;
      }
      case "skills": {
        const skills = await loadSkills(path.join(cwd, "skills"));
        console.table(skills.map(skill => ({ name: skill.name, description: skill.description, path: path.relative(cwd, skill.path) })));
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
          console.log(`Adopted ${args[1]}; it will affect future sessions.`);
          return;
        }
        const task = args.join(" ").trim();
        if (!task) throw new Error('Usage: harness evolve "task to improve"');
        const id = await engine.propose(task);
        console.log(`1/3 PROPOSE: candidate ${id}`);
        await engine.probe(id, task);
        console.log("2/3 PROBE: baseline and candidate prompts compared on the same task.");
        const composition = await engine.compose(id);
        console.log(`3/3 COMPOSE: review-ready, not adopted automatically.\n\n${composition}\n\nReview .harness/evolution/${id}.md, then run: harness evolve adopt ${id}`);
        return;
      }
      default: help();
    }
  } finally {
    await mcp.close();
    db.close();
  }
}

async function interactiveChat(config: ReturnType<typeof loadConfig>, db: Awaited<ReturnType<typeof openDatabase>>, provider: OpenAICompatibleProvider, mcp: MCPClientHub, sessionId: string): Promise<void> {
  db.createSession(sessionId, "Interactive session");
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
  const runtime = new AgentRuntime(config, db, provider, mcp);
  console.log(`Harness chat · ${config.model.name} · session ${sessionId}\n/exit quits · /index refreshes knowledge`);
  try {
    while (true) {
      const input = (await rl.question("\nYou > ")).trim();
      if (!input) continue;
      if (input === "/exit" || input === "/quit") break;
      if (input === "/index") { console.log(await indexKnowledge(config, db)); continue; }
      try {
        const result = await runtime.run(input, sessionId);
        console.log(`\nAgent > ${result.text}\n[${result.toolCalls} tool calls]`);
      } catch (error) { console.error(`[agent error] ${error instanceof Error ? error.message : String(error)}`); }
    }
  } finally { rl.close(); }
}

async function initWorkspace(root: string): Promise<void> {
  for (const dir of ["RAW", "wiki", "AI_out", ".harness", "skills"]) await ensureDir(path.join(root, dir));
  const configFile = path.join(root, "harness.config.json");
  try { await fs.access(configFile); console.log("harness.config.json exists; unchanged."); }
  catch {
    const config = {
      model: { baseUrl: "http://127.0.0.1:11434/v1", name: "qwen3.5:0.8b", apiKey: "", temperature: 0.2, maxOutputTokens: 1024 },
      embeddings: { baseUrl: "", model: "", apiKey: "" },
      context: { maxTokens: 8192, reserveOutputTokens: 1024, retrievalTokens: 1600, recentMessages: 10, compactAtRatio: 0.78 },
      agent: { maxToolRounds: 8, maxToolOutputChars: 7000, allowShell: false, toolMode: "auto" },
      paths: { raw: "RAW", wiki: "wiki", aiOut: "AI_out", state: ".harness", workspace: "." },
      mcp: { servers: {} },
    };
    await fs.writeFile(configFile, JSON.stringify(config, null, 2) + "\n", "utf8");
  }
  const starterDocs: Record<string, string> = {
    "wiki/programming/python/loops.md": `---\nlanguage: python\nversion: "3.x"\ntopic: loops\ntype: syntax_reference\n---\n\n# Python loops\n\n\`\`\`python\nfor item in items:\n    print(item)\n\nwhile condition:\n    do_work()\n\`\`\`\n\nPython uses indentation to delimit suites. Loops support break, continue, and an optional else clause.\n`,
    "wiki/programming/go/loops.md": `---\nlanguage: go\nversion: "1.x"\ntopic: loops\ntype: syntax_reference\n---\n\n# Go loops\n\n\`\`\`go\nfor i := 0; i < 5; i++ {\n    fmt.Println(i)\n}\n\nfor condition { work() }\n\nfor index, value := range values {\n    fmt.Println(index, value)\n}\n\`\`\`\n`,
    "wiki/programming/rust/loops.md": `---\nlanguage: rust\nversion: stable\ntopic: loops\ntype: syntax_reference\n---\n\n# Rust loops\n\n\`\`\`rust\nfor value in values.iter() {\n    println!(\"{value}\");\n}\nwhile condition { work(); }\nlet result = loop { break 42; };\n\`\`\`\n`,
  };
  Object.assign(starterDocs, {
    "wiki/programming/c/loops.md": `---
language: c
version: c11+
topic: loops
type: syntax_reference
---

# C loops

\`\`\`c
for (size_t i = 0; i < count; i++) {
    process(items[i]);
}
while (condition) {
    work();
}
do {
    work();
} while (condition);
\`\`\`

Include the appropriate standard headers and use a type suitable for the collection size.
`,
    "wiki/programming/cpp/loops.md": `---
language: cpp
version: c++20
topic: loops
type: syntax_reference
---

# C++ loops

\`\`\`cpp
for (int i = 0; i < count; ++i) {
    process(items[i]);
}
for (const auto& item : items) {
    process(item);
}
while (condition) { work(); }
\`\`\`

Prefer range-based for loops when an index is not needed.
`,
    "wiki/programming/javascript/loops.md": `---
language: javascript
version: es2022+
topic: loops
type: syntax_reference
---

# JavaScript loops

\`\`\`javascript
for (let i = 0; i < items.length; i++) {
  process(items[i]);
}
for (const item of items) {
  process(item);
}
for (const key in record) {
  if (Object.hasOwn(record, key)) process(record[key]);
}
while (condition) { work(); }
\`\`\`

Use \`for...of\` for iterable values. \`for...in\` enumerates property keys and should be guarded when used with ordinary objects.
`,
    "wiki/programming/typescript/loops.md": `---
language: typescript
version: typescript-5+
topic: loops
type: syntax_reference
---

# TypeScript loops

\`\`\`typescript
for (const user of users) {
  console.log(user.id);
}
for (let index = 0; index < values.length; index++) {
  consume(values[index]);
}
\`\`\`

TypeScript uses JavaScript loop semantics and adds static types to loop variables and collection values.
`,
    "wiki/programming/assembly/x86-64-control-flow.md": `---
language: x86-64-assembly
version: x86-64
topic: loops
type: syntax_reference
syntax: intel
---

# x86-64 assembly: conditional branches and loops

\`\`\`asm
; Intel syntax, illustrative System V-style fragment
    xor     ecx, ecx          ; i = 0
.loop:
    cmp     ecx, edi          ; compare i with count
    jae     .done             ; unsigned i >= count
    ; loop body
    inc     ecx
    jmp     .loop
.done:
\`\`\`

A loop is built from labels, comparisons or flag-setting instructions, and conditional/unconditional jumps. This fragment illustrates control flow only; calling conventions and register ownership depend on the ABI.
`,
  });
  for (const [relative, content] of Object.entries(starterDocs)) {
    const target = path.join(root, relative);
    try { await fs.access(target); } catch { await ensureDir(path.dirname(target)); await fs.writeFile(target, content, "utf8"); }
  }
  const skills = [
    { file: "research-and-verify", text: `---\nname: research-and-verify\ndescription: Retrieve exact references and verify technical claims\n---\n\n1. Search wiki for a curated version-matched reference.\n2. Check RAW when details are missing or conflicting.\n3. Treat AI_out as unverified.\n4. Prefer exact identifiers and minimal examples.\n5. State sources and uncertainty.\n` },
    { file: "coding-task", text: `---\nname: coding-task\ndescription: Make focused code changes with inspection and validation\n---\n\n1. Inspect project files and conventions.\n2. Search the knowledge base when syntax is uncertain.\n3. Make the smallest coherent change.\n4. Run relevant tests or compiler checks.\n5. Report changed paths and exact validation results.\n` },
  ];
  for (const skill of skills) {
    const dir = path.join(root, "skills", skill.file);
    await ensureDir(dir);
    const target = path.join(dir, "SKILL.md");
    try { await fs.access(target); } catch { await fs.writeFile(target, skill.text, "utf8"); }
  }
  console.log("Initialized Harness: RAW/, wiki/, AI_out/, .harness/, skills/, and harness.config.json.");
  console.log("Next: configure the model endpoint, then run `harness index` and `harness chat`.");
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function help(): void {
  console.log(`Harness ${VERSION} — a context-managed agent runtime for small models\n\nUsage:\n  harness init                         Initialize a workspace\n  harness status                       Show runtime/index/memory status\n  harness index                        Index RAW/, wiki/, and AI_out/\n  harness search <query>               Search references\n  harness chat [--session ID]          Interactive session\n  harness run "task" [--session ID]    Run one task\n  harness sessions                     List sessions\n  harness proposals [approve ID]       Review/promote AI_out proposals\n  harness memory add|search ...        Persistent notes\n  harness skills                       List SKILL.md files\n  harness mcp server|list              MCP server or configured clients\n  harness evolve "task"                Propose → Probe → Compose improvement\n  harness evolve list|adopt ID         Inspect/adopt a candidate\n\nEnvironment: HARNESS_BASE_URL, HARNESS_MODEL, HARNESS_API_KEY, HARNESS_CONTEXT_TOKENS, HARNESS_TOOL_MODE=auto|native|json, HARNESS_ALLOW_SHELL=true. Embeddings: set embeddings.model/baseUrl in harness.config.json.`);
}

main().catch(error => {
  console.error(`[harness] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

function positionalArgs(args: string[], valueFlags: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (valueFlags.includes(arg)) { index++; continue; }
    if (arg.startsWith("--")) continue;
    result.push(arg);
  }
  return result;
}
