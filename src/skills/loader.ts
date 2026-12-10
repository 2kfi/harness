import fs from "node:fs/promises";
import path from "node:path";
import { walkFiles } from "../utils/fs.js";

export interface Skill {
  name: string;
  description: string;
  path: string;
  instructions: string;
}

function parseFrontmatter(source: string): { metadata: Record<string, string>; body: string } {
  if (!source.startsWith("---\n")) return { metadata: {}, body: source };
  const end = source.indexOf("\n---", 4);
  if (end < 0) return { metadata: {}, body: source };
  const metadata: Record<string, string> = {};
  for (const line of source.slice(4, end).split("\n")) {
    const match = line.match(/^([\w-]+):\s*(.+)$/);
    if (match) metadata[match[1]!] = match[2]!.replace(/^['"]|['"]$/g, "");
  }
  return { metadata, body: source.slice(end + 4).trim() };
}

export async function loadSkills(root: string): Promise<Skill[]> {
  const files = await walkFiles(root, new Set([".md"]));
  const skillFiles = files.filter(file => path.basename(file).toLowerCase() === "skill.md");
  const skills: Skill[] = [];
  for (const file of skillFiles) {
    const raw = await fs.readFile(file, "utf8");
    const parsed = parseFrontmatter(raw);
    const name = parsed.metadata["name"] ?? path.basename(path.dirname(file));
    const description = parsed.metadata["description"] ?? parsed.body.split("\n").find(Boolean)?.replace(/^#+\s*/, "") ?? name;
    skills.push({ name, description, path: file, instructions: parsed.body });
  }
  return skills;
}

export function selectSkills(skills: Skill[], task: string, max = 3): Skill[] {
  const terms = new Set((task.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []));
  return skills.map(skill => {
    const haystack = `${skill.name} ${skill.description} ${skill.instructions.slice(0, 1200)}`.toLowerCase();
    let score = 0;
    for (const term of terms) if (haystack.includes(term)) score++;
    return { skill, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, max).map(item => item.skill);
}
