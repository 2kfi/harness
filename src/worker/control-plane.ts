import type { NodeInventory, NodeTelemetry } from "./inventory.js";
import type { WorkerModelAssignment } from "../providers/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Server control-plane messages are intentionally separate from Worker API
 * requests. The Server may assign desired configuration, but it never submits
 * runs, forwards tool calls, or proxies run event streams.
 */
export interface WorkerInventory {
  worker_version: string;
  capabilities: string[];
  mcp_servers: Array<{ name: string; state: string; transport: string }>;
  skills: Array<{ name: string; sha256: string; source: string }>;
  /** Static hardware/runtime facts; deliberately separate from heartbeat telemetry. */
  node?: NodeInventory;
}

export interface WorkerEnrollmentRequest {
  enrollment_token: string;
  display_name: string;
  inventory: WorkerInventory;
}

export interface WorkerIdentity {
  worker_id: string;
  /** Server-assigned physical/virtual Node identity, distinct from worker_id. */
  node_id?: string;
  credential: string;
  credential_expires_at: string | null;
}

/**
 * A versioned MCP or skill resource published by the Server.
 * Skill resources may include their text content; MCP resources carry definitions.
 */
export interface WorkerResourceAssignment {
  id: string;
  name: string;
  version: number;
  definition: Record<string, unknown>;
  sha256: string;
  source_url: string;
  content?: string;
}

export interface WorkerKnowledgeAssignment {
  namespace: string;
  project_id: string;
  can_read: boolean;
  can_propose: boolean;
}

export interface WorkerDesiredResources {
  mcp: WorkerResourceAssignment[];
  skill: WorkerResourceAssignment[];
}

/**
 * Desired-state response shared with the standalone Server control plane.
 * The Worker must validate configuration and resources against local policy
 * before applying them; a Server response is not itself authorization to run tools.
 */
export interface WorkerDesiredState {
  /** Decimal-string revision shared with the Server's control_state.version. */
  revision: string;
  /** True when current_revision already matches; assignment/configuration payloads are omitted. */
  unchanged?: boolean;
  /** Numeric compatibility field returned by the current Server implementation. */
  version?: number;
  policy_revision?: string;
  mcp_assignments?: WorkerResourceAssignment[];
  skill_assignments?: WorkerResourceAssignment[];
  shared_knowledge_assignments?: WorkerKnowledgeAssignment[];
  /** Global desired configuration; validate locally before applying it. */
  configuration?: Record<string, unknown>;
  /** Structured view of the assigned MCP and skill resources. */
  resources?: WorkerDesiredResources;
  /** Structured view of the exact knowledge namespace/project ACLs. */
  knowledge_access?: WorkerKnowledgeAssignment[];
  /** Centrally selected model profile. Secret values are never sent in this payload. */
  model_assignment?: WorkerModelAssignment | null;
  /** Documented behavior while the Server is unreachable. */
  offline_behavior?: "continue_with_last_valid_local_state" | string;
}

export interface WorkerActualState {
  observed_at: string;
  applied_revision: string | null;
  inventory: WorkerInventory;
  telemetry?: NodeTelemetry;
  model_assignment_applied?: WorkerModelAppliedState;
  sync_error?: { code: string; message: string };
}

export interface WorkerModelAppliedState {
  cleared?: boolean;
  profile_id?: string;
  profile_revision?: string;
  provider_dialect?: string;
  provider_model_id?: string;
}

/** Implemented by the separately owned Server adapter when its API is ready. */
export interface WorkerControlPlaneTransport {
  enroll(request: WorkerEnrollmentRequest): Promise<WorkerIdentity>;
  heartbeat(identity: WorkerIdentity, actual: WorkerActualState): Promise<void>;
  getDesiredState(identity: WorkerIdentity, currentRevision: string | null): Promise<WorkerDesiredState>;
  reportActualState(identity: WorkerIdentity, actual: WorkerActualState): Promise<void>;
}

