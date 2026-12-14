import type { ChatRequest, ChatResponse, ChatMessage, ToolDefinition } from "../types.js";

export type ProviderDialect =
  | "openai_chat_completions"
  | "openai_responses"
  | "anthropic_messages"
  | "openai_compatible";

export interface ProviderCapabilities {
  streaming: boolean;
  tool_calling: "native" | "none";
  structured_output: boolean;
  max_context_tokens: number;
  max_output_tokens: number;
}

export interface ModelRunProvenance {
  model_profile_id?: string;
  model_profile_revision?: string;
  provider_connection_id?: string;
  provider_dialect: ProviderDialect;
  provider_model_id: string;
}

export interface ProviderChatRequest extends Omit<ChatRequest,"model"> {
  model?: string;
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly model: string;
  readonly provenance?: ModelRunProvenance | undefined;
  chat(input: ProviderChatRequest): Promise<ChatResponse>;
  streamChat?(input: ProviderChatRequest,onTextDelta:(delta:string)=>void): Promise<ChatResponse>;
}

export interface SecretResolutionScope {
  workerId: string;
  modelProfileId: string;
  purpose: "model_provider";
}

export interface ProviderSecretResolver {
  /** Validates a grant without returning the secret value. */
  validate?(secretRefId:string,scope:SecretResolutionScope,signal?:AbortSignal):Promise<void>;
  /** Returns a credential only to the Worker process that is authorized to use it. */
  resolve(secretRefId:string,scope:SecretResolutionScope,signal?:AbortSignal):Promise<string>;
}

export interface WorkerModelAssignment {
  worker_id: string;
  profile_id: string;
  profile_revision: string;
  profile_name: string;
  provider_connection_id: string;
  provider_family: string;
  provider_dialect: ProviderDialect;
  provider_model_id: string;
  base_url: string;
  api_version?: string;
  secret_ref_id?: string;
  context_window_tokens: number;
  output_limit_tokens: number;
  capabilities: ProviderCapabilities;
  timeout_seconds: number;
  retry_limit: number;
  generation_defaults?: Record<string,number>;
}

export interface ProviderModelSnapshot {
  assignment: WorkerModelAssignment;
  received_at: string;
}
