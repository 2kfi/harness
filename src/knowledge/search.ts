import type { HarnessDB } from "../db.js";
import type { KnowledgeFilters, SearchResult } from "../types.js";

/** Reciprocal-rank fusion keeps lexical and semantic scores comparable without calibration. */
export function searchKnowledge(
  db: HarnessDB,
  query: string,
  limit = 6,
  includeUnverified = false,
  queryEmbedding?: number[],
  filters: KnowledgeFilters = {},
): SearchResult[] {
  const sources = includeUnverified ? ["wiki", "RAW", "AI_out"] : ["wiki", "RAW"];
  const candidateCount = Math.max(limit * 5, 20);
  const lexical = db.lexicalSearch(query, candidateCount, sources, filters);
  const semantic = queryEmbedding?.length ? db.vectorSearch(queryEmbedding, candidateCount, sources, filters) : [];
  const fused = new Map<number, { item: SearchResult; score: number }>();
  const addRanks = (items: SearchResult[], weight: number) => {
    items.forEach((item, rank) => {
      const previous = fused.get(item.id);
      const trustBoost = item.source === "wiki" ? 1.15 : item.source === "AI_out" ? 0.6 : 1;
      const score = (weight * trustBoost) / (60 + rank + 1);
      if (previous) previous.score += score;
      else fused.set(item.id, { item, score });
    });
  };
  addRanks(lexical, 1);
  addRanks(semantic, 1);
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit)
    .map(({ item, score }) => ({ ...item, score }));
}
