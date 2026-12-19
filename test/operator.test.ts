import test from "node:test";
import assert from "node:assert/strict";
import { ServerApiClient } from "../src/client/server-api.js";
import {
  formatNodeDetail,
  formatOperatorPage,
  loadOperatorPage,
  moveOperatorView,
  OPERATOR_VIEWS,
  operatorViewForKey,
} from "../src/client/operator.js";

function json(payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("operator navigation exposes all eleven views with stable keyboard mappings", () => {
  assert.equal(OPERATOR_VIEWS.length, 11);
  assert.equal(operatorViewForKey("1"), "chat");
  assert.equal(operatorViewForKey("2"), "fleet");
  assert.equal(operatorViewForKey("0"), "approvals");
  assert.equal(operatorViewForKey("-"), "settings");
  assert.equal(operatorViewForKey("x"), undefined);
  assert.equal(moveOperatorView("chat", -1), "settings");
  assert.equal(moveOperatorView("settings", 1), "chat");
});

test("Fleet view renders server-reported values and explicitly marks missing/stale telemetry", async () => {
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return json({
        user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf" },
      }, { "set-cookie": "harness_server_session=operator-session; Path=/; HttpOnly" });
    }
    if (url.pathname === "/v1/admin/nodes") {
      return json({
        nodes: [{
          id: "node_1",
          worker_id: "wrk_1",
          name: "Debnet",
          online: true,
          status: "online",
          sync_status: "applied",
          inventory: {
            os: { distribution: "Debian", version: "13", kernel: "6.12", architecture: "x86_64" },
            cpu: { model: "Intel Atom D410", physical_cores: 1, logical_cores: 1 },
            memory: { total_bytes: 3_000_000_000, swap_total_bytes: 6_000_000_000 },
            gpus: [],
            storage: [],
            capabilities: [],
            container_runtime: { kind: "docker", version: "29.7.2", rootless_enabled: false },
          },
          telemetry: { memory_available_bytes: 1_000_000_000, active_runs: 1, active_computers: 2 },
          telemetry_stale: true,
          telemetry_sampled_at: "2026-12-15T10:00:00Z",
          last_seen_at: "2026-12-15T10:00:10Z",
        }],
      });
    }
    if (url.pathname === "/v1/admin/workers") {
      return json({ workers: [{ id: "wrk_1", name: "debnet-worker", applied_version: 7, sync_status: "applied" }] });
    }
    return json({ error: { message: "unexpected route" } });
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  const page = await loadOperatorPage(api, "fleet");
  assert.equal(page.status, "ready");
  assert.ok(page.rows.some(row => row.includes("Debnet")));
  assert.ok(page.rows.some(row => row.includes("Intel Atom D410")));
  assert.ok(page.rows.some(row => row.includes("CPU utilization not reported")));
  assert.ok(page.rows.some(row => row.includes("GPU not reported")));
  assert.ok(page.rows.some(row => row.includes("Telemetry is stale")));
  assert.ok(page.rows.some(row => row.includes("not reported")));
});

test("operator view shows an explicit disconnected state without reusing cached Server data", async () => {
  const api = new ServerApiClient({
    baseUrl: "https://harness.example",
    fetchImpl: async () => json({ error: { message: "no route" } }, { "content-type": "application/json" }),
  });
  const page = await loadOperatorPage(api, "agents");
  assert.equal(page.status, "offline");
  assert.equal(page.rows.length, 1);
  assert.match(page.notice ?? "", /Server|sign in|unreachable/i);
  assert.doesNotMatch(page.notice ?? "", /PR5 owns the workforce endpoints/);
});

test("operator page layout wraps lines to narrow terminal widths", () => {
  const page = {
    view: "projects" as const,
    title: "Projects / Workspaces",
    rows: ["A workspace containing a deliberately long repository and resource description that must wrap instead of breaking the terminal layout."],
    status: "ready" as const,
  };
  const output = formatOperatorPage(page, 24, 12);
  assert.ok(output.length > 3);
  assert.ok(output.every(line => line.length <= 20));
});

