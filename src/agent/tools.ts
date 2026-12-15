import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { HarnessConfig } from "../config.js";
import type { HarnessDB } from "../db.js";
import type { KnowledgeFilters, RuntimeTool } from "../types.js";
import { safeResolve, ensureDir } from "../utils/fs.js";
import { clipText } from "../utils/tokens.js";
import { searchKnowledge } from "../knowledge/search.js";
import { createProposal } from "../knowledge/proposals.js";
import type { EmbeddingsProvider } from "../providers/embeddings.js";
import type { ComputerCommandExecutor } from "../worker/computers/types.js";

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const stringField = (description: string) => ({ type: "string", description });

export function createBuiltinTools(
  config: HarnessConfig, db: HarnessDB, sessionId: string, embeddings?: EmbeddingsProvider,
  options: { signal?: AbortSignal; computerExecutor?: ComputerCommandExecutor } = {},
): RuntimeTool[] {
  const tools: RuntimeTool[] = [
    {
      definition: { type: "function", function: { name: "knowledge_search", description: "Search versioned language, API, systems, and programming references in wiki and RAW. AI_out remains excluded unless explicitly requested.", parameters: objectSchema({ query: stringField("Specific concept, syntax, identifier, or error to look up"), limit: { type: "integer", minimum: 1, maximum: 10 }, include_unverified: { type: "boolean", description: "Include unverified AI_out notes. Default false." }, filters: { type: "object", properties: { language: { type: "string" }, version: { type: "string" }, topic: { type: "string" }, type: { type: "string" } }, additionalProperties: false, description: "Optional wiki metadata filters, e.g. language=rust, topic=loops." } }, ["query"]) } },
      execute: async args => {
        const query = String(args["query"] ?? "");
        let vector: number[] | undefined;
        if (embeddings?.enabled) {
          try { vector = (await embeddings.embed([query]))?.[0]; } catch { /* Keep lexical retrieval available. */ }
        }
        const rawFilters = args["filters"] && typeof args["filters"] === "object" ? args["filters"] as Record<string, unknown> : {};
        const filters: KnowledgeFilters = Object.fromEntries(["language", "version", "topic", "type"]
          .filter(key => typeof rawFilters[key] === "string" && String(rawFilters[key]).trim())
          .map(key => [key, String(rawFilters[key])])) as KnowledgeFilters;
        return JSON.stringify(searchKnowledge(db, query, Number(args["limit"] ?? 5), args["include_unverified"] === true, vector, filters), null, 2);
      },
    },
    {
      definition: { type: "function", function: { name: "knowledge_propose", description: "Save a newly learned reusable fact/example as an unverified AI_out note for human review. Never promotes it to wiki.", parameters: objectSchema({ title: stringField("Short note title"), content: stringField("Self-contained Markdown note, including sources/tests when available"), tags: { type: "array", items: { type: "string" } } }, ["title", "content"]) } },
      execute: async args => JSON.stringify(await createProposal(config, db, String(args["title"]), String(args["content"]), Array.isArray(args["tags"]) ? args["tags"].map(String) : [])),
    },
    {
      definition: { type: "function", function: { name: "memory_recall", description: "Find durable notes stored across sessions.", parameters: objectSchema({ query: stringField("A specific memory search query"), limit: { type: "integer", minimum: 1, maximum: 8 } }, ["query"]) } },
      execute: async args => JSON.stringify(db.searchMemories(String(args["query"]), Number(args["limit"] ?? 5)), null, 2),
    },
    {
      definition: { type: "function", function: { name: "memory_remember", description: "Store a concise fact, preference, decision, or project constraint for future sessions.", parameters: objectSchema({ content: stringField("The durable note to remember"), tags: stringField("Comma-separated retrieval tags"), importance: { type: "integer", minimum: 1, maximum: 5 } }, ["content"]) } },
      execute: async args => `Stored durable memory #${db.addMemory(String(args["content"]), String(args["tags"] ?? ""), Number(args["importance"] ?? 3))}.`,
    },
    {
      definition: { type: "function", function: { name: "workspace_read", description: "Read a text file inside the active workspace. Paths cannot escape the workspace.", parameters: objectSchema({ path: stringField("Workspace-relative file path"), max_chars: { type: "integer", minimum: 100, maximum: 20000 } }, ["path"]) } },
      execute: async args => {
        const file = safeResolve(config.paths.workspace, String(args["path"]));
        const content = await fs.readFile(file, "utf8");
        return clipText(content, Number(args["max_chars"] ?? 12000));
      },
    },
    {
      definition: { type: "function", function: { name: "workspace_write", description: "Create or replace a text file inside the active workspace. Inspect existing files first; paths cannot escape the workspace.", parameters: objectSchema({ path: stringField("Workspace-relative destination path"), content: stringField("Complete file contents") }, ["path", "content"]) } },
      execute: async args => {
        const file = safeResolve(config.paths.workspace, String(args["path"]));
        await ensureDir(path.dirname(file));
        await fs.writeFile(file, String(args["content"]), "utf8");
        return `Wrote ${path.relative(config.paths.workspace, file).split(path.sep).join("/")} (${String(args["content"]).length} chars).`;
      },
    },
  ];

  if(options.computerExecutor?.runWorkloadOperation){
    tools.push({
      definition:{type:"function",function:{
        name:"kaggle_download",
        description:"Download a Kaggle dataset or competition archive using the Assignment-scoped KAGGLE_TOKEN. Available only when the Worker has authorized the python-kaggle Environment Profile. This fixed operation never exposes the credential and does not execute arbitrary shell commands.",
        parameters:objectSchema({
          operation:{type:"string",enum:["kaggle_dataset_download","kaggle_competition_download"]},
          resource_id:stringField("Kaggle dataset owner/name or competition slug"),
          destination:stringField("Optional destination directory inside /workspace"),
        },["operation","resource_id"]),
      }},
      execute:async args=>{
        const result=await options.computerExecutor!.runWorkloadOperation!({
          operation:String(args["operation"]) as "kaggle_dataset_download"|"kaggle_competition_download",
          resourceId:String(args["resource_id"]),
          ...(typeof args["destination"]==="string"?{destination:args["destination"]}:{}),
        });
        return JSON.stringify(result);
      },
    });
  }

  if (config.agent.allowShell) {
    tools.push({
      definition: { type: "function", function: { name: "run_command", description: "Run a shell command in the active workspace. This capability is explicitly enabled in local config; keep commands focused and report exit status.", parameters: objectSchema({ command: stringField("Command to run"), timeout_ms: { type: "integer", minimum: 1000, maximum: 120000 } }, ["command"]) } },
      execute: async args => {
        const command=String(args["command"] ?? "");
        const timeoutMs=Number(args["timeout_ms"] ?? 30000);
        if(options.computerExecutor) {
          const result=await options.computerExecutor.runCommand({
            command,cwd:"/workspace",timeoutMs,
            ...(options.signal?{signal:options.signal}:{}),
          });
          return JSON.stringify(result,null,2);
        }
        return runShell(command,config.paths.workspace,timeoutMs,options.signal);
      },
    });
  }

  return tools;
}

function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (!command.trim() || command.length > 4000) return Promise.reject(new Error("Command must be between 1 and 4000 characters."));
  timeoutMs = Math.max(1000, Math.min(120000, Number.isFinite(timeoutMs) ? timeoutMs : 30000));
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(signal ? { signal } : {}) });
    let stdout = "", stderr = "", settled = false;
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-12000); });
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    child.on("error", error => { if (!settled) { settled = true; clearTimeout(timeout); reject(error); } });
    child.on("close", code => {
      if (settled) return;
      settled = true; clearTimeout(timeout);
      resolve(`exit_code=${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`.slice(0, 18000));
    });
  });
}

export function recordToolOutput(db: HarnessDB, sessionId: string, name: string, args: unknown, output: string, maxChars = 7000): string {
  db.recordToolEvent(sessionId, name, args, output);
  return clipText(output, maxChars);
}

export function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    throw new Error("Tool arguments must be a JSON object");
  } catch (error) {
    throw new Error(`Invalid tool arguments: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function createCandidateId(): string { return randomUUID().slice(0, 8); }
