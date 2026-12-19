import fs from "node:fs/promises";
import path from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isIP } from "node:net";
import { randomUUID, createHash } from "node:crypto";
import type { HarnessConfig } from "../config.js";
import type { HarnessDB } from "../db.js";
import type { ModelProvider, ModelRunProvenance, ProviderSecretResolver, WorkerModelAssignment } from "../providers/types.js";
import { createAssignedModelProvider } from "../providers/adapters.js";
import type { AgentRunOptions, AgentRunResult, AgentRuntime } from "../agent/runtime.js";
import type { MCPClientHub } from "../mcp/client.js";
import { loadSkills } from "../skills/loader.js";
import { VERSION } from "../version.js";
import { authenticateRequest, hasScope } from "./auth.js";
import { startWorkerControlPlaneAgent, type WorkerControlPlaneAgent } from "./control-plane-agent.js";
import { startWorkerAssignmentAgent, type WorkerAssignmentAgent } from "./assignment-agent.js";
import { getWorkerControlPlaneIdentityPath, getWorkerModelAssignmentPath } from "./control-plane.js";
import { HttpProviderSecretResolver } from "./secret-resolver.js";
import { DockerCLIRuntime, ManagedComputerManager } from "./computers/manager.js";
import type { ComputerCommandExecutor } from "./computers/types.js";
import { WORKER_API_VERSION, type RunState, type WorkerCapabilities, type WorkerEvent, type WorkerPrincipal, type WorkerRun, type WorkerScope, type WorkerSession } from "./types.js";

const MAX_BODY_BYTES = 1_048_576;
const MAX_INPUT_CHARS = 100_000;
const MAX_CLIENT_INSTRUCTIONS_CHARS = 20_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_CONCURRENT_RUNS = 8;
const MAX_CONCURRENT_RUNS_PER_CREDENTIAL = 2;
const MAX_RUN_SUBMISSIONS_PER_MINUTE = 10;
const RUN_SUBMISSION_WINDOW_MS = 60_000;
const TERMINAL_STATES = new Set<RunState>(["completed", "failed", "cancelled"]);

type RuntimeRunner = Pick<AgentRuntime, "run"> & { modelProvenance?: ModelRunProvenance | undefined };
export type WorkerRuntimeFactory = (signal?:AbortSignal,computerExecutor?:ComputerCommandExecutor,workspaceRoot?:string) => RuntimeRunner | Promise<RuntimeRunner>;

export interface WorkerServiceOptions {
  runtimeFactory?: WorkerRuntimeFactory;
  workerVersion?: string;
  /** Supplied by the local Secret Service adapter; absence fails closed for secret-backed profiles. */
  secretResolver?: ProviderSecretResolver;
  /** Test-only/custom managed executor injection. */
  computerExecutor?: ComputerCommandExecutor;
}

export interface WorkerService {
  readonly socketPath: string;
  readonly httpAddress: string;
  close(): Promise<void>;
}

class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) { super(message); }
}

