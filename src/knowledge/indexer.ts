import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { HarnessConfig } from "../config.js";
import type { HarnessDB } from "../db.js";
import type { EmbeddingsProvider } from "../providers/embeddings.js";

const TEXT_EXTENSIONS = new Set([
  ".md", ".mdx", ".txt", ".rst", ".adoc", ".html", ".htm", ".json", ".yaml", ".yml", ".toml",
  ".py", ".pyi", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".go", ".rs",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".java", ".kt", ".swift", ".sh", ".bash", ".zsh",
  ".sql", ".proto", ".xml", ".css", ".scss", ".lua", ".rb", ".php", ".ex", ".exs", ".erl", ".hrl",
]);

function splitChunks(text: string, maxChars = 1800, overlap = 240): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + maxChars);
    if (end < normalized.length) {
      const boundary = normalized.lastIndexOf("\n\n", end);
      if (boundary > start + Math.floor(maxChars * 0.55)) end = boundary;
      else {
        const lineBoundary = normalized.lastIndexOf("\n", end);
        if (lineBoundary > start + Math.floor(maxChars * 0.55)) end = lineBoundary;
      }
    }
    const part = normalized.slice(start, end).trim();
    if (part) chunks.push(part);
    if (end >= normalized.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}


const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".harness", "dist", ".venv", "__pycache__"]);

async function discoverFiles(root: string): Promise<{ files: string[]; complete: boolean }> {
  const files: string[] = [];
  let complete = true;
  async function visit(directory: string): Promise<void> {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch { complete = false; return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORED_DIRECTORIES.has(entry.name)) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) files.push(full);
    }
  }
  await visit(root);
  return { files, complete };
}

function metadataFromContent(content: string): Record<string, string> {
  if (!content.startsWith("---\n")) return {};
  const end = content.indexOf("\n---", 4);
  if (end < 0) return {};
  const metadata: Record<string, string> = {};
  for (const line of content.slice(4, end).split("\n")) {
    const match = line.match(/^([a-zA-Z][\w-]*):\s*(.+)$/);
    if (!match) continue;
    const key = match[1]!.toLowerCase().replaceAll("-", "_");
    const value = match[2]!.trim().replace(/^['"]|['"]$/g, "");
    if (value && !value.startsWith("[") && !value.startsWith("{")) metadata[key] = value;
  }
  return metadata;
}

function titleFromContent(file: string, content: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading ?? path.basename(file, path.extname(file)).replace(/[-_]/g, " ");
}

export async function indexKnowledge(config: HarnessConfig, db: HarnessDB, embeddings?: EmbeddingsProvider): Promise<{ files: number; chunks: number; skipped: number; embeddedChunks: number }> {
  const roots = [
    { name: "RAW" as const, dir: config.paths.raw, trust: "source" },
    { name: "wiki" as const, dir: config.paths.wiki, trust: "curated" },
    { name: "AI_out" as const, dir: config.paths.aiOut, trust: "unverified" },
  ];
  let files = 0, chunks = 0, skipped = 0, embeddedChunks = 0;
  for (const root of roots) {
    let rootAvailable = false;
    try { rootAvailable = (await fs.stat(root.dir)).isDirectory(); } catch { /* A missing root is not proof its indexed data should be deleted. */ }
    if (!rootAvailable) continue;
    const discovery = await discoverFiles(root.dir);
    const activePaths = new Set<string>();
    let scanComplete = discovery.complete;
    for (const file of discovery.files) {
      try {
        const content = await fs.readFile(file, "utf8");
        const relative = `${root.name}/${path.relative(root.dir, file).split(path.sep).join("/")}`;
        if (content.length > 2_000_000 || !content.trim()) { skipped++; continue; }
        activePaths.add(relative);
        const hash = createHash("sha256").update(content).digest("hex");
        const pieces = splitChunks(content);
        const canEmbed = Boolean(embeddings?.enabled);
        if (db.isDocumentCurrent(relative, hash, canEmbed)) { skipped++; continue; }
        db.upsertDocument({ path: relative, source: root.name, title: titleFromContent(file, content), bodyHash: hash, trust: root.trust, chunks: pieces, metadata: metadataFromContent(content) });
        if (canEmbed && pieces.length) {
          try {
            const vectors: number[][] = [];
            for (let offset = 0; offset < pieces.length; offset += 32) {
              const batch = pieces.slice(offset, offset + 32);
              const embedded = await embeddings!.embed(batch);
              if (!embedded) throw new Error("Embeddings are unavailable.");
              vectors.push(...embedded);
            }
            db.setDocumentEmbeddings(relative, vectors);
            embeddedChunks += vectors.length;
          } catch (error) {
            // Leave lexical FTS intact; the next `harness index` retries missing embeddings.
            process.stderr.write(`[index] Embeddings skipped for ${relative}: ${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        files++;
        chunks += pieces.length;
      } catch { skipped++; scanComplete = false; }
    }
    if (scanComplete) db.pruneDocuments(root.name, activePaths);
  }
  return { files, chunks, skipped, embeddedChunks };
}
