import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HarnessDB } from "../src/db.js";
import { searchKnowledge } from "../src/knowledge/search.js";
import { safeResolve } from "../src/utils/fs.js";
import { estimateTokens, messageTokens } from "../src/utils/tokens.js";
import { ContextManager } from "../src/context/manager.js";
import { parseHarnessTextAction } from "../src/agent/protocol.js";
import { indexKnowledge } from "../src/knowledge/indexer.js";
import type { HarnessConfig } from "../src/config.js";

const configFor = (root: string): HarnessConfig => ({
  model: { baseUrl: "http://localhost:11434/v1", name: "test", apiKey: "", temperature: 0, maxOutputTokens: 256 },
  embeddings: { baseUrl: "", model: "", apiKey: "" },
  context: { maxTokens: 1500, reserveOutputTokens: 300, retrievalTokens: 200, recentMessages: 4, compactAtRatio: 0.7 },
  agent: { maxToolRounds: 2, maxToolOutputChars: 1000, allowShell: false, toolMode: "auto" },
  paths: { raw: path.join(root, "RAW"), wiki: path.join(root, "wiki"), aiOut: path.join(root, "AI_out"), state: path.join(root, ".harness"), workspace: root },
  mcp: { servers: {} },
});

test("safeResolve rejects traversal and symlink escapes", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "harness-path-"));
  const root = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  try {
    await fs.mkdir(root); await fs.mkdir(outside);
    assert.equal(safeResolve(root, "src/main.ts"), path.join(root, "src/main.ts"));
    assert.throws(() => safeResolve(root, "../../outside.txt"), /escapes workspace/);
    if (process.platform !== "win32") {
      await fs.symlink(outside, path.join(root, "linked"), "dir");
      assert.throws(() => safeResolve(root, "linked/new.txt"), /symlink/);
    }
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("token estimates are monotonic and include tool-call arguments", () => {
  assert.ok(estimateTokens("a".repeat(1000)) > estimateTokens("a".repeat(100)));
  assert.ok(estimateTokens("مرحبا بالعالم") > estimateTokens("hello"));
  assert.ok(messageTokens([{ content: null, tool_calls: [{ id: "1", function: { name: "search", arguments: JSON.stringify({ query: "x".repeat(400) }) } }] }]) > 100);
});

test("AI_out is excluded from default knowledge retrieval", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-db-"));
  const db = new HarnessDB(dir);
  try {
    db.upsertDocument({ path: "wiki/go/maps.md", source: "wiki", title: "Go maps", bodyHash: "a", trust: "curated", chunks: ["Go maps use map[key]value and comma ok lookup."] });
    db.upsertDocument({ path: "AI_out/note.md", source: "AI_out", title: "Agent note", bodyHash: "b", trust: "unverified", chunks: ["unique-unverified-token"] });
    assert.equal(searchKnowledge(db, "unique-unverified-token", 5).some(row => row.source === "AI_out"), false);
    assert.equal(searchKnowledge(db, "unique-unverified-token", 5, true).some(row => row.source === "AI_out"), true);
  } finally { db.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test("hybrid retrieval honors metadata filters and trust policy", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-search-"));
  const db = new HarnessDB(dir);
  try {
    db.upsertDocument({ path: "wiki/rust/loops.md", source: "wiki", title: "Rust loops", bodyHash: "r", trust: "curated", metadata: { language: "rust", version: "stable", topic: "loops" }, chunks: ["for item in values.iter()"] });
    db.upsertDocument({ path: "wiki/python/loops.md", source: "wiki", title: "Python loops", bodyHash: "p", trust: "curated", metadata: { language: "python", version: "3.x", topic: "loops" }, chunks: ["for item in values"] });
    db.setDocumentEmbeddings("wiki/rust/loops.md", [[1, 0]]);
    db.setDocumentEmbeddings("wiki/python/loops.md", [[0, 1]]);
    const found = searchKnowledge(db, "unrelated words", 5, false, [1, 0], { language: "rust", topic: "loops" });
    assert.equal(found.length, 1);
    assert.equal(found[0]?.path, "wiki/rust/loops.md");
  } finally { db.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test("text action protocol accepts only explicit Harness envelopes", () => {
  assert.deepEqual(parseHarnessTextAction('{"harness_action":"tool","name":"knowledge_search","arguments":{"query":"Go"}}'), { action: "tool", name: "knowledge_search", arguments: { query: "Go" } });
  assert.deepEqual(parseHarnessTextAction('{"harness_action":"final","answer":"done"}'), { action: "final", answer: "done" });
  assert.equal(parseHarnessTextAction('{"ordinary":"json"}'), undefined);
});

test("context fitting preserves current request and stays within configured budget", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-context-"));
  const config = configFor(dir);
  const db = new HarnessDB(config.paths.state);
  try {
    const manager = new ContextManager(config, db);
    const fitted = manager.fit([
      { role: "system", content: "Core instructions ".repeat(100) },
      { role: "user", content: "CURRENT TASK: preserve this. " + "long context ".repeat(3000) },
    ]);
    assert.equal(fitted[0]?.role, "system");
    assert.equal(fitted[1]?.role, "user");
    assert.ok(fitted[1]?.content?.startsWith("CURRENT TASK: preserve this."));
    assert.ok(messageTokens(fitted) <= config.context.maxTokens - config.context.reserveOutputTokens);
  } finally { db.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test("indexer imports wiki references and prunes deleted files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-indexer-"));
  const config = configFor(dir);
  const db = new HarnessDB(config.paths.state);
  try {
    await Promise.all([config.paths.raw, config.paths.wiki, config.paths.aiOut].map(root => fs.mkdir(root, { recursive: true })));
    const doc = path.join(config.paths.wiki, "loops.md");
    await fs.writeFile(doc, "---\nlanguage: rust\nversion: stable\ntopic: loops\n---\n# Rust loops\nfor item in values", "utf8");
    assert.equal((await indexKnowledge(config, db)).files, 1);
    assert.equal(searchKnowledge(db, "loops", 5, false, undefined, { language: "rust" })[0]?.path, "wiki/loops.md");
    await fs.rm(doc);
    await indexKnowledge(config, db);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM documents WHERE path='wiki/loops.md'").get()?.["n"], 0);
  } finally { db.close(); await fs.rm(dir, { recursive: true, force: true }); }
});