export async function startWorkerService(
  config: HarnessConfig,
  db: HarnessDB,
  provider: ModelProvider,
  mcp: MCPClientHub,
  options: WorkerServiceOptions = {},
): Promise<WorkerService> {
  if (!config.controlPlane?.enabled) delete process.env["HARNESS_SERVER_ENROLLMENT_TOKEN"];
  const workerConfig = config.worker;
  if (!workerConfig) throw new Error("Worker service configuration is missing. Re-run setup or add the worker section to config.json.");
  const host = workerConfig.httpHost;
  const isLoopback = host === "localhost" || host === "::1" || host === "127.0.0.1" || (isIP(host) === 4 && host.startsWith("127."));
  if (!isLoopback && !workerConfig.allowRemote) {
    throw new Error("Refusing non-loopback Worker binding: set worker.allowRemote=true explicitly.");
  }
  if (!isLoopback && (!workerConfig.tlsCertFile || !workerConfig.tlsKeyFile)) {
    throw new Error("Remote Worker exposure requires TLS certificate and key files; refusing plaintext HTTP.");
  }

  if(config.controlPlane?.enabled && !config.computers?.enabled && !options.computerExecutor) {
    throw new Error("A control-plane enrolled Worker cannot run host shell commands. Enable managed Computers and a rootless container runtime, or inject a scoped Computer executor.");
  }

  let computerManager:ManagedComputerManager|undefined;
  let managedComputerID:string|undefined;
  let computerExecutor:ComputerCommandExecutor|undefined=options.computerExecutor;
  if(config.computers?.enabled && !computerExecutor) {
    const manager=new ManagedComputerManager(new DockerCLIRuntime(),{
      rootDirectory:config.computers.rootDirectory,
      requireRootless:config.computers.requireRootless,
      allowedImages:config.computers.allowedImages,
      maxCpuCores:config.computers.maxCpuCores,
      maxMemoryBytes:config.computers.maxMemoryBytes,
      maxPids:config.computers.maxPids,
    });
    await manager.initialize();
    const persistent=(await manager.list()).filter(record=>record.kind==="persistent_agent");
    if(persistent.length>1) {
      throw new Error("Multiple persistent agent Computers exist; bind an explicit Computer before starting managed Worker mode.");
    }
    const record=persistent[0] ?? await manager.create({
      name:"default-agent",
      kind:"persistent_agent",
      image:config.computers.defaultImage,
    });
    if(record.state!=="running") await manager.start(record.id);
    computerManager=manager;
    managedComputerID=record.id;
    computerExecutor={runCommand:input=>manager.runCommandIn(record.id,input)};
  }

  let secretResolver:ProviderSecretResolver|undefined=options.secretResolver;
  if(!secretResolver && config.controlPlane?.enabled) {
    try {
      secretResolver=new HttpProviderSecretResolver(
        config.controlPlane.serverUrl,
        getWorkerControlPlaneIdentityPath(),
      );
    } catch {
      // A bad control-plane URL cannot turn a secret-backed assignment into a
      // plaintext fallback. It remains unapplied and reports a sync error.
      console.warn("[harness-worker] Secret Service resolver is unavailable; secret-backed model assignments will be rejected.");
    }
  }

  const socketPath = path.resolve(workerConfig.socketPath);
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  await fs.rm(socketPath, { force: true });

  const activeRuns = new Map<string, AbortController>();
  const activeRunOwners = new Map<string, string>();
  const activeRunTasks = new Set<Promise<void>>();
  const runSubmissionTimes = new Map<string, number[]>();
  let shuttingDown = false;
  const startedAt = new Date().toISOString();
  const runtimeFactory:WorkerRuntimeFactory = options.runtimeFactory ?? (async (signal, scopedComputerExecutor, workspaceRoot) => {
    let assignment:WorkerModelAssignment|undefined;
    try {
      const raw=await fs.readFile(getWorkerModelAssignmentPath(),"utf8");
      const parsed:unknown=JSON.parse(raw);
      if(!parsed || typeof parsed!=="object" ||
         typeof (parsed as Record<string,unknown>)["profile_id"]!=="string" ||
         typeof (parsed as Record<string,unknown>)["profile_revision"]!=="string") {
        throw new Error("Stored model assignment is malformed; refusing to use an alternate model.");
      }
      assignment=parsed as WorkerModelAssignment;
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    }
    const runtimeComputerExecutor=scopedComputerExecutor ?? computerExecutor;
    const runtimeConfig:HarnessConfig=workspaceRoot?{
      ...config,
      paths:{
        ...config.paths,
        raw:path.join(workspaceRoot,"RAW"),
        wiki:path.join(workspaceRoot,"wiki"),
        aiOut:path.join(workspaceRoot,"AI_out"),
        state:path.join(workspaceRoot,".harness-state"),
        workspace:workspaceRoot,
      },
    }:config;
    if(!assignment) return new (requireAgentRuntime())(runtimeConfig,db,provider,mcp,runtimeComputerExecutor);
    const assignedProvider=await createAssignedModelProvider(assignment,secretResolver,signal);
    const modelConfig:HarnessConfig={
      ...runtimeConfig,
      model:{
        ...config.model,
        name:assignment.provider_model_id,
        maxOutputTokens:Math.min(config.model.maxOutputTokens,assignment.output_limit_tokens),
        temperature:assignment.generation_defaults?.["temperature"] ?? config.model.temperature,
      },
      context:{
        ...config.context,
        maxTokens:Math.min(config.context.maxTokens,assignment.context_window_tokens),
        reserveOutputTokens:Math.min(config.context.reserveOutputTokens,Math.max(1,assignment.output_limit_tokens)),
      },
    };
    return new (requireAgentRuntime())(modelConfig,db,assignedProvider,mcp,runtimeComputerExecutor);
  });

  const appendEvent = (runId: string, type: string, data: Record<string, unknown>) => {
    db.appendWorkerRunEvent(runId, type, data);
  };

  // Admission is checked after idempotency lookup so safe retries do not
  // consume capacity or submission quota. The handler has no await between
  // this check and starting executeRun, so reservations are atomic per event loop.
  const admitRun = (principal: WorkerPrincipal): void => {
    let credentialActive = 0;
    for (const owner of activeRunOwners.values()) {
      if (owner === principal.id) credentialActive++;
    }
    if (activeRuns.size >= MAX_CONCURRENT_RUNS || credentialActive >= MAX_CONCURRENT_RUNS_PER_CREDENTIAL) {
      throw new ApiFailure(429, "RUN_LIMIT_EXCEEDED",
        "The Worker has reached its active run limit. Retry after an active run finishes.", true);
    }

    const now = Date.now();
    for (const [credentialId, submissions] of runSubmissionTimes) {
      const recent = submissions.filter(timestamp => now - timestamp < RUN_SUBMISSION_WINDOW_MS);
      if (recent.length) runSubmissionTimes.set(credentialId, recent);
      else runSubmissionTimes.delete(credentialId);
    }
    const recent = runSubmissionTimes.get(principal.id) ?? [];
    if (recent.length >= MAX_RUN_SUBMISSIONS_PER_MINUTE) {
      throw new ApiFailure(429, "RUN_RATE_LIMITED",
        "The run submission limit is 10 new runs per credential per minute. Retry after the rate window.", true);
    }
  };

  const recordRunSubmission = (credentialId: string): void => {
    const now = Date.now();
    const recent = (runSubmissionTimes.get(credentialId) ?? [])
      .filter(timestamp => now - timestamp < RUN_SUBMISSION_WINDOW_MS);
    recent.push(now);
    runSubmissionTimes.set(credentialId, recent);
  };

  const safeError = (error: unknown): string => redactSecrets(
    error instanceof Error ? error.message : String(error),
    config,
  ).slice(0, 1000);

  const executeRun = async (
    runId: string,
    sessionId: string,
    ownerId: string,
    input: string,
    clientInstructions: string | undefined,
    timeoutMs: number,
  ): Promise<void> => {
    const controller = new AbortController();
    activeRuns.set(runId, controller);
    activeRunOwners.set(runId, ownerId);
    let timedOut = false;
    const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Run deadline exceeded."));
    }, timeoutMs);
    try {
      const runtime = await runtimeFactory(controller.signal);
      db.transitionWorkerRun(runId, "running", { startedAt: new Date().toISOString() });
      appendEvent(runId, "run.started", {
        run_id: runId, session_id: sessionId, deadline_at: timeoutAt,
        ...(runtime.modelProvenance ? {
          model_profile_id:runtime.modelProvenance.model_profile_id,
          model_profile_revision:runtime.modelProvenance.model_profile_revision,
          provider_connection_id:runtime.modelProvenance.provider_connection_id,
          provider_dialect:runtime.modelProvenance.provider_dialect,
          provider_model_id:runtime.modelProvenance.provider_model_id,
        } : {}),
      });
      const runOptions: AgentRunOptions = {
        signal: controller.signal,
        ...(clientInstructions ? { clientInstructions } : {}),
        onEvent: event => appendEvent(runId, event.type, redactEventData(event.data, config)),
      };
      const result: AgentRunResult = await runtime.run(input, sessionId, runOptions);
      if (timedOut) throw new Error("Run deadline exceeded.");
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Run cancelled.");
      const resultPayload: Record<string, unknown> = {
        text: redactSecrets(result.text, config),
        tool_calls: result.toolCalls,
        ...(result.promptTokens !== undefined ? { prompt_tokens: result.promptTokens } : {}),
        ...(result.completionTokens !== undefined ? { completion_tokens: result.completionTokens } : {}),
        ...(result.modelProvenance ? {
          model_provenance:{
            model_profile_id:result.modelProvenance.model_profile_id,
            model_profile_revision:result.modelProvenance.model_profile_revision,
            provider_connection_id:result.modelProvenance.provider_connection_id,
            provider_dialect:result.modelProvenance.provider_dialect,
            provider_model_id:result.modelProvenance.provider_model_id,
          },
        } : {}),
      };
      db.transitionWorkerRun(runId, "completed", { finishedAt: new Date().toISOString(), result: resultPayload, error: null });
      appendEvent(runId, "run.completed", {
        run_id: runId, tool_calls: result.toolCalls,
        ...(result.promptTokens !== undefined ? { prompt_tokens: result.promptTokens } : {}),
        ...(result.completionTokens !== undefined ? { completion_tokens: result.completionTokens } : {}),
        ...(result.modelProvenance ? {
          model_profile_id:result.modelProvenance.model_profile_id,
          model_profile_revision:result.modelProvenance.model_profile_revision,
          provider_connection_id:result.modelProvenance.provider_connection_id,
          provider_dialect:result.modelProvenance.provider_dialect,
          provider_model_id:result.modelProvenance.provider_model_id,
        } : {}),
      });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      if (timedOut) {
        const failure = { code: "RUN_TIMEOUT", message: "The run exceeded its configured time limit.", retryable: true };
        db.transitionWorkerRun(runId, "failed", { finishedAt, error: failure });
        appendEvent(runId, "run.failed", { run_id: runId, ...failure });
      } else if (controller.signal.aborted) {
        db.transitionWorkerRun(runId, "cancelled", { finishedAt, error: null });
        appendEvent(runId, "run.cancelled", { run_id: runId });
      } else {
        const failure = { code: "RUNTIME_ERROR", message: safeError(error), retryable: true };
        db.transitionWorkerRun(runId, "failed", { finishedAt, error: failure });
        appendEvent(runId, "run.failed", { run_id: runId, ...failure });
      }
    } finally {
      clearTimeout(timeout);
      activeRuns.delete(runId);
      activeRunOwners.delete(runId);
    }
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    const serialized = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(serialized),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(serialized);
  };

  const fail = (res: ServerResponse, status: number, code: string, message: string, retryable = false, requestId = randomUUID()): void => {
    sendJson(res, status, { error: { code, message, retryable, request_id: requestId } });
  };

  const requireScope = (principal: WorkerPrincipal, scope: WorkerScope): void => {
    if (!hasScope(principal, scope)) throw new ApiFailure(403, "FORBIDDEN", "The credential does not grant this operation.");
  };

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const part of req) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new ApiFailure(413, "BODY_TOO_LARGE", "Request body exceeds the 1 MiB limit.");
      chunks.push(chunk);
    }
    if (!size) return {};
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new ApiFailure(400, "INVALID_JSON", "Request body must be valid JSON."); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ApiFailure(400, "INVALID_BODY", "Request body must be a JSON object.");
    }
    return parsed as Record<string, unknown>;
  };

  const ownSession = (id: string, principal: WorkerPrincipal): ReturnType<HarnessDB["getSession"]> => {
    const session = db.getSession(id);
    if (!session) throw new ApiFailure(404, "SESSION_NOT_FOUND", "Session does not exist.");
    if (session.owner_id !== principal.id && !hasScope(principal, "sessions:read:any")) {
      throw new ApiFailure(404, "SESSION_NOT_FOUND", "Session does not exist.");
    }
    return session;
  };

  const ownRun = (id: string, principal: WorkerPrincipal): Record<string, unknown> => {
    const run = db.getWorkerRun(id);
    if (!run) throw new ApiFailure(404, "RUN_NOT_FOUND", "Run does not exist.");
    if (String(run["owner_id"]) !== principal.id && !hasScope(principal, "runs:read:any")) {
      throw new ApiFailure(404, "RUN_NOT_FOUND", "Run does not exist.");
    }
    return run;
  };

  const streamEvents = async (req: IncomingMessage, res: ServerResponse, runId: string, afterId: number): Promise<void> => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 1000\n\n");
    let cursor = afterId;
    let lastHeartbeat = Date.now();
    let closed = false;
    res.on("close", () => { closed = true; });
    while (!closed && !res.destroyed) {
      const events = db.listWorkerRunEvents(runId, cursor, 200);
      for (const row of events) {
        const data = JSON.parse(row.payload_json) as Record<string, unknown>;
        const event: WorkerEvent = {
          id: String(row.id), run_id: row.run_id, type: row.event_type,
          timestamp: row.created_at, data,
        };
        res.write("id: " + event.id + "\n");
        res.write("event: " + event.type + "\n");
        res.write("data: " + JSON.stringify(event) + "\n\n");
        cursor = row.id;
        lastHeartbeat = Date.now();
      }
      const run = db.getWorkerRun(runId);
      if (run && TERMINAL_STATES.has(String(run["state"]) as RunState) && events.length === 0) break;
      if (Date.now() - lastHeartbeat > 15_000) {
        res.write(": keep-alive\n\n");
        lastHeartbeat = Date.now();
      }
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    if (!res.destroyed) res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, transport: "unix" | "http"): Promise<void> => {
    const requestId = randomUUID();
    try {
      const principal = authenticateRequest(req.headers, config.paths.state, transport);
      if (!principal) throw new ApiFailure(401, "UNAUTHENTICATED", "A valid scoped bearer credential is required.");
      const url = new URL(req.url ?? "/", "http://worker.local");
      const pathname = url.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && pathname === "/v1/health") {
        requireScope(principal, "capabilities:read");
        sendJson(res, 200, { status: "ok", api_version: WORKER_API_VERSION, started_at: startedAt, server_time: new Date().toISOString() });
        return;
      }

      if (method === "GET" && pathname === "/v1/capabilities") {
        requireScope(principal, "capabilities:read");
        const capabilities: WorkerCapabilities = {
          api_version: WORKER_API_VERSION,
          worker_version: options.workerVersion ?? VERSION,
          transports: ["unix", "http"],
          streaming: { protocol: "sse", durable: true, resumable: true, provider_chunks: false },
          features: ["sessions", "runs", "run_cancellation", "run_timeouts", "idempotency", "sse_resume", "sqlite_event_history", "mcp_tools", "mcp_inventory", "local_skills", "skill_inventory", "context_compaction"],
          permissions: [...principal.scopes],
          limits: {
            max_input_chars: MAX_INPUT_CHARS,
            max_client_instructions_chars: MAX_CLIENT_INSTRUCTIONS_CHARS,
            max_timeout_ms: MAX_TIMEOUT_MS,
            max_active_runs: MAX_CONCURRENT_RUNS,
            max_active_runs_per_credential: MAX_CONCURRENT_RUNS_PER_CREDENTIAL,
            max_run_submissions_per_minute: MAX_RUN_SUBMISSIONS_PER_MINUTE,
          },
        };
        sendJson(res, 200, capabilities);
        return;
      }

      if (method === "GET" && pathname === "/v1/mcp/servers") {
        requireScope(principal, "mcp:read");
        sendJson(res, 200, { servers: mcp.listServerStatus() });
        return;
      }

      if (method === "GET" && pathname === "/v1/skills") {
        requireScope(principal, "skills:read");
        const skills = await loadSkills(path.join(config.paths.workspace, "skills"));
        const inventory = await Promise.all(skills.map(async skill => {
          const raw = await fs.readFile(skill.path);
          return {
            name: skill.name, description: skill.description,
            path: path.relative(config.paths.workspace, skill.path).split(path.sep).join("/"),
            source: "worker-local", trust: "local",
            sha256: createHash("sha256").update(raw).digest("hex"),
          };
        }));
        sendJson(res, 200, { skills: inventory });
        return;
      }

      if (method === "GET" && pathname === "/v1/sessions") {
        requireScope(principal, "sessions:read");
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 30) || 30));
        const ownerId = hasScope(principal, "sessions:read:any") ? undefined : principal.id;
        const sessions: WorkerSession[] = db.listSessions(limit, ownerId).map(row => {
          const session = db.getSession(row.id)!;
          return { id: row.id, title: row.title, created_at: session.created_at, updated_at: row.updated_at, message_count: session.message_count };
        });
        sendJson(res, 200, { sessions });
        return;
      }

      if (method === "POST" && pathname === "/v1/sessions") {
        requireScope(principal, "sessions:write");
        const body = await readBody(req);
        const title = typeof body["title"] === "string" ? body["title"].trim().slice(0, 120) : "New session";
        const id = randomUUID();
        db.createSession(id, title || "New session", principal.id);
        const session = db.getSession(id)!;
        sendJson(res, 201, { session: { id, title: session.title, created_at: session.created_at, updated_at: session.updated_at, message_count: 0 } });
        return;
      }

      const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)$/);
      if (method === "GET" && sessionMatch) {
        requireScope(principal, "sessions:read");
        const session = ownSession(decodeURIComponent(sessionMatch[1]!), principal)!;
        const messages = db.getMessages(session.id).map(row => ({
          id: row.id, role: row.message.role, content: row.message.content,
          ...(row.message.name ? { name: row.message.name } : {}),
        }));
        sendJson(res, 200, {
          session: { id: session.id, title: session.title, created_at: session.created_at, updated_at: session.updated_at, message_count: session.message_count },
          messages,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/runs") {
        requireScope(principal, "runs:write");
        if (shuttingDown) throw new ApiFailure(503, "WORKER_SHUTTING_DOWN", "The Worker is shutting down; retry against the Worker after it restarts.", true);
        const body = await readBody(req);
        const input = typeof body["input"] === "string" ? body["input"] : "";
        const clientInstructions = typeof body["client_instructions"] === "string" ? body["client_instructions"] : undefined;
        if (!input.trim() || input.length > MAX_INPUT_CHARS) throw new ApiFailure(400, "INVALID_INPUT", "input must contain 1 to 100000 characters.");
        if (clientInstructions !== undefined && clientInstructions.length > MAX_CLIENT_INSTRUCTIONS_CHARS) {
          throw new ApiFailure(400, "INVALID_CLIENT_INSTRUCTIONS", "client_instructions cannot exceed 20000 characters.");
        }
        const timeoutMs = body["timeout_ms"] === undefined ? DEFAULT_TIMEOUT_MS : Number(body["timeout_ms"]);
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
          throw new ApiFailure(400, "INVALID_TIMEOUT", "timeout_ms must be an integer between 1000 and 600000.");
        }
        const requestedSession = typeof body["session_id"] === "string" ? body["session_id"] : undefined;
        const idempotencyKey = req.headers["idempotency-key"];
        if (Array.isArray(idempotencyKey) || (idempotencyKey !== undefined && (idempotencyKey.length < 1 || idempotencyKey.length > 128))) {
          throw new ApiFailure(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be between 1 and 128 characters.");
        }
        const requestHash = createHash("sha256").update(JSON.stringify([
          requestedSession ?? null, input, clientInstructions ?? null, timeoutMs,
        ])).digest("hex");
        if (idempotencyKey) {
          const previous = db.findWorkerRunByIdempotency(principal.id, idempotencyKey);
          if (previous) {
            if (previous["request_hash"] !== requestHash) throw new ApiFailure(409, "IDEMPOTENCY_CONFLICT", "This idempotency key was already used with a different request.");
            sendJson(res, 200, { run: toPublicRun(previous) });
            return;
          }
        }

        admitRun(principal);

        let sessionId = requestedSession;
        if (sessionId) {
          const session = ownSession(sessionId, principal)!;
          sessionId = session.id;
        } else {
          sessionId = randomUUID();
          db.createSession(sessionId, input.slice(0, 90), principal.id);
        }
        const runId = randomUUID();
        const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
        try {
          db.createWorkerRun({
            id: runId, sessionId, ownerId: principal.id, timeoutAt,
            ...(idempotencyKey ? { idempotencyKey } : {}), requestHash,
          });
        } catch (error) {
          if (idempotencyKey) {
            const previous = db.findWorkerRunByIdempotency(principal.id, idempotencyKey);
            if (previous && previous["request_hash"] === requestHash) {
              sendJson(res, 200, { run: toPublicRun(previous) });
              return;
            }
          }
          throw error;
        }
        appendEvent(runId, "run.accepted", { run_id: runId, session_id: sessionId });
        recordRunSubmission(principal.id);
        const task = executeRun(runId, sessionId, principal.id, input, clientInstructions, timeoutMs);
        activeRunTasks.add(task);
        void task.finally(() => activeRunTasks.delete(task)).catch(() => undefined);
        const created = db.getWorkerRun(runId)!;
        res.setHeader("location", "/v1/runs/" + runId);
        sendJson(res, 202, { run: toPublicRun(created) });
        return;
      }

      const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/);
      const eventMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/events$/);
      const cancelMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/cancel$/);

      if (method === "GET" && runMatch) {
        requireScope(principal, "runs:read");
        const run = ownRun(decodeURIComponent(runMatch[1]!), principal);
        sendJson(res, 200, { run: toPublicRun(run) });
        return;
      }

      if (method === "GET" && eventMatch) {
        requireScope(principal, "runs:read");
        const run = ownRun(decodeURIComponent(eventMatch[1]!), principal);
        const rawCursor = req.headers["last-event-id"] ?? url.searchParams.get("after") ?? "0";
        const cursor = Number(rawCursor);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ApiFailure(400, "INVALID_EVENT_CURSOR", "Last-Event-ID must be a non-negative event ID.");
        await streamEvents(req, res, String(run["id"]), cursor);
        return;
      }

      if (method === "POST" && cancelMatch) {
        requireScope(principal, "runs:cancel");
        const runId = decodeURIComponent(cancelMatch[1]!);
        const run = db.getWorkerRun(runId);
        if (!run || (String(run["owner_id"]) !== principal.id && !hasScope(principal, "runs:cancel:any"))) {
          throw new ApiFailure(404, "RUN_NOT_FOUND", "Run does not exist.");
        }
        const state = String(run["state"]) as RunState;
        if (!TERMINAL_STATES.has(state)) {
          const controller = activeRuns.get(String(run["id"]));
          if (controller) {
            appendEvent(String(run["id"]), "run.cancel_requested", { run_id: run["id"] });
            controller.abort(new Error("Cancelled by client."));
          }
        }
        sendJson(res, 202, { run_id: run["id"], state: state === "queued" || state === "running" ? "cancelling" : state });
        return;
      }

      throw new ApiFailure(404, "NOT_FOUND", "The requested Worker API resource does not exist.");
    } catch (error) {
      if (res.headersSent) {
        if (!res.destroyed) res.end();
        return;
      }
      if (error instanceof ApiFailure) {
        fail(res, error.status, error.code, error.message, error.retryable, requestId);
      } else {
        fail(res, 500, "INTERNAL_ERROR", redactSecrets(error instanceof Error ? error.message : String(error), config), true, requestId);
      }
    }
  };

  const unixServer = createServer((req, res) => { void handle(req, res, "unix"); });
  const httpHandler = (req: IncomingMessage, res: ServerResponse) => { void handle(req, res, "http"); };
  const httpServer: Server = isLoopback
    ? createServer(httpHandler)
    : createHttpsServer({
        cert: await fs.readFile(workerConfig.tlsCertFile),
        key: await fs.readFile(workerConfig.tlsKeyFile),
      }, httpHandler);

  // Consume the one-time enrollment token before either Worker API listener can
  // accept a run whose child processes would inherit the parent environment.
  let controlPlaneAgent: WorkerControlPlaneAgent | undefined;
  let assignmentAgent: WorkerAssignmentAgent | undefined;
  let activeAssignments=0;
  if (config.controlPlane?.enabled) {
    try {
      controlPlaneAgent = await startWorkerControlPlaneAgent(
        config,
        ()=>activeRuns.size+activeAssignments,
        Boolean(secretResolver?.validate),
        secretResolver?.validate ? async assignment => {
          if(!assignment.secret_ref_id) return;
          await secretResolver!.validate!(
            assignment.secret_ref_id,
            {workerId:assignment.worker_id,modelProfileId:assignment.profile_id,purpose:"model_provider"},
          );
        } : undefined,
      );
    } catch {
      // A fleet-control-plane outage or optional probe failure must not stop
      // the local Worker from serving its existing API.
      console.warn("[harness-worker] Control-plane agent could not start; local Worker service remains available.");
    }
  }
  let boundHttpAddress = (isLoopback ? "http://" : "https://") + host + ":" + workerConfig.httpPort;
  try {
    await listen(unixServer, socketPath);
    await fs.chmod(socketPath, 0o600);
    await listen(httpServer, workerConfig.httpPort, host);
    const address = httpServer.address();
    if (address && typeof address === "object") boundHttpAddress = (isLoopback ? "http://" : "https://") + host + ":" + address.port;
  } catch (error) {
    if (controlPlaneAgent) await controlPlaneAgent.close();
    if(computerManager && managedComputerID) {
      try { await computerManager.stop(managedComputerID); } catch {}
    }
    await closeServer(unixServer);
    await fs.rm(socketPath, { force: true });
    throw error;
  }

  if(config.controlPlane?.enabled && computerManager) {
    try {
      assignmentAgent=await startWorkerAssignmentAgent({
        config,
        computerManager,
        runtimeFactory:(signal,executor,workspaceRoot)=>runtimeFactory(signal,executor,workspaceRoot),
        onActiveChange:active=>{activeAssignments=active;},
      });
    } catch {
      console.warn("[harness-worker] Assignment scheduler could not start; no Server Assignments will be claimed.");
    }
  } else if(config.controlPlane?.enabled) {
    console.warn("[harness-worker] Managed Computer manager is unavailable; refusing to claim Server Assignments.");
  }

  let closed = false;
  return {
    socketPath,
    httpAddress: boundHttpAddress,
    async close() {
      if (closed) return;
      closed = true;
      shuttingDown = true;
      if (assignmentAgent) await assignmentAgent.close();
      if (controlPlaneAgent) await controlPlaneAgent.close();
      for (const controller of activeRuns.values()) controller.abort(new Error("Worker is shutting down."));
      // Let abort-aware model/shell work settle before the CLI closes SQLite and MCP.
      await Promise.allSettled([...activeRunTasks]);
      if(computerManager && managedComputerID) {
        try { await computerManager.stop(managedComputerID); }
        catch { console.warn("[harness-worker] Managed Computer could not be stopped cleanly."); }
      }
      await Promise.all([closeServer(unixServer), closeServer(httpServer)]);
      await fs.rm(socketPath, { force: true });
    },
  };
}

