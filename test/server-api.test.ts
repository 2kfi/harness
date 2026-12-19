import test from "node:test";
import assert from "node:assert/strict";
import { ServerApiClient, ServerApiError, normalizeServerUrl } from "../src/client/server-api.js";

function response(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("Server URL validation accepts HTTPS and loopback HTTP only", () => {
  assert.equal(normalizeServerUrl("https://harness.example/"), "https://harness.example");
  assert.equal(normalizeServerUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(normalizeServerUrl("http://[::1]:8787"), "http://[::1]:8787");
  assert.throws(() => normalizeServerUrl("http://harness.example"), /HTTPS/);
  assert.throws(() => normalizeServerUrl("https://user:password@harness.example"), /credentials/);
  assert.throws(() => normalizeServerUrl("https://harness.example/?token=secret"), /credentials/);
});

test("Server login keeps the cookie in memory and sends CSRF on mutations", async () => {
  const calls: Array<{ path: string; method: string; headers: Headers; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ path: url.pathname, method: init.method ?? "GET", headers, ...(body ? { body } : {}) });
    if (url.pathname === "/v1/auth/login") {
      const posted = JSON.parse(body ?? "{}") as Record<string, unknown>;
      assert.equal(posted["username"], "admin");
      assert.equal(posted["password"], "secret-password");
      return response({
        user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf-one" },
      }, 200, { "set-cookie": "harness_server_session=session-one; Path=/; HttpOnly; SameSite=Strict" });
    }
    if (url.pathname === "/v1/admin/workers" && init.method === "GET") {
      assert.equal(headers.get("cookie"), "harness_server_session=session-one");
      return response({ workers: [{ id: "wrk_1", name: "Debnet" }] });
    }
    if (url.pathname === "/v1/admin/workers/wrk_1/model-assignment" && init.method === "PUT") {
      assert.equal(headers.get("cookie"), "harness_server_session=session-one");
      assert.equal(headers.get("x-csrf-token"), "csrf-one");
      assert.deepEqual(JSON.parse(body ?? "{}"), { model_profile_id: "mdl_1" });
      return response({ ok: true, profile_revision: "3" });
    }
    if (url.pathname === "/v1/admin/work-assignments" && init.method === "POST") {
      assert.equal(headers.get("cookie"), "harness_server_session=session-one");
      assert.equal(headers.get("x-csrf-token"), "csrf-one");
      const posted = JSON.parse(body ?? "{}") as Record<string, unknown>;
      assert.equal(posted["title"], "Review repository");
      assert.equal(posted["agent_id"], "agt_1");
      assert.equal(posted["workspace_id"], "wsp_1");
      assert.equal(posted["policy_tier"], "restricted");
      assert.equal(posted["max_attempts"], 3);
      assert.match(String(posted["idempotency_key"]), /^[0-9a-f-]{36}$/i);
      return response({ id: "asgn_1", state: "queued" }, 201);
    }
    return response({ error: { code: "not_found", message: "not found", retryable: false } }, 404);
  };

  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  const user = await api.login("admin", "secret-password");
  assert.equal(user.role, "administrator");
  assert.equal(api.canAdminister, true);
  assert.deepEqual(await api.list("/v1/admin/workers", "workers"), [{ id: "wrk_1", name: "Debnet" }]);
  const result = await api.assignWorkerModel("wrk_1", "mdl_1");
  assert.equal(result["profile_revision"], "3");
  const assignment = await api.createWorkAssignment({
    title: "Review repository",
    instructions: "Review the selected repository for security and quality issues.",
    agent_id: "agt_1",
    workspace_id: "wsp_1",
    policy_tier: "restricted",
    max_attempts: 3,
  });
  assert.equal(assignment["id"], "asgn_1");
  assert.equal(calls.length, 4);
  assert.equal(calls[1]?.headers.get("cookie"), "harness_server_session=session-one");
  assert.equal(calls[2]?.headers.get("x-csrf-token"), "csrf-one");
  assert.equal(calls[3]?.headers.get("x-csrf-token"), "csrf-one");

  api.clearSession();
  assert.equal(api.authenticated, false);
  await assert.rejects(api.get("/v1/admin/workers"), ServerApiError);
});

test("non-administrator sessions cannot invoke privileged mutations", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    calls++;
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return response({
        user: { id: "usr_2", username: "viewer", role: "operator", csrf_token: "csrf-two" },
      }, 200, { "set-cookie": "harness_server_session=session-two; Path=/; HttpOnly" });
    }
    return response({ ok: true });
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("viewer", "password");
  assert.equal(api.canAdminister, false);
  await assert.rejects(api.assignWorkerModel("wrk_1", "mdl_1"), /administrator/);
  await assert.rejects(api.decideApproval("apr_1", "approve", "ok"), /administrator/);
  await assert.rejects(api.createWorkAssignment({
    title: "Task",
    instructions: "Do work",
    agent_id: "agt_1",
    policy_tier: "routine",
    max_attempts: 1,
  }), /administrator/);
  assert.equal(calls, 1, "privileged mutations must be rejected before issuing HTTP requests");
});

