import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  WorkerControlPlaneSynchronizer,
  getWorkerControlPlaneIdentityPath,
  type WorkerActualState,
  type WorkerControlPlaneTransport,
  type WorkerDesiredState,
  type WorkerInventory,
} from "../src/worker/control-plane.js";

test("Worker control-plane synchronizer preserves the Server desired-state v1 contract", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-control-plane-workspace-"));
  const configHome = await fs.mkdtemp(path.join(os.tmpdir(), "harness-control-plane-config-"));
  const identityPath = getWorkerControlPlaneIdentityPath(configHome);
  const inventory: WorkerInventory = {
    worker_version: "0.2.0",
    capabilities: ["sessions", "runs"],
    mcp_servers: [],
    skills: [],
  };
  const actual: WorkerActualState = {
    observed_at: "2026-12-11T16:00:00.000Z",
    applied_revision: null,
    inventory,
  };
  const desired: WorkerDesiredState = {
    revision: "3",
    version: 3,
    policy_revision: "2",
    unchanged: false,
    mcp_assignments: [{
      id: "mcp-test",
      name: "Test MCP",
      version: 1,
      definition: { transport: "http", url: "https://mcp.example.invalid" },
      sha256: "abc123",
      source_url: "",
    }],
    skill_assignments: [{
      id: "skill-test",
      name: "Test skill",
      version: 2,
      definition: {},
      sha256: "def456",
      source_url: "",
      content: "# Test skill",
    }],
    shared_knowledge_assignments: [{
      namespace: "wiki",
      project_id: "project-a",
      can_read: true,
      can_propose: false,
    }],
    configuration: { tool_mode: "auto", allow_shell: false },
    resources: {
      mcp: [{
        id: "mcp-test",
        name: "Test MCP",
        version: 1,
        definition: { transport: "http", url: "https://mcp.example.invalid" },
        sha256: "abc123",
        source_url: "",
      }],
      skill: [{
        id: "skill-test",
        name: "Test skill",
        version: 2,
        definition: {},
        sha256: "def456",
        source_url: "",
        content: "# Test skill",
      }],
    },
    knowledge_access: [{
      namespace: "wiki",
      project_id: "project-a",
      can_read: true,
      can_propose: false,
    }],
    offline_behavior: "continue_with_last_valid_local_state",
  };

  const calls: string[] = [];
  const transport: WorkerControlPlaneTransport = {
    async enroll(request) {
      calls.push("enroll");
      assert.equal(request.display_name, "worker-node-1");
      assert.equal(request.enrollment_token, "one-time-enrollment-token");
      assert.deepEqual(request.inventory, inventory);
      return {
        worker_id: "wrk_test",
        credential: "server-worker-credential",
        credential_expires_at: null,
      };
    },
    async heartbeat(identity, report) {
      calls.push("heartbeat");
      assert.equal(identity.worker_id, "wrk_test");
      assert.deepEqual(report, actual);
    },
    async getDesiredState(identity, currentRevision) {
      calls.push("getDesiredState");
      assert.equal(identity.worker_id, "wrk_test");
      assert.equal(currentRevision, null);
      return desired;
    },
    async reportActualState(identity, report) {
      calls.push("reportActualState");
      assert.equal(identity.worker_id, "wrk_test");
      assert.deepEqual(report, actual);
    },
  };

  try {
    assert.throws(
      () => new WorkerControlPlaneSynchronizer(transport, path.join(stateDir, "control-plane-identity.json"), stateDir),
      /outside the agent workspace/,
    );
    const synchronizer = new WorkerControlPlaneSynchronizer(transport, identityPath, stateDir);
    const identity = await synchronizer.enroll("one-time-enrollment-token", "worker-node-1", inventory);
    assert.equal(identity.credential_expires_at, null);

    assert.ok(path.relative(stateDir, identityPath).startsWith(".."), "identity must be outside the agent workspace");
    const persisted = JSON.parse(await fs.readFile(identityPath, "utf8")) as Record<string, unknown>;
    assert.equal(persisted["worker_id"], "wrk_test");
    assert.equal(persisted["credential"], "server-worker-credential");
    if (process.platform !== "win32") {
      const stat = await fs.stat(identityPath);
      assert.equal(stat.mode & 0o777, 0o600);
      const directory = await fs.stat(path.dirname(identityPath));
      assert.equal(directory.mode & 0o777, 0o700);
    }

    const returned = await synchronizer.synchronize(actual, null);
    assert.deepEqual(returned, desired);
    assert.deepEqual(returned.configuration, { tool_mode: "auto", allow_shell: false });
    assert.equal(returned.unchanged, false);
    assert.deepEqual(calls, ["enroll", "getDesiredState", "reportActualState"]);

    await synchronizer.heartbeat(actual);
    assert.equal(calls.at(-1), "heartbeat");

    const unchanged: WorkerDesiredState = { revision: "3", unchanged: true };
    assert.equal(unchanged.unchanged, true);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.rm(configHome, { recursive: true, force: true });
  }
});
