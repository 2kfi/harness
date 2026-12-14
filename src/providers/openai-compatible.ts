import type { ChatRequest, ChatResponse } from "../types.js";
import type { ModelProvider, ProviderChatRequest } from "./types.js";
import { OpenAIChatCompletionsAdapter } from "./adapters.js";

export class OpenAICompatibleProvider implements ModelProvider {
  readonly dialect = "openai_compatible" as const;
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    readonly model: string,
    private readonly temperature = 0.2,
    private readonly defaultMaxTokens = 1024,
  ) {}

  async chat(input: ProviderChatRequest): Promise<ChatResponse> {
    const endpoint = `${this.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: input.model ?? this.model,
        messages: input.messages,
        ...(input.tools?.length ? { tools: input.tools, tool_choice: input.tool_choice ?? "auto" } : {}),
        temperature: input.temperature ?? this.temperature,
        max_tokens: input.max_tokens ?? this.defaultMaxTokens,
        stream: false,
      }),
      signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Model endpoint returned ${response.status} ${response.statusText}: ${body.slice(0, 1200)}`);
    }
    const data = await response.json() as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }> }; finish_reason?: string | null }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      error?: { message?: string };
    };
    if (data.error?.message) throw new Error(data.error.message);
    const choice = data.choices?.[0];
    if (!choice?.message) throw new Error("Model endpoint returned no assistant message. Check the model name and OpenAI-compatible API support.");
    return {
      content: choice.message.content ?? null,
      toolCalls: (choice.message.tool_calls ?? []).map(call => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.function.name, arguments: call.function.arguments ?? "{}" },
      })),
      finishReason: choice.finish_reason ?? null,
      ...(data.usage ? { usage: {
        ...(data.usage.prompt_tokens !== undefined ? { promptTokens: data.usage.prompt_tokens } : {}),
        ...(data.usage.completion_tokens !== undefined ? { completionTokens: data.usage.completion_tokens } : {}),
        ...(data.usage.total_tokens !== undefined ? { totalTokens: data.usage.total_tokens } : {}),
      } } : {}),
    };
  }

  async streamChat(input:ProviderChatRequest,onTextDelta:(delta:string)=>void):Promise<ChatResponse> {
    return new OpenAIChatCompletionsAdapter(this.model,this.baseUrl,this.apiKey).streamChat(input,onTextDelta);
  }

  async embed(texts: string[]): Promise<number[][] | undefined> {
    if (!texts.length) return [];
    const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) return undefined;
    const data = await response.json() as { data?: Array<{ index: number; embedding: number[] }> };
    return (data.data ?? []).sort((a, b) => a.index - b.index).map(item => item.embedding);
  }
}
