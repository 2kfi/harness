import type { JsonObject } from "./types.js";
import { ServerApiClient } from "./server-api.js";

export interface OSInventoryDTO extends JsonObject {
  name?: string;
  distribution?: string;
  version?: string;
  kernel?: string;
  architecture?: string;
}
export interface CPUInventoryDTO extends JsonObject {
  model?: string;
  architecture?: string;
  physical_cores?: number;
  logical_cores?: number;
  features?: string[];
}
export interface MemoryInventoryDTO extends JsonObject {
  total_bytes?: number;
  swap_total_bytes?: number;
}
export interface GPUInventoryDTO extends JsonObject {
  index?: number;
  model?: string;
  count?: number;
  vram_bytes?: number;
  driver_version?: string;
  runtime?: string;
}
export interface StorageInventoryDTO extends JsonObject {
  device?: string;
  filesystem?: string;
  total_bytes?: number;
  available_bytes?: number;
}
export interface NodeInventoryDTO extends JsonObject {
  os?: OSInventoryDTO;
  cpu?: CPUInventoryDTO;
  memory?: MemoryInventoryDTO;
  gpus?: GPUInventoryDTO[];
  storage?: StorageInventoryDTO[];
  container_runtime?: JsonObject;
  runtimes?: JsonObject[];
  capabilities?: JsonObject[];
}
export interface NodeTelemetryDTO extends JsonObject {
  sampled_at?: string;
  cpu_utilization?: number;
  memory_available_bytes?: number;
  swap_used_bytes?: number;
  storage_available_bytes?: number;
  gpus?: JsonObject[];
  active_computers?: number;
  active_runs?: number;
  reserved?: JsonObject;
  worker_health?: string;
}
export interface NodeDTO extends JsonObject {
  id: string;
  worker_id?: string;
  name?: string;
  online?: boolean;
  status?: string;
  sync_status?: string;
  sync_error?: string;
  last_seen_at?: string;
  inventory?: NodeInventoryDTO;
  telemetry?: NodeTelemetryDTO;
  inventory_collected_at?: string;
  telemetry_sampled_at?: string;
  telemetry_received_at?: string;
  telemetry_stale?: boolean;
}
export interface WorkerDTO extends JsonObject {
  id: string;
  name?: string;
  status?: string;
  applied_version?: number;
  sync_status?: string;
  sync_error?: string;
}
export interface AgentDTO extends JsonObject {
  id: string;
  name?: string;
  role?: string;
  description?: string;
  kind?: string;
  state?: string;
  policy_tier?: string;
  home_node_id?: string;
  home_worker_id?: string;
  computer_id?: string;
}
export interface AssignmentDTO extends JsonObject {
  id: string;
  title?: string;
  agent_id?: string;
  team_id?: string;
  workspace_id?: string;
  assigned_worker_id?: string;
  computer_id?: string;
  state?: string;
  policy_tier?: string;
  placement_reason?: string;
  attempt?: number;
  max_attempts?: number;
  deadline_at?: string;
  created_at?: string;
  updated_at?: string;
  last_error?: JsonObject;
  result?: JsonObject | null;
}
export interface TeamDTO extends JsonObject {
  id: string;
  name?: string;
  purpose?: string;
  coordinator_agent_id?: string;
  communication_policy?: JsonObject;
  agent_ids?: string[];
  workspace_ids?: string[];
}
export interface WorkspaceDTO extends JsonObject {
  id: string;
  name?: string;
  description?: string;
  resources?: WorkspaceResourceDTO[];
}
export interface WorkspaceResourceDTO extends JsonObject {
  id?: string;
  kind?: string;
  name?: string;
  source?: string;
  revision?: string;
  access_mode?: string;
  materialization?: string;
  provenance?: JsonObject;
  available_node_ids?: string[];
}
export interface ProviderConnectionDTO extends JsonObject {
  id: string;
  name?: string;
  provider_family?: string;
  dialect?: string;
  base_url?: string;
  credential_configured?: boolean;
  health_status?: string;
}
export interface ModelProfileDTO extends JsonObject {
  id: string;
  name?: string;
  provider_connection_name?: string;
  provider_model_id?: string;
  dialect?: string;
  revision?: string;
  context_window_tokens?: number;
  output_limit_tokens?: number;
  tool_calling?: string;
  structured_output?: boolean;
  streaming?: boolean;
}
export interface ComputerDTO extends JsonObject {
  id: string;
  name?: string;
  kind?: string;
  state?: string;
  runtime?: string;
  image?: string;
  worker_id?: string;
  node_id?: string;
  agent_id?: string;
  assignment_id?: string;
  limits?: JsonObject;
  network_policy?: JsonObject;
}
export interface MessageDTO extends JsonObject {
  id: string;
  from_agent_id?: string;
  from_agent_name?: string;
  to_agent_id?: string;
  to_agent_name?: string;
  kind?: string;
  body?: string;
  read_at?: string;
  delivered_at?: string;
  created_at?: string;
}
export interface ApprovalDTO extends JsonObject {
  id: string;
  operation?: string;
  status?: string;
  agent_name?: string;
  requested_by_agent_id?: string;
  worker_id?: string;
  assignment_id?: string;
  risk_reason?: string;
  details?: JsonObject;
  requested_at?: string;
  decided_by?: string;
  decided_at?: string;
  decision_reason?: string;
}
export interface ActivityDTO extends JsonObject {
  type?: string;
  action?: string;
  actor_id?: string;
  actor_type?: string;
  target?: string;
  assignment_id?: string;
  payload?: JsonObject;
  details?: JsonObject;
  created_at?: string;
}

