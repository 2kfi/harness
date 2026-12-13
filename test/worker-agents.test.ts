import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessConfig } from "../src/config.js";
import { HarnessDB } from "../src/db.js";
import type { AgentRunOptions, AgentRunResult } from "../src/agent/runtime.js";
import { createClientCredential } from "../src/worker/auth.js";
import { startWorkerService } from "../src/worker/service.js";
import type { OpenAICompatibleProvider } from "../src/providers/openai-compatible.js";
import type { MCPClientHub } from "../src/mcp/client.js";

const configFor = (root: string): HarnessConfig => ({
  model: { baseUrl: "http://127.0.0.1:11434/v1", name: "test", apiKey: "", temperature: 0, maxOutputTokens: 128 },
  embeddings: { baseUrl: "", model: "", apiKey: "" },
  context: { maxTokens: 1024, reserveOutputTokens: 256, retrievalTokens: 128, recentMessages: 4, compactAtRatio: 0.8 },
  agent: { maxToolRounds: 1, maxToolOutputChars: 1000, allowShell: false, toolMode: "auto" },
  paths: {
    raw: path.join(root, "RAW"), wiki: path.join(root, "wiki"), aiOut: path.join(root, "AI_out"),
    state: path.join(root, "state"), workspace: root,
  },
  mcp: { servers: {} },
  worker: { httpHost: "127.0.0.1", httpPort: 0, socketPath: path.join(root, "state", "worker.sock"), allowRemote: false, tlsCertFile: "", tlsKeyFile: "" },
});

