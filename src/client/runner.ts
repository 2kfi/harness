import { randomUUID } from "node:crypto";
import { WorkerApiClient, isRecord, normalizeSession, stringField } from "./api.js";
import { followRunEvents } from "./events.js";
import type { JsonObject, SseEvent, WorkerRun, WorkerSession } from "./types.js";

export interface RunTaskOptions {
  sessionId?: string;
  clientInstructions?: string;
  timeoutMs?: number;
  agent?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  onRunAccepted?: (run: WorkerRun, session: WorkerSession) => void | Promise<void>;
  onText?: (text: string) => void;
  onTool?: (name: string, state: string, details?: unknown) => void;
  onApproval?: (details: JsonObject) => void;
  onEvent?: (event: SseEvent) => void;
  onConnection?: (connected: boolean, error?: unknown, attempt?: number) => void;
}

export interface RunTaskResult {
  session: WorkerSession;
  run: WorkerRun;
}

/** Submit and follow a Worker run. No prompt construction, inference, or tool execution happens here. */
export async function runTask(
  api: WorkerApiClient,
  input: string,
  options: RunTaskOptions = {},
): Promise<RunTaskResult> {
  const session = options.sessionId
    ? normalizeSession((await api.getSession(options.sessionId, options.signal))["session"])
    : await api.createSession("Harness client", options.signal);
  if (!session) throw new Error("Worker session response did not contain a session ID.");

  const run = await api.createRun({
    session_id: session.id,
    input,
    ...(options.agent ? { agent: options.agent } : {}),
    idempotencyKey: options.idempotencyKey ?? randomUUID(),
    ...(options.clientInstructions?.trim() ? { client_instructions: options.clientInstructions.trim() } : {}),
    ...(options.timeoutMs !== undefined ? { timeout_ms: options.timeoutMs } : {}),
  }, options.signal);
  await options.onRunAccepted?.(run, session);

  let streamedText = "";
  const finalRun = await followRunEvents(api, run.id, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onConnection ? { onConnection: options.onConnection } : {}),
    onEvent: event => {
      options.onEvent?.(event);
      const payload = parseEvent(event);
      const details = isRecord(payload["data"]) ? payload["data"] as JsonObject : payload;
      const type = stringField(payload, "type") ?? event.event;
      const normalized = type.toLowerCase();

      if (normalized === "message.delta" || normalized === "assistant.message") {
        const delta = stringField(details, "delta") ?? stringField(details, "text") ?? stringField(details, "content");
        if (delta) {
          streamedText += delta;
          options.onText?.(delta);
        }
      } else if (normalized === "tool.started") {
        options.onTool?.(stringField(details, "name") ?? "tool", "started", details);
      } else if (normalized === "tool.completed") {
        options.onTool?.(stringField(details, "name") ?? "tool", details["success"] === false ? "failed" : "completed", details);
      } else if (normalized.startsWith("approval.")) {
        options.onApproval?.(details);
      }
    },
  });

  if (!finalRun) throw new Error("Run following was interrupted.");
  const state = finalRun.state ?? "unknown";
  if (state === "failed") {
    const error = isRecord(finalRun.error) ? stringField(finalRun.error, "message") : undefined;
    throw new Error(error ?? "Worker run failed.");
  }
  if (!streamedText) {
    const text = isRecord(finalRun.result) ? stringField(finalRun.result, "text") : undefined;
    if (text) options.onText?.(text);
  }
  return { session, run: finalRun };
}

function parseEvent(event: SseEvent): JsonObject {
  try {
    const parsed: unknown = JSON.parse(event.data);
    return isRecord(parsed) ? parsed : { data: event.data, type: event.event };
  } catch {
    return { data: event.data, type: event.event };
  }
}