test("Node detail renders inventory separately from telemetry and preserves missing values", () => {
  const lines = formatNodeDetail({
    id: "node-1",
    name: "Debnet",
    worker_id: "worker-1",
    online: true,
    telemetry_stale: true,
    inventory: {
      os: { distribution: "Debian", version: "13", kernel: "6.12" },
      cpu: { model: "Atom D410", logical_cores: 1 },
      memory: { total_bytes: 2048 },
      storage: [],
      gpus: [],
    },
    telemetry: { active_runs: 1 },
  });
  assert.ok(lines.some(line => line.includes("Atom D410")));
  assert.ok(lines.some(line => line.includes("CPU utilization not reported")));
  assert.ok(lines.some(line => line.includes("STALE")));
  assert.ok(lines.some(line => line.includes("GPU not reported")));
  assert.ok(lines.some(line => line.includes("not reported")));
});

test("Fleet distinguishes missing telemetry from stale telemetry on an offline Node", async () => {
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return json({ user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf" } },
        { "set-cookie": "harness_server_session=operator-session; Path=/; HttpOnly" });
    }
    if (url.pathname === "/v1/admin/nodes") {
      return json({ nodes: [{
        id: "node_offline",
        name: "Disconnected",
        online: false,
        inventory: { cpu: { model: "Atom D410" }, memory: { total_bytes: 1024 }, gpus: [], storage: [] },
        telemetry: null,
        telemetry_stale: false,
      }] });
    }
    if (url.pathname === "/v1/admin/workers") return json({ workers: [] });
    return json({});
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  const page = await loadOperatorPage(api, "fleet");
  assert.ok(page.rows.some(row => row.includes("unavailable · no sample stored")));
  assert.ok(page.rows.some(row => row.includes("Telemetry is unavailable")));
  assert.ok(!page.rows.some(row => row.includes("Telemetry is stale")));
});

test("Teams view renders the Server-reported communication policy", async () => {
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return json({ user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf" } },
        { "set-cookie": "harness_server_session=operator-session; Path=/; HttpOnly" });
    }
    if (url.pathname === "/v1/admin/teams") {
      return json({ teams: [{
        id: "team_1",
        name: "Review Team",
        purpose: "Review project changes",
        coordinator_agent_id: "agt_1",
        agent_ids: ["agt_1"],
        workspace_ids: ["wsp_1"],
        communication_policy: { allow_peer_messages: true, require_review_for_handoff: true },
      }] });
    }
    if (url.pathname === "/v1/admin/agents") {
      return json({ agents: [{ id: "agt_1", name: "Reviewer" }] });
    }
    if (url.pathname === "/v1/admin/work-assignments") return json({ assignments: [] });
    return json({});
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  const page = await loadOperatorPage(api, "teams");
  const output = page.rows.join("\\n");
  assert.match(output, /Review Team/);
  assert.match(output, /allow_peer_messages=true/);
  assert.match(output, /require_review_for_handoff=true/);
});

test("Approvals view resolves the related Worker, Node and Computer from real Assignment records", async () => {
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return json({ user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf" } },
        { "set-cookie": "harness_server_session=operator-session; Path=/; HttpOnly" });
    }
    if (url.pathname === "/v1/admin/approvals") {
      return json({ approvals: [{
        id: "apr_1",
        operation: "workspace.write",
        status: "pending",
        agent_name: "Reviewer",
        worker_id: "wrk_1",
        assignment_id: "asgn_1",
        requested_at: "2026-12-15T10:00:00Z",
        risk_reason: "Write access requested",
        details: { path: "/repo" },
      }] });
    }
    if (url.pathname === "/v1/admin/work-assignments") {
      return json({ assignments: [{
        id: "asgn_1", assigned_worker_id: "wrk_1", computer_id: "cmp_1",
      }] });
    }
    if (url.pathname === "/v1/admin/computers") {
      return json({ computers: [{
        id: "cmp_1", name: "Reviewer Computer", node_id: "node_1",
      }] });
    }
    return json({});
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  const page = await loadOperatorPage(api, "approvals");
  const output = page.rows.join("\\n");
  assert.match(output, /Worker wrk_1/);
  assert.match(output, /Node node_1/);
  assert.match(output, /Computer Reviewer Computer/);
});


