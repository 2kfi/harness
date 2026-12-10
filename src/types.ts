export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: MessageRole;
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  tool_choice?: "auto" | "none";
  temperature?: number;
  max_tokens?: number;
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
}

export interface KnowledgeFilters {
  language?: string;
  version?: string;
  topic?: string;
  type?: string;
}

export interface SearchResult {
  id: number;
  path: string;
  source: "RAW" | "wiki" | "AI_out";
  title: string;
  text: string;
  score: number;
  trust: "source" | "curated" | "unverified";
  metadata?: Record<string, string>;
}

export interface RuntimeTool {
  definition: ToolDefinition;
  execute(args: Record<string, unknown>): Promise<string>;
}