export const OPERATOR_VIEWS = [
  { id: "chat", label: "Chat", key: "1" },
  { id: "fleet", label: "Fleet", key: "2" },
  { id: "agents", label: "Agents", key: "3" },
  { id: "teams", label: "Teams", key: "4" },
  { id: "projects", label: "Projects", key: "5" },
  { id: "models", label: "Models", key: "6" },
  { id: "computers", label: "Computers", key: "7" },
  { id: "activity", label: "Activity", key: "8" },
  { id: "messages", label: "Messages", key: "9" },
  { id: "approvals", label: "Approvals", key: "0" },
  { id: "settings", label: "Settings", key: "-" },
] as const;

export type OperatorView = typeof OPERATOR_VIEWS[number]["id"];

export interface OperatorPage {
  view: OperatorView;
  title: string;
  rows: string[];
  notice?: string;
  refreshedAt?: string;
  status: "ready" | "loading" | "offline" | "error" | "empty";
}

export function operatorViewForKey(key: string): OperatorView | undefined {
  return OPERATOR_VIEWS.find(item => item.key === key)?.id;
}

export function moveOperatorView(view: OperatorView, delta: number): OperatorView {
  const current = OPERATOR_VIEWS.findIndex(item => item.id === view);
  const next = (Math.max(0, current) + delta + OPERATOR_VIEWS.length) % OPERATOR_VIEWS.length;
  return OPERATOR_VIEWS[next]!.id;
}

export async function loadOperatorPage(api: ServerApiClient, view: OperatorView): Promise<OperatorPage> {
  const base: OperatorPage = { view, title: labelFor(view), rows: [], status: "ready", refreshedAt: new Date().toISOString() };
  try {
    switch (view) {
      case "chat":
        base.rows = ["The active Agent conversation is kept in the Chat view.", "Switching views does not clear the current transcript or draft."];
        break;
      case "fleet":
        await loadFleet(api, base);
        break;
      case "agents":
        await loadAgents(api, base);
        break;
      case "teams":
        await loadTeams(api, base);
        break;
      case "projects":
        await loadProjects(api, base);
        break;
      case "models":
        await loadModels(api, base);
        break;
      case "computers":
        await loadComputers(api, base);
        break;
      case "activity":
        await loadActivity(api, base);
        break;
      case "messages":
        await loadMessages(api, base);
        break;
      case "approvals":
        await loadApprovals(api, base);
        break;
      case "settings":
        loadSettings(api, base);
        break;
    }
    if (base.rows.length === 0) base.status = "empty";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
    const statusCode = error instanceof Error && "status" in error
      ? Number((error as { status?: unknown }).status) : 0;
    if (statusCode === 401 || code === "unauthenticated" || /sign in|unauthenticated/i.test(message)) {
      base.status = "offline";
      base.notice = "Sign in to the configured Harness Server to load this operator view.";
      base.rows = [safe(message)];
    } else if (statusCode === 404) {
      base.status = "error";
      base.notice = "The Server did not expose the requested resource. Check that the Server and Client are running compatible Harness 2.0 versions.";
      base.rows = [safe(message)];
    } else if (/not connected|network|fetch failed|timed out|ECONN|ENOTFOUND/i.test(message)) {
      base.status = "offline";
      base.notice = "Harness Server is unreachable. The local Worker chat remains independent.";
      base.rows = [safe(message)];
    } else {
      base.status = "error";
      base.notice = safe(message);
    }
  }
  return base;
}


