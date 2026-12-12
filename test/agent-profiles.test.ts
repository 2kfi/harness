import test from "node:test";
import assert from "node:assert/strict";
import { canDelegate, getAgentProfile, intersectAgentTools, listAgentProfiles, toolGroupForName, isToolAllowed } from "../src/agent/agents.js";

test("built-in agent profiles are uniquely named and include safe read-only specialists", () => {
  const profiles = listAgentProfiles();
  assert.equal(new Set(profiles.map(profile => profile.name)).size, profiles.length);
  for (const name of ["explore", "review", "research"]) {
    const profile = getAgentProfile(name);
    assert.ok(profile);
    assert.equal(profile.readOnly, true);
    assert.equal(profile.mode, "subagent");
    assert.equal(profile.maxDepth, 0);
    assert.equal(profile.allowedToolGroups.includes("workspace_write"), false);
    assert.equal(profile.allowedToolGroups.includes("shell"), false);
  }
});

test("child tool grants cannot exceed parent grants", () => {
  assert.deepEqual(
    intersectAgentTools(["workspace_read", "knowledge"], ["workspace_read", "workspace_write", "knowledge"]),
    ["workspace_read", "knowledge"],
  );
});

test("delegation depth is bounded by the profile", () => {
  const build = getAgentProfile("build")!;
  const explore = getAgentProfile("explore")!;
  assert.equal(canDelegate(build, 0), true);
  assert.equal(canDelegate(build, 1), false);
  assert.equal(canDelegate(build, 2), false);
  assert.equal(canDelegate(explore, 0), false);
  assert.equal(canDelegate(build, -1), false);
});

test("read-only specialist profiles cannot receive mutating or MCP tool groups", () => {
  const explore = getAgentProfile("explore")!;
  const plan = getAgentProfile("plan")!;
  for (const name of ["workspace_write", "run_command", "knowledge_propose", "memory_remember", "mcp_write_file"]) {
    assert.equal(explore.allowedToolGroups.includes(toolGroupForName(name)), false, name);
    assert.equal(plan.allowedToolGroups.includes(toolGroupForName(name)), false, name);
  }
  for (const name of ["workspace_read", "knowledge_search", "memory_recall"]) {
    assert.equal(explore.allowedToolGroups.includes(toolGroupForName(name)), true, name);
  }
});

test("primary profiles may delegate only to the configured depth", () => {
  assert.equal(canDelegate(getAgentProfile("build")!, 0), true);
  assert.equal(canDelegate(getAgentProfile("build")!, 1), false);
  assert.equal(canDelegate(getAgentProfile("plan")!, 0), true);
  assert.equal(canDelegate(getAgentProfile("explore")!, 0), false);
});

test("runtime permission checks deny writes and MCP by default for read-only agents", () => {
  const explore = getAgentProfile("explore")!;
  assert.equal(isToolAllowed("workspace_read", explore.allowedToolGroups), true);
  assert.equal(isToolAllowed("knowledge_search", explore.allowedToolGroups), true);
  assert.equal(isToolAllowed("memory_recall", explore.allowedToolGroups), true);
  assert.equal(isToolAllowed("workspace_write", explore.allowedToolGroups), false);
  assert.equal(isToolAllowed("run_command", explore.allowedToolGroups), false);
  assert.equal(isToolAllowed("knowledge_propose", explore.allowedToolGroups), false);
  assert.equal(isToolAllowed("memory_remember", explore.allowedToolGroups), false);
  assert.equal(isToolAllowed("filesystem_write_file", explore.allowedToolGroups), false);
  assert.equal(isToolAllowed("workspace_write", getAgentProfile("build")!.allowedToolGroups), true);
});
