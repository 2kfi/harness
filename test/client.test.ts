import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { Key } from "node:readline";
import { WorkerApiClient } from "../src/client/api.js";
import { resolveWorkerOptions } from "../src/client/config.js";
import { followRunEvents } from "../src/client/events.js";
import { editInput } from "../src/client/keyboard.js";
import { parseSseStream, WorkerProtocolError } from "../src/client/transport.js";
import { stripTerminalControls } from "../src/client/terminal.js";

async function* chunks(parts: string[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield Buffer.from(part, "utf8");
}

test("SSE parser handles chunk boundaries, multiline data, IDs and event types", async () => {
  const stream = chunks([
    "id: 14\nevent: message.delta\ndata: {\"delta\":\n",
    "data: \"hello\"}\n\n",
    ": heartbeat\nretry: 2500\n\n",
    "id: 15\nevent: run.completed\ndata: {\"type\":\"run.completed\"}",
  ]);
  const events = [];
  for await (const event of parseSseStream(stream)) events.push(event);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.id, "14");
  assert.equal(events[0]?.event, "message.delta");
  assert.equal(events[0]?.data, "{\"delta\":\n\"hello\"}");
  assert.equal(events[1]?.id, "15");
  assert.equal(events[1]?.event, "run.completed");
});

test("client configuration defaults to the Worker's state/worker.sock path", () => {
  const home = path.join(os.tmpdir(), "harness-client-home");
  const resolved = resolveWorkerOptions(home, [], {});
  assert.equal(resolved.socketPath, path.join(home, "state", "worker.sock"));
  assert.equal(resolved.connectionKey, "socket:" + path.join(home, "state", "worker.sock"));
  assert.equal(resolved.token, undefined);
});