test("PR5 Agent, Team, Workspace, Assignment, Message and Activity views consume Server records", async () => {
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/auth/login") {
      return json({ user: { id: "usr_1", username: "admin", role: "administrator", csrf_token: "csrf" } },
        { "set-cookie": "harness_server_session=operator-session; Path=/; HttpOnly" });
    }
    if (url.pathname === "/v1/admin/agents") {
      return json({ agents: [{ id: "agt_1", name: "James", role: "Security Engineer", state: "active", kind: "permanent", home_node_id: "node_debnet" }] });
    }
    if (url.pathname === "/v1/admin/teams") {
      return json({ teams: [{ id: "tem_1", name: "Security Team", purpose: "Review code", coordinator_agent_id: "agt_1", agent_ids: ["agt_1"], workspace_ids: ["wsp_1"] }] });
    }
    if (url.pathname === "/v1/admin/workspaces") {
      return json({ workspaces: [{ id: "wsp_1", name: "llm-pico", description: "Security review", resources: [
        { id: "res_1", kind: "git_repository", name: "llm-pico", source: "https://github.com/2kfi/llm-pico.git", revision: "main", access_mode: "read_write", materialization: "git_clone" },
      ] }] });
    }
    if (url.pathname === "/v1/admin/work-assignments") {
      return json({ assignments: [{
        id: "asgn_1", title: "Audit llm-pico", agent_id: "agt_1", workspace_id: "wsp_1",
        assigned_worker_id: "wrk_debnet", state: "running", policy_tier: "restricted",
        attempt: 1, max_attempts: 2, placement_reason: "Best local resource match",
      }] });
    }
    if (url.pathname === "/v1/admin/computers") {
      return json({ computers: [{ id: "cmp_1", name: "James Task Computer", state: "running", kind: "ephemeral_task", agent_id: "agt_1" }] });
    }
    if (url.pathname === "/v1/admin/messages") {
      return json({ messages: [{ id: "msg_1", from_agent_name: "James", to_agent_name: "Reviewer", kind: "help_request", body: "Please review the auth changes.", created_at: "2026-12-19T10:00:00Z" }] });
    }
    if (url.pathname === "/v1/admin/audit") {
      return json({ events: [{ action: "assignment.created", actor_id: "operator", target: "asgn_1", created_at: "2026-12-19T10:00:00Z" }] });
    }
    if (url.pathname === "/v1/admin/activity") {
      return json({ events: [{ type: "assignment.claimed", actor_id: "wrk_debnet", assignment_id: "asgn_1", created_at: "2026-12-19T10:01:00Z", payload: { placement_reason: "Best local resource match" } }] });
    }
    return json({ error: { code: "not_found", message: "unexpected route " + url.pathname } });
  };
  const api = new ServerApiClient({ baseUrl: "https://harness.example", fetchImpl });
  await api.login("admin", "password");
  const agents = await loadOperatorPage(api, "agents");
  assert.match(agents.rows.join("\n"), /James/);
  assert.match(agents.rows.join("\n"), /Audit llm-pico/);
  const teams = await loadOperatorPage(api, "teams");
  assert.match(teams.rows.join("\n"), /Security Team/);
  assert.match(teams.rows.join("\n"), /James/);
  const projects = await loadOperatorPage(api, "projects");
  assert.match(projects.rows.join("\n"), /llm-pico/);
  assert.match(projects.rows.join("\n"), /git_repository/);
  const messages = await loadOperatorPage(api, "messages");
  assert.match(messages.rows.join("\n"), /Please review the auth changes/);
  const activity = await loadOperatorPage(api, "activity");
  assert.match(activity.rows.join("\n"), /assignment.created/);
  assert.match(activity.rows.join("\n"), /assignment.claimed/);
  assert.match(activity.rows.join("\n"), /C to cancel/);
  assert.match(activity.rows.join("\n"), /Shift\+R to resume/);
});
