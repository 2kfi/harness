# Architecture

Harness is a local-first runtime around an OpenAI-compatible model endpoint. The CLI defaults to a small terminal UI; the runtime, storage, retrieval, and MCP layers remain independent of the interface.

## Home layout

By default, `getHarnessHome()` resolves to `~/.harness`. Set `HARNESS_HOME` to relocate the whole installation. `config.json`, optional `.env`, knowledge folders, skills, and `state/harness.sqlite` live below this root. Relative paths in config are resolved against the home. The legacy `harness.config.json` filename remains readable as a migration fallback.

## Runtime path

```text
TUI / CLI
   |
   v
Agent runtime ---- task-selected skills
   |
   +---- context manager ---- SQLite transcript + durable summary + persistent memories
   |                        + retrieval (wiki / RAW; AI_out opt-in)
   |
   +---- model provider (OpenAI-compatible Chat Completions)
   |
   +---- built-in tools + remote MCP tools
   |
   +---- bounded tool outputs -> context manager -> next model turn
```

The provider adapter does not own session history. SQLite is the source of truth for messages, summaries, memory notes, indexed documents, tool events, and review candidates. Each model request is assembled from durable state and trimmed to the configured input budget.

## Terminal interface

The TUI uses Node terminal APIs, raw keyboard input, ANSI screen controls, and a compact renderer. It supports persistent sessions, prompt history, multiline input, transcript scrolling, and slash commands. No large UI framework is required. `harness run "task"` remains available for scripts and non-interactive execution.

## Multi-agent execution

A Worker run is owned by a primary agent profile. The runtime exposes `delegate_task` only when that profile's delegation-depth policy allows it. Delegation creates a distinct child session and durable child run in the same SQLite database. Parent/child relationships are stored on run records and exposed through the Worker API.

Specialist profiles (`explore`, `review`, and `research`) are read-only. The runtime filters tools by permission group and resolves every requested tool against that filtered registry. Child permissions are intersected with the parent grants; MCP tools are excluded from read-only profiles because they may mutate external systems. Child tasks may be awaited or left running in the background. Parent events report child lifecycle changes, and cancellation of a running parent propagates to its active children.

The current limits are four direct children per parent, the Worker-wide eight-active-run ceiling, a two-minute child timeout cap, and no nested specialist delegation. Background children can finish after their parent run has completed and remain accessible by their run IDs. Specialist agents share the configured workspace but cannot write to it; isolated worktrees, provider selection per agent, configurable approval rules, and custom profile definitions remain future work.

## Knowledge layers

| Layer | Intended content | Default trust | Retrieval |
|---|---|---|---|
| `RAW/` | Original manuals, source trees, specs, and notes | Source | Yes |
| `wiki/` | Small, curated, versioned Markdown references | Curated | Yes; ranked above RAW |
| `AI_out/` | Agent-generated notes and discoveries | Unverified | No, unless explicitly requested |

Indexing records source provenance, path, title, metadata, content hash, text chunks, and optional embeddings. SQLite FTS5/BM25 handles exact identifiers and syntax. Optional embeddings add cosine-similarity retrieval and reciprocal-rank fusion. Embeddings are stored in SQLite; no separate vector database is required.

## Context lifecycle

1. Persist the new user message.
2. When active history crosses its threshold, summarize older complete turns and store a checkpoint; the full transcript remains in SQLite.
3. Retrieve task-relevant memories, knowledge chunks, and a small number of `SKILL.md` procedures.
4. Assemble a bounded system prompt with reference and skill budgets.
5. Fit recent messages into the remaining input budget. Trim old turns before clipping the current request; clip oversized tool results and preserve the newest user turn.
6. Execute at most the configured tool rounds. Persist assistant/tool messages and re-budget before the next model call.

The built-in token estimator is approximate. Configure the model's actual context window and reserve enough output capacity.

## Small-model tool use

- `native`: provider-native function calling only.
- `json`: no native tool schemas; use a strict Harness action envelope.
- `auto`: provide native tools and the compact JSON fallback catalogue.

The JSON fallback recognizes only explicit `harness_action` envelopes. Arbitrary JSON in normal responses is not treated as a tool call. Tool names and arguments are validated against the runtime registry before execution.

## MCP

Harness connects to configured MCP servers over stdio or Streamable HTTP. Remote tools are namespaced to avoid collisions. `harness mcp server` exposes selected knowledge and memory operations over stdio.

## Evidence-based evolution

The Harness²-inspired loop creates a candidate instruction, runs baseline and candidate prompts against the same probe task, records both outputs and a model-judged comparison, and composes a reviewable lesson. It never changes active instructions automatically. This low-cost A/B probe is suggestive evidence, not a deterministic benchmark or a sandboxed coding evaluation.

## Optional Server control plane

The Worker API and Server API are different contracts with different owners:

- **Worker API:** one runtime, including sessions, runs, cancellation, event streams, capabilities, and local resource inventories. Clients such as Paperclip and the TUI connect directly to this API.
- **Server API:** Worker enrollment and identity, heartbeats and inventory, groups and project membership, desired-state assignments, shared knowledge namespaces and access, human administration, and audit.

The Server is an optional Go process. It is not in the execution path and never accepts a task to forward to a Worker. A Worker initiates outbound control-plane requests, authenticates with its own revocable Server credential, and reports its actual state. Desired state is revisioned and scoped explicitly to global, group, project, or individual Worker assignments.

The local Unix-domain socket belongs to the Worker service, not the Server. The Worker creates `~/.harness/state/worker.sock` with owner-only permissions; the same Worker HTTP API is also available over loopback HTTP and optional remote HTTPS. The Server has its own HTTP(S) listener and does not mount or proxy the Worker socket.

The current Worker-side control-plane abstraction is injected through a transport interface. The concrete Server transport and background reconciliation loop remain separate from the Worker run API. This keeps the execution data plane available when the Server is offline.

## Distribution

The npm package is compiled from TypeScript. The tag-triggered release workflow uses `@yao-pkg/pkg` to build standalone Node 24 executables for Linux x64/ARM64, macOS x64/ARM64, and Windows x64, then uploads them as GitHub Release assets. Installer scripts detect the platform and download the corresponding asset.
