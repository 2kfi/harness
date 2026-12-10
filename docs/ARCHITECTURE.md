# Architecture

Harness is a local-first runtime around a model endpoint. It is intentionally a compact CLI/runtime first; the TUI and multi-agent orchestration are not part of the initial release.

## Runtime path

```text
User task
   |
   v
Agent runtime ---- skills (selected by task)
   |
   +---- context manager ---- durable transcript + summary + persistent memories
   |                        + retrieval (wiki / RAW; AI_out opt-in)
   |
   +---- model provider (OpenAI-compatible Chat Completions)
   |
   +---- built-in tools + remote MCP tools
   |
   +---- bounded tool outputs -> context manager -> next model turn
```

The provider adapter does not own session history. The SQLite database is the source of truth for conversation messages, summaries, memory notes, indexed documents, tool events, and review candidates. Every agent request is assembled from durable state and then trimmed to the configured budget.

## Knowledge layers

| Layer | Intended content | Default trust | Retrieval |
|---|---|---|---|
| `RAW/` | Original manuals, source trees, specs, and notes | Source | Yes |
| `wiki/` | Small, curated, versioned Markdown references | Curated | Yes; ranked above RAW |
| `AI_out/` | Agent-generated notes and discoveries | Unverified | No, unless explicitly requested |

Indexing keeps source provenance, path, title, frontmatter metadata, text chunks, optional embeddings, and a content hash. Changed documents are re-indexed. A successfully completed scan prunes documents that were removed; an incomplete scan does not delete possibly inaccessible records.

SQLite FTS5/BM25 handles exact identifiers and syntax. Optional embeddings add cosine-similarity retrieval and reciprocal-rank fusion. Embeddings are optional and stored in SQLite; no separate vector service is required.

## Context lifecycle

1. Persist the new user message.
2. If pending history crosses the compaction threshold, summarize only complete older turns and store a checkpoint. The full transcript remains in SQLite.
3. Retrieve task-relevant memories, knowledge chunks, and a small number of `SKILL.md` procedures.
4. Assemble a system prompt with bounded reference and skill budgets.
5. Fit recent messages into the remaining input budget. Trim old turns before clipping the current request; clip oversized tool results and preserve the current user turn.
6. Execute at most the configured number of tool rounds. Persist every assistant/tool message and re-budget before the next model call.

The built-in token estimator is intentionally approximate. Configure the context window and output reserve for the selected model. Exact tokenizer adapters are planned; no generic character heuristic can guarantee a provider's exact token count.

## Small-model tool use

- `native`: use provider-native function calling only.
- `json`: omit native tool schemas and ask the model to emit one strict Harness action envelope at a time.
- `auto`: provide native tools and the compact JSON fallback catalogue.

The JSON fallback recognizes only explicit `harness_action` envelopes. Arbitrary JSON in a normal answer is not treated as a tool call. Tool names and arguments are checked against the runtime registry before execution.

## MCP

Harness can connect to configured MCP servers over stdio or Streamable HTTP. Remote tools receive namespaced function names to avoid collisions. `harness mcp server` exposes selected knowledge and memory operations over stdio. The initial MCP server is a knowledge/memory bridge, not an MCP proxy for every local tool.

## Evidence-based evolution

The Harness²-inspired loop creates a candidate instruction, runs a baseline and candidate prompt against the same probe task, records both outputs and a model-judged comparison, and composes a reviewable lesson. It never changes active instructions automatically. The A/B probe is cheap and suggestive; it is not a deterministic benchmark or a sandboxed code-quality evaluation.
