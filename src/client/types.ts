export type JsonObject = Record<string, unknown>;

export interface WorkerClientOptions {
  url?: string;
  socketPath?: string;
  token?: string;
  requestTimeoutMs?: number;
}

export interface WorkerHealth extends JsonObject {
  status?: string;
  api_version?: string;
  started_at?: string;
  server_time?: string;
}

export interface WorkerCapabilities extends JsonObject {
  api_version?: string;
  worker_version?: string;
  transports?: string[];
  streaming?: { protocol?: string; durable?: boolean; resumable?: boolean; provider_chunks?: boolean };
  features?: string[];
  permissions?: string[];
  limits?: {
    max_input_chars?: number;
    max_client_instructions_chars?: number;
    max_timeout_ms?: number;
  };
}

export interface WorkerSession extends JsonObject {
  id: string;
  title?: string;
  created_at?: string;
  updated_at?: string;
  message_count?: number;
}

export interface WorkerRun extends JsonObject {
  id: string;
  session_id?: string;
  parent_run_id?: string | null;
  agent_name?: string;
  depth?: number;
  state?: "queued" | "running" | "completed" | "failed" | "cancelled" | string;
  created_at?: string;
  updated_at?: string;
  result?: { text?: string; tool_calls?: number; prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { code?: string; message?: string; retryable?: boolean } | null;
}

export interface CreateRunRequest {
  session_id: string;
  input: string;
  client_instructions?: string;
  timeout_ms?: number;
  idempotencyKey: string;
  agent?: string;
}

export interface SseEvent {
  id?: string;
  event: string;
  data: string;
  retry?: number;
}

export type ConnectionState = "connecting" | "connected" | "disconnected";
