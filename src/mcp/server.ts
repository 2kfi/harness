import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import type { HarnessDB } from "../db.js";
import { searchKnowledge } from "../knowledge/search.js";
import type { HarnessConfig } from "../config.js";
import { createProposal } from "../knowledge/proposals.js";
import type { EmbeddingsProvider } from "../providers/embeddings.js";
import type { KnowledgeFilters } from "../types.js";

export async function startMCPServer(config: HarnessConfig, db: HarnessDB, embeddings?: EmbeddingsProvider): Promise<void> {
  const createServer = () => {
    const server = new McpServer({ name: "2kfi-harness-knowledge", version: "0.2.0" });

    server.registerTool("knowledge_search", {
      description: "Search the persistent RAW/wiki knowledge base. AI_out is excluded unless explicitly requested.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(12).optional(),
        include_unverified: z.boolean().optional(),
        filters: z.object({ language: z.string().optional(), version: z.string().optional(), topic: z.string().optional(), type: z.string().optional() }).optional(),
      }),
    }, async ({ query, limit, include_unverified, filters }) => {
      let vector: number[] | undefined;
      if (embeddings?.enabled) {
        try { vector = (await embeddings.embed([query]))?.[0]; } catch { /* FTS5 remains available. */ }
      }
      const selectedFilters: KnowledgeFilters = {};
      if (filters?.language) selectedFilters.language = filters.language;
      if (filters?.version) selectedFilters.version = filters.version;
      if (filters?.topic) selectedFilters.topic = filters.topic;
      if (filters?.type) selectedFilters.type = filters.type;
      const results = searchKnowledge(db, query, limit ?? 6, Boolean(include_unverified), vector, selectedFilters);
      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    });

    server.registerTool("knowledge_propose", {
      description: "Save an unverified knowledge note to AI_out for later review. It is not promoted automatically.",
      inputSchema: z.object({ title: z.string().min(1), content: z.string().min(1), tags: z.array(z.string()).optional() }),
    }, async ({ title, content, tags }) => {
      const proposal = await createProposal(config, db, title, content, tags ?? []);
      return { content: [{ type: "text", text: "Saved pending proposal " + proposal.id + ": " + proposal.path }] };
    });

    server.registerTool("memory_recall", {
      description: "Recall persistent cross-session notes relevant to a query.",
      inputSchema: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(10).optional() }),
    }, async ({ query, limit }) => {
      const memories = db.searchMemories(query, limit ?? 5);
      return { content: [{ type: "text", text: JSON.stringify(memories, null, 2) }] };
    });

    server.registerTool("memory_remember", {
      description: "Store a concise note in the persistent cross-session memory database.",
      inputSchema: z.object({ content: z.string().min(1), tags: z.string().optional(), importance: z.number().int().min(1).max(5).optional() }),
    }, async ({ content, tags, importance }) => {
      const id = db.addMemory(content, tags ?? "", importance ?? 3);
      return { content: [{ type: "text", text: "Stored memory #" + id + "." }] };
    });

    return server;
  };

  const handle = serveStdio(createServer);
  await new Promise<void>((resolve) => {
    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", close);
      process.off("SIGTERM", close);
      process.stdin.off("end", close);
      await handle.close();
      resolve();
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    process.stdin.once("end", close);
  });
}
