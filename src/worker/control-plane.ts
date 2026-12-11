import fs from "node:fs";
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
}

export interface WorkerEnrollmentRequest {
  enrollment_token: string;
  display_name: string;
  inventory: WorkerInventory;
}

export interface WorkerIdentity {
  worker_id: string;
  credential: string;
  credential_expires_at: string | null;
}

export interface WorkerDesiredState {
  revision: string;
  policy_revision?: string;
  mcp_assignments?: unknown[];
  skill_assignments?: unknown[];
  shared_knowledge_assignments?: unknown[];
}

export interface WorkerActualState {
  observed_at: string;
  applied_revision: string | null;
  inventory: WorkerInventory;
  sync_error?: { code: string; message: string };
}

/** Implemented by the separately owned Server adapter when its API is ready. */
export interface WorkerControlPlaneTransport {
  enroll(request: WorkerEnrollmentRequest): Promise<WorkerIdentity>;
  heartbeat(identity: WorkerIdentity, actual: WorkerActualState): Promise<void>;
  getDesiredState(identity: WorkerIdentity, currentRevision: string | null): Promise<WorkerDesiredState>;
  reportActualState(identity: WorkerIdentity, actual: WorkerActualState): Promise<void>;
}

/**
 * Keeps enrollment/worker credentials in a dedicated 0600 file, separate from
 * user-facing Worker API credentials. The adapter is injected so Server API
 * routes and authentication remain owned by the Server component.
 */
export class WorkerControlPlaneSynchronizer {
  private identity: WorkerIdentity | undefined;

  constructor(
    private readonly stateDir: string,
    private readonly transport: WorkerControlPlaneTransport,
  ) {}

  loadIdentity(): WorkerIdentity | undefined {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(this.stateDir, "control-plane-identity.json"), "utf8"));
      if (!value || typeof value !== "object") return undefined;
      const record = value as Record<string, unknown>;
      if (typeof record["worker_id"] !== "string" || typeof record["credential"] !== "string") return undefined;
      this.identity = {
        worker_id: record["worker_id"],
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
    fs.mkdirSync(this.stateDir, { recursive: true });
    const file = path.join(this.stateDir, "control-plane-identity.json");
    const temporary = file + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(identity, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
  }
}
