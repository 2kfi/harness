/** Built-in agent profiles and permission composition for the Worker runtime. */
export type AgentMode = "primary" | "subagent";
export type AgentToolGroup =
  | "workspace_read" | "workspace_write" | "shell"
  | "knowledge_read" | "knowledge_write"
  | "memory_read" | "memory_write" | "mcp";

export interface AgentProfile {
  name: string;
  description: string;
  mode: AgentMode;
  readOnly: boolean;
  allowedToolGroups: readonly AgentToolGroup[];
  maxDepth: number;
}

const READ_ONLY: readonly AgentToolGroup[] = ["workspace_read", "knowledge_read", "memory_read"];
const FULL_ACCESS: readonly AgentToolGroup[] = [
  "workspace_read", "workspace_write", "shell",
  "knowledge_read", "knowledge_write", "memory_read", "memory_write", "mcp",
];

const PROFILES: readonly AgentProfile[] = [
  { name: "build", description: "Implement features, modify files, and run focused tests. Delegate bounded research and review tasks.", mode: "primary", readOnly: false, allowedToolGroups: FULL_ACCESS, maxDepth: 1 },
  { name: "plan", description: "Analyze requirements and produce plans without changing the workspace.", mode: "primary", readOnly: true, allowedToolGroups: READ_ONLY, maxDepth: 1 },
  { name: "explore", description: "Read-only codebase exploration and architecture discovery.", mode: "subagent", readOnly: true, allowedToolGroups: READ_ONLY, maxDepth: 0 },
  { name: "review", description: "Read-only review for correctness, regressions, security, and missing tests.", mode: "subagent", readOnly: true, allowedToolGroups: READ_ONLY, maxDepth: 0 },
  { name: "research", description: "Read-only technical research using local knowledge and memory.", mode: "subagent", readOnly: true, allowedToolGroups: READ_ONLY, maxDepth: 0 },
  { name: "general", description: "General-purpose agent with the configured Worker toolset.", mode: "primary", readOnly: false, allowedToolGroups: FULL_ACCESS, maxDepth: 1 },
] as const;

export function listAgentProfiles(): AgentProfile[] {
  return PROFILES.map(profile => ({ ...profile, allowedToolGroups: [...profile.allowedToolGroups] }));
}

export function getAgentProfile(name: string): AgentProfile | undefined {
  const profile = PROFILES.find(item => item.name === name);
  return profile ? { ...profile, allowedToolGroups: [...profile.allowedToolGroups] } : undefined;
}

/** Child authority can never exceed the grants delegated by its parent. */
export function intersectAgentTools(
  parent: readonly AgentToolGroup[],
  child: readonly AgentToolGroup[],
): AgentToolGroup[] {
  const granted = new Set(parent);
  return child.filter(group => granted.has(group));
}

export function canDelegate(profile: AgentProfile, depth: number): boolean {
  return Number.isInteger(depth) && depth >= 0 && depth < profile.maxDepth;
}

export function toolGroupForName(name: string): AgentToolGroup {
  if (name === "workspace_read" || name === "workspace_list" || name === "workspace_search") return "workspace_read";
  if (name === "workspace_write" || name === "workspace_edit") return "workspace_write";
  if (name === "run_command") return "shell";
  if (name === "knowledge_search") return "knowledge_read";
  if (name === "knowledge_propose") return "knowledge_write";
  if (name === "memory_recall") return "memory_read";
  if (name === "memory_remember") return "memory_write";
  return "mcp";
}

export function isToolAllowed(name: string, groups: readonly AgentToolGroup[]): boolean {
  const group = toolGroupForName(name);
  return group !== undefined && groups.includes(group);
}