async function waitForRun(baseUrl: string, token: string, runId: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await fetch(baseUrl + "/v1/runs/" + encodeURIComponent(runId), {
      headers: { authorization: "Bearer " + token },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { run: Record<string, unknown> };
    if (["completed", "failed", "cancelled"].includes(String(body.run["state"]))) return body.run;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Worker run did not settle in time.");
}

test("Worker delegates isolated specialist child sessions and reports their results", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-agents-"));
  const config = configFor(root);
  config.agent.models = { build: "test-build-model", explore: "test-explore-model" };
  config.model.apiKey = "test-secret-api-key";
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "agent-test");
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    {
      runtimeFactory: () => ({
        run: async (input: string, sessionId: string, options?: AgentRunOptions) => {
          if (input === "parent task") {
            assert.equal(options?.agentName, "build");
            assert.equal(options?.model, "test-build-model");
            const delegate = options?.delegateTask;
            assert.ok(delegate);
            const delegatedTask = "Inspect the repository layout, identify important source files, and summarize the project architecture. Credential value: " + config.model.apiKey;
            const child = await delegate("explore", delegatedTask, true);
            assert.equal(child.state, "completed");
            assert.equal(child.text, "Repository contains source and tests.");
            const status = await options.getChildTaskStatus?.(child.runId);
            assert.equal(status?.state, "completed");
            return { sessionId, text: "Child result: " + child.text, toolCalls: 1 };
          }
          assert.equal(options?.agentName, "explore");
          assert.equal(options?.model, "test-explore-model");
          assert.deepEqual(options?.allowedToolGroups, ["workspace_read", "knowledge_read", "memory_read"]);
          return { sessionId, text: "Repository contains source and tests.", toolCalls: 0 };
        },
      }),
    },
  );
  const headers = { authorization: "Bearer " + credential.token, "content-type": "application/json" };
  try {
    const capabilities = await fetch(service.httpAddress + "/v1/capabilities", { headers });
    const capabilityBody = await capabilities.json() as { features: string[] };
    assert.ok(capabilityBody.features.includes("agent_delegation"));
    assert.ok(capabilityBody.features.includes("child_runs"));

    const profilesResponse = await fetch(service.httpAddress + "/v1/agents", { headers });
    assert.equal(profilesResponse.status, 200);
    const profiles = await profilesResponse.json() as { agents: Array<{ name: string; mode: string; model?: string }> };
    assert.ok(profiles.agents.some(profile => profile.name === "explore" && profile.mode === "subagent" && profile.model === "test-explore-model"));

    const submitted = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers, body: JSON.stringify({ input: "parent task", agent: "build", timeout_ms: 5000 }),
    });
    assert.equal(submitted.status, 202);
    const parent = (await submitted.json() as { run: { id: string; agent_name?: string; session_id?: string } }).run;
    assert.equal(parent.agent_name, "build");
    const finalParent = await waitForRun(service.httpAddress, credential.token, parent.id);
    assert.equal(finalParent["state"], "completed");
    assert.equal((finalParent["result"] as { text: string }).text, "Child result: Repository contains source and tests.");

    const childrenResponse = await fetch(service.httpAddress + "/v1/runs/" + parent.id + "/children", { headers });
    assert.equal(childrenResponse.status, 200);
    const children = (await childrenResponse.json() as { children: Array<Record<string, unknown>> }).children;
    assert.equal(children.length, 1);
    assert.equal(children[0]?.["agent_name"], "explore");
    assert.equal(children[0]?.["parent_run_id"], parent.id);
    assert.equal(children[0]?.["depth"], 1);
    assert.equal(children[0]?.["state"], "completed");
    assert.notEqual(children[0]?.["session_id"], parent["session_id"]);

    const parentEvents = await fetch(service.httpAddress + "/v1/runs/" + parent.id + "/events", { headers });
    const eventText = await parentEvents.text();
    assert.ok(eventText.includes("agent.started"));
    assert.ok(eventText.includes("agent.completed"));
    assert.ok(eventText.includes("Credential value: [REDACTED]"));
    assert.ok(!eventText.includes(config.model.apiKey), "delegated task events must not persist configured API keys");
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("cancelling an active parent propagates cancellation to its background child", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-agent-cancel-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "agent-cancel-test");
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    {
      runtimeFactory: () => ({
        run: async (input: string, sessionId: string, options?: AgentRunOptions) => {
          if (input === "parent task") {
            assert.ok(options?.delegateTask);
            await options.delegateTask("review", "Wait for cancellation.", false);
            return await new Promise<AgentRunResult>((_resolve, reject) => {
              const signal = options?.signal;
              if (signal?.aborted) { reject(signal.reason); return; }
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          return await new Promise<AgentRunResult>((_resolve, reject) => {
            const signal = options?.signal;
            if (signal?.aborted) { reject(signal.reason); return; }
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      }),
    },
  );
  const headers = { authorization: "Bearer " + credential.token, "content-type": "application/json" };
  try {
    const submitted = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers, body: JSON.stringify({ input: "parent task", timeout_ms: 5000 }),
    });
    assert.equal(submitted.status, 202);
    const parent = (await submitted.json() as { run: { id: string } }).run;

    let children: Array<Record<string, unknown>> = [];
    for (let attempt = 0; attempt < 100 && children.length === 0; attempt++) {
      const response = await fetch(service.httpAddress + "/v1/runs/" + parent.id + "/children", { headers });
      children = (await response.json() as { children: Array<Record<string, unknown>> }).children;
      if (!children.length) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(children.length, 1);
    assert.equal(children[0]?.["state"], "running");

    const cancelled = await fetch(service.httpAddress + "/v1/runs/" + parent.id + "/cancel", { method: "POST", headers });
    assert.equal(cancelled.status, 202);
    const finalParent = await waitForRun(service.httpAddress, credential.token, parent.id);
    const finalChild = await waitForRun(service.httpAddress, credential.token, String(children[0]?.["id"]));
    assert.equal(finalParent["state"], "cancelled");
    assert.equal(finalChild["state"], "cancelled");
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("background child runs continue after their parent finishes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-agent-background-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "agent-background-test");
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    {
      runtimeFactory: () => ({
        run: async (input: string, sessionId: string, options?: AgentRunOptions) => {
          if (input === "parent task") {
            const delegate = options?.delegateTask;
            assert.ok(delegate);
            const child = await delegate("research", "Perform a background investigation.", false);
            return { sessionId, text: "Started child " + child.runId, toolCalls: 1 };
          }
          await new Promise(resolve => setTimeout(resolve, 150));
          return { sessionId, text: "Background investigation complete.", toolCalls: 0 };
        },
      }),
    },
  );
  const headers = { authorization: "Bearer " + credential.token, "content-type": "application/json" };
  try {
    const submitted = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers, body: JSON.stringify({ input: "parent task", timeout_ms: 5000 }),
    });
    assert.equal(submitted.status, 202);
    const parent = (await submitted.json() as { run: { id: string } }).run;
    const finalParent = await waitForRun(service.httpAddress, credential.token, parent.id);
    assert.equal(finalParent["state"], "completed");

    let childId = "";
    for (let attempt = 0; attempt < 100 && !childId; attempt++) {
      const response = await fetch(service.httpAddress + "/v1/runs/" + parent.id + "/children", { headers });
      const children = (await response.json() as { children: Array<{ id: string }> }).children;
      childId = children[0]?.id ?? "";
      if (!childId) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(childId);
    const finalChild = await waitForRun(service.httpAddress, credential.token, childId);
    assert.equal(finalChild["state"], "completed");
    assert.equal((finalChild["result"] as { text: string }).text, "Background investigation complete.");
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("independent specialist delegations from one parent execute concurrently", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-agent-parallel-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "agent-parallel-test");
  let activeChildren = 0;
  let maximumActiveChildren = 0;
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    {
      runtimeFactory: () => ({
        run: async (input: string, sessionId: string, options?: AgentRunOptions) => {
          if (input === "parent task") {
            const delegate = options?.delegateTask;
            assert.ok(delegate);
            const results = await Promise.all([
              delegate("explore", "Inspect file structure.", true),
              delegate("review", "Review architecture boundaries.", true),
            ]);
            assert.deepEqual(results.map(result => result.state), ["completed", "completed"]);
            return { sessionId, text: "Both specialists finished.", toolCalls: 2 };
          }
          activeChildren++;
          maximumActiveChildren = Math.max(maximumActiveChildren, activeChildren);
          await new Promise(resolve => setTimeout(resolve, 100));
          activeChildren--;
          return { sessionId, text: input + " done.", toolCalls: 0 };
        },
      }),
    },
  );
  const headers = { authorization: "Bearer " + credential.token, "content-type": "application/json" };
  try {
    const submitted = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers, body: JSON.stringify({ input: "parent task", timeout_ms: 5000 }),
    });
    assert.equal(submitted.status, 202);
    const parent = (await submitted.json() as { run: { id: string } }).run;
    const finalParent = await waitForRun(service.httpAddress, credential.token, parent.id);
    assert.equal(finalParent["state"], "completed");
    assert.equal(maximumActiveChildren, 2);
    const response = await fetch(service.httpAddress + "/v1/runs/" + parent.id + "/children", { headers });
    const children = (await response.json() as { children: Array<Record<string, unknown>> }).children;
    assert.equal(children.length, 2);
    assert.equal(children.every(child => child["state"] === "completed"), true);
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