export function formatNodeDetail(node: NodeDTO): string[] {
  const inventory = node.inventory ?? {};
  const telemetry = node.telemetry ?? {};
  const telemetryStatus = !node.telemetry ? "unavailable"
    : node.telemetry_stale === true || node.online === false ? "stale" : "current";
  const freshness = telemetryStatus === "stale" ? "STALE "
    : telemetryStatus === "unavailable" ? "unavailable · " : "";
  const os = inventory.os ?? {};
  const cpu = inventory.cpu ?? {};
  const memory = inventory.memory ?? {};
  const runtime = inventory.container_runtime ?? {};
  const output = [
    "NODE " + (node.name ?? "Unnamed Node"),
    "ID " + node.id,
    "Worker " + (node.worker_id ?? "not linked"),
    "Status " + (node.status ?? (node.online === true ? "online" : "offline")) +
      " · Sync " + (node.sync_status ?? "not reported"),
    "Last seen " + (node.last_seen_at ?? "not reported"),
    "OS " + [os.distribution ?? os.name, os.version, os.kernel, os.architecture].filter(Boolean).join(" · "),
    "CPU " + (cpu.model ?? "not reported") + " · " +
      (displayNumber(cpu.logical_cores) ?? "logical cores not reported") + " logical / " +
      (displayNumber(cpu.physical_cores) ?? "physical cores not reported"),
    "CPU utilization " + (typeof telemetry.cpu_utilization === "number"
      ? telemetry.cpu_utilization.toFixed(1) + "%" : "not reported") +
      (telemetryStatus === "stale" ? " · STALE" : telemetryStatus === "unavailable" ? " · unavailable" : ""),
    "RAM " + formatBytes(memory.total_bytes) + " total · " +
      formatBytes(telemetry.memory_available_bytes) + " available" + freshnessSuffix(telemetryStatus),
    "Swap " + formatBytes(memory.swap_total_bytes) + " total · " +
      formatBytes(telemetry.swap_used_bytes) + " used" + freshnessSuffix(telemetryStatus),
    "Container runtime " + (runtime["kind"] ?? "not reported") + " " +
      (runtime["version"] ?? "") + " · rootless " + yesNo(runtime["rootless_enabled"]),
    "Telemetry " + (telemetryStatus === "stale" ? "STALE · " + (node.telemetry_sampled_at ?? "sample time not reported")
      : telemetryStatus === "unavailable" ? "unavailable · no sample stored"
      : node.telemetry_sampled_at ?? "sample time not reported") +
      " · received " + (node.telemetry_received_at ?? "not reported"),
    "Inventory collected " + (node.inventory_collected_at ?? "not reported"),
    "Active computers " + freshness + numberOrUnknown(telemetry.active_computers) +
      " · active runs " + freshness + numberOrUnknown(telemetry.active_runs),
    "Reservations " + freshness + summarizeObject(telemetry.reserved ?? {}),
  ];
  const gpus = inventory.gpus ?? [];
  if (!gpus.length) output.push("GPU not reported (inventory unavailable)");
  for (const gpu of gpus) {
    output.push("GPU inventory · " + (gpu.model ?? "unknown model") + " ×" +
      (displayNumber(gpu.count) ?? "unknown count") + " · " + formatBytes(gpu.vram_bytes) + " VRAM");
  }
  for (const usage of telemetry.gpus ?? []) {
    output.push("GPU telemetry #" + numberOrUnknown(usage["index"]) + " · " + freshness +
      formatGpuUtil(usage["utilization"]) + " · " +
      formatBytes(usage["available_vram_bytes"]) + " free VRAM");
  }
  const storage = inventory.storage ?? [];
  if (!storage.length) output.push("Storage inventory not reported · " +
    freshness + formatBytes(telemetry.storage_available_bytes) + " telemetry available");
  for (const drive of storage) {
    output.push("Storage " + (drive.device ?? "device") + " · " +
      formatBytes(drive.available_bytes) + " available / " + formatBytes(drive.total_bytes) + " total");
  }
  for (const capability of inventory.capabilities ?? []) {
    const name = str(capability, "name") ?? "capability";
    output.push("Capability " + name + " · detected " + yesNo(capability["detected"]) +
      " · " + capabilityState(capability));
  }
  if (telemetryStatus === "stale") output.push("Warning: telemetry values are historical and are not current measurements.");
  if (telemetryStatus === "unavailable") output.push("Warning: telemetry is unavailable; no sample has been received.");
  if (node.sync_error) output.push("Sync error " + safe(node.sync_error));
  return output;
}

export function formatOperatorPage(page: OperatorPage, width: number, height: number): string[] {
  const lineWidth = Math.max(16, width - 4);
  const output = [
    ...wrap(page.title.toUpperCase(), lineWidth),
    "─".repeat(lineWidth),
  ];
  if (page.status === "loading") output.push("Loading Server data…");
  else if (page.status === "offline") output.push("SERVER API NOT AVAILABLE");
  else if (page.status === "error") output.push("REQUEST FAILED");
  else if (page.status === "empty") output.push("No records returned.");
  if (page.notice) {
    output.push(...wrap(page.notice, lineWidth));
    output.push("");
  }
  for (const row of page.rows) output.push(...wrap(row, lineWidth));
  if (page.refreshedAt) {
    output.push("");
    output.push("Refreshed " + page.refreshedAt);
  }
  void height;
  return output;
}

export function labelFor(view: OperatorView): string {
  return OPERATOR_VIEWS.find(item => item.id === view)?.label ?? "Harness";
}