function toPublicRun(row: Record<string, unknown>): WorkerRun {
  const result = row["result_json"] ? JSON.parse(String(row["result_json"])) as WorkerRun["result"] : null;
  const error = row["error_json"] ? JSON.parse(String(row["error_json"])) as WorkerRun["error"] : null;
  return {
    id: String(row["id"]), session_id: String(row["session_id"]), state: String(row["state"]) as RunState,
    created_at: String(row["created_at"]), updated_at: String(row["updated_at"]),
    started_at: row["started_at"] ? String(row["started_at"]) : null,
    finished_at: row["finished_at"] ? String(row["finished_at"]) : null,
    timeout_at: row["timeout_at"] ? String(row["timeout_at"]) : null,
    result, error,
  };
}

function redactSecrets(value: string, config: HarnessConfig): string {
  let result = value;
  const secrets = [
    config.model.apiKey, config.embeddings.apiKey,
    ...Object.values(config.mcp.servers).flatMap(server => [
      ...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {}),
    ]),
  ].filter(secret => secret.length >= 4);
  for (const secret of secrets) result = result.split(secret).join("[REDACTED]");
  result = result.replace(/Bearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [REDACTED]");
  result = result.replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
  return result;
}

function redactEventData(data: Record<string, unknown>, config: HarnessConfig): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    safe[key] = typeof value === "string" ? redactSecrets(value, config) : value;
  }
  return safe;
}

function listen(server: Server, portOrPath: number | string, host?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    if (typeof portOrPath === "string") server.listen(portOrPath);
    else server.listen(portOrPath, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
  });
}

// Delayed import keeps service types independent of runtime construction in tests.
function requireAgentRuntime(): typeof AgentRuntime {
  return AgentRuntimeImport;
}
import { AgentRuntime as AgentRuntimeImport } from "../agent/runtime.js";
