import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureDir } from "./utils/fs.js";
import type { ChatMessage, MessageContent, SearchResult, KnowledgeFilters } from "./types.js";

export class HarnessDB {
  readonly raw: DatabaseSync;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.raw = new DatabaseSync(path.join(stateDir, "harness.sqlite"));
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        owner_id TEXT NOT NULL DEFAULT 'local'
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT, name TEXT, tool_call_id TEXT, tool_calls TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
      CREATE TABLE IF NOT EXISTS summaries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        through_message_id INTEGER NOT NULL, content TEXT NOT NULL, token_estimate INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
        title TEXT NOT NULL, body_hash TEXT NOT NULL, trust TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active', updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, content TEXT NOT NULL, embedding TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id, ordinal);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
        chunk_id UNINDEXED, document_id UNINDEXED, source UNINDEXED, path, title, content,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '',
        importance INTEGER NOT NULL DEFAULT 3, created_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(content, tags, tokenize = 'unicode61');
      CREATE TABLE IF NOT EXISTS knowledge_proposals (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, reviewed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS harness_candidates (
        id TEXT PRIMARY KEY, hypothesis TEXT NOT NULL, patch TEXT NOT NULL, evidence TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, adopted_at TEXT
      );
      CREATE TABLE IF NOT EXISTS tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL, output_excerpt TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        started_at TEXT, finished_at TEXT, timeout_at TEXT, result_json TEXT, error_json TEXT,
        idempotency_key TEXT, request_hash TEXT NOT NULL,
        parent_run_id TEXT REFERENCES worker_runs(id) ON DELETE CASCADE,
        agent_name TEXT NOT NULL DEFAULT 'build', depth INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_idempotency
        ON worker_runs(owner_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_worker_runs_owner ON worker_runs(owner_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS worker_run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES worker_runs(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_worker_run_events_run ON worker_run_events(run_id,id);
    `);
    const sessionColumns = this.raw.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    if (!sessionColumns.some(column => column.name === "owner_id")) {
      this.raw.exec("ALTER TABLE sessions ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local'");
    }
    const workerRunColumns = this.raw.prepare("PRAGMA table_info(worker_runs)").all() as Array<{ name: string }>;
    if (!workerRunColumns.some(column => column.name === "parent_run_id")) this.raw.exec("ALTER TABLE worker_runs ADD COLUMN parent_run_id TEXT REFERENCES worker_runs(id) ON DELETE CASCADE");
    if (!workerRunColumns.some(column => column.name === "agent_name")) this.raw.exec("ALTER TABLE worker_runs ADD COLUMN agent_name TEXT NOT NULL DEFAULT 'build'");
    if (!workerRunColumns.some(column => column.name === "depth")) this.raw.exec("ALTER TABLE worker_runs ADD COLUMN depth INTEGER NOT NULL DEFAULT 0");
    this.raw.exec("CREATE INDEX IF NOT EXISTS idx_worker_runs_parent ON worker_runs(parent_run_id,created_at)");
    const documentColumns = this.raw.prepare("PRAGMA table_info(documents)").all() as Array<{ name: string }>;
    if (!documentColumns.some(column => column.name === "metadata")) {
      this.raw.exec("ALTER TABLE documents ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
    }
  }

  createSession(id: string, title: string, ownerId = "local"): void {
    const now = new Date().toISOString();
    this.raw.prepare("INSERT OR IGNORE INTO sessions(id,title,created_at,updated_at,owner_id) VALUES(?,?,?,?,?)")
      .run(id, title, now, now, ownerId);
  }

  listSessions(limit = 20, ownerId?: string): Array<{ id: string; title: string; updated_at: string }> {
    if (ownerId) {
      return this.raw.prepare("SELECT id,title,updated_at FROM sessions WHERE owner_id=? ORDER BY updated_at DESC LIMIT ?")
        .all(ownerId, limit) as Array<{ id: string; title: string; updated_at: string }>;
    }
    return this.raw.prepare("SELECT id,title,updated_at FROM sessions ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<{ id: string; title: string; updated_at: string }>;
  }

  getSession(id: string): { id: string; title: string; created_at: string; updated_at: string; owner_id: string; message_count: number } | undefined {
    return this.raw.prepare(`SELECT s.id,s.title,s.created_at,s.updated_at,s.owner_id,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id) AS message_count
      FROM sessions s WHERE s.id=?`).get(id) as
      { id: string; title: string; created_at: string; updated_at: string; owner_id: string; message_count: number } | undefined;
  }

  createWorkerRun(input: {
    id: string; sessionId: string; ownerId: string; timeoutAt: string;
    idempotencyKey?: string; requestHash: string; parentRunId?: string; agentName?: string; depth?: number;
  }): void {
    const now = new Date().toISOString();
    this.raw.prepare(`INSERT INTO worker_runs
      (id,session_id,owner_id,state,created_at,updated_at,timeout_at,idempotency_key,request_hash,parent_run_id,agent_name,depth)
      VALUES(?,?,?,'queued',?,?,?,?,?,?,?,?)`).run(
        input.id, input.sessionId, input.ownerId, now, now, input.timeoutAt,
        input.idempotencyKey ?? null, input.requestHash, input.parentRunId ?? null, input.agentName ?? "build", input.depth ?? 0,
      );
  }

  findWorkerRunByIdempotency(ownerId: string, key: string): Record<string, unknown> | undefined {
    return this.raw.prepare("SELECT * FROM worker_runs WHERE owner_id=? AND idempotency_key=?")
      .get(ownerId, key) as Record<string, unknown> | undefined;
  }

  getWorkerRun(id: string): Record<string, unknown> | undefined {
    return this.raw.prepare("SELECT * FROM worker_runs WHERE id=?").get(id) as Record<string, unknown> | undefined;
  }

  listChildWorkerRuns(parentRunId: string): Record<string, unknown>[] {
    return this.raw.prepare("SELECT * FROM worker_runs WHERE parent_run_id=? ORDER BY created_at ASC")
      .all(parentRunId) as Record<string, unknown>[];
  }

  transitionWorkerRun(
    id: string,
    state: string,
    options: {
      startedAt?: string; finishedAt?: string;
      result?: Record<string, unknown> | null; error?: Record<string, unknown> | null;
    } = {},
  ): void {
    const current = this.getWorkerRun(id);
    if (!current) throw new Error("Worker run not found.");
    this.raw.prepare(`UPDATE worker_runs SET state=?,updated_at=?,
      started_at=COALESCE(?,started_at),finished_at=COALESCE(?,finished_at),
      result_json=CASE WHEN ? THEN ? ELSE result_json END,
      error_json=CASE WHEN ? THEN ? ELSE error_json END
      WHERE id=?`).run(
        state, new Date().toISOString(), options.startedAt ?? null, options.finishedAt ?? null,
        options.result !== undefined ? 1 : 0, options.result === null || options.result === undefined ? null : JSON.stringify(options.result),
        options.error !== undefined ? 1 : 0, options.error === null || options.error === undefined ? null : JSON.stringify(options.error),
        id,
      );
  }

  appendWorkerRunEvent(runId: string, eventType: string, payload: Record<string, unknown>): number {
    const result = this.raw.prepare("INSERT INTO worker_run_events(run_id,event_type,payload_json,created_at) VALUES(?,?,?,?)")
      .run(runId, eventType, JSON.stringify(payload), new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  listWorkerRunEvents(runId: string, afterId = 0, limit = 200): Array<{
    id: number; run_id: string; event_type: string; payload_json: string; created_at: string;
  }> {
    return this.raw.prepare(`SELECT id,run_id,event_type,payload_json,created_at
      FROM worker_run_events WHERE run_id=? AND id>? ORDER BY id ASC LIMIT ?`)
      .all(runId, afterId, limit) as Array<{
        id: number; run_id: string; event_type: string; payload_json: string; created_at: string;
      }>;
  }

  saveMessage(sessionId: string, message: ChatMessage): number {
    const now = new Date().toISOString();
    const content = typeof message.content === "string" || message.content === null
      ? message.content
      : JSON.stringify(message.content);
    const result = this.raw.prepare(`INSERT INTO messages(session_id,role,content,name,tool_call_id,tool_calls,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(
      sessionId, message.role, content, message.name ?? null, message.tool_call_id ?? null,
      message.tool_calls ? JSON.stringify(message.tool_calls) : null, now,
    );
    this.raw.prepare("UPDATE sessions SET updated_at=? WHERE id=?").run(now, sessionId);
    return Number(result.lastInsertRowid);
  }

  getMessages(sessionId: string): Array<{ id: number; message: ChatMessage }> {
    const rows = this.raw.prepare("SELECT * FROM messages WHERE session_id=? ORDER BY id ASC").all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      id: Number(row["id"]),
      message: {
        role: row["role"] as ChatMessage["role"],
        content: parseStoredContent(row["content"]),
        ...(row["name"] ? { name: String(row["name"]) } : {}),
        ...(row["tool_call_id"] ? { tool_call_id: String(row["tool_call_id"]) } : {}),
        ...(row["tool_calls"] ? { tool_calls: JSON.parse(String(row["tool_calls"])) as NonNullable<ChatMessage["tool_calls"]> } : {}),
      },
    }));
  }