async function loadFleet(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [nodes, workers] = await Promise.all([
    api.list<NodeDTO>("/v1/admin/nodes?limit=100", "nodes"),
    api.list<WorkerDTO>("/v1/admin/workers?limit=100", "workers"),
  ]);
  const workerById = new Map(workers.map(item => [str(item, "id"), item] as const));
  if (!nodes.length) page.rows.push("No enrolled Nodes are visible to this Server account.");
  else page.rows.push("Press Enter on Fleet to select a Node and inspect its latest detail record.");
  for (const node of nodes) {
    const id = str(node, "id") ?? "unknown ID";
    const workerId = str(node, "worker_id");
    const worker = workerId ? workerById.get(workerId) : undefined;
    const inventory = obj(node, "inventory");
    const telemetry = obj(node, "telemetry");
    const os = obj(inventory, "os");
    const cpu = obj(inventory, "cpu");
    const memory = obj(inventory, "memory");
    const runtime = obj(inventory, "container_runtime");
    const online = node["online"] === true;
    const telemetryStatus = !isRecord(node["telemetry"]) ? "unavailable"
      : node["telemetry_stale"] === true || !online ? "stale" : "current";
    const telemetryFreshness = telemetryMarkFor(telemetryStatus);
    page.rows.push((str(node, "name") ?? "Unnamed Node") + "  " + (online ? "● online" : "○ offline") + "  [" + id + "]");
    page.rows.push("  Worker " + (workerId ?? "not linked") + " · sync " + (str(node, "sync_status") ?? str(worker, "sync_status") ?? "not reported") +
      " · applied revision " + (displayNumber(worker?.["applied_version"]) ?? "not reported"));
    const osText = [str(os, "distribution") ?? str(os, "name"), str(os, "version"), str(os, "kernel"), str(os, "architecture")].filter(Boolean).join(" · ");
    page.rows.push("  OS " + (osText || "not reported"));
    page.rows.push("  CPU " + (str(cpu, "model") ?? "not reported") +
      " · " + (displayNumber(cpu["logical_cores"]) ?? "cores not reported") +
      " logical / " + (displayNumber(cpu["physical_cores"]) ?? "physical cores not reported") +
      " · " + telemetryFreshness + formatPercent(telemetry["cpu_utilization"]));
    page.rows.push("  RAM " + formatBytes(memory["total_bytes"]) + " total · " +
      telemetryFreshness + formatBytes(telemetry["memory_available_bytes"]) + " available · swap " +
      formatBytes(memory["swap_total_bytes"]) + " total / " + telemetryFreshness + formatBytes(telemetry["swap_used_bytes"]) + " used");
    const gpus = arr(inventory, "gpus");
    const gpuUsage = arr(telemetry, "gpus");
    if (gpus.length) {
      for (const gpu of gpus) page.rows.push("  GPU " + (str(gpu, "model") ?? "unknown model") +
        " ×" + (displayNumber(gpu["count"]) ?? "unknown") + " · " + formatBytes(gpu["vram_bytes"]) + " VRAM");
    } else if (!gpuUsage.length) page.rows.push("  GPU not reported");
    for (const usage of gpuUsage) page.rows.push("  GPU #" + numberOrUnknown(usage["index"]) +
      " telemetry · " + telemetryMarkFor(telemetryStatus) + formatGpuUtil(usage["utilization"]) +
      " · " + formatBytes(usage["available_vram_bytes"]) + " free VRAM");
    const storage = arr(inventory, "storage");
    if (storage.length) {
      for (const drive of storage) page.rows.push("  Storage " + (str(drive, "device") ?? "device") + " · " +
        formatBytes(drive["available_bytes"]) + " available / " + formatBytes(drive["total_bytes"]) + " total");
    } else {
      page.rows.push("  Storage " + (telemetryStatus === "stale" ? "STALE " : telemetryStatus === "unavailable" ? "unavailable · " : "") +
        formatBytes(telemetry["storage_available_bytes"]) + " available · inventory not reported");
    }
    page.rows.push("  Inventory collected " + (str(node, "inventory_collected_at") ?? "not reported"));
    page.rows.push("  Runtime " + (str(runtime, "kind") ?? "not reported") +
      (str(runtime, "version") ? " " + str(runtime, "version") : "") +
      " · capabilities " + capabilityNames(inventory["capabilities"]));
    const telemetryMark = telemetryStatus === "stale" ? "STALE " : telemetryStatus === "unavailable" ? "unavailable · " : "";
    page.rows.push("  Active computers " + telemetryMark + numberOrUnknown(telemetry["active_computers"]) +
      " · active runs " + telemetryMark + numberOrUnknown(telemetry["active_runs"]) +
      " · reservations " + telemetryMark + summarizeObject(isRecord(telemetry["reserved"]) ? telemetry["reserved"] : {}));
    page.rows.push("  Last seen " + (str(node, "last_seen_at") ?? "not reported") +
      " · telemetry " + (telemetryStatus === "stale" ? "STALE · " + (str(node, "telemetry_sampled_at") ?? "sample time not reported")
        : telemetryStatus === "unavailable" ? "unavailable · no sample stored"
        : str(node, "telemetry_sampled_at") ?? "sample time not reported"));
    if (telemetryStatus === "stale") page.rows.push("  ⚠ Telemetry is stale; shown values are historical, not current.");
    if (telemetryStatus === "unavailable") page.rows.push("  ⚠ Telemetry is unavailable; no sample has been received.");
    const syncError = str(node, "sync_error") ?? str(worker, "sync_error");
    if (syncError) page.rows.push("  Sync error " + safe(syncError));
    page.rows.push("");
  }
}

