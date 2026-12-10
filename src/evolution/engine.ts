import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { HarnessConfig } from "../config.js";
import type { HarnessDB } from "../db.js";
import type { OpenAICompatibleProvider } from "../providers/openai-compatible.js";
import type { ChatMessage } from "../types.js";
import { ensureDir } from "../utils/fs.js";

interface CandidatePatch { instructions: string; hypothesis: string; probeCriteria: string[] }

export class HarnessEvolution {
  constructor(private readonly config: HarnessConfig, private readonly db: HarnessDB, private readonly provider: OpenAICompatibleProvider) {}

  async propose(task: string): Promise<string> {
    const recentEvents = this.db.raw.prepare("SELECT tool_name,output_excerpt FROM tool_events ORDER BY id DESC LIMIT 12")
      .all() as Array<{ tool_name: string; output_excerpt: string }>;
    const evidence = recentEvents.map(event => `${event.tool_name}: ${event.output_excerpt}`).join("\n").slice(0, 6500);
    const result = await this.provider.chat({
      messages: [
        { role: "system", content: "You improve agent harnesses while model weights stay fixed. Propose ONE small, testable, reusable change to the harness instructions. Do not request broader permissions, hidden data, unsafe execution, or weakening of guardrails. Return strict JSON only: {hypothesis:string,instructions:string,probeCriteria:string[]}. Avoid task-specific answer content; improve the process." },
        { role: "user", content: `Task that just completed or needs improvement:\n${task}\n\nAvailable execution evidence (may be empty):\n${evidence || "No tool execution evidence."}` },
      ],
      max_tokens: 650,
      temperature: 0.25,
    });
    const parsed = parseJsonObject(result.content ?? "");
    const patch: CandidatePatch = {
      hypothesis: String(parsed["hypothesis"] ?? "Improve task execution reliability."),
      instructions: String(parsed["instructions"] ?? "Before acting, identify the smallest verifiable next step and validate important assumptions."),
      probeCriteria: Array.isArray(parsed["probeCriteria"]) ? parsed["probeCriteria"].map(String).slice(0, 6) : ["Task coverage", "Factual accuracy", "Tool discipline"],
    };
    const id = randomUUID().slice(0, 8);
    this.db.raw.prepare("INSERT INTO harness_candidates(id,hypothesis,patch,evidence,status,created_at) VALUES(?,?,?,?,?,?)")
      .run(id, patch.hypothesis, JSON.stringify(patch), evidence, "proposed", new Date().toISOString());
    return id;
  }

  async probe(id: string, task: string): Promise<string> {
    const candidate = this.getCandidate(id);
    const patch = JSON.parse(candidate.patch) as CandidatePatch;
    const commonTask = `Complete this task. Be concise but do the actual reasoning needed. State assumptions and any uncertainty.\n\nTASK:\n${task}`;
    const baseline = await this.provider.chat({
      messages: [{ role: "system", content: BASELINE_PROBE }, { role: "user", content: commonTask }],
      max_tokens: Math.min(700, this.config.model.maxOutputTokens), temperature: 0.1,
    });
    const variant = await this.provider.chat({
      messages: [{ role: "system", content: `${BASELINE_PROBE}\n\nEXPERIMENTAL HARNESS ADDITION:\n${patch.instructions}` }, { role: "user", content: commonTask }],
      max_tokens: Math.min(700, this.config.model.maxOutputTokens), temperature: 0.1,
    });
    const judgement = await this.provider.chat({
      messages: [
        { role: "system", content: "You are a strict blind evaluator comparing two outputs to the same task. Do not assume the second is better. Compare correctness, completeness, clarity, uncertainty handling, and instruction-following. No ground-truth answer is provided, so explicitly mark unverifiable claims. Return JSON only: {winner:'baseline'|'candidate'|'tie',confidence:0..1,reason:string,risks:string[]}." },
        { role: "user", content: `Task:\n${task}\n\nCandidate A (baseline):\n${baseline.content ?? ""}\n\nCandidate B (experimental):\n${variant.content ?? ""}\n\nProbe criteria: ${patch.probeCriteria.join(", ")}` },
      ], max_tokens: 450, temperature: 0,
    });
    const evidence = JSON.stringify({ baseline: baseline.content, candidate: variant.content, evaluation: parseJsonObject(judgement.content ?? "") });
    this.db.raw.prepare("UPDATE harness_candidates SET evidence=?,status='probed' WHERE id=?").run(evidence, id);
    return evidence;
  }