  latestSummary(sessionId: string): { through_message_id: number; content: string } | undefined {
    return this.raw.prepare("SELECT through_message_id,content FROM summaries WHERE session_id=? ORDER BY id DESC LIMIT 1")
      .get(sessionId) as { through_message_id: number; content: string } | undefined;
  }

  saveSummary(sessionId: string, throughMessageId: number, content: string, tokenEstimate: number): void {
    this.raw.prepare("INSERT INTO summaries(session_id,through_message_id,content,token_estimate,created_at) VALUES(?,?,?,?,?)")
      .run(sessionId, throughMessageId, content, tokenEstimate, new Date().toISOString());
  }

  upsertDocument(input: { path: string; source: string; title: string; bodyHash: string; trust: string; chunks: string[]; metadata?: Record<string, string> }): void {
    this.raw.exec("BEGIN");
    try {
      const existing = this.raw.prepare("SELECT id FROM documents WHERE path=?").get(input.path) as { id: number } | undefined;
      let documentId: number;
      const metadata = JSON.stringify(input.metadata ?? {});
      if (existing) {
        documentId = existing.id;
        this.raw.prepare("DELETE FROM chunk_fts WHERE document_id=?").run(documentId);
        this.raw.prepare("DELETE FROM chunks WHERE document_id=?").run(documentId);
        this.raw.prepare("UPDATE documents SET source=?,title=?,body_hash=?,trust=?,metadata=?,status='active',updated_at=? WHERE id=?")
          .run(input.source, input.title, input.bodyHash, input.trust, metadata, new Date().toISOString(), documentId);
      } else {
        const result = this.raw.prepare("INSERT INTO documents(path,source,title,body_hash,trust,metadata,updated_at) VALUES(?,?,?,?,?,?,?)")
          .run(input.path, input.source, input.title, input.bodyHash, input.trust, metadata, new Date().toISOString());
        documentId = Number(result.lastInsertRowid);
      }
      const insertChunk = this.raw.prepare("INSERT INTO chunks(document_id,ordinal,content) VALUES(?,?,?)");
      const insertFts = this.raw.prepare("INSERT INTO chunk_fts(chunk_id,document_id,source,path,title,content) VALUES(?,?,?,?,?,?)");
      for (let i = 0; i < input.chunks.length; i++) {
        const result = insertChunk.run(documentId, i, input.chunks[i]!);
        insertFts.run(Number(result.lastInsertRowid), documentId, input.source, input.path, input.title, input.chunks[i]!);
      }
      this.raw.exec("COMMIT");
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  pruneDocuments(source: string, activePaths: Set<string>): number {
    const rows = this.raw.prepare("SELECT id,path FROM documents WHERE source=?").all(source) as Array<{ id: number; path: string }>;
    const stale = rows.filter(row => !activePaths.has(row.path));
    if (!stale.length) return 0;
    this.raw.exec("BEGIN");
    try {
      const removeFts = this.raw.prepare("DELETE FROM chunk_fts WHERE document_id=?");
      const removeDocument = this.raw.prepare("DELETE FROM documents WHERE id=?");
      for (const row of stale) {
        removeFts.run(row.id);
        removeDocument.run(row.id);
      }
      this.raw.exec("COMMIT");
      return stale.length;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  isDocumentCurrent(documentPath: string, bodyHash: string, requireEmbeddings = false): boolean {
    const row = this.raw.prepare(`SELECT d.body_hash,
      COUNT(c.id) AS chunk_count,
      SUM(CASE WHEN c.embedding IS NOT NULL THEN 1 ELSE 0 END) AS embedded_count
      FROM documents d LEFT JOIN chunks c ON c.document_id=d.id
      WHERE d.path=? GROUP BY d.id`).get(documentPath) as { body_hash: string; chunk_count: number; embedded_count: number | null } | undefined;
    if (!row || row.body_hash !== bodyHash) return false;
    return !requireEmbeddings || (row.chunk_count > 0 && row.embedded_count === row.chunk_count);
  }

  setDocumentEmbeddings(documentPath: string, embeddings: number[][]): void {
    const rows = this.raw.prepare("SELECT c.id FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.path=? ORDER BY c.ordinal ASC")
      .all(documentPath) as Array<{ id: number }>;
    if (rows.length !== embeddings.length) throw new Error(`Embedding count mismatch for ${documentPath}: ${embeddings.length} vectors for ${rows.length} chunks.`);
    const update = this.raw.prepare("UPDATE chunks SET embedding=? WHERE id=?");
    this.raw.exec("BEGIN");
    try {
      rows.forEach((row, index) => update.run(JSON.stringify(embeddings[index]), row.id));
      this.raw.exec("COMMIT");
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  vectorSearch(queryVector: number[], limit: number, sources: string[], filters: KnowledgeFilters = {}): SearchResult[] {
    if (!queryVector.length || !sources.length) return [];
    const placeholders = sources.map(() => "?").join(",");
    const filterEntries = Object.entries(filters).filter((entry): entry is [keyof KnowledgeFilters, string] => Boolean(entry[1]?.trim()));
    const filterSql = filterEntries.map(([key]) => ` AND LOWER(COALESCE(json_extract(d.metadata, '$.${key}'),'')) = LOWER(?)`).join("");
    const rows = this.raw.prepare(`SELECT c.id,d.path,d.source,d.title,c.content AS text,d.trust,d.metadata,c.embedding
      FROM chunks c JOIN documents d ON d.id=c.document_id
      WHERE d.source IN (${placeholders}) AND d.status='active' AND c.embedding IS NOT NULL${filterSql}`)
      .all(...sources, ...filterEntries.map(([, value]) => value)) as Array<Record<string, unknown>>;
    const queryNorm = Math.sqrt(queryVector.reduce((sum, value) => sum + value * value, 0)) || 1;
    const scored: Array<{ result: SearchResult; score: number }> = [];
    for (const row of rows) {
      try {
        const vector = JSON.parse(String(row["embedding"])) as number[];
        if (vector.length !== queryVector.length) continue;
        let dot = 0, norm = 0;
        for (let i = 0; i < vector.length; i++) {
          const value = vector[i] ?? 0;
          dot += value * (queryVector[i] ?? 0);
          norm += value * value;
        }
        const similarity = dot / (Math.sqrt(norm) * queryNorm || 1);
        if (!Number.isFinite(similarity)) continue;
        scored.push({
          result: {
            id: Number(row["id"]), path: String(row["path"]), source: row["source"] as SearchResult["source"],
            title: String(row["title"]), text: String(row["text"]), trust: row["trust"] as SearchResult["trust"], score: similarity,
            ...(row["metadata"] ? { metadata: safeMetadata(String(row["metadata"])) } : {}),
          },
          score: similarity,
        });
      } catch { /* Ignore malformed or legacy vectors; lexical search remains available. */ }
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.result);
  }

  lexicalSearch(query: string, limit: number, sources: string[], filters: KnowledgeFilters = {}): SearchResult[] {
    const terms = query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu)?.slice(0, 12) ?? [];
    if (!terms.length || !sources.length) return [];
    const match = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(" OR ");
    const placeholders = sources.map(() => "?").join(",");
    const filterEntries = Object.entries(filters).filter((entry): entry is [keyof KnowledgeFilters, string] => Boolean(entry[1]?.trim()));
    const filterSql = filterEntries.map(([key]) => ` AND LOWER(COALESCE(json_extract(d.metadata, '$.${key}'),'')) = LOWER(?)`).join("");
    const sql = `SELECT c.id AS id,d.path AS path,d.source AS source,d.title AS title,c.content AS text,d.trust AS trust,d.metadata AS metadata,
      bm25(chunk_fts,0,0,0,0.7,1.3,1.0) AS rank
      FROM chunk_fts JOIN chunks c ON c.id=CAST(chunk_fts.chunk_id AS INTEGER)
      JOIN documents d ON d.id=c.document_id
      WHERE chunk_fts MATCH ? AND d.source IN (${placeholders}) AND d.status='active'${filterSql}
      ORDER BY rank ASC LIMIT ?`;
    const rows = this.raw.prepare(sql).all(match, ...sources, ...filterEntries.map(([, value]) => value), limit) as Array<Record<string, unknown>>;
    return rows.map((row, index) => {
      const rank = Math.max(0, Number(row["rank"] ?? 0));
      return {
        id: Number(row["id"]), path: String(row["path"]), source: row["source"] as SearchResult["source"],
        title: String(row["title"]), text: String(row["text"]), trust: row["trust"] as SearchResult["trust"],
        ...(row["metadata"] ? { metadata: safeMetadata(String(row["metadata"])) } : {}),
        score: 1 / (1 + rank) + (1 / (index + 1)) * 0.025,
      };
    });
  }

  addMemory(content: string, tags = "", importance = 3): number {
    const result = this.raw.prepare("INSERT INTO memories(content,tags,importance,created_at) VALUES(?,?,?,?)")
      .run(content, tags, Math.max(1, Math.min(5, importance)), new Date().toISOString());
    this.raw.prepare("INSERT INTO memory_fts(rowid,content,tags) VALUES(?,?,?)").run(Number(result.lastInsertRowid), content, tags);
    return Number(result.lastInsertRowid);
  }

  searchMemories(query: string, limit = 5): Array<{ id: number; content: string; tags: string; importance: number }> {
    const terms = query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu)?.slice(0, 10) ?? [];
    if (!terms.length) return [];
    const match = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(" OR ");
    return this.raw.prepare(`SELECT m.id,m.content,m.tags,m.importance FROM memory_fts f JOIN memories m ON m.id=f.rowid
      WHERE memory_fts MATCH ? ORDER BY m.importance DESC LIMIT ?`).all(match, limit) as Array<{ id: number; content: string; tags: string; importance: number }>;
  }

  recordToolEvent(sessionId: string, toolName: string, args: unknown, output: string): void {
    this.raw.prepare("INSERT INTO tool_events(session_id,tool_name,args_json,output_excerpt,created_at) VALUES(?,?,?,?,?)")
      .run(sessionId, toolName, JSON.stringify(args).slice(0, 8000), output.slice(0, 1200), new Date().toISOString());
  }

  close(): void { this.raw.close(); }
}

export async function openDatabase(stateDir: string): Promise<HarnessDB> {
  await ensureDir(stateDir);
  return new HarnessDB(stateDir);
}

function safeMetadata(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
}

function parseStoredContent(value: unknown): MessageContent {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (!text.startsWith("[")) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return text;
    const parts = parsed.filter((part): part is { type: string } => !!part && typeof part === "object" && "type" in (part as Record<string, unknown>));
    const valid = parts.every(part => (part.type === "text" && typeof (part as { text?: unknown }).text === "string")
      || (part.type === "image_url" && typeof (part as { image_url?: { url?: unknown } }).image_url?.url === "string"));
    return valid ? (parsed as MessageContent) : text;
  } catch { return text; }
}