async function loadAgents(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [agents, assignments, computers] = await Promise.all([
    api.list<AgentDTO>("/v1/admin/agents", "agents"),
    api.list<AssignmentDTO>("/v1/admin/work-assignments?limit=100", "assignments"),
    api.list<ComputerDTO>("/v1/admin/computers?limit=100", "computers"),
  ]);
  const computerById = new Map(computers.map(item => [str(item, "id"), item] as const));
  for (const agent of agents) {
    const id = str(agent, "id") ?? "unknown ID";
    const task = assignments.find(item => str(item, "agent_id") === id && !isTerminal(str(item, "state")));
    const computerId = str(agent, "computer_id");
    const computer = computerId ? computerById.get(computerId) : undefined;
    page.rows.push((str(agent, "name") ?? "Unnamed Agent") + " · " + (str(agent, "role") ?? "role not set") +
      " · " + (str(agent, "kind") ?? "kind unknown") + " · " + (str(agent, "state") ?? "state unknown"));
    page.rows.push("  " + id + " · policy " + (str(agent, "policy_tier") ?? "not reported"));
    page.rows.push("  Home Node " + (str(agent, "home_node_id") ?? "not assigned") +
      " · Worker " + (str(agent, "home_worker_id") ?? "not assigned"));
    page.rows.push("  Computer " + (str(computer, "name") ?? computerId ?? "not assigned") +
      (computer ? " · " + (str(computer, "state") ?? "state unknown") : ""));
    page.rows.push("  Assignment " + (str(task, "title") ?? "none active") +
      (task ? " · " + (str(task, "state") ?? "unknown") : ""));
    page.rows.push("  Skills and memory references are not included in the current Agent list contract.");
    page.rows.push("");
  }
  if (!agents.length) page.rows.push("No Agent identities are registered.");
}

async function loadTeams(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [teams, agents, assignments] = await Promise.all([
    api.list<TeamDTO>("/v1/admin/teams", "teams"),
    api.list<AgentDTO>("/v1/admin/agents", "agents"),
    api.list<AssignmentDTO>("/v1/admin/work-assignments?limit=100", "assignments"),
  ]);
  const agentById = new Map(agents.map(item => [str(item, "id"), item] as const));
  for (const team of teams) {
    const members = strings(team["agent_ids"]);
    const names = members.map(id => str(agentById.get(id), "name") ?? id);
    const task = assignments.find(item => str(item, "team_id") === str(team, "id") && !isTerminal(str(item, "state")));
    const coordinatorId = str(team, "coordinator_agent_id");
    page.rows.push((str(team, "name") ?? "Unnamed Team") + " · " + (str(team, "purpose") ?? "purpose not set"));
    page.rows.push("  " + (str(team, "id") ?? "unknown ID") + " · coordinator " +
      (str(agentById.get(coordinatorId ?? ""), "name") ?? coordinatorId ?? "not assigned"));
    page.rows.push("  Members " + (names.join(", ") || "none"));
    page.rows.push("  Workspaces " + (strings(team["workspace_ids"]).join(", ") || "none"));
    page.rows.push("  Active work " + (str(task, "title") ?? "none"));
    page.rows.push("  Communication policy " + summarizeObject(obj(team, "communication_policy")));
    page.rows.push("");
  }
  if (!teams.length) page.rows.push("No Teams are registered.");
}

async function loadProjects(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [workspaces, agents, teams] = await Promise.all([
    api.list<WorkspaceDTO>("/v1/admin/workspaces", "workspaces"),
    api.list<AgentDTO>("/v1/admin/agents", "agents"),
    api.list<TeamDTO>("/v1/admin/teams", "teams"),
  ]);
  for (const workspace of workspaces) {
    page.rows.push((str(workspace, "name") ?? "Unnamed Workspace") + " · " + (str(workspace, "id") ?? "unknown ID"));
    if (str(workspace, "description")) page.rows.push("  " + safe(str(workspace, "description")!));
    for (const resource of arr(workspace, "resources")) {
      const kind = str(resource, "kind") ?? "resource";
      const local = kind === "local_folder" || (kind === "dataset" && (str(resource, "source") ?? "").startsWith("worker://"));
      page.rows.push("  " + (local ? "LOCAL ONLY" : "portable") + " · " + kind + " · " +
        (str(resource, "name") ?? str(resource, "id") ?? "unnamed") + " · " +
        (str(resource, "access_mode") ?? "access not reported") + " · rev " +
        (str(resource, "revision") ?? "not versioned"));
      page.rows.push("    source " + (redactUrl(str(resource, "source")) ?? "not reported") +
        " · materialization " + (str(resource, "materialization") ?? "not reported") +
        " · Nodes " + (strings(resource["available_node_ids"]).join(", ") || "not reported"));
      const provenance = obj(resource, "provenance");
      if (Object.keys(provenance).length) page.rows.push("    provenance " + summarizeObject(provenance));
    }
    page.rows.push("");
  }
  page.rows.push("Access bindings: " + agents.length + " Agents, " + teams.length + " Teams visible.");
  page.rows.push("Resource read/write grants are not fully represented in the current Workspace list response.");
  if (!workspaces.length) page.rows.push("No Workspaces are registered.");
}

