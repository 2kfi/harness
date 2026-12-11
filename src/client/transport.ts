import http from "node:http";
import https from "node:https";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import type { WorkerClientOptions, SseEvent, JsonObject } from "./types.js";

const API_PREFIX = "/v1";
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024;

export class WorkerApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "WorkerApiError";
  }
}

export class WorkerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerProtocolError";
  }
}

/** HTTP/Unix-socket transport. It knows nothing about Worker runtime classes. */
export class WorkerTransport {
  private readonly remote: URL | undefined;
  private readonly socketPath: string | undefined;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: WorkerClientOptions) {
    if (options.url && options.socketPath) throw new Error("Choose either a remote Worker URL or a Unix socket.");
    if (!options.url && !options.socketPath) throw new Error("A Worker URL or Unix socket path is required.");
    if (options.url) {
      this.remote = new URL(options.url);
      if (this.remote.protocol !== "https:" && this.remote.protocol !== "http:") {
        throw new Error("Worker URLs must use HTTP or HTTPS.");
      }
      if (this.remote.protocol === "http:" && !isLoopback(this.remote.hostname)) {
        throw new Error("Refusing plaintext HTTP to a non-loopback Worker.");
      }
      if (!options.token?.trim()) throw new Error("Remote Worker connections require a scoped bearer token.");
      this.token = options.token;
    } else {
      this.socketPath = options.socketPath;
      this.token = options.token;
    }
    this.timeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  async requestJson<T = unknown>(
    method: "GET" | "POST",
    path: string,
    body?: JsonObject,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
    if (this.token) headers["Authorization"] = "Bearer " + this.token;
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const response = await this.send(method, this.apiPath(path), headers, payload, signal, this.timeoutMs);
    const text = await readBody(response, MAX_JSON_BYTES);
    if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
      throw parseApiError(response.statusCode ?? 0, text, this.token);
    }
    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new WorkerProtocolError("Worker returned invalid JSON.");
    }
  }

  async openEventStream(path: string, lastEventId?: string, signal?: AbortSignal): Promise<IncomingMessage> {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
    };
    if (lastEventId) headers["Last-Event-ID"] = lastEventId;
    if (this.token) headers["Authorization"] = "Bearer " + this.token;
    const response = await this.send("GET", this.apiPath(path), headers, undefined, signal, 0);
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      const text = await readBody(response, 128 * 1024);
      throw parseApiError(status, text, this.token);
    }
    const contentType = response.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      response.destroy();
      throw new WorkerProtocolError("Worker event endpoint did not return text/event-stream.");
    }
    return response;
  }

  private apiPath(path: string): string {
    const suffix = path.startsWith("/") ? path : "/" + path;
    return API_PREFIX + suffix;
  }

  private send(
    method: "GET" | "POST",
    pathname: string,
    headers: Record<string, string>,
    payload?: string,
    signal?: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted."));
        return;
      }

      const common: RequestOptions = { method, headers };
      let req: ClientRequest;
      if (this.socketPath) {
        req = http.request({ ...common, socketPath: this.socketPath, path: pathname });
      } else {
        const base = this.remote!;
        const options: RequestOptions = {
          ...common,
          protocol: base.protocol,
          hostname: base.hostname,
          path: (base.pathname.replace(/\/$/, "") || "") + pathname + base.search,
          ...(base.port ? { port: base.port } : {}),
        };
        req = base.protocol === "https:" ? https.request(options) : http.request(options);
      }

      const abort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted."));
      signal?.addEventListener("abort", abort, { once: true });
      req.once("response", response => {
        signal?.removeEventListener("abort", abort);
        resolve(response);
      });
      req.once("error", error => {
        signal?.removeEventListener("abort", abort);
        reject(error);
      });
      if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error("Worker request timed out.")));
      req.end(payload);
    });
  }
}

export async function* parseSseStream(stream: AsyncIterable<Buffer | Uint8Array | string>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let data: string[] = [];
  let id: string | undefined;
  let retry: number | undefined;

  const takeBlock = (block: string): SseEvent | undefined => {
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") eventName = value || "message";
      else if (field === "data") data.push(value);
      else if (field === "id" && !value.includes("\0")) id = value;
      else if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
    }
    if (data.length === 0) {
      eventName = "message";
      return undefined;
    }
    const result: SseEvent = { event: eventName, data: data.join("\n") };
    if (id !== undefined) result.id = id;
    if (retry !== undefined) result.retry = retry;
    eventName = "message";
    data = [];
    retry = undefined;
    return result;
  };

  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, boundary);
      if (Buffer.byteLength(block, "utf8") > MAX_SSE_EVENT_BYTES) {
        throw new WorkerProtocolError("Worker SSE event exceeded the client size limit.");
      }
      buffer = buffer.slice(boundary + 2);
      const event = takeBlock(block);
      if (event) yield event;
    }
    // This check is deliberately inside the stream loop: a peer must not be
    // able to keep an unterminated event open and grow the buffer indefinitely.
    if (Buffer.byteLength(buffer, "utf8") > MAX_SSE_EVENT_BYTES) {
      throw new WorkerProtocolError("Worker SSE event exceeded the client size limit.");
    }
  }

  buffer += decoder.decode();
  if (Buffer.byteLength(buffer, "utf8") > MAX_SSE_EVENT_BYTES) {
    throw new WorkerProtocolError("Worker SSE event exceeded the client size limit.");
  }
  if (buffer) {
    const event = takeBlock(buffer);
    if (event) yield event;
  }
}

async function readBody(response: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maxBytes) {
      response.destroy();
      throw new WorkerProtocolError("Worker response exceeded the client size limit.");
    }
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseApiError(status: number, text: string, token?: string): WorkerApiError {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) body = parsed;
  } catch {
    // Fall back to a generic status message for non-JSON errors.
  }
  const nested = isRecord(body["error"]) ? body["error"] : body;
  let message = typeof nested["message"] === "string" ? nested["message"] : "Worker request failed (HTTP " + status + ").";
  if (token) message = message.split(token).join("[REDACTED]");
  message = message.replace(/Bearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [REDACTED]");
  const code = typeof nested["code"] === "string" ? nested["code"] : undefined;
  const retryable = typeof nested["retryable"] === "boolean"
    ? nested["retryable"]
    : status >= 500 || status === 408 || status === 429;
  return new WorkerApiError(message, status, code, retryable);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || host === "127.0.0.1" || /^127\./.test(host);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
