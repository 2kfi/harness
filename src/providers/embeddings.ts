import type { HarnessConfig } from "../config.js";

/** Optional OpenAI-compatible embedding endpoint. Lexical retrieval remains the fallback. */
export class EmbeddingsProvider {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;

  constructor(config: HarnessConfig) {
    this.baseUrl = (config.embeddings.baseUrl || config.model.baseUrl).replace(/\/$/, "");
    this.model = config.embeddings.model;
    this.apiKey = config.embeddings.apiKey || config.model.apiKey;
  }

  get enabled(): boolean { return Boolean(this.model); }

  async embed(texts: string[]): Promise<number[][] | undefined> {
    if (!this.enabled || !texts.length) return texts.length ? undefined : [];
    const response = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Embedding endpoint returned ${response.status}: ${body.slice(0, 500)}`);
    }
    const payload = await response.json() as { data?: Array<{ index: number; embedding: number[] }> };
    const vectors = (payload.data ?? []).sort((a, b) => a.index - b.index).map(item => item.embedding);
    if (vectors.length !== texts.length || vectors.some(vector => !Array.isArray(vector) || !vector.length)) {
      throw new Error("Embedding endpoint returned an incomplete or invalid vector batch.");
    }
    return vectors;
  }
}