async function loadModels(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [connections, profiles, workers] = await Promise.all([
    api.list<ProviderConnectionDTO>("/v1/admin/provider-connections", "provider_connections"),
    api.list<ModelProfileDTO>("/v1/admin/model-profiles", "model_profiles"),
    api.list<WorkerDTO>("/v1/admin/workers?limit=100", "workers"),
  ]);
  page.rows.push("PROVIDER CONNECTIONS");
  for (const connection of connections) {
    page.rows.push("  " + (str(connection, "name") ?? "Unnamed provider") + " · " +
      (str(connection, "provider_family") ?? "unknown") + " / " + (str(connection, "dialect") ?? "unknown"));
    page.rows.push("    " + (str(connection, "id") ?? "unknown ID") + " · " +
      (redactUrl(str(connection, "base_url")) ?? "endpoint unavailable") + " · credential " +
      (connection["credential_configured"] === true ? "configured (redacted)" : "not configured") +
      " · health " + (str(connection, "health_status") ?? "unknown"));
  }
  page.rows.push("");
  page.rows.push("MODEL PROFILES");
  for (const profile of profiles) {
    page.rows.push("  " + (str(profile, "name") ?? "Unnamed profile") + " · " +
      (str(profile, "provider_model_id") ?? "model ID unknown") + " · rev " + (str(profile, "revision") ?? "unknown"));
    page.rows.push("    " + (str(profile, "id") ?? "unknown ID") + " · " +
      (displayNumber(profile["context_window_tokens"]) ?? "?") + " context / " +
      (displayNumber(profile["output_limit_tokens"]) ?? "?") + " output · tools " +
      (str(profile, "tool_calling") ?? "unknown") + " · streaming " + yesNo(profile["streaming"]) +
      " · structured output " + yesNo(profile["structured_output"]));
  }
  page.rows.push("");
  page.rows.push("WORKER ASSIGNMENTS");
  const assignments = await Promise.all(workers.slice(0, 100).map(async worker => {
    const id = str(worker, "id") ?? "";
    if (!id) return { worker, assignment: undefined as JsonObject | undefined };
    try {
      return {
        worker,
        assignment: await api.get<JsonObject>("/v1/admin/workers/" + encodeURIComponent(id) + "/model-assignment"),
      };
    } catch (error) {
      if (error instanceof Error && "status" in error && (error as { status?: number }).status === 404) {
        return { worker, assignment: undefined as JsonObject | undefined };
      }
      throw error;
    }
  }));
  for (const { worker, assignment } of assignments) {
    const id = str(worker, "id") ?? "";
    const applied = obj(assignment, "applied");
    page.rows.push("  " + (str(worker, "name") ?? id) + " · " + (str(worker, "status") ?? "unknown") +
      " · desired " + (str(assignment, "profile_name") ?? "unassigned") +
      " · rev " + (str(assignment, "profile_revision") ?? "—") +
      " · applied " + (str(applied, "profile_revision") ?? "not reported") +
      " · " + (applied["matches_desired"] === true ? "in sync" : assignment ? "pending / drift" : "unassigned"));
    page.rows.push("    Worker " + id + " · applied model " + (str(applied, "provider_model_id") ?? "not reported"));
  }
  page.rows.push("");
  page.rows.push(api.canAdminister
    ? "Model assignment: select a Worker row, press A, then choose a profile. The Server checks authorization and records the revision."
    : "Model assignment is read-only for this account. Sign in with an authorized administrator to make changes.");
  if (!profiles.length) page.rows.push("No model profiles are registered.");
}

async function loadComputers(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const computers = await api.list<ComputerDTO>("/v1/admin/computers?limit=100", "computers");
  for (const computer of computers) {
    page.rows.push((str(computer, "name") ?? "Unnamed Computer") + " · " +
      (str(computer, "state") ?? "unknown") + " · " +
      (str(computer, "kind") ?? "kind unknown") + " · " +
      (str(computer, "runtime") ?? "runtime unknown"));
    page.rows.push("  " + (str(computer, "id") ?? "unknown ID") + " · image " +
      (str(computer, "image") ?? "not reported"));
    page.rows.push("  Worker " + (str(computer, "worker_id") ?? "not reported") +
      " · Node " + (str(computer, "node_id") ?? "not reported") +
      " · Agent " + (str(computer, "agent_id") ?? "not assigned") +
      " · Assignment " + (str(computer, "assignment_id") ?? "not assigned"));
    page.rows.push("  Limits " + summarizeObject(obj(computer, "limits")) +
      " · network policy " + summarizeObject(obj(computer, "network_policy")));
    page.rows.push("  Lifecycle actions are not exposed in the current admin API; this screen is read-only.");
    page.rows.push("");
  }
  if (!computers.length) page.rows.push("No managed Computers are visible.");
}

