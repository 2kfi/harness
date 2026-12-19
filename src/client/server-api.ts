import { randomUUID } from "node:crypto";
import type { JsonObject } from "./types.js";

export interface ServerApiOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface CreateWorkAssignmentInput {
  title: string;
  instructions: string;
  agent_id?: string;
  team_id?: string;
  workspace_id?: string;
  policy_tier: "routine" | "restricted" | "protected";
  max_attempts: number;
}

export interface ServerUser extends JsonObject {
  id: string;
  username: string;
  role: string;
  csrf_token?: string;
}

export class ServerApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean;

  constructor(message: string, status: number, code?: string, retryable = false) {
    super(message);
    this.name = "ServerApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Cookie-authenticated client for the Harness Server control plane.
 *
 * The session cookie and CSRF token exist only in memory. They are never
 * written to the Worker config, client state, diagnostics, or terminal.
 */
export class ServerApiClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private sessionCookie: string | undefined;
  private csrfToken: string | undefined;
  private user: ServerUser | undefined;

  constructor(options: ServerApiOptions) {
    this.baseUrl = normalizeServerUrl(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  get currentUser(): ServerUser | undefined {
    return this.user;
  }

  get authenticated(): boolean {
    return Boolean(this.sessionCookie && this.csrfToken && this.user);
  }

  get canAdminister(): boolean {
    return this.authenticated && this.user?.role === "administrator";
  }

  clearSession(): void {
    this.sessionCookie = undefined;
    this.csrfToken = undefined;
    this.user = undefined;
  }

  async login(username: string, password: string, signal?: AbortSignal): Promise<ServerUser> {
    const name = username.trim();
    if (!name || !password) throw new Error("A Server username and password are required.");
    this.clearSession();
    const response = await this.fetchRequest("POST", "/v1/auth/login", {
      username: name,
      password,
    }, undefined, signal);
    const payload = await readJson(response);
    if (!response.ok) throw apiError(response.status, payload);
    const setCookie = response.headers.get("set-cookie") ?? "";
    const match = /(?:^|,\\s*)harness_server_session=([^;]+)/i.exec(setCookie);
    const user = recordField(payload, "user");
    const csrf = stringField(user, "csrf_token");
    const id = stringField(user, "id");
    const role = stringField(user, "role");
    if (!match?.[1] || !csrf || !id || !role) {
      throw new Error("Server login succeeded without a usable session cookie and CSRF token.");
    }
    this.sessionCookie = "harness_server_session=" + match[1];
    this.csrfToken = csrf;
    this.user = {
      ...user,
      id,
      username: stringField(user, "username") ?? name,
      role,
      csrf_token: csrf,
    };
    return this.user;
  }

  async refreshSession(signal?: AbortSignal): Promise<ServerUser> {
    const payload = await this.request<JsonObject>("GET", "/v1/auth/me", undefined, signal);
    const user = recordField(payload, "user");
    const id = stringField(user, "id");
    const role = stringField(user, "role");
    if (!id || !role) throw new Error("Server returned an invalid authenticated user.");
    const csrf = stringField(user, "csrf_token") ?? this.csrfToken;
    if (!csrf) throw new Error("Server session does not include the required CSRF token.");
    this.csrfToken = csrf;
    this.user = {
      ...user,
      id,
      username: stringField(user, "username") ?? "operator",
      role,
      csrf_token: csrf,
    };
    return this.user;
  }

  async logout(signal?: AbortSignal): Promise<void> {
    try {
      if (this.authenticated) await this.request("POST", "/v1/auth/logout", {}, signal);
    } finally {
      this.clearSession();
    }
  }

  get<T = JsonObject>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>("GET", path, undefined, signal);
  }

  post<T = JsonObject>(path: string, body: JsonObject, signal?: AbortSignal): Promise<T> {
    return this.request<T>("POST", path, body, signal);
  }

  put<T = JsonObject>(path: string, body: JsonObject, signal?: AbortSignal): Promise<T> {
    return this.request<T>("PUT", path, body, signal);
  }

  async list<T extends JsonObject = JsonObject>(path: string, collection: string, signal?: AbortSignal): Promise<T[]> {
    const payload = await this.get<unknown>(path, signal);
    if (!isRecord(payload)) return [];
    const value = payload[collection];
    return Array.isArray(value) ? value.filter(isRecord) as T[] : [];
  }

  async assignWorkerModel(workerId: string, modelProfileId: string, signal?: AbortSignal): Promise<JsonObject> {
    this.requireAdministrator();
    return this.put<JsonObject>(
      "/v1/admin/workers/" + encodeURIComponent(workerId) + "/model-assignment",
      { model_profile_id: modelProfileId },
      signal,
    );
  }

  async createWorkAssignment(input: CreateWorkAssignmentInput, signal?: AbortSignal): Promise<JsonObject> {
    this.requireAdministrator();
    const hasAgent = Boolean(input.agent_id?.trim());
    const hasTeam = Boolean(input.team_id?.trim());
    if (!input.title.trim() || !input.instructions.trim() || hasAgent === hasTeam ||
      !Number.isInteger(input.max_attempts) || input.max_attempts < 1 || input.max_attempts > 10) {
      throw new Error("Assignment title, instructions, exactly one Agent or Team target, and a valid attempt limit are required.");
    }
    const body: JsonObject = {
      title: input.title.trim(),
      instructions: input.instructions,
      policy_tier: input.policy_tier,
      max_attempts: input.max_attempts,
      idempotency_key: randomUUID(),
    };
    if (hasAgent) body["agent_id"] = input.agent_id!.trim();
    if (hasTeam) body["team_id"] = input.team_id!.trim();
    if (input.workspace_id?.trim()) body["workspace_id"] = input.workspace_id.trim();
    return this.post<JsonObject>("/v1/admin/work-assignments", body, signal);
  }

  async cancelWorkAssignment(assignmentId: string, signal?: AbortSignal): Promise<JsonObject> {
    this.requireAdministrator();
    if (!assignmentId.trim()) throw new Error("A Work Assignment ID is required.");
    return this.post<JsonObject>(
      "/v1/admin/work-assignments/" + encodeURIComponent(assignmentId) + "/cancel",
      {},
      signal,
    );
  }

  async resumeBlockedAssignment(assignmentId: string, signal?: AbortSignal): Promise<JsonObject> {
    this.requireAdministrator();
    if (!assignmentId.trim()) throw new Error("A Work Assignment ID is required.");
    return this.post<JsonObject>(
      "/v1/admin/work-assignments/" + encodeURIComponent(assignmentId) + "/resume",
      {},
      signal,
    );
  }

  async decideApproval(
    approvalId: string,
    decision: "approve" | "deny",
    reason: string,
    signal?: AbortSignal,
  ): Promise<JsonObject> {
    this.requireAdministrator();
    return this.post<JsonObject>(
      "/v1/admin/approvals/" + encodeURIComponent(approvalId) + "/decision",
      { decision, reason },
      signal,
    );
  }

  requireAdministrator(): void {
    if (!this.authenticated) {
      throw new ServerApiError("Sign in to the Harness Server before changing fleet state.", 401, "unauthenticated");
    }
    if (!this.canAdminister) {
      throw new ServerApiError("This Server action requires an administrator account.", 403, "forbidden");
    }
  }

  private async request<T = JsonObject>(
    method: string,
    path: string,
    body?: JsonObject,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.sessionCookie) {
      throw new ServerApiError("Harness Server is not connected. Press L to sign in.", 401, "unauthenticated");
    }
    const headers: Record<string, string> = { Cookie: this.sessionCookie };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      if (method !== "GET" && this.csrfToken) headers["X-CSRF-Token"] = this.csrfToken;
    }
    try {
      const response = await this.fetchRequest(method, path, body, headers, signal);
      const payload = await readJson(response);
      if (!response.ok) {
        const error = apiError(response.status, payload);
        if (response.status === 401) this.clearSession();
        throw error;
      }
      return payload as T;
    } catch (error) {
      if (error instanceof ServerApiError) throw error;
      throw new Error("Harness Server request failed: " + safeErrorMessage(error));
    }
  }

  private async fetchRequest(
    method: string,
    path: string,
    body?: JsonObject,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!path.startsWith("/v1/")) throw new Error("Server API paths must be absolute /v1 paths.");
    const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
    if (body !== undefined && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.fetchImpl(this.baseUrl + path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combined,
      redirect: "manual",
      cache: "no-store",
    });
    if (response.status >= 300 && response.status < 400) {
      throw new ServerApiError("Server redirects are not followed by the operator client.", response.status, "redirect_refused");
    }
    return response;
  }
}