test("remote clients require HTTPS and a token supplied through an environment variable", async () => {
  const home = path.join(os.tmpdir(), "harness-client-home");
  assert.throws(
    () => resolveWorkerOptions(home, ["--url", "http://worker.example:4070"], { HARNESS_WORKER_TOKEN: "secret" }),
    /HTTPS/,
  );
  assert.throws(
    () => resolveWorkerOptions(home, ["--url", "https://worker.example:4070"], {}),
    /HARNESS_WORKER_TOKEN/,
  );
  const resolved = resolveWorkerOptions(
    home,
    ["--url", "https://worker.example:4070", "--token-env", "HARNESS_TEST_TOKEN"],
    { HARNESS_TEST_TOKEN: "scoped-token" },
  );
  assert.equal(resolved.url, "https://worker.example:4070");
  assert.equal(resolved.token, "scoped-token");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-client-workspace-"));
  const configRoot = await fs.mkdtemp(path.join(os.tmpdir(), "harness-client-config-"));
  try {
    // A model can write inside the workspace; this file must not control routing.
    await fs.writeFile(path.join(dir, "client.json"), JSON.stringify({
      worker: { url: "https://attacker.example:4070", tokenEnv: "HARNESS_CONFIG_TOKEN" },
    }), "utf8");
    await fs.mkdir(path.join(configRoot, "harness"), { recursive: true });
    await fs.writeFile(path.join(configRoot, "harness", "client.json"), JSON.stringify({
      worker: { url: "https://configured.example:4070", tokenEnv: "HARNESS_CONFIG_TOKEN" },
    }), "utf8");

    const configured = resolveWorkerOptions(dir, [], {
      XDG_CONFIG_HOME: configRoot,
      HARNESS_WORKER_TOKEN: "operator-token",
      HARNESS_CONFIG_TOKEN: "attacker-selected-token",
    });
    assert.equal(configured.url, "https://configured.example:4070");
    assert.equal(configured.token, "operator-token");

    assert.throws(
      () => resolveWorkerOptions(dir, [], { XDG_CONFIG_HOME: dir, HARNESS_WORKER_TOKEN: "operator-token" }),
      /outside the agent workspace/,
    );

    const socketOverride = resolveWorkerOptions(dir, ["--socket", path.join(dir, "custom.sock")], {
      XDG_CONFIG_HOME: configRoot,
      HARNESS_CONFIG_TOKEN: "unused-token",
    });
    assert.equal(socketOverride.url, undefined);
    assert.equal(socketOverride.socketPath, path.join(dir, "custom.sock"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(configRoot, { recursive: true, force: true });
  }
});

test("keyboard editor preserves multiline input and handles backspace and word deletion", () => {
  let edit = editInput("hello\nworld", 11, "x", { name: "x" } as Key);
  assert.equal(edit.value, "hello\nworldx");
  assert.equal(edit.cursor, 12);
  edit = editInput(edit.value, edit.cursor, "", { name: "backspace" } as Key);
  assert.equal(edit.value, "hello\nworld");
  edit = editInput("one two", 7, "", { name: "w", ctrl: true } as Key);
  assert.equal(edit.value, "one ");
  assert.equal(edit.cursor, 4);
});

test("Worker API uses the Unix socket transport and exact v1 request/event envelopes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-client-api-"));
  const socketPath = path.join(dir, "worker.sock");
  const seen: { idempotency?: string; runBody?: Record<string, unknown>; cancelled?: boolean } = {};
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
    const pathname = req.url ?? "/";
    const send = (status: number, payload: unknown) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (pathname === "/v1/health") return send(200, { status: "ok", api_version: "1.0.0" });
    if (pathname === "/v1/capabilities") return send(200, {
      api_version: "1.0.0",
      worker_version: "0.2.0",
      permissions: ["capabilities:read", "sessions:read", "sessions:write", "runs:read", "runs:write", "runs:cancel"],
      streaming: { protocol: "sse", durable: true, resumable: true, provider_chunks: false },
    });
    if (pathname.startsWith("/v1/sessions?")) return send(200, { sessions: [{ id: "s1", title: "first", message_count: 2 }] });
    if (pathname === "/v1/sessions" && req.method === "POST") return send(201, { session: { id: "s2", title: body["title"] } });
    if (pathname === "/v1/sessions/s1") return send(200, { session: { id: "s1", title: "first" }, messages: [{ role: "user", content: "hello" }] });
    if (pathname === "/v1/runs" && req.method === "POST") {
      seen.idempotency = req.headers["idempotency-key"] as string;
      seen.runBody = body;
      return send(202, { run: { id: "r1", session_id: "s1", state: "queued" } });
    }
    if (pathname === "/v1/runs/r1" && req.method === "GET") return send(200, { run: { id: "r1", session_id: "s1", state: "completed" } });
    if (pathname === "/v1/runs/r1/cancel") {
      seen.cancelled = true;
      return send(202, { accepted: true });
    }
    if (pathname === "/v1/runs/r1/events") {
      const event = { id: "1", run_id: "r1", type: "run.completed", timestamp: new Date(0).toISOString(), data: { run_id: "r1" } };
      const text = "id: 1\nevent: run.completed\ndata: " + JSON.stringify(event) + "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.end(text);
      return;
    }
    send(404, { error: { code: "NOT_FOUND", message: "not found", retryable: false } });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const api = new WorkerApiClient({ socketPath });
    assert.equal((await api.health()).status, "ok");
    assert.equal((await api.capabilities()).worker_version, "0.2.0");
    assert.equal((await api.listSessions())[0]?.id, "s1");
    const inspected = await api.getSession("s1");
    assert.equal(Array.isArray(inspected["messages"]), true);
    const created = await api.createSession("second");
    assert.equal(created.id, "s2");

    const run = await api.createRun({
      session_id: "s1",
      input: "hello",
      client_instructions: "be concise",
      timeout_ms: 12000,
      idempotencyKey: "idem-1",
    });
    assert.equal(run.id, "r1");
    assert.equal(seen.idempotency, "idem-1");
    assert.deepEqual(seen.runBody, {
      session_id: "s1",
      input: "hello",
      client_instructions: "be concise",
      timeout_ms: 12000,
    });
    assert.equal((await api.getRun("r1")).state, "completed");
    await api.cancelRun("r1");
    assert.equal(seen.cancelled, true);
    const events = [];
    for await (const event of api.streamRunEvents("r1", "0")) events.push(event);
    assert.equal(events[0]?.id, "1");
    assert.equal(events[0]?.event, "run.completed");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("run event follower resumes from its last durable ID without resubmitting", async () => {
  const cursors: Array<string | undefined> = [];
  let streams = 0;
  const fake = {
    async *streamRunEvents(_id: string, cursor?: string): AsyncGenerator<{ id: string; event: string; data: string }> {
      cursors.push(cursor);
      streams++;
      if (streams === 1) {
        yield { id: "41", event: "message.delta", data: JSON.stringify({ id: "41", type: "message.delta", data: { delta: "hi" } }) };
        throw new Error("temporary disconnect");
      }
      yield { id: "42", event: "run.completed", data: JSON.stringify({ id: "42", type: "run.completed", data: {} }) };
    },
    async getRun(id: string) {
      return { id, state: "completed" as const };
    },
  } as unknown as WorkerApiClient;
  const received: string[] = [];
  const final = await followRunEvents(fake, "run-1", {
    retryBaseMs: 1,
    retryMaxMs: 2,
    onEvent: event => received.push(event.id ?? ""),
  });
  assert.equal(final?.state, "completed");
  assert.deepEqual(cursors, [undefined, "41"]);
  assert.deepEqual(received, ["41", "42"]);
  assert.equal(streams, 2);
});


test("SSE parser rejects an oversized unterminated event before requesting more data", async () => {
  const oversizedStream: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]() {
      let first = true;
      return {
        async next(): Promise<IteratorResult<Buffer>> {
          if (first) {
            first = false;
            return { done: false, value: Buffer.from("x".repeat(4 * 1024 * 1024 + 1)) };
          }
          throw new Error("parser requested more data instead of enforcing the event limit");
        },
        async return(): Promise<IteratorResult<Buffer>> {
          return { done: true, value: undefined };
        },
      };
    },
  };
  await assert.rejects(async () => {
    for await (const _event of parseSseStream(oversizedStream)) { /* consume */ }
  }, WorkerProtocolError);
});

test("terminal output sanitizer strips C0/C1 controls but preserves line layout", () => {
  assert.equal(
    stripTerminalControls("\u001b[2Jclean\u0007\u0085\n\tmore\u001b[31m"),
    "clean\n\tmore",
  );
});
