import type { HarnessDB } from "../db.js";
import type { KnowledgeFilters, SearchResult } from "../types.js";

export interface RetrievalOptions {
  rerank?: boolean;
  queryTransform?: boolean;
  maxCandidates?: number;
}

/** Reciprocal-rank fusion keeps lexical and semantic scores comparable without calibration. */
export function searchKnowledge(
  db: HarnessDB,
  query: string,
  limit = 6,
  includeUnverified = false,
  queryEmbedding?: number[],
  filters: KnowledgeFilters = {},
  options: RetrievalOptions = {},
): SearchResult[] {
  const sources = includeUnverified ? ["wiki", "RAW", "AI_out"] : ["wiki", "RAW"];
  const candidateCount = Math.max(limit * 5, options.maxCandidates ?? 24);
  const queries = options.queryTransform === false ? [query] : expandQuery(query);
  const lexical: SearchResult[] = [];
  const seenLexical = new Set<number>();
  for (const q of queries) {
    for (const item of db.lexicalSearch(q, candidateCount, sources, filters)) {
      if (seenLexical.has(item.id)) continue;
      seenLexical.add(item.id);
      lexical.push(item);
    }
  }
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
  let ranked = [...fused.values()].sort((a, b) => b.score - a.score).map(({ item, score }) => ({ ...item, score }));

  if (options.rerank) ranked = rerank(query, ranked);

  // Dedupe near-identical chunks from the same document to preserve context budget.
  const out: SearchResult[] = [];
  const seenText = new Set<string>();
  for (const item of ranked) {
    const key = `${item.path}::${normalizeForDedup(item.text).slice(0, 180)}`;
    if (seenText.has(key)) continue;
    seenText.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function expandQuery(query: string): string[] {
  const base = query.trim();
  if (!base) return [query];
  const terms = base.match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  const extras = new Set<string>();
  for (const term of terms) {
    for (const part of term.split(/[_-]+/)) if (part.length >= 3) extras.add(part.toLowerCase());
    // camelCase / PascalCase split
    for (const part of term.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/\s+/)) {
      if (part.length >= 3) extras.add(part.toLowerCase());
    }
  }
  const expanded = [...extras].filter(t => !base.toLowerCase().includes(t) || terms.length <= 2).slice(0, 6);
  if (!expanded.length) return [base];
  return [base, `${base} ${expanded.join(" ")}`].slice(0, 2);
}

function rerank(query: string, items: SearchResult[]): SearchResult[] {
  const terms = new Set((query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).slice(0, 24));
  if (!terms.size) return items;
  return items.map((item, index) => {
    const hay = `${item.title}\n${item.path}\n${item.text.slice(0, 1200)}`.toLowerCase();
    let overlap = 0;
    for (const term of terms) if (hay.includes(term)) overlap++;
    const coverage = overlap / terms.size;
    const phraseBoost = terms.size > 1 && hay.includes(query.toLowerCase().trim().slice(0, 120)) ? 0.08 : 0;
    const trust = item.source === "wiki" ? 0.03 : item.source === "AI_out" ? -0.03 : 0;
    // Keep original fused score dominant; rerank is a light tie-breaker.
    return { ...item, score: item.score + coverage * 0.15 + phraseBoost + trust + Math.max(0, 0.01 - index * 0.0002) };
  }).sort((a, b) => b.score - a.score);
}

function normalizeForDedup(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}