export function normalizeServerUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Do not put credentials, query parameters, or fragments in a Harness Server URL.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname))) {
    throw new Error("Remote Harness Server URLs must use HTTPS. Plain HTTP is allowed only for loopback development.");
  }
  return parsed.toString().replace(/\/$/, "");
}

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || host === "127.0.0.1" || /^127\./.test(host);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    if (response.ok) throw new Error("Harness Server returned malformed JSON.");
    return {};
  }
}

function apiError(status: number, payload: unknown): ServerApiError {
  const root = isRecord(payload) ? payload : {};
  const nested = isRecord(root["error"]) ? root["error"] : root;
  const message = typeof nested["message"] === "string"
    ? nested["message"]
    : "Harness Server request failed (HTTP " + status + ").";
  const code = typeof nested["code"] === "string" ? nested["code"] : undefined;
  const retryable = typeof nested["retryable"] === "boolean"
    ? nested["retryable"]
    : status >= 500 || status === 408 || status === 429;
  return new ServerApiError(redact(message), status, code, retryable);
}

function recordField(value: unknown, key: string): JsonObject {
  if (!isRecord(value)) return {};
  const field = value[key];
  return isRecord(field) ? field : {};
}

function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redact(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|token|password|secret|authorization)[A-Za-z0-9_-]*\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function safeErrorMessage(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}
