import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/** Resolve a workspace-relative path and reject both lexical and symlink escapes. */
export function safeResolve(root: string, requested: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, requested);
  if (!isWithin(resolvedRoot, resolved)) throw new Error(`Path escapes workspace: ${requested}`);

  // Check the nearest existing ancestor so new file paths under an existing
  // symlink cannot escape the workspace either.
  let probe = resolved;
  while (!fsSync.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realRoot = fsSync.realpathSync.native(resolvedRoot);
    const realProbe = fsSync.realpathSync.native(probe);
    if (!isWithin(realRoot, realProbe)) throw new Error(`Path resolves outside workspace through a symlink: ${requested}`);
  } catch (error) {
    if (error instanceof Error && error.message.includes("outside workspace")) throw error;
    // If the workspace does not exist yet, lexical validation is all we can do.
  }
  return resolved;
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export async function walkFiles(root: string, extensions?: Set<string>): Promise<string[]> {
  const found: string[] = [];
  const ignored = new Set([".git", "node_modules", ".harness", "dist", ".venv", "__pycache__"]);
  async function visit(dir: string): Promise<void> {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile() && (!extensions || extensions.has(path.extname(entry.name).toLowerCase()))) found.push(full);
    }
  }
  await visit(root);
  return found;
}

export function slugify(value: string): string {
  return value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "note";
}
