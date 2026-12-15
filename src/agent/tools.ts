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

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const stringField = (description: string) => ({ type: "string", description });

export function createBuiltinTools(
  config: HarnessConfig, db: HarnessDB, sessionId: string, embeddings?: EmbeddingsProvider,
  options: { signal?: AbortSignal } = {},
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
      definition: { type: "function", function: { name: "workspace_list", description: "List files and directories in the active workspace. Hidden directories, dependencies, build output and symlinks are skipped.", parameters: objectSchema({ path: stringField("Optional workspace-relative directory; defaults to the workspace root"), max_depth: { type: "integer", minimum: 1, maximum: 5 }, limit: { type: "integer", minimum: 1, maximum: 200 } }) } },
      execute: async args => listWorkspace(config.paths.workspace, String(args["path"] ?? "."), Number(args["max_depth"] ?? 3), Number(args["limit"] ?? 100)),
    },
    {
      definition: { type: "function", function: { name: "workspace_search", description: "Search text files in the active workspace for a literal string. Results are bounded and hidden/dependency/build directories are skipped.", parameters: objectSchema({ query: stringField("Literal text to find"), path: stringField("Optional workspace-relative starting directory"), limit: { type: "integer", minimum: 1, maximum: 100 } }, ["query"]) } },
      execute: async args => searchWorkspace(config.paths.workspace, String(args["query"] ?? ""), String(args["path"] ?? "."), Number(args["limit"] ?? 40)),
    },
    {
      definition: { type: "function", function: { name: "workspace_edit", description: "Replace one exact, unique text occurrence in a workspace file. Refuses ambiguous edits.", parameters: objectSchema({ path: stringField("Workspace-relative file path"), old_text: stringField("Exact existing text to replace"), new_text: stringField("Replacement text") }, ["path", "old_text", "new_text"]) } },
      execute: async args => editWorkspaceFile(config.paths.workspace, String(args["path"] ?? ""), String(args["old_text"] ?? ""), String(args["new_text"] ?? "")),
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

  if (config.agent.allowShell) {
    tools.push({
      definition: { type: "function", function: { name: "run_command", description: "Run a shell command in the active workspace. This capability is explicitly enabled in local config; keep commands focused and report exit status.", parameters: objectSchema({ command: stringField("Command to run"), timeout_ms: { type: "integer", minimum: 1000, maximum: 120000 } }, ["command"]) } },
      execute: async args => runShell(String(args["command"]), config.paths.workspace, Number(args["timeout_ms"] ?? 30000), options.signal),
    });
  }

  return tools;
}

const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".harness", "dist", "build", ".venv", "__pycache__", ".next", "coverage"]);
const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;

async function listWorkspace(root: string, requested: string, maxDepth: number, limit: number): Promise<string> {
  const start = safeResolve(root, requested);
  const depthLimit = Math.max(1, Math.min(5, Number.isFinite(maxDepth) ? maxDepth : 3));
  const entryLimit = Math.max(1, Math.min(200, Number.isFinite(limit) ? limit : 100));
  const results: Array<{ path: string; type: "file" | "directory" }> = [];
  async function visit(directory: string, depth: number): Promise<void> {
    if (results.length >= entryLimit) return;
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { throw new Error("Unable to list workspace directory: " + (error instanceof Error ? error.message : String(error))); }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= entryLimit) break;
      if (entry.name.startsWith(".") || IGNORED_DIRECTORIES.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        results.push({ path: relative + "/", type: "directory" });
        if (depth < depthLimit) await visit(full, depth + 1);
      } else if (entry.isFile()) {
        results.push({ path: relative, type: "file" });
      }
    }
  }
  const stat = await fs.stat(start);
  if (!stat.isDirectory()) throw new Error("workspace_list path must be a directory.");
  await visit(start, 1);
  return JSON.stringify({ directory: path.relative(root, start).split(path.sep).join("/") || ".", entries: results, truncated: results.length >= entryLimit }, null, 2);
}

async function searchWorkspace(root: string, query: string, requested: string, limit: number): Promise<string> {
  if (!query.trim() || query.length > 512) throw new Error("Search query must contain 1 to 512 characters.");
  const start = safeResolve(root, requested);
  const resultLimit = Math.max(1, Math.min(100, Number.isFinite(limit) ? limit : 40));
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let scanned = 0, truncated = false;
  async function visit(directory: string): Promise<void> {
    if (truncated) return;
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORED_DIRECTORIES.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
        if (truncated) return;
      } else if (entry.isFile()) {
        scanned++;
        if (scanned > 2000) { truncated = true; return; }
        let stat;
        try { stat = await fs.stat(full); } catch { continue; }
        if (stat.size > MAX_WORKSPACE_FILE_BYTES) continue;
        let content: string;
        try { content = await fs.readFile(full, "utf8"); } catch { continue; }
        if (content.includes("\0")) continue;
        const lines = content.split(/\r?\n/);
        for (let index = 0; index < lines.length; index++) {
          const line = lines[index] ?? "";
          if (line.toLowerCase().includes(query.toLowerCase())) {
            matches.push({ path: path.relative(root, full).split(path.sep).join("/"), line: index + 1, text: line.slice(0, 500) });
            if (matches.length >= resultLimit) { truncated = true; return; }
          }
        }
      }
    }
  }
  const stat = await fs.stat(start);
  if (!stat.isDirectory()) throw new Error("workspace_search path must be a directory.");
  await visit(start);
  return JSON.stringify({ query, matches, scanned_files: Math.min(scanned, 2000), truncated }, null, 2);
}

async function editWorkspaceFile(root: string, requested: string, oldText: string, newText: string): Promise<string> {
  if (!oldText) throw new Error("old_text cannot be empty.");
  if (oldText.length > 100_000 || newText.length > 100_000) throw new Error("Edit text cannot exceed 100000 characters.");
  const file = safeResolve(root, requested);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("workspace_edit only edits regular files, not symlinks.");
  if (stat.size > 1_000_000) throw new Error("Refusing to edit a file larger than 1 MiB.");
  const current = await fs.readFile(file, "utf8");
  const first = current.indexOf(oldText);
  if (first < 0) throw new Error("old_text was not found; re-read the file before editing.");
  if (current.indexOf(oldText, first + oldText.length) >= 0) {
    throw new Error("old_text occurs more than once; provide a more specific, unique block.");
  }
  const updated = current.slice(0, first) + newText + current.slice(first + oldText.length);
  const temporary = file + ".harness-edit-" + randomUUID();
  try {
    await fs.writeFile(temporary, updated, { encoding: "utf8", mode: stat.mode });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return "Updated " + path.relative(root, file).split(path.sep).join("/") + " (one exact replacement).";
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