async function loadActivity(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [assignments, audit] = await Promise.all([
    api.list<AssignmentDTO>("/v1/admin/work-assignments?limit=100", "assignments"),
    api.list<ActivityDTO>("/v1/admin/audit?limit=100", "events"),
  ]);
  const events: JsonObject[] = audit.map(item => ({
    ...item,
    type: str(item, "action") ?? "audit",
    actor: str(item, "actor_id") ?? str(item, "actor_type") ?? "unknown",
  }));
  const batches = await Promise.all(assignments.slice(0, 25).map(async assignment => {
    const id = str(assignment, "id");
    if (!id) return [];
    const result = await api.get<JsonObject>("/v1/admin/activity?assignment_id=" + encodeURIComponent(id));
    return arr(result, "events").map(item => ({
      ...item,
      type: str(item, "type") ?? "assignment.event",
      assignment_id: id,
    }));
  }));
  for (const batch of batches) events.push(...batch);
  events.sort((a, b) => (dateValue(str(b, "created_at")) - dateValue(str(a, "created_at"))));
  for (const event of events.slice(0, 100)) {
    const kind = str(event, "type") ?? str(event, "action") ?? "event";
    page.rows.push((str(event, "created_at") ?? "time unavailable") + " · " + kind);
    page.rows.push("  actor " + (str(event, "actor_id") ?? str(event, "actor") ?? "not reported") +
      " · target " + (str(event, "target") ?? str(event, "assignment_id") ?? "not reported"));
    const payload = obj(event, "payload");
    const details = obj(event, "details");
    if (Object.keys(payload).length) page.rows.push("  " + summarizeObject(payload));
    else if (Object.keys(details).length) page.rows.push("  " + summarizeObject(details));
  }
  if (!events.length) page.rows.push("No Activity events have been recorded.");
  const cancelable = assignments.filter(item =>
    !["succeeded", "failed", "cancelled", "expired"].includes(str(item, "state") ?? ""));
  const blocked = assignments.filter(item => str(item, "state") === "blocked");
  page.rows.push(api.canAdminister
    ? "Press N to create an Assignment · C to cancel a non-terminal Assignment · Shift+R to resume a blocked Assignment."
    : "Assignment creation and lifecycle actions require an authorized Server administrator.");
  page.rows.push("Lifecycle candidates in this snapshot: " + cancelable.length + " cancelable · " + blocked.length + " blocked.");
}

async function loadMessages(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const messages = await api.list<MessageDTO>("/v1/admin/messages", "messages");
  for (const message of messages) {
    const from = str(message, "from_agent_name") ?? str(message, "from_agent_id") ?? "unknown Agent";
    const to = str(message, "to_agent_name") ?? str(message, "to_agent_id") ?? "unknown Agent";
    page.rows.push(from + " → " + to + " · " + (str(message, "kind") ?? "message") +
      " · " + (str(message, "created_at") ?? "time unavailable"));
    page.rows.push("  " + safe(str(message, "body") ?? "(empty message)"));
    page.rows.push("  " + (str(message, "id") ?? "unknown ID") +
      " · " + (str(message, "read_at") ? "read" : str(message, "delivered_at") ? "delivered / unread" : "queued"));
    page.rows.push("");
  }
  if (!messages.length) page.rows.push("No Agent messages are visible.");
}

async function loadApprovals(api: ServerApiClient, page: OperatorPage): Promise<void> {
  const [approvals, assignments, computers, nodes] = await Promise.all([
    api.list<ApprovalDTO>("/v1/admin/approvals", "approvals"),
    api.list<AssignmentDTO>("/v1/admin/work-assignments?limit=100", "assignments"),
    api.list<ComputerDTO>("/v1/admin/computers?limit=100", "computers"),
    api.list<NodeDTO>("/v1/admin/nodes?limit=100", "nodes"),
  ]);
  const assignmentById = new Map(assignments.map(item => [item.id, item] as const));
  const computerById = new Map(computers.map(item => [item.id, item] as const));
  const nodeByWorkerId = new Map(nodes.filter(item => item.worker_id).map(item => [item.worker_id!, item] as const));
  for (const approval of approvals) {
    const pending = str(approval, "status") === "pending";
    const assignment = approval.assignment_id ? assignmentById.get(approval.assignment_id) : undefined;
    const computerId = assignment?.computer_id;
    const computer = computerId ? computerById.get(computerId) : undefined;
    const workerId = approval.worker_id ?? assignment?.assigned_worker_id;
    const nodeId = computer?.node_id ?? (workerId ? nodeByWorkerId.get(workerId)?.id : undefined);
    page.rows.push((pending ? "● PENDING  " : "○ " + (str(approval, "status") ?? "unknown") + "  ") +
      (str(approval, "operation") ?? "operation") + " · " + (str(approval, "requested_at") ?? "time unavailable"));
    page.rows.push("  Agent " + (str(approval, "agent_name") ?? str(approval, "requested_by_agent_id") ?? "unknown") +
      " · Worker " + (workerId ?? "not reported") +
      " · Assignment " + (str(approval, "assignment_id") ?? "not reported"));
    page.rows.push("  Node " + (nodeId ?? "not reported") +
      " · Computer " + (str(computer, "name") ?? computerId ?? "not assigned"));
    page.rows.push("  Risk / policy reason: " + (str(approval, "risk_reason") ?? "not reported"));
    page.rows.push("  Exact scope: " + summarizeObject(obj(approval, "details")));
    if (!pending) page.rows.push("  Decision " + (str(approval, "decided_by") ?? "not reported") +
      " · " + (str(approval, "decided_at") ?? "time unavailable") +
      " · " + (str(approval, "decision_reason") ?? "no reason supplied"));
    page.rows.push("");
  }
  if (!approvals.length) page.rows.push("No Approval requests are pending or recorded.");
  page.rows.push(api.canAdminister
    ? "Select an approval and press A to approve or D to deny; confirm the decision before it is sent."
    : "Approval decisions are disabled: this Server session is not an administrator account.");
}