function isPathWithinDirectory(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

/**
 * Keep the Server credential under the user's private application config,
 * outside HARNESS_HOME (which is also the agent's default workspace).
 */
export function getWorkerModelAssignmentPath(home = os.homedir()): string {
  const identityPath=getWorkerControlPlaneIdentityPath(home);
  const assignmentPath=path.join(path.dirname(identityPath),"model-assignment.json");
  const workspace=process.env["HARNESS_HOME"]?.trim() || path.join(home,".harness");
  if(isPathWithinDirectory(workspace,assignmentPath)) {
    throw new Error("Model assignment storage must be outside the agent workspace.");
  }
  return assignmentPath;
}

export function getWorkerControlPlaneIdentityPath(home = os.homedir()): string {
  const directory = process.platform === "win32"
    ? path.join(home, "AppData", "Roaming", "Harness")
    : path.join(home, ".config", "harness");
  const identityPath = path.join(directory, "control-plane-identity.json");
  const workspace = process.env["HARNESS_HOME"]?.trim() || path.join(home, ".harness");
  if (isPathWithinDirectory(workspace, identityPath)) {
    throw new Error("Control-plane identity storage must be outside the agent workspace.");
  }
  return identityPath;
}

/**
 * Keeps enrollment/worker credentials in a dedicated 0600 file outside the
 * agent-readable workspace. The adapter is injected so Server API routes and
 * authentication remain owned by the Server component.
 */
export class WorkerControlPlaneSynchronizer {
  private identity: WorkerIdentity | undefined;

  constructor(
    private readonly transport: WorkerControlPlaneTransport,
    workspaceDir: string,
    private readonly identityPath = getWorkerControlPlaneIdentityPath(),
  ) {
    if (isPathWithinDirectory(workspaceDir, this.identityPath)) {
      throw new Error("Control-plane identity storage must be outside the agent workspace.");
    }
  }

  loadIdentity(): WorkerIdentity | undefined {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(this.identityPath, "utf8"));
      if (!value || typeof value !== "object") return undefined;
      const record = value as Record<string, unknown>;
      if (typeof record["worker_id"] !== "string" || typeof record["credential"] !== "string") return undefined;
      this.identity = {
        worker_id: record["worker_id"],
        ...(typeof record["node_id"] === "string" ? { node_id: record["node_id"] } : {}),
        credential: record["credential"],
        credential_expires_at: typeof record["credential_expires_at"] === "string" ? record["credential_expires_at"] : null,
      };
      return this.identity;
    } catch { return undefined; }
  }

  async enroll(enrollmentToken: string, displayName: string, inventory: WorkerInventory): Promise<WorkerIdentity> {
    if (!enrollmentToken.trim()) throw new Error("A one-time enrollment token is required.");
    const identity = await this.transport.enroll({
      enrollment_token: enrollmentToken, display_name: displayName, inventory,
    });
    this.identity = identity;
    this.persistIdentity(identity);
    return identity;
  }

  async synchronize(actual: WorkerActualState, currentRevision: string | null): Promise<WorkerDesiredState> {
    const identity = this.identity ?? this.loadIdentity();
    if (!identity) throw new Error("Worker is not enrolled with a Server control plane.");
    const desired = await this.transport.getDesiredState(identity, currentRevision);
    await this.transport.reportActualState(identity, actual);
    return desired;
  }

  async heartbeat(actual: WorkerActualState): Promise<void> {
    const identity = this.identity ?? this.loadIdentity();
    if (!identity) throw new Error("Worker is not enrolled with a Server control plane.");
    await this.transport.heartbeat(identity, actual);
  }

  private persistIdentity(identity: WorkerIdentity): void {
    const directory = path.dirname(this.identityPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = this.identityPath + ".tmp";
    const contents = JSON.stringify(identity, null, 2) + "\n";
    fs.writeFileSync(temporary, contents, { mode: 0o600 });
    try { fs.chmodSync(directory, 0o700); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
    try { fs.chmodSync(temporary, 0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
    fs.renameSync(temporary, this.identityPath);
    try { fs.chmodSync(this.identityPath, 0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
  }
}
