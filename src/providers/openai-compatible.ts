import type { ChatRequest, ChatResponse } from "../types.js";

export class OpenAICompatibleProvider {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    readonly model: string,
    private readonly temperature = 0.2,
    private readonly defaultMaxTokens = 1024,
  ) {}

  async chat(input: Omit<ChatRequest, "model"> & { model?: string; signal?: AbortSignal; onToken?: (delta: string) => void }): Promise<ChatResponse> {
    const endpoint = `${this.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const startedAt = Date.now();
    const useStream = input.stream === true && !input.tools?.length && typeof input.onToken === "function";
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
        stream: useStream,
      }),
      signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Model endpoint returned ${response.status} ${response.statusText}: ${body.slice(0, 1200)}`);
    }

    if (useStream && response.body) {
      return await this.readStream(response, startedAt, input.onToken!);
    }

    const data = await response.json() as {
      model?: string;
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
      ...(data.model ? { model: data.model } : {}),
      latencyMs: Date.now() - startedAt,
      ...(data.usage ? { usage: {
        ...(data.usage.prompt_tokens !== undefined ? { promptTokens: data.usage.prompt_tokens } : {}),
        ...(data.usage.completion_tokens !== undefined ? { completionTokens: data.usage.completion_tokens } : {}),
        ...(data.usage.total_tokens !== undefined ? { totalTokens: data.usage.total_tokens } : {}),
      } } : {}),
    };
  }

  private async readStream(response: Response, startedAt: number, onToken: (delta: string) => void): Promise<ChatResponse> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let finishReason: string | null = null;
    let model: string | undefined;
    let timeToFirstTokenMs: number | undefined;
    let usage: ChatResponse["usage"];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of event.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trimStart();
          if (!data || data === "[DONE]") continue;
          let parsed: any;
          try { parsed = JSON.parse(data); } catch { continue; }
          if (parsed?.error?.message) throw new Error(String(parsed.error.message));
          if (typeof parsed?.model === "string") model = parsed.model;
          const choice = parsed?.choices?.[0];
          const delta = choice?.delta?.content;
          if (typeof delta === "string" && delta) {
            if (timeToFirstTokenMs === undefined) timeToFirstTokenMs = Date.now() - startedAt;
            content += delta;
            onToken(delta);
          }
          if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
          if (parsed?.usage) {
            usage = {
              ...(parsed.usage.prompt_tokens !== undefined ? { promptTokens: parsed.usage.prompt_tokens } : {}),
              ...(parsed.usage.completion_tokens !== undefined ? { completionTokens: parsed.usage.completion_tokens } : {}),
              ...(parsed.usage.total_tokens !== undefined ? { totalTokens: parsed.usage.total_tokens } : {}),
            };
          }
        }
      }
    }
    return {
      content: content || null,
      toolCalls: [],
      finishReason,
      ...(model ? { model } : {}),
      latencyMs: Date.now() - startedAt,
      ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
      ...(usage ? { usage } : {}),
    };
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