function loadSettings(api: ServerApiClient, page: OperatorPage): void {
  const user = api.currentUser;
  page.rows.push("CONTROL PLANE");
  page.rows.push("  Server " + api.baseUrl);
  page.rows.push("  Session " + (api.authenticated ? "authenticated" : "disconnected"));
  page.rows.push("  Principal " + (user?.username ?? "not signed in") + " · role " + (user?.role ?? "unknown"));
  page.rows.push("  Mutating admin actions " + (api.canAdminister ? "authorized by current role (Server rechecks)" : "disabled"));
  page.rows.push("");
  page.rows.push("LOCAL WORKER");
  page.rows.push("  Chat remains connected directly to the configured Worker.");
  page.rows.push("  Worker execution, runtime policy, tools and model traffic never pass through the Server client.");
  page.rows.push("");
  page.rows.push("SECURITY");
  page.rows.push("  Server session cookie and CSRF token exist in memory only.");
  page.rows.push("  Provider credentials and Secret values are never requested or rendered.");
  page.rows.push("  Approval/model mutations require an administrator role and the Server enforces it.");
  page.rows.push("");
  page.rows.push("KEYBOARD");
  page.rows.push("  Ctrl+O navigation · 1–9, 0, - select view · Ctrl+R refresh current view");
  page.rows.push("  A/D select authorized action · Enter confirms · Esc cancels · ? help");
  page.rows.push("");
  page.rows.push("CONFIGURATION");
  page.rows.push("  Set HARNESS_SERVER_URL or server.url in ~/.config/harness/client.json.");
  page.rows.push("  Press L in any operator view to sign in; credentials are not saved.");
}

function obj(value: JsonObject | undefined, key: string): JsonObject {
  const item = value?.[key];
  return isRecord(item) ? item : {};
}

function arr(value: JsonObject | undefined, key: string): JsonObject[] {
  const item = value?.[key];
  return Array.isArray(item) ? item.filter(isRecord) : [];
}

function str(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" && item.length > 0 ? item : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayNumber(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : undefined;
}

function numberOrUnknown(value: unknown): string {
  return displayNumber(value) ?? "not reported";
}

function formatBytes(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "not reported";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let current = value;
  let unit = 0;
  while (current >= 1024 && unit < units.length - 1) { current /= 1024; unit++; }
  return current.toFixed(unit === 0 ? 0 : 1) + " " + units[unit];
}

function formatPercent(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) + "% CPU" : "CPU utilization not reported";
}

function telemetryMarkFor(status: "current" | "stale" | "unavailable"): string {
  return status === "stale" ? "STALE " : status === "unavailable" ? "unavailable · " : "";
}

function formatGpuUtil(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) + "% utilization" : "utilization not reported";
}

function freshnessSuffix(status: "current" | "stale" | "unavailable"): string {
  return status === "stale" ? " · STALE" : status === "unavailable" ? " · unavailable" : "";
}

function capabilityState(value: JsonObject): string {
  if (value["supported"] === false) return "unsupported";
  if (value["available"] === false) return "unavailable";
  if (value["permitted"] === false) return "not permitted";
  if (value["available"] === true) return "available";
  return "status not reported";
}

function capabilityNames(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "not reported";
  return value.slice(0, 8).map(item => {
    if (typeof item === "string") return item;
    if (!isRecord(item)) return "capability";
    const name = String(item["name"] ?? item["kind"] ?? "capability");
    const state = item["supported"] === false ? "unsupported"
      : item["available"] === false ? "unavailable"
      : item["permitted"] === false ? "not permitted"
      : item["available"] === true ? "available"
      : "status not reported";
    return name + " (" + state + ")";
  }).join(", ");
}

function summarizeObject(value: JsonObject): string {
  const entries = Object.entries(value).filter(([key]) => !/(secret|token|password|credential|authorization|key)/i.test(key));
  if (!entries.length) return "not reported";
  return entries.slice(0, 6).map(([key, item]) => key + "=" + safe(String(item))).join(", ");
}

function yesNo(value: unknown): string {
  return typeof value === "boolean" ? (value ? "yes" : "no") : "not reported";
}

function isTerminal(value: string | undefined): boolean {
  return value !== undefined && ["succeeded", "completed", "failed", "cancelled", "expired"].includes(value.toLowerCase());
}

function dateValue(value: string | undefined): number {
  if (!value) return 0;
  const result = Date.parse(value);
  return Number.isFinite(result) ? result : 0;
}

function redactUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return safe(value);
  }
}

function safe(value: string): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/Bearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|token|password|secret|authorization)[A-Za-z0-9_-]*\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
}

function wrap(value: string, width: number): string[] {
  const lines: string[] = [];
  for (const raw of safe(value).split("\n")) {
    if (!raw) { lines.push(""); continue; }
    let rest = raw;
    while (rest.length > width) {
      let split = rest.lastIndexOf(" ", width);
      if (split < Math.floor(width * 0.5)) split = width;
      lines.push(rest.slice(0, split));
      rest = rest.slice(split).replace(/^\s+/, "");
    }
    lines.push(rest);
  }
  return lines;
}
