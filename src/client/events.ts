import { WorkerApiClient, isRecord, stringField } from "./api.js";
import { WorkerApiError } from "./transport.js";
import type { WorkerRun, SseEvent, JsonObject } from "./types.js";

export interface FollowRunOptions {
  signal?: AbortSignal;
  lastEventId?: string;
  retryBaseMs?: number;
  retryMaxMs?: number;
  onEvent?: (event: SseEvent) => void;
  onConnection?: (connected: boolean, error?: unknown, attempt?: number) => void;
}

/** Follow one already-created run. Reconnects inspect that run and resume its SSE cursor. */
export async function followRunEvents(
  api: WorkerApiClient,
  runId: string,
  options: FollowRunOptions = {},
): Promise<WorkerRun | undefined> {
  let lastEventId = options.lastEventId;
  let attempts = 0;

  while (!options.signal?.aborted) {
    try {
      options.onConnection?.(true, undefined, attempts);
      for await (const event of api.streamRunEvents(runId, lastEventId, options.signal)) {
        if (event.id) lastEventId = event.id;
        options.onEvent?.(event);
        const eventState = terminalEventState(event);
        if (eventState) {
          try { return await api.getRun(runId, options.signal); }
          catch { return { id: runId, state: eventState }; }
        }
      }

      const run = await api.getRun(runId, options.signal);
      if (isTerminal(run.state)) return run;
      throw new Error("Worker event stream ended while the run was still active.");
    } catch (error) {
      if (options.signal?.aborted) return undefined;
      if (error instanceof WorkerApiError && !error.retryable) throw error;
      attempts++;
      options.onConnection?.(false, error, attempts);
      const base = options.retryBaseMs ?? 400;
      const maximum = options.retryMaxMs ?? 10_000;
      const delay = Math.min(maximum, base * (2 ** Math.min(attempts - 1, 5)));
      await pause(delay, options.signal);
    }
  }
  return undefined;
}

export function isTerminal(state: unknown): boolean {
  return typeof state === "string" && ["completed", "failed", "cancelled"].includes(state.toLowerCase());
}

function terminalEventState(event: SseEvent): string | undefined {
  const data = parseData(event);
  const type = stringField(data, "type") ?? event.event;
  const value = type.toLowerCase();
  if (value === "run.completed") return "completed";
  if (value === "run.failed") return "failed";
  if (value === "run.cancelled") return "cancelled";
  return undefined;
}

function parseData(event: SseEvent): JsonObject {
  try {
    const parsed: unknown = JSON.parse(event.data);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
