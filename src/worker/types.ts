/** Public Worker API v1 types. These deliberately do not expose runtime or database classes. */
export const WORKER_API_VERSION = "1.0.0" as const;

export type RunState = "queued" | "running" | "completed" | "failed" | "cancelled";
export type WorkerScope =
  | "capabilities:read"
  | "sessions:read"
  | "sessions:read:any"
  | "sessions:write"
  | "runs:read"
  | "runs:read:any"
  | "runs:write"
  | "runs:cancel"
  | "runs:cancel:any"
  | "mcp:read"
  | "skills:read"
  | "worker:admin"
  | "mcp:admin"
  | "skills:admin"
  | "policy:admin"
  | "credentials:admin";

export interface WorkerPrincipal {
  id: string;
  scopes: ReadonlySet<WorkerScope>;
  transport: "unix" | "http";
}

export interface WorkerApiError {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    request_id: string;
  };
}

export interface WorkerSession {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count: number;
}

export interface WorkerRunMetrics {
  model?: string;
  route?: string;
  duration_ms?: number;
  tool_failures?: number;
  repeated_tool_calls?: number;
  retrieval_hits?: number;
}

export interface WorkerRun {
  id: string;
  session_id: string;
  state: RunState;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  timeout_at: string | null;
  result: { text: string; tool_calls: number; prompt_tokens?: number; completion_tokens?: number; metrics?: WorkerRunMetrics } | null;
  error: { code: string; message: string; retryable: boolean } | null;
  parent_run_id?: string | null;
  agent_name?: string;
  depth?: number;
}

export interface WorkerEvent<T = Record<string, unknown>> {
  id: string;
  run_id: string;
  type: string;
  timestamp: string;
  data: T;
}

export interface CreateSessionRequest {
  title?: string;
}

export interface CreateRunRequest {
  session_id?: string;
  input: string;
  content?: Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } }
  >;
  agent?: string;
  client_instructions?: string;
  timeout_ms?: number;
}

export interface WorkerCapabilities {
  api_version: typeof WORKER_API_VERSION;
  worker_version: string;
  transports: string[];
  streaming: { protocol: "sse"; durable: true; resumable: true; provider_chunks: boolean };
  features: string[];
  permissions: string[];
  limits: {
    max_input_chars: number;
    max_client_instructions_chars: number;
    max_timeout_ms: number;
    max_active_runs: number;
    max_active_runs_per_credential: number;
    max_run_submissions_per_minute: number;
  };
}
