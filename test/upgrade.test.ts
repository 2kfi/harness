import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HarnessDB } from "../src/db.js";
import { defaultConfig, loadConfig, writeConfig } from "../src/config.js";
import { messageText, messageTokens, estimateTokens } from "../src/utils/tokens.js";
import { searchKnowledge } from "../src/knowledge/search.js";
import { resolveRoute } from "../src/agent/routing.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import type { HarnessConfig } from "../src/config.js";
import type { ChatRequest, ChatResponse } from "../src/types.js";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.js";
import { MCPClientHub } from "../src/mcp/client.js";

const configFor = (root: string): HarnessConfig => ({
  model: { baseUrl: "http://localhost:11434/v1", name: "test-model", apiKey: "", temperature: 0, maxOutputTokens: 256 },
  embeddings: { baseUrl: "", model: "", apiKey: "" },
  context: { maxTokens: 2000, reserveOutputTokens: 300, retrievalTokens: 300, recentMessages: 6, compactAtRatio: 0.8 },
  agent: { maxToolRounds: 4, maxToolOutputChars: 1000, allowShell: false, toolMode: "native", maxRepeatedToolCalls: 1, maxFailedToolRounds: 2 },
  routing: { enabled: true, routes: { vision: { model: "vision-model", baseUrl: "http://vision.local/v1", supportsVision: true } }, default: "" },
  retrieval: { rerank: true, queryTransform: true, maxCandidates: 20 },
  metrics: { enabled: true },
  paths: { raw: path.join(root, "RAW"), wiki: path.join(root, "wiki"), aiOut: path.join(root, "AI_out"), state: path.join(root, ".harness"), workspace: root },
  mcp: { servers: {} },
  worker: { httpHost: "127.0.0.1", httpPort: 4070, socketPath: path.join(root, ".harness", "worker.sock"), allowRemote: false, tlsCertFile: "", tlsKeyFile: "" },
});

class FakeProvider extends OpenAICompatibleProvider {
  public calls: Array<{ messages: ChatRequest["messages"]; tools?: ChatRequest["tools"]; model?: string }> = [];
  constructor(private readonly responses: ChatResponse[]) { super("http://fake/v1", "", "fake"); }
  override async chat(input: Omit<ChatRequest, "model"> & { model?: string; signal?: AbortSignal }): Promise<ChatResponse> {
    this.calls.push({ messages: input.messages, ...(input.tools ? { tools: input.tools } : {}), ...(input.model ? { model: input.model } : {}) });
    const next = this.responses.shift();
    if (!next) throw new Error("No fake response queued");
    return next;
  }
}

test("config loads routing, retrieval, metrics and reasoning budgets", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-config-"));
  try {
    const config = defaultConfig(root);
    config.routing = { enabled: true, routes: { fast: { model: "qwen3.5:0.8b", supportsTools: true } }, default: "fast" };
    config.retrieval = { rerank: true, queryTransform: true, maxCandidates: 12 };
    config.metrics = { enabled: true };
    config.agent.maxRepeatedToolCalls = 2;
    config.agent.maxFailedToolRounds = 3;
    writeConfig(root, config);
    const loaded = loadConfig(root);
    assert.equal(loaded.routing?.enabled, true);
    assert.equal(loaded.routing?.routes?.fast?.model, "qwen3.5:0.8b");
    assert.equal(loaded.routing?.default, "fast");
    assert.equal(loaded.retrieval?.rerank, true);
    assert.equal(loaded.retrieval?.queryTransform, true);
    assert.equal(loaded.retrieval?.maxCandidates, 12);
    assert.equal(loaded.metrics?.enabled, true);
    assert.equal(loaded.agent.maxRepeatedToolCalls, 2);
    assert.equal(loaded.agent.maxFailedToolRounds, 3);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("multimodal content is serialized, parsed and counted", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-mm-"));
  const db = new HarnessDB(dir);
  try {
    db.createSession("s1", "mm");
    const content = [
      { type: "text" as const, text: "look at this" },
      { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } },
    ];
    db.saveMessage("s1", { role: "user", content });
    const messages = db.getMessages("s1");
    assert.deepEqual(messages[0]?.message.content, content);
    assert.match(messageText(content), /look at this/);
    assert.match(messageText(content), /\[image:/);
    assert.ok(messageTokens([{ content, tool_calls: [] }]) > estimateTokens("look at this"));
  } finally { db.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test("retrieval query transform and rerank improve literal match selection", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-retrieval-"));
  const db = new HarnessDB(dir);
  try {
    db.upsertDocument({ path: "wiki/rust/ownership.md", source: "wiki", title: "Rust ownership", bodyHash: "a", trust: "curated", chunks: ["Ownership in Rust prevents data races by enforcing borrow rules at compile time."] });
    db.upsertDocument({ path: "wiki/rust/loops.md", source: "wiki", title: "Rust loops", bodyHash: "b", trust: "curated", chunks: ["for loops iterate over iterators and ranges."] });
    const results = searchKnowledge(db, "OwnershipRules", 3, false, undefined, {}, { queryTransform: true, rerank: true });
    assert.ok(results.length >= 1);
    assert.equal(results[0]?.path, "wiki/rust/ownership.md");
  } finally { db.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test("routing selects configured vision model for image input", () => {
  const root = "/tmp/harness-route";
  const config = configFor(root);
  const route = resolveRoute(config, [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }]);
  assert.equal(route.model, "vision-model");
  assert.equal(route.supportsVision, true);
  assert.match(route.reason, /vision/);
});

test("runtime stops on repeated identical tool calls and reports metrics", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-loop-"));
  const db = new HarnessDB(path.join(root, ".harness"));
  try {
    const provider = new FakeProvider([
      { content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "workspace_list", arguments: "{\"path\":\".\"}" } }], finishReason: "tool_calls", usage: { promptTokens: 10, completionTokens: 5 } },
      { content: null, toolCalls: [{ id: "c2", type: "function", function: { name: "workspace_list", arguments: "{\"path\":\".\"}" } }], finishReason: "tool_calls", usage: { promptTokens: 10, completionTokens: 5 } },
    ]);
    const runtime = new AgentRuntime(configFor(root), db, provider, new MCPClientHub());
    const result = await runtime.run("list files twice", "s-loop");
    assert.match(result.text, /repeated identical tool call/i);
    assert.equal(result.metrics?.repeatedToolCalls, 1);
    assert.equal(result.metrics?.model, "test-model");
    assert.ok((result.metrics?.durationMs ?? -1) >= 0);
    assert.equal(result.toolCalls, 1); // first call executed, second was detected before execution
  } finally { db.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("runtime stops after repeated failed tool rounds", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-fail-"));
  const db = new HarnessDB(path.join(root, ".harness"));
  try {
    const provider = new FakeProvider([
      { content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "workspace_read", arguments: "{\"path\":\"missing.txt\"}" } }], finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1 } },
      { content: null, toolCalls: [{ id: "c2", type: "function", function: { name: "workspace_read", arguments: "{\"path\":\"missing2.txt\"}" } }], finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1 } },
    ]);
    const config = configFor(root);
    config.agent.maxFailedToolRounds = 1;
    const runtime = new AgentRuntime(config, db, provider, new MCPClientHub());
    const result = await runtime.run("read missing files", "s-fail");
    assert.match(result.text, /repeated tool failures/i);
    assert.ok((result.metrics?.toolFailures ?? 0) >= 1);
  } finally { db.close(); await fs.rm(root, { recursive: true, force: true }); }
});
