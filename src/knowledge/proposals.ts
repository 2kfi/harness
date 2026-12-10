import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { HarnessConfig } from "../config.js";
import type { HarnessDB } from "../db.js";
import { ensureDir, safeResolve, slugify } from "../utils/fs.js";

export async function createProposal(config: HarnessConfig, db: HarnessDB, title: string, content: string, tags: string[] = []): Promise<{ id: string; path: string }> {
  const id = randomUUID().slice(0, 8);
  const dir = path.join(config.paths.aiOut, "proposals");
  await ensureDir(dir);
  const fileName = `${new Date().toISOString().slice(0, 10)}-${slugify(title)}-${id}.md`;
  const relative = `AI_out/proposals/${fileName}`;
  const fullPath = path.join(dir, fileName);
  const safeTags = tags.map(tag => `  - ${tag.replace(/[\r\n]/g, " ")}`).join("\n");
  const text = `---\ntitle: "${title.replace(/"/g, "'").replace(/[\r\n]/g, " ")}"\nstatus: pending-review\ncreated: ${new Date().toISOString()}\nsource: agent-generated\ntags:\n${safeTags || "  - general"}\n---\n\n${content.trim()}\n`;
  await fs.writeFile(fullPath, text, { flag: "wx" });
  db.raw.prepare("INSERT INTO knowledge_proposals(id,path,title,status,created_at) VALUES(?,?,?,?,?)")
    .run(id, relative, title, "pending", new Date().toISOString());
  return { id, path: relative };
}

export async function listProposals(db: HarnessDB): Promise<Array<{ id: string; path: string; title: string; status: string; created_at: string }>> {
  return db.raw.prepare("SELECT id,path,title,status,created_at FROM knowledge_proposals ORDER BY created_at DESC")
    .all() as Array<{ id: string; path: string; title: string; status: string; created_at: string }>;
}

export async function approveProposal(config: HarnessConfig, db: HarnessDB, id: string): Promise<string> {
  const proposal = db.raw.prepare("SELECT id,path,title,status FROM knowledge_proposals WHERE id=?").get(id) as { id: string; path: string; title: string; status: string } | undefined;
  if (!proposal) throw new Error(`Proposal not found: ${id}`);
  if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
  const logicalPath = proposal.path.replace(/^AI_out\//, "");
  const source = safeResolve(config.paths.aiOut, logicalPath);
  const content = await fs.readFile(source, "utf8");
  const category = content.match(/^category:\s*([^\r\n]+)/m)?.[1]?.trim() ?? "learned";
  const segments = category.split(/[\\/]+/).filter(Boolean).map(segment => slugify(segment)).slice(0, 5);
  const relativeTarget = path.join(...(segments.length ? segments : ["learned"]), `${slugify(proposal.title)}.md`);
  const target = safeResolve(config.paths.wiki, relativeTarget);
  await ensureDir(path.dirname(target));
  const reviewed = content.replace(/^status: pending-review$/m, "status: human-reviewed").replace(/^source: agent-generated$/m, "source: human-reviewed-agent-note");
  await fs.writeFile(target, reviewed, { flag: "wx" });
  db.raw.prepare("UPDATE knowledge_proposals SET status='approved',reviewed_at=? WHERE id=?").run(new Date().toISOString(), id);
  return path.relative(config.paths.workspace, target).split(path.sep).join("/");
}