  async compose(id: string): Promise<string> {
    const candidate = this.getCandidate(id);
    const evidence = safeParse(candidate.evidence);
    const response = await this.provider.chat({
      messages: [
        { role: "system", content: "Compose an evidence-grounded harness lesson. Keep only changes supported by the A/B evidence. If the candidate did not clearly win or the evidence is inconclusive, return a conservative instruction that says not to adopt the change automatically. Output plain Markdown, no fabricated metrics." },
        { role: "user", content: `Hypothesis: ${candidate.hypothesis}\nProposed patch: ${candidate.patch}\nProbe evidence: ${JSON.stringify(evidence).slice(0, 9000)}` },
      ], max_tokens: 500, temperature: 0.1,
    });
    const composition = response.content?.trim() ?? "No evidence-supported composition was produced.";
    this.db.raw.prepare("UPDATE harness_candidates SET patch=?,status='ready_for_review' WHERE id=?").run(JSON.stringify({ instructions: composition, hypothesis: candidate.hypothesis }), id);
    const dir = path.join(this.config.paths.state, "evolution");
    await ensureDir(dir);
    await fs.writeFile(path.join(dir, `${id}.md`), `# Harness candidate ${id}\n\n## Hypothesis\n${candidate.hypothesis}\n\n## Evidence\n\n\`\`\`json\n${JSON.stringify(evidence, null, 2)}\n\`\`\`\n\n## Composed instruction\n\n${composition}\n\nStatus: ready for explicit adoption.\n`, "utf8");
    return composition;
  }

  async adopt(id: string): Promise<void> {
    const candidate = this.getCandidate(id);
    const patch = JSON.parse(candidate.patch) as Partial<CandidatePatch>;
    if (candidate.status !== "ready_for_review") throw new Error("Only a probed and composed candidate can be adopted.");
    const file = path.join(this.config.paths.state, "active-harness.json");
    let current: { instructions?: string; adoptedLessons?: string[] } = {};
    try { current = JSON.parse(await fs.readFile(file, "utf8")) as typeof current; } catch { /* first adoption */ }
    const lesson = patch.instructions?.trim();
    if (!lesson) throw new Error("Candidate has no composed instructions.");
    const adoptedLessons = [...(current.adoptedLessons ?? []), lesson].slice(-30);
    await ensureDir(path.dirname(file));
    await fs.writeFile(file, JSON.stringify({ instructions: current.instructions ?? "", adoptedLessons, updatedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
    this.db.raw.prepare("UPDATE harness_candidates SET status='adopted',adopted_at=? WHERE id=?").run(new Date().toISOString(), id);
  }

  list(): Array<{ id: string; hypothesis: string; status: string; created_at: string }> {
    return this.db.raw.prepare("SELECT id,hypothesis,status,created_at FROM harness_candidates ORDER BY created_at DESC")
      .all() as Array<{ id: string; hypothesis: string; status: string; created_at: string }>;
  }

  private getCandidate(id: string): { id: string; hypothesis: string; patch: string; evidence: string; status: string } {
    const row = this.db.raw.prepare("SELECT id,hypothesis,patch,evidence,status FROM harness_candidates WHERE id=?").get(id) as { id: string; hypothesis: string; patch: string; evidence: string; status: string } | undefined;
    if (!row) throw new Error(`Harness candidate not found: ${id}`);
    return row;
  }
}

const BASELINE_PROBE = "You are an agent running in a lightweight harness. Work carefully, prioritize correctness, and do not claim tests or facts you cannot verify.";

function parseJsonObject(value: string): Record<string, unknown> {
  const cleaned = value.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`Expected JSON object from model, received: ${value.slice(0, 300)}`);
  const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object");
  return parsed as Record<string, unknown>;
}

function safeParse(value: string): unknown {
  try { return JSON.parse(value); } catch { return value; }
}
