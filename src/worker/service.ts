import fs from "node:fs/promises";
import path from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isIP } from "node:net";
import { randomUUID, createHash } from "node:crypto";
import type { HarnessConfig } from "../config.js";
import type { HarnessDB } from "../db.js";
import type { OpenAICompatibleProvider } from "../providers/openai-compatible.js";
import type { AgentRunOptions, AgentRunResult, AgentRuntime } from "../agent/runtime.js";
import type { MCPClientHub } from "../mcp/client.js";
import { loadSkills } from "../skills/loader.js";
import { canDelegate, getAgentProfile, intersectAgentTools, listAgentProfiles, type AgentToolGroup } from "../agent/agents.js";
import { VERSION } from "../version.js";
import { authenticateRequest, hasScope } from "./auth.js";
import { WORKER_API_VERSION, type RunState, type WorkerCapabilities, type WorkerEvent, type WorkerPrincipal, type WorkerRun, type WorkerScope, type WorkerSession } from "./types.js";

const MAX_BODY_BYTES = 1_048_576;
const MAX_INPUT_CHARS = 100_000;
const MAX_CLIENT_INSTRUCTIONS_CHARS = 20_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_CONCURRENT_RUNS = 8;
const MAX_CONCURRENT_RUNS_PER_CREDENTIAL = 2;
const MAX_RUN_SUBMISSIONS_PER_MINUTE = 10;
const MAX_AGENT_TASKS_PER_PARENT = 4;
const MAX_AGENT_TIMEOUT_MS = 120_000;
const RUN_SUBMISSION_WINDOW_MS = 60_000;
const TERMINAL_STATES = new Set<RunState>(["completed", "failed", "cancelled"]);

type RuntimeRunner = Pick<AgentRuntime, "run">;
export type WorkerRuntimeFactory = () => RuntimeRunner;

