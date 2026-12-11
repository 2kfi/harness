import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessConfig } from "../src/config.js";
import { HarnessDB } from "../src/db.js";
import { createClientCredential } from "../src/worker/auth.js";
import { startWorkerService } from "../src/worker/service.js";
import { VERSION } from "../src/version.js";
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

async function waitForRun(baseUrl: string, token: string, id: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(baseUrl + "/v1/runs/" + id, { headers: { authorization: "Bearer " + token } });
    assert.equal(response.status, 200);
    const body = await response.json() as { run: Record<string, unknown> };
    if (["completed", "failed", "cancelled"].includes(String(body.run["state"]))) return body.run;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Worker run did not finish in time.");
}

test("Worker API requires scoped credentials and exposes durable, idempotent run lifecycle", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-api-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "test-client");
  let calls = 0;
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    { runtimeFactory: () => ({
      run: async (input, sessionId, options) => {
        calls++;
        options?.onEvent?.({ type: "tool.started", data: { call_id: "c1", name: "example" } });
        options?.onEvent?.({ type: "tool.completed", data: { call_id: "c1", name: "example", success: true, duration_ms: 2 } });
        options?.onEvent?.({ type: "message.delta", data: { delta: "Echo: " + input } });
        return { sessionId: sessionId ?? "missing", text: "Echo: " + input, toolCalls: 1 };
      },
    }) },
  );
  try {
    const unauthenticated = await fetch(service.httpAddress + "/v1/capabilities");
    assert.equal(unauthenticated.status, 401);

    const capabilitiesResponse = await fetch(service.httpAddress + "/v1/capabilities", {
      headers: { authorization: "Bearer " + credential.token },
    });
    assert.equal(capabilitiesResponse.status, 200);
    const capabilities = await capabilitiesResponse.json() as { worker_version: string };
    assert.equal(capabilities.worker_version, VERSION);

    const headers = {
      authorization: "Bearer " + credential.token,
      "content-type": "application/json",
    };
    const createdSession = await fetch(service.httpAddress + "/v1/sessions", {
      method: "POST", headers, body: JSON.stringify({ title: "contract test" }),
    });
    assert.equal(createdSession.status, 201);
    const sessionBody = await createdSession.json() as { session: { id: string } };
    const sessionId = sessionBody.session.id;

    const request = { session_id: sessionId, input: "hello Worker", timeout_ms: 5000 };
    const first = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers: { ...headers, "idempotency-key": "same-task" }, body: JSON.stringify(request),
    });
    assert.equal(first.status, 202);
    const firstBody = await first.json() as { run: { id: string } };
    const completed = await waitForRun(service.httpAddress, credential.token, firstBody.run.id);
    assert.equal(completed["state"], "completed");
    assert.equal((completed["result"] as { text: string }).text, "Echo: hello Worker");

    const repeated = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers: { ...headers, "idempotency-key": "same-task" }, body: JSON.stringify(request),
    });
    assert.equal(repeated.status, 200);
    const repeatedBody = await repeated.json() as { run: { id: string } };
    assert.equal(repeatedBody.run.id, firstBody.run.id);
    assert.equal(calls, 1);

    const eventResponse = await fetch(service.httpAddress + "/v1/runs/" + firstBody.run.id + "/events", { headers });
    assert.equal(eventResponse.status, 200);
    const eventText = await eventResponse.text();
    const eventLines = eventText.split("\n").filter(line => line.startsWith("data: "));
    const events = eventLines.map(line => JSON.parse(line.slice(6)) as { id: string; type: string });
    assert.deepEqual(events.map(event => event.type), [
      "run.accepted", "run.started", "tool.started", "tool.completed", "message.delta", "run.completed",
    ]);
    assert.ok(events.every(event => event.id.length > 0));

    const resumed = await fetch(service.httpAddress + "/v1/runs/" + firstBody.run.id + "/events", {
      headers: { ...headers, "last-event-id": events[0]!.id },
    });
    const resumedText = await resumed.text();
    assert.equal(resumedText.includes('"type":"run.accepted"'), false);
    assert.equal(resumedText.includes('"type":"run.completed"'), true);
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Worker API isolates sessions by credential and can cancel active runs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-cancel-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const owner = createClientCredential(config.paths.state, "owner");
  const other = createClientCredential(config.paths.state, "other");
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    { runtimeFactory: () => ({
      run: async (_input, sessionId, options) => new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) { reject(signal.reason); return; }
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        void sessionId;
      }),
    }) },
  );
  try {
    const ownerHeaders = { authorization: "Bearer " + owner.token, "content-type": "application/json" };
    const otherHeaders = { authorization: "Bearer " + other.token, "content-type": "application/json" };
    const created = await fetch(service.httpAddress + "/v1/sessions", {
      method: "POST", headers: ownerHeaders, body: JSON.stringify({ title: "private" }),
    });
    const session = await created.json() as { session: { id: string } };
    const forbidden = await fetch(service.httpAddress + "/v1/sessions/" + session.session.id, { headers: otherHeaders });
    assert.equal(forbidden.status, 404);

    const submitted = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST", headers: ownerHeaders, body: JSON.stringify({ input: "wait", session_id: session.session.id, timeout_ms: 5000 }),
    });
    const runBody = await submitted.json() as { run: { id: string } };
    const cancelled = await fetch(service.httpAddress + "/v1/runs/" + runBody.run.id + "/cancel", {
      method: "POST", headers: ownerHeaders,
    });
    assert.equal(cancelled.status, 202);
    const finalRun = await waitForRun(service.httpAddress, owner.token, runBody.run.id);
    assert.equal(finalRun["state"], "cancelled");
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("Worker shutdown aborts and settles active runs before closing persistence", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-shutdown-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "shutdown-test");
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    { runtimeFactory: () => ({
      run: async (_input, _sessionId, options) => new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) { reject(signal.reason); return; }
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    }) },
  );
  try {
    const submitted = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST",
      headers: { authorization: "Bearer " + credential.token, "content-type": "application/json" },
      body: JSON.stringify({ input: "long-running task", timeout_ms: 30000 }),
    });
    assert.equal(submitted.status, 202);
    const body = await submitted.json() as { run: { id: string } };
    await service.close();
    assert.equal(db.getWorkerRun(body.run.id)?.["state"], "cancelled");
    assert.ok(db.listWorkerRunEvents(body.run.id).some(event => event.event_type === "run.cancelled"));
  } finally {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("Worker API bounds concurrent runs per credential", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-limits-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const owner = createClientCredential(config.paths.state, "owner");
  const other = createClientCredential(config.paths.state, "other");
  const third = createClientCredential(config.paths.state, "third");
  const fourth = createClientCredential(config.paths.state, "fourth");
  const fifth = createClientCredential(config.paths.state, "fifth");
  const pending: Array<() => void> = [];
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    { runtimeFactory: () => ({
      run: async (_input, sessionId, options) => new Promise<{sessionId: string; text: string; toolCalls: number}>((resolve, reject) => {
        const signal = options?.signal;
        const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.push(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve({ sessionId: sessionId ?? "missing", text: "done", toolCalls: 0 });
        });
      }),
    }) },
  );
  const headers = (token: string) => ({
    authorization: "Bearer " + token,
    "content-type": "application/json",
  });
  const submit = (token: string, input: string) => fetch(service.httpAddress + "/v1/runs", {
    method: "POST", headers: headers(token), body: JSON.stringify({ input, timeout_ms: 5000 }),
  });
  try {
    const capabilities = await fetch(service.httpAddress + "/v1/capabilities", {
      headers: headers(owner.token),
    });
    const capabilityBody = await capabilities.json() as { limits: Record<string, number> };
    assert.equal(capabilityBody.limits.max_active_runs, 8);
    assert.equal(capabilityBody.limits.max_active_runs_per_credential, 2);
    assert.equal(capabilityBody.limits.max_run_submissions_per_minute, 10);

    const first = await submit(owner.token, "first");
    const second = await submit(owner.token, "second");
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    const firstRun = (await first.json() as { run: { id: string } }).run;
    const secondRun = (await second.json() as { run: { id: string } }).run;

    const saturated = await submit(owner.token, "third");
    assert.equal(saturated.status, 429);
    const saturatedBody = await saturated.json() as { error: { code: string; retryable: boolean } };
    assert.equal(saturatedBody.error.code, "RUN_LIMIT_EXCEEDED");
    assert.equal(saturatedBody.error.retryable, true);

    // A separate credential gets its own two-run allocation.
    const independent = await submit(other.token, "other credential one");
    assert.equal(independent.status, 202);
    const independentRun = (await independent.json() as { run: { id: string } }).run;
    const runRefs: Array<{ token: string; id: string }> = [
      { token: owner.token, id: firstRun.id },
      { token: owner.token, id: secondRun.id },
      { token: other.token, id: independentRun.id },
    ];

    const otherSecond = await submit(other.token, "other credential two");
    assert.equal(otherSecond.status, 202);
    runRefs.push({ token: other.token, id: (await otherSecond.json() as { run: { id: string } }).run.id });

    // Four credentials can fill the global eight-run ceiling, but one
    // credential cannot consume more than two of those slots.
    for (const [token, label] of [[third.token, "third"], [fourth.token, "fourth"]] as const) {
      for (const suffix of ["one", "two"]) {
        const response = await submit(token, label + " " + suffix);
        assert.equal(response.status, 202);
        runRefs.push({ token, id: (await response.json() as { run: { id: string } }).run.id });
      }
    }

    const globalSaturation = await submit(fifth.token, "global limit");
    assert.equal(globalSaturation.status, 429);
    const globalBody = await globalSaturation.json() as { error: { code: string } };
    assert.equal(globalBody.error.code, "RUN_LIMIT_EXCEEDED");

    for (const finish of pending) finish();
    await Promise.all(runRefs.map(run => waitForRun(service.httpAddress, run.token, run.id)));
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("Worker API rate-limits completed run submissions per credential", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-worker-rate-limit-"));
  const config = configFor(root);
  const db = new HarnessDB(config.paths.state);
  const credential = createClientCredential(config.paths.state, "rate-limit-test");
  const service = await startWorkerService(
    config, db, {} as OpenAICompatibleProvider, {} as MCPClientHub,
    { runtimeFactory: () => ({
      run: async (_input, sessionId) => ({
        sessionId: sessionId ?? "missing",
        text: "done",
        toolCalls: 0,
      }),
    }) },
  );
  const headers = {
    authorization: "Bearer " + credential.token,
    "content-type": "application/json",
  };
  try {
    for (let index = 0; index < 10; index++) {
      const response = await fetch(service.httpAddress + "/v1/runs", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "rate test " + index, timeout_ms: 5000 }),
      });
      assert.equal(response.status, 202);
      const run = (await response.json() as { run: { id: string } }).run;
      await waitForRun(service.httpAddress, credential.token, run.id);
    }

    const limited = await fetch(service.httpAddress + "/v1/runs", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "rate test eleventh", timeout_ms: 5000 }),
    });
    assert.equal(limited.status, 429);
    const body = await limited.json() as { error: { code: string; retryable: boolean } };
    assert.equal(body.error.code, "RUN_RATE_LIMITED");
    assert.equal(body.error.retryable, true);
  } finally {
    await service.close();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
