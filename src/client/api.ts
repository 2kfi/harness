import type { IncomingMessage } from "node:http";
import { WorkerTransport, parseSseStream } from "./transport.js";
import type {
  CreateRunRequest,
  JsonObject,
  SseEvent,
  WorkerCapabilities,
  WorkerClientOptions,
  WorkerHealth,
  WorkerRun,
  WorkerSession,
} from "./types.js";

export class WorkerApiClient {
  private readonly transport: WorkerTransport;
  readonly connectionKey: string;

  constructor(options: WorkerClientOptions & { connectionKey?: string }) {
    this.transport = new WorkerTransport(options);
    this.connectionKey = options.connectionKey ?? options.url ?? options.socketPath ?? "worker";
  }

  async listAgents(signal?: AbortSignal): Promise<JsonObject[]> {
    const result = await this.transport.requestJson<unknown>("GET", "/agents", undefined, {}, signal);
    return readArray(result, "agents").filter(isRecord);
  }

  health(signal?: AbortSignal): Promise<WorkerHealth> {
    return this.transport.requestJson<WorkerHealth>("GET", "/health", undefined, {}, signal);
  }

  capabilities(signal?: AbortSignal): Promise<WorkerCapabilities> {
    return this.transport.requestJson<WorkerCapabilities>("GET", "/capabilities", undefined, {}, signal);
  }

  async listSessions(limit = 30, signal?: AbortSignal): Promise<WorkerSession[]> {
    const result = await this.transport.requestJson<unknown>("GET", "/sessions?limit=" + encodeURIComponent(String(limit)), undefined, {}, signal);
    const items = readArray(result, "sessions");
    return items.map(normalizeSession).filter((item): item is WorkerSession => Boolean(item));
  }

  async createSession(title = "Harness session", signal?: AbortSignal): Promise<WorkerSession> {
    const result = await this.transport.requestJson<unknown>("POST", "/sessions", { title }, {}, signal);
    const session = normalizeSession(unwrapRecord(result, "session"));
    if (!session) throw new Error("Worker created a session without returning its ID.");
    return session;
  }

  async getSession(sessionId: string, signal?: AbortSignal): Promise<JsonObject> {
    const result = await this.transport.requestJson<unknown>(
      "GET",
      "/sessions/" + encodeURIComponent(sessionId),
      undefined,
      {},
      signal,
    );
    return unwrapRecord(result, "session_record");
  }

  async createRun(request: CreateRunRequest, signal?: AbortSignal): Promise<WorkerRun> {
    const body: JsonObject = { session_id: request.session_id, input: request.input };
    if (request.agent) body["agent"] = request.agent;
    if (request.client_instructions?.trim()) body["client_instructions"] = request.client_instructions.trim();
    if (request.timeout_ms !== undefined) body["timeout_ms"] = request.timeout_ms;
    const result = await this.transport.requestJson<unknown>(
      "POST",
      "/runs",
      body,
      { "Idempotency-Key": request.idempotencyKey },
      signal,
    );
    const run = normalizeRun(unwrapRecord(result, "run"));
    if (!run) throw new Error("Worker accepted a run without returning its ID.");
    return run;
  }

  async listChildRuns(parentRunId: string, signal?: AbortSignal): Promise<WorkerRun[]> {
    const result = await this.transport.requestJson<unknown>(
      "GET", "/runs/" + encodeURIComponent(parentRunId) + "/children", undefined, {}, signal,
    );
    return readArray(result, "children").map(normalizeRun).filter((run): run is WorkerRun => Boolean(run));
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<WorkerRun> {
    const result = await this.transport.requestJson<unknown>("GET", "/runs/" + encodeURIComponent(runId), undefined, {}, signal);
    const run = normalizeRun(unwrapRecord(result, "run"));
    if (!run) throw new Error("Worker returned a run without an ID.");
    return run;
  }

  cancelRun(runId: string, signal?: AbortSignal): Promise<unknown> {
    return this.transport.requestJson("POST", "/runs/" + encodeURIComponent(runId) + "/cancel", {}, {}, signal);
  }

  async *streamRunEvents(runId: string, lastEventId?: string, signal?: AbortSignal): AsyncGenerator<SseEvent> {
    const response: IncomingMessage = await this.transport.openEventStream(
      "/runs/" + encodeURIComponent(runId) + "/events",
      lastEventId,
      signal,
    );
    yield* parseSseStream(response);
  }
}

export function normalizeSession(value: unknown): WorkerSession | undefined {
  if (!isRecord(value)) return undefined;
  const id = stringField(value, "id");
  if (!id) return undefined;
  return { ...value, id } as WorkerSession;
}

export function normalizeRun(value: unknown): WorkerRun | undefined {
  if (!isRecord(value)) return undefined;
  const id = stringField(value, "id");
  if (!id) return undefined;
  return { ...value, id } as WorkerRun;
}

export function readArray(value: unknown, key: string): unknown[] {
  if (!isRecord(value)) return [];
  if (Array.isArray(value[key])) return value[key] as unknown[];
  if (isRecord(value["data"])) return readArray(value["data"], key);
  if (isRecord(value["result"])) return readArray(value["result"], key);
  return [];
}

export function unwrapRecord(value: unknown, key: string): JsonObject {
  if (!isRecord(value)) return {};
  if (key !== "session_record" && isRecord(value[key])) return value[key] as JsonObject;
  if (isRecord(value["data"])) return unwrapRecord(value["data"], key);
  if (isRecord(value["result"])) return unwrapRecord(value["result"], key);
  return value;
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}