export interface WorkerServiceOptions {
  runtimeFactory?: WorkerRuntimeFactory;
  workerVersion?: string;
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
  provider: OpenAICompatibleProvider,
  mcp: MCPClientHub,
  options: WorkerServiceOptions = {},
): Promise<WorkerService> {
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

  const socketPath = path.resolve(workerConfig.socketPath);
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  await fs.rm(socketPath, { force: true });

  const activeRuns = new Map<string, AbortController>();
  const activeRunOwners = new Map<string, string>();
  const activeRunTasks = new Set<Promise<void>>();
  const runSubmissionTimes = new Map<string, number[]>();
  let shuttingDown = false;
  const startedAt = new Date().toISOString();
  const runtimeFactory = options.runtimeFactory ?? (() => new (requireAgentRuntime())(config, db, provider, mcp));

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
    agentName = "build",
    parentRunId?: string,
    depth = 0,
    allowedToolGroups?: readonly AgentToolGroup[],
    parentSignal?: AbortSignal,
    inputContent?: import("../types.js").MessageContent,
  ): Promise<void> => {
    const controller = new AbortController();
    const abortFromParent = () => controller.abort(parentSignal?.reason ?? new Error("Parent agent was cancelled."));
    if (parentSignal?.aborted) abortFromParent();
    else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
    activeRuns.set(runId, controller);
    activeRunOwners.set(runId, ownerId);
    let timedOut = false;
    const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Run deadline exceeded."));
    }, timeoutMs);
    try {
      db.transitionWorkerRun(runId, "running", { startedAt: new Date().toISOString() });
      appendEvent(runId, "run.started", { run_id: runId, session_id: sessionId, deadline_at: timeoutAt });
      const runtime = runtimeFactory();
      const runOptions: AgentRunOptions = {
        signal: controller.signal,
        agentName,
        ...(config.agent.models?.[agentName] ? { model: config.agent.models[agentName] } : {}),
        agentDepth: depth,
        ...(allowedToolGroups ? { allowedToolGroups } : {}),
        ...(clientInstructions ? { clientInstructions } : {}),
        delegateTask: (childAgent, childInput, waitForCompletion) => startChildTask(
          runId, ownerId, agentName, depth, allowedToolGroups ?? getAgentProfile(agentName)!.allowedToolGroups,
          childAgent, childInput, waitForCompletion, timeoutMs, controller.signal,
        ),
        getChildTaskStatus: async childRunId => {
          const child = db.getWorkerRun(childRunId);
          if (!child || String(child["parent_run_id"] ?? "") !== runId) {
            throw new Error("The requested run is not a child task of this agent.");
          }
          const childResult = child["result_json"] ? JSON.parse(String(child["result_json"])) as Record<string, unknown> : undefined;
          return {
            runId: childRunId,
            agentName: String(child["agent_name"] ?? "unknown"),
            state: String(child["state"]),
            ...(typeof childResult?.["text"] === "string" ? { text: String(childResult["text"]) } : {}),
          };
        },
        onEvent: event => appendEvent(runId, event.type, redactEventData(event.data, config)),
      };
      if (inputContent) runOptions.inputContent = inputContent;
      const result: AgentRunResult = await runtime.run(input, sessionId, runOptions);
      if (timedOut) throw new Error("Run deadline exceeded.");
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Run cancelled.");
      const resultPayload: Record<string, unknown> = {
        text: redactSecrets(result.text, config),
        tool_calls: result.toolCalls,
        ...(result.promptTokens !== undefined ? { prompt_tokens: result.promptTokens } : {}),
        ...(result.completionTokens !== undefined ? { completion_tokens: result.completionTokens } : {}),
        ...(result.metrics ? { metrics: {
          model: result.metrics.model,
          route: result.metrics.route,
          duration_ms: result.metrics.durationMs,
          tool_failures: result.metrics.toolFailures,
          repeated_tool_calls: result.metrics.repeatedToolCalls,
          retrieval_hits: result.metrics.retrievalHits,
        } } : {}),
      };
      db.transitionWorkerRun(runId, "completed", { finishedAt: new Date().toISOString(), result: resultPayload, error: null });
      if (parentRunId) appendEvent(parentRunId, "agent.completed", { run_id: runId, parent_run_id: parentRunId, agent: agentName, text: resultPayload["text"] });
      appendEvent(runId, "run.completed", {
        run_id: runId, tool_calls: result.toolCalls,
        ...(result.promptTokens !== undefined ? { prompt_tokens: result.promptTokens } : {}),
        ...(result.completionTokens !== undefined ? { completion_tokens: result.completionTokens } : {}),
        ...(result.metrics ? { model: result.metrics.model, duration_ms: result.metrics.durationMs } : {}),
      });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      if (timedOut) {
        const failure = { code: "RUN_TIMEOUT", message: "The run exceeded its configured time limit.", retryable: true };
        db.transitionWorkerRun(runId, "failed", { finishedAt, error: failure });
        if (parentRunId) appendEvent(parentRunId, "agent.failed", { run_id: runId, parent_run_id: parentRunId, agent: agentName, ...failure });
        appendEvent(runId, "run.failed", { run_id: runId, ...failure });
      } else if (controller.signal.aborted) {
        db.transitionWorkerRun(runId, "cancelled", { finishedAt, error: null });
        if (parentRunId) appendEvent(parentRunId, "agent.failed", { run_id: runId, parent_run_id: parentRunId, agent: agentName, state: "cancelled" });
        appendEvent(runId, "run.cancelled", { run_id: runId });
      } else {
        const failure = { code: "RUNTIME_ERROR", message: safeError(error), retryable: true };
        db.transitionWorkerRun(runId, "failed", { finishedAt, error: failure });
        if (parentRunId) appendEvent(parentRunId, "agent.failed", { run_id: runId, parent_run_id: parentRunId, agent: agentName, ...failure });
        appendEvent(runId, "run.failed", { run_id: runId, ...failure });
      }
    } finally {
      clearTimeout(timeout);
      parentSignal?.removeEventListener("abort", abortFromParent);
      activeRuns.delete(runId);
      activeRunOwners.delete(runId);
    }
  };

  const startChildTask = async (
    parentRunId: string,
    ownerId: string,
    parentAgentName: string,
    parentDepth: number,
    parentGroups: readonly AgentToolGroup[],
    childAgentName: string,
    input: string,
    waitForCompletion: boolean,
    parentTimeoutMs: number,
    parentSignal: AbortSignal,
  ): Promise<{ runId: string; agentName: string; state: string; text?: string }> => {
    const parentProfile = getAgentProfile(parentAgentName);
    const childProfile = getAgentProfile(childAgentName);
    if (!parentProfile || !canDelegate(parentProfile, parentDepth)) {
      throw new ApiFailure(403, "AGENT_DELEGATION_DENIED", "This agent profile cannot delegate at the current depth.");
    }
    if (!childProfile || childProfile.mode !== "subagent") {
      throw new ApiFailure(400, "INVALID_SUBAGENT", "Only registered specialist subagents may be delegated.");
    }
    if (!input.trim() || input.length > 20_000) {
      throw new ApiFailure(400, "INVALID_AGENT_TASK", "A delegated task must contain 1 to 20000 characters.");
    }
    if (parentSignal.aborted) throw parentSignal.reason ?? new Error("Parent agent was cancelled.");
    const existingChildren = db.listChildWorkerRuns(parentRunId);
    if (existingChildren.length >= MAX_AGENT_TASKS_PER_PARENT) {
      throw new ApiFailure(429, "AGENT_TASK_LIMIT", "This parent run has reached its child-agent limit.", true);
    }
    if (activeRuns.size >= MAX_CONCURRENT_RUNS) {
      throw new ApiFailure(429, "RUN_LIMIT_EXCEEDED", "The Worker has no capacity for another child agent.", true);
    }

    const childGroups = intersectAgentTools(parentGroups, childProfile.allowedToolGroups);
    const childSessionId = randomUUID();
    const childRunId = randomUUID();
    const childTimeoutMs = Math.max(1_000, Math.min(parentTimeoutMs, MAX_AGENT_TIMEOUT_MS));
    const childTimeoutAt = new Date(Date.now() + childTimeoutMs).toISOString();
    db.createSession(childSessionId, "[" + childProfile.name + "] " + input.slice(0, 70), ownerId);
    db.createWorkerRun({
      id: childRunId, sessionId: childSessionId, ownerId, timeoutAt: childTimeoutAt,
      requestHash: createHash("sha256").update(input).digest("hex"),
      parentRunId, agentName: childProfile.name, depth: parentDepth + 1,
    });
    appendEvent(childRunId, "run.accepted", { run_id: childRunId, session_id: childSessionId, agent: childProfile.name, parent_run_id: parentRunId });
    appendEvent(parentRunId, "agent.started", redactEventData({ run_id: childRunId, session_id: childSessionId, agent: childProfile.name, task: input }, config));

    const childTask = executeRun(
      childRunId, childSessionId, ownerId, input, undefined, childTimeoutMs,
      childProfile.name, parentRunId, parentDepth + 1, childGroups, parentSignal,
    );
    activeRunTasks.add(childTask);
    void childTask.finally(() => activeRunTasks.delete(childTask)).catch(() => undefined);
    if (waitForCompletion) await childTask;
    const child = db.getWorkerRun(childRunId);
    if (!child) throw new Error("Child agent run disappeared from Worker storage.");
    const result = child["result_json"] ? JSON.parse(String(child["result_json"])) as Record<string, unknown> : undefined;
    return {
      runId: childRunId,
      agentName: childProfile.name,
      state: String(child["state"]),
      ...(waitForCompletion && typeof result?.["text"] === "string" ? { text: String(result["text"]) } : {}),
    };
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

  const logInternalFailure = (fields: Record<string, unknown>): void => {
    console.error(JSON.stringify({ level: "error", component: "worker", ...fields }));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, transport: "unix" | "http"): Promise<void> => {
    const requestId = randomUUID();
    res.setHeader("x-request-id", requestId);
    const method = req.method ?? "GET";
    const pathname = (() => { try { return new URL(req.url ?? "/", "http://worker.local").pathname; } catch { return "/"; } })();
    let principalId = "anonymous";
    try {
      const principal = authenticateRequest(req.headers, config.paths.state, transport);
      if (!principal) throw new ApiFailure(401, "UNAUTHENTICATED", "A valid scoped bearer credential is required.");
      principalId = principal.id;
      const url = new URL(req.url ?? "/", "http://worker.local");
      // pathname/method already computed above

      if (method === "GET" && pathname === "/v1/health") {
        requireScope(principal, "capabilities:read");
        sendJson(res, 200, {
          status: "ok",
          api_version: WORKER_API_VERSION,
          worker_version: options.workerVersion ?? VERSION,
          active_runs: activeRuns.size,
          started_at: startedAt,
          server_time: new Date().toISOString(),
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/capabilities") {
        requireScope(principal, "capabilities:read");
        const capabilities: WorkerCapabilities = {
          api_version: WORKER_API_VERSION,
          worker_version: options.workerVersion ?? VERSION,
          transports: ["unix", "http"],
          streaming: { protocol: "sse", durable: true, resumable: true, provider_chunks: false },
          features: ["sessions", "runs", "run_cancellation", "run_timeouts", "idempotency", "sse_resume", "sqlite_event_history", "mcp_tools", "mcp_inventory", "local_skills", "skill_inventory", "context_compaction", "agent_profiles", "agent_delegation", "child_runs", "background_agents", "agent_tool_permissions", "agent_model_profiles", "model_routing", "multimodal_input", "run_metrics", "retrieval_rerank", "query_transform"],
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

      if (method === "GET" && pathname === "/v1/agents") {
        requireScope(principal, "capabilities:read");
        sendJson(res, 200, { agents: listAgentProfiles().map(profile => ({ ...profile, model: config.agent.models?.[profile.name] ?? config.model.name })) });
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
        const inputContent = parseInputContent(body["content"]);
        const inputText = input || contentText(inputContent);
        const clientInstructions = typeof body["client_instructions"] === "string" ? body["client_instructions"] : undefined;
        if (!inputText.trim() || inputText.length > MAX_INPUT_CHARS) throw new ApiFailure(400, "INVALID_INPUT", "input must contain 1 to 100000 characters.");
        if (clientInstructions !== undefined && clientInstructions.length > MAX_CLIENT_INSTRUCTIONS_CHARS) {
          throw new ApiFailure(400, "INVALID_CLIENT_INSTRUCTIONS", "client_instructions cannot exceed 20000 characters.");
        }
        const timeoutMs = body["timeout_ms"] === undefined ? DEFAULT_TIMEOUT_MS : Number(body["timeout_ms"]);
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
          throw new ApiFailure(400, "INVALID_TIMEOUT", "timeout_ms must be an integer between 1000 and 600000.");
        }
        const requestedSession = typeof body["session_id"] === "string" ? body["session_id"] : undefined;
        const requestedAgent = typeof body["agent"] === "string" ? body["agent"] : "build";
        const rootProfile = getAgentProfile(requestedAgent);
        if (!rootProfile || rootProfile.mode !== "primary") throw new ApiFailure(400, "INVALID_AGENT", "Run agent must be a registered primary profile.");
        const idempotencyKey = req.headers["idempotency-key"];
        if (Array.isArray(idempotencyKey) || (idempotencyKey !== undefined && (idempotencyKey.length < 1 || idempotencyKey.length > 128))) {
          throw new ApiFailure(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be between 1 and 128 characters.");
        }
        const requestHash = createHash("sha256").update(JSON.stringify([
          requestedSession ?? null, inputText, clientInstructions ?? null, timeoutMs, requestedAgent, inputContent ? "[multimodal]" : null,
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
          db.createSession(sessionId, inputText.slice(0, 90), principal.id);
        }
        const runId = randomUUID();
        const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
        try {
          db.createWorkerRun({
            id: runId, sessionId, ownerId: principal.id, timeoutAt,
            ...(idempotencyKey ? { idempotencyKey } : {}), requestHash, agentName: requestedAgent, depth: 0,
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
        const task = executeRun(runId, sessionId, principal.id, inputText, clientInstructions, timeoutMs, requestedAgent, undefined, 0, rootProfile.allowedToolGroups, undefined, inputContent ?? undefined);
        activeRunTasks.add(task);
        void task.finally(() => activeRunTasks.delete(task)).catch(() => undefined);
        const created = db.getWorkerRun(runId)!;
        res.setHeader("location", "/v1/runs/" + runId);
        sendJson(res, 202, { run: toPublicRun(created) });
        return;
      }

      const childrenMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/children$/);
      const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/);
      const eventMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/events$/);
      const cancelMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/cancel$/);

      if (method === "GET" && childrenMatch) {
        requireScope(principal, "runs:read");
        const parent = ownRun(decodeURIComponent(childrenMatch[1]!), principal);
        const children = db.listChildWorkerRuns(String(parent["id"])).map(toPublicRun);
        sendJson(res, 200, { parent_run_id: parent["id"], children });
        return;
      }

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
        const message = safeError(error);
        logInternalFailure({ request_id: requestId, method, path: pathname, transport, principal: principalId, code: "INTERNAL_ERROR", message });
        if (!res.destroyed) res.end();
        return;
      }
      if (error instanceof ApiFailure) {
        if (error.status >= 500) {
          logInternalFailure({ request_id: requestId, method, path: pathname, transport, principal: principalId, code: error.code, message: redactSecrets(error.message, config) });
        }
        fail(res, error.status, error.code, error.message, error.retryable, requestId);
      } else {
        const message = safeError(error);
        logInternalFailure({ request_id: requestId, method, path: pathname, transport, principal: principalId, code: "INTERNAL_ERROR", message });
        fail(res, 500, "INTERNAL_ERROR", message, true, requestId);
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
  await listen(unixServer, socketPath);
  let boundHttpAddress = (isLoopback ? "http://" : "https://") + host + ":" + workerConfig.httpPort;
  try {
    await fs.chmod(socketPath, 0o600);
    await listen(httpServer, workerConfig.httpPort, host);
    const address = httpServer.address();
    if (address && typeof address === "object") boundHttpAddress = (isLoopback ? "http://" : "https://") + host + ":" + address.port;
  } catch (error) {
    await closeServer(unixServer);
    await fs.rm(socketPath, { force: true });
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    httpAddress: boundHttpAddress,
    async close() {
      if (closed) return;
      closed = true;
      shuttingDown = true;
      for (const controller of activeRuns.values()) controller.abort(new Error("Worker is shutting down."));
      // Let abort-aware model/shell work settle before the CLI closes SQLite and MCP.
      await Promise.allSettled([...activeRunTasks]);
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
    ...(row["parent_run_id"] ? { parent_run_id: String(row["parent_run_id"]) } : { parent_run_id: null }),
    agent_name: String(row["agent_name"] ?? "build"),
    depth: Number(row["depth"] ?? 0),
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

function parseInputContent(value: unknown): import("../types.js").MessageContent | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ApiFailure(400, "INVALID_INPUT", "content must be an array of message parts when provided.");
  if (value.length === 0 || value.length > 16) throw new ApiFailure(400, "INVALID_INPUT", "content must contain 1 to 16 parts.");
  const parts: import("../types.js").MessageContentPart[] = [];
  let total = 0;
  for (const part of value) {
    if (!part || typeof part !== "object" || Array.isArray(part)) throw new ApiFailure(400, "INVALID_INPUT", "Each content part must be an object.");
    const p = part as Record<string, unknown>;
    if (p["type"] === "text" && typeof p["text"] === "string") {
      total += p["text"].length;
      if (p["text"].length > MAX_INPUT_CHARS) throw new ApiFailure(400, "INVALID_INPUT", "Text content part is too large.");
      parts.push({ type: "text", text: p["text"] });
    } else if (p["type"] === "image_url" && p["image_url"] && typeof p["image_url"] === "object") {
      const img = p["image_url"] as Record<string, unknown>;
      const url = typeof img["url"] === "string" ? img["url"] : "";
      if (!url || url.length > 2_000_000) throw new ApiFailure(400, "INVALID_INPUT", "image_url.url is required and must be bounded.");
      // Allow data URLs and http(s) URLs only; no file: or other schemes.
      if (!/^(data:image\/[a-z0-9.+-]+;base64,|https?:\/\/)/i.test(url)) {
        throw new ApiFailure(400, "INVALID_INPUT", "image_url.url must be a data:image/*;base64 URL or an http(s) URL.");
      }
      const detail = img["detail"] === "low" || img["detail"] === "high" || img["detail"] === "auto" ? img["detail"] : undefined;
      parts.push({ type: "image_url", image_url: { url, ...(detail ? { detail } : {}) } });
    } else {
      throw new ApiFailure(400, "INVALID_INPUT", "Unsupported content part type. Use text or image_url.");
    }
  }
  if (total > MAX_INPUT_CHARS) throw new ApiFailure(400, "INVALID_INPUT", "Combined text content is too large.");
  return parts;
}

function contentText(content: import("../types.js").MessageContent | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content.map(part => part.type === "text" ? part.text : "[image]").join("\n");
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
