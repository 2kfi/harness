# Harness

**A local-first, model-agnostic agent harness built to make small language models useful.** Harness adds persistent knowledge, tool use, durable memory, strict context budgeting, skills, and MCP around models whose weights stay fixed.

Harness is designed for local and self-hosted models below 18B parameters, including small Qwen models. It speaks the OpenAI-compatible Chat Completions API, so it can work with Ollama, llama.cpp server, vLLM, LM Studio, and compatible hosted endpoints. Tool calling can use native OpenAI tool calls or a strict text-JSON action protocol for models that do not reliably emit native tool calls. The default `auto` mode supplies both paths; `json` disables native function definitions and relies on the text protocol. Actual reliability still depends on the model and serving template.

## What it combines

Harness is an independent implementation, not a fork or code port. Its design references are [Pi](https://github.com/badlogic/pi-mono) for a minimal TypeScript agent runtime and [Harness²](https://github.com/google-research/harness2) for evidence-oriented harness improvement.

- **Pi-inspired runtime:** compact TypeScript agent loop, simple tools, skills, and composable extensions.
- **Harness²-inspired improvement loop:** Propose → Probe → Compose, with evidence recorded and explicit adoption. Harness² is a Google Research project, not an officially supported Google product; Harness is an independent implementation of ideas, not a port.
- **Your three-layer knowledge design:** `RAW/` for source material, `wiki/` for curated references, and `AI_out/` for unverified agent-generated notes.
- **Context management:** persistent SQLite sessions, durable summaries, bounded retrieval, token budgeting, and tool-output clipping.
- **MCP:** connect to external stdio or Streamable HTTP MCP servers, and expose the knowledge/memory tools as an MCP server.

## Quick start

Requirements: Node.js 22.13+.

```bash
npm install
npm run build
npm link
mkdir my-agent-workspace && cd my-agent-workspace
harness init
```

Configure `harness.config.json`:

```json
{
  "model": {
    "baseUrl": "http://127.0.0.1:11434/v1",
    "name": "qwen3.5:0.8b",
    "apiKey": "",
    "temperature": 0.2,
    "maxOutputTokens": 1024
  },
  "embeddings": {
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "nomic-embed-text",
    "apiKey": ""
  },
  "context": {
    "maxTokens": 8192,
    "reserveOutputTokens": 1024,
    "retrievalTokens": 1600,
    "recentMessages": 10,
    "compactAtRatio": 0.78
  },
  "agent": {
    "maxToolRounds": 8,
    "maxToolOutputChars": 7000,
    "allowShell": false,
    "toolMode": "auto"
  },
  "mcp": { "servers": {} }
}
```

Index your references and start chatting:

```bash
harness index
harness chat
```

Or run one task:

```bash
harness run "Write a small Go HTTP server and explain the error handling"
```

## Workspace layout

```text
workspace/
├── RAW/                 # Imported originals; indexed, never edited by Harness
├── wiki/                # Curated Markdown references, versioned by topic
├── AI_out/              # Agent-generated proposals; unverified by default
│   └── proposals/
├── skills/              # SKILL.md procedures, loaded by task relevance
├── .harness/
│   ├── harness.sqlite   # Sessions, summaries, chunks, memories, experiments
│   ├── active-harness.json
│   └── evolution/
└── harness.config.json
```

### Trust and promotion

- `wiki/` is treated as curated reference material.
- `RAW/` is source material. It may be incomplete, old, or unfiltered.
- `AI_out/` is **unverified** and is excluded from default retrieval.
- Agent-generated notes are saved as pending proposals. Review with `harness proposals`, then explicitly promote with `harness proposals approve <id>` and run `harness index`.

Nothing in `AI_out/` silently becomes trusted knowledge.

## Context management

Harness stores the full message history in SQLite and sends only a bounded slice to the model. When the active history approaches the configured context threshold, it summarizes older turns and stores a durable checkpoint while retaining recent messages. A conservative mixed ASCII/Unicode character estimate is used by default because exact tokenization is model-specific; set `context.maxTokens` to the actual model context window and leave sufficient output reserve.

The prompt is assembled in this order:

1. Core operating rules and adopted harness lessons.
2. Persistent memories relevant to the current task.
3. A bounded set of retrieved references (wiki preferred over RAW).
4. Relevant `SKILL.md` instructions.
5. Durable session summary and recent messages.

Retrieval uses SQLite FTS5/BM25 for exact identifiers and syntax, optional dense embeddings and reciprocal-rank fusion for conceptual queries, plus frontmatter filters for `language`, `version`, `topic`, and `type`. Use `harness search "loop syntax" --language rust --version stable --topic loops`, or supply the same `filters` object to the `knowledge_search` agent/MCP tool. Configure `embeddings.model` and optionally `embeddings.baseUrl` in `harness.config.json`; the same OpenAI-compatible `/embeddings` shape is used. Vectors are stored as JSON in SQLite and cosine-scored in-process, so no external vector database is required. Lexical retrieval remains available when embeddings are disabled or unreachable. Use `harness context [session-id]` to inspect transcript size, durable summaries, and the configured budget. Reranking remains a later optimization.

## MCP

### Connect to remote MCP servers

Add servers under `mcp.servers` in `harness.config.json`:

```json
{
  "mcp": {
    "servers": {
      "filesystem": {
        "transport": "stdio",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"],
        "enabled": true
      },
      "internal-tools": {
        "transport": "http",
        "url": "http://127.0.0.1:3001/mcp",
        "headers": {},
        "enabled": true
      }
    }
  }
}
```

Remote tools are namespaced as `mcp__<server>__<tool>` to avoid collisions with built-in tools.

### Expose Harness knowledge through MCP

```bash
harness mcp server
```

The stdio MCP server exposes `knowledge_search`, `knowledge_propose`, `memory_recall`, and `memory_remember`.

## Skills

Put a `SKILL.md` at `skills/<skill-name>/SKILL.md`:

```markdown
---
name: rust-debugging
description: Diagnose Rust compiler and borrow-checker errors
---

# Rust debugging

1. Read the full compiler diagnostic.
2. Search the wiki for the relevant language feature.
3. Make the smallest fix and run the relevant check.
```

Harness selects a small number of relevant skills for each task instead of injecting every skill into every prompt.

## Harness evolution

Run:

```bash
harness evolve "The agent repeatedly forgets to run tests after editing code"
```

This runs a constrained Propose → Probe → Compose cycle: it proposes one prompt-level improvement, probes baseline and candidate instructions against the same task, asks for a contrastive assessment, and composes only evidence-supported guidance. It does not modify the active harness automatically.

Review `.harness/evolution/<id>.md`, then explicitly adopt:

```bash
harness evolve adopt <id>
```

The probe is an inexpensive prompt-level comparison, not a substitute for a benchmark suite or a sandboxed end-to-end coding evaluation. Treat model-judged evidence as suggestive, not ground truth.

## Shell access

Shell execution is disabled by default. Enable it only in a workspace you trust:

```json
{ "agent": { "allowShell": true } }
```

When enabled, the model receives `run_command`, which runs inside the workspace with bounded output and a timeout. Do not expose an enabled agent to untrusted prompts or workspaces without adding an OS-level sandbox.

## Environment variables

| Variable | Purpose |
|---|---|
| `HARNESS_BASE_URL` | OpenAI-compatible chat endpoint |
| `HARNESS_MODEL` | Model identifier |
| `HARNESS_API_KEY` | API key, when required |
| `HARNESS_CONTEXT_TOKENS` | Context window budget |
| `HARNESS_MAX_OUTPUT_TOKENS` | Max response tokens per call |
| `HARNESS_ALLOW_SHELL` | Explicitly enable shell tools |
| `HARNESS_TOOL_MODE` | `auto`, `native`, or `json` tool protocol |

## Development

```bash
npm install
npm run check
npm run dev -- status
```

## Current scope and limitations

This first release is a CLI/runtime rather than a graphical app. It does not yet include subagents, automatic background indexing, streaming output, an exact tokenizer for every model, a sandbox for executing generated code, or a comprehensive encyclopedic wiki. `harness init` seeds small starter references for Python, Go, Rust, C, C++, JavaScript, TypeScript, and x86-64 assembly; import the authoritative docs you need into `RAW/` and curate versioned notes in `wiki/`.

The token estimator is a budget heuristic, not a guarantee of exact provider token counts. `node:sqlite` is built into the supported Node.js versions but remains marked experimental by Node.js. Test your selected model's actual tool-call behavior and choose `toolMode` accordingly.

## Roadmap

- [x] OpenAI-compatible model adapter
- [x] Persistent SQLite chat history and summaries
- [x] RAW/wiki/AI_out indexing and trust-aware retrieval
- [x] Skill loading and relevance selection
- [x] MCP client (stdio + Streamable HTTP)
- [x] MCP server for knowledge and memory
- [x] Propose → Probe → Compose harness evolution with explicit adoption
- [x] Optional embedding-backed hybrid retrieval with reciprocal-rank fusion
- [ ] Reranking
- [ ] Better tokenizer adapters per model family
- [ ] Subagents with isolated context budgets
- [ ] Sandbox-backed code execution and eval harness
- [ ] TUI with context utilization and retrieval inspection
- [ ] File watchers and incremental re-indexing

## License

GPL-3.0-only. See [`LICENSE`](LICENSE) for the full license text.