test("Server API errors redact credential-shaped text and clear expired sessions", async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return response({
        user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf-one" },
      }, 200, { "set-cookie": "harness_server_session=session-one; Path=/; HttpOnly" });
    }
    return response({
      error: { code: "invalid", message: "bad api_key=supersecretvalue", retryable: false },
    }, 401);
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  await assert.rejects(api.get("/v1/admin/workers"), error => {
    assert.ok(error instanceof ServerApiError);
    assert.ok(error.message.includes("api_key=[REDACTED]"));
    assert.doesNotMatch(error.message, /supersecretvalue/);
    return true;
  });
  assert.equal(api.authenticated, false);
});

test("Server URL can be supplied through the external client configuration", async () => {
  const { resolveWorkerOptions } = await import("../src/client/config.js");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "harness-server-config-"));
  const configRoot = await fs.mkdtemp(path.join(os.tmpdir(), "harness-server-xdg-"));
  try {
    await fs.mkdir(path.join(configRoot, "harness"), { recursive: true });
    await fs.writeFile(path.join(configRoot, "harness", "client.json"), JSON.stringify({
      server: { url: "https://control.example" },
    }), "utf8");
    const resolved = resolveWorkerOptions(home, [], { XDG_CONFIG_HOME: configRoot });
    assert.equal(resolved.serverUrl, "https://control.example");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(configRoot, { recursive: true, force: true });
  }
});

test("Assignment creation validates target exclusivity and attempt bounds before making a request", async () => {
  let postCount = 0;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return response({
        user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf-one" },
      }, 200, { "set-cookie": "harness_server_session=session-one; Path=/; HttpOnly" });
    }
    if (url.pathname === "/v1/admin/work-assignments" && init.method === "POST") postCount++;
    return response({ id: "asgn_1" }, 201);
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  await assert.rejects(api.createWorkAssignment({
    title: "Ambiguous",
    instructions: "Choose a target",
    agent_id: "agt_1",
    team_id: "team_1",
    policy_tier: "routine",
    max_attempts: 1,
  }), /exactly one Agent or Team/);
  await assert.rejects(api.createWorkAssignment({
    title: "Invalid retries",
    instructions: "Retry bound is invalid",
    team_id: "team_1",
    policy_tier: "routine",
    max_attempts: 11,
  }), /valid attempt limit/);
  assert.equal(postCount, 0);
});



test("Assignment cancel and resume actions use the authenticated, CSRF-protected admin API", async () => {
  const calls: Array<{ path: string; method: string; cookie: string | null; csrf: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    calls.push({
      path: url.pathname,
      method: init.method ?? "GET",
      cookie: headers.get("cookie"),
      csrf: headers.get("x-csrf-token"),
    });
    if (url.pathname === "/v1/auth/login") {
      return response({
        user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf-life" },
      }, 200, { "set-cookie": "harness_server_session=lifecycle-session; Path=/; HttpOnly" });
    }
    if (url.pathname.endsWith("/cancel")) return response({ id: "asgn_1", state: "cancelled" });
    if (url.pathname.endsWith("/resume")) return response({ id: "asgn_2", state: "queued" });
    return response({ error: { code: "not_found", message: "not found" } }, 404);
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  assert.equal((await api.cancelWorkAssignment("asgn_1")).state, "cancelled");
  assert.equal((await api.resumeBlockedAssignment("asgn_2")).state, "queued");
  assert.deepEqual(calls.slice(1), [
    {
      path: "/v1/admin/work-assignments/asgn_1/cancel",
      method: "POST",
      cookie: "harness_server_session=lifecycle-session",
      csrf: "csrf-life",
    },
    {
      path: "/v1/admin/work-assignments/asgn_2/resume",
      method: "POST",
      cookie: "harness_server_session=lifecycle-session",
      csrf: "csrf-life",
    },
  ]);
});

test("non-administrators cannot cancel or resume Assignments", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    calls++;
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return response({
        user: { id: "usr_2", username: "viewer", role: "operator", csrf_token: "csrf-viewer" },
      }, 200, { "set-cookie": "harness_server_session=viewer-session; Path=/; HttpOnly" });
    }
    return response({ ok: true });
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("viewer", "password");
  await assert.rejects(api.cancelWorkAssignment("asgn_1"), /administrator/);
  await assert.rejects(api.resumeBlockedAssignment("asgn_1"), /administrator/);
  assert.equal(calls, 1, "unauthorized lifecycle actions must be rejected before HTTP requests");
});
