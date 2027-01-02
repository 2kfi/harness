# Harness

**A local-first, model-agnostic agent harness for small language models.** Harness wraps a model with persistent knowledge, durable memory, disciplined context management, tools, skills, and MCP. It is designed for small and self-hosted models, including models under 18B parameters.

The v0.3.0 release ships three standalone executables: the Worker-connected TUI Client (`harness`), the headless execution Worker (`harness-worker`), and the optional Go control-plane Server (`harness-server`).

## Install

### Linux and macOS

```sh
curl -fsSL https://raw.githubusercontent.com/2kfi/harness/main/install.sh | sh
```

### Windows PowerShell

```powershell
irm https://raw.githubusercontent.com/2kfi/harness/main/install.ps1 | iex
```

The installer downloads the latest published GitHub release for your operating system and architecture. Available release assets:

| Platform | Client | Worker | Server |
|---|---|---|---|
| Linux x64 | `harness-linux-x64` | `harness-worker-linux-x64` | `harness-server-linux-x64` |
| Linux ARM64 | `harness-linux-arm64` | `harness-worker-linux-arm64` | `harness-server-linux-arm64` |
| macOS x64 | `harness-macos-x64` | `harness-worker-macos-x64` | `harness-server-macos-x64` |
| macOS Apple Silicon | `harness-macos-arm64` | `harness-worker-macos-arm64` | `harness-server-macos-arm64` |
| Windows x64 | `harness-windows-x64.exe` | `harness-worker-windows-x64.exe` | `harness-server-windows-x64.exe` |

The installer downloads all three executables and verifies each against `SHA256SUMS`. Node.js is not required on the target machine. If the installer places the commands in `~/.local/bin`, make sure that directory is on your PATH.

## First run

Configure the model and Worker settings:

```sh
harness setup
```

Start the headless Worker on the machine that will execute agent runs:

```sh
harness-worker
```

In a second terminal, launch the Client/TUI:

```sh
harness
```

The Client connects to the local Worker socket by default. For a remote Worker, use the Client's `--url` option and a scoped bearer token. The Worker reads its model and runtime configuration from `~/.harness/config.json`.

The setup prompts cover the endpoint, model name, optional API key, context window, and tool-call mode.

## Terminal UI

Running `harness` or `harness chat` opens the Worker-connected client TUI (rendered with the vendored pi-tui). A local legacy TUI remains in `src/tui.ts` for development, but the default command connects to a Worker.

- Persistent Worker session history and session switching.
- Multi-line composer: **Enter** submits; **Shift+Enter/Ctrl+J** inserts a newline.
- **Up/Down** recall previous prompts; **Page Up/Page Down** scroll the transcript.
- Slash commands provide quick access to Worker/client tasks.

| Command | Action |
|---|---|
| `/help` | Show commands and keyboard shortcuts |
| `/new` | Create a new Worker session |
| `/sessions` | List recent sessions |
| `/use <id>` | Attach to a saved session |
| `/agents` | List agent profiles advertised by the Worker |
| `/agent <name>` | Select the agent for the next run |
| `/runs` | List runs for the current session |
| `/run <task>` | Submit a task to the Worker |
| `/children [run_id]` | List child agents for a parent run |
| `/child <run_id>` | Attach the transcript view to a child agent |
| `/cancel-child <run_id>` | Cancel a delegated child run |
| `/instructions <text>` | Set task-specific client instructions (or clear with no text) |
| `/context` | Inspect Worker context capabilities |
| `/status` | Show Worker identity, version, scopes, and status |
| `/cancel` | Request cancellation of the active run |
| `/reconnect` | Reconnect and refresh the Worker |
| `/clear` | Clear the visible transcript |
| `/exit` | Detach; the Worker keeps running |

For non-interactive usage:

```sh
harness run "Find the bug in this project and explain the smallest safe fix" --agent build --json
```

## One home directory

**Worker and Client settings live under `~/.harness` by default.** The optional control-plane Server keeps its separate data under `~/.harness-server`.

```text
~/.harness/
├── config.json            # Model, context, paths, and MCP settings
├── .env                   # Optional environment variables / secrets
├── RAW/                   # Original documentation and source material
├── wiki/                  # Curated, versioned Markdown references
├── AI_out/                # Unverified agent-generated notes
│   └── proposals/
├── skills/                # Reusable SKILL.md procedures
└── state/
    ├── harness.sqlite     # Sessions, messages, memories, index, experiments
    ├── active-harness.json
    └── evolution/         # Evidence and reviewable harness candidates
```

The config file is written with owner-only permissions where the operating system supports POSIX file modes. Keep API keys private and do not commit your personal `~/.harness` folder to a repository.

To use another location, set `HARNESS_HOME` before launching:

```sh
HARNESS_HOME=/srv/harness harness
```

PowerShell:

```powershell
$env:HARNESS_HOME = "$HOME\AppData\\Local\\Harness"
harness
```

The old `harness.config.json` filename is still read as a migration fallback. New settings are saved to `config.json`.

## Knowledge model

Harness keeps three intentionally separate knowledge layers:

| Directory | Role | Default retrieval |
|---|---|---|
| `RAW/` | Imported manuals, source trees, specs, and original material | Yes |
| `wiki/` | Human-curated, versioned references and examples | Yes; ranked above RAW |
| `AI_out/` | Agent-generated discoveries and draft notes | No; explicitly opt in |

Nothing in `AI_out/` becomes trusted automatically. The agent writes proposals for review; promotion to the wiki is an explicit action.

Index and search from the CLI:

```sh
harness index
harness search "Rust loop syntax" --language rust --version stable --topic loops
```

Retrieval uses SQLite FTS5/BM25 for exact identifiers and syntax. Optional OpenAI-compatible embeddings add cosine similarity and reciprocal-rank fusion; no external vector database is required. If embeddings are disabled or unavailable, lexical search remains available.

## Agent runtime

Harness is independent software, not a fork or code port. Its design references include:

- [Pi](https://github.com/badlogic/pi-mono) for a compact TypeScript agent loop and interactive coding-agent experience.
- [Harness²](https://github.com/google-research/harness2) for the evidence-oriented Propose → Probe → Compose improvement idea.

The runtime includes:

- An OpenAI-compatible chat provider.
- Native function calls and a strict JSON action fallback for models that struggle with tool schemas.
- Context budgeting, transcript persistence, summarization, retrieval, and bounded tool outputs.
- SQLite-backed memory and search.
- Task-relevant `SKILL.md` loading.
- MCP client support for stdio and Streamable HTTP.
- A small MCP server exposing knowledge and memory operations.
- An evidence-based harness improvement loop with explicit human adoption.
- Adaptive reasoning safeguards: repeated tool-call loop detection, failed-round budgets, and per-run metrics.
- Optional task-aware model routing (separate models for execution/planning/summarization/vision via config).
- Multimodal message support (text + image_url parts) with vision-route selection when configured.
- Improved hybrid retrieval with optional query transformation and lightweight reranking (no extra model required).

Tool calling reliability still depends on the model and its serving template. The JSON mode is a fallback protocol, not a guarantee that every small model will call tools correctly.

### Advanced configuration (optional)

All features remain backward compatible; defaults keep the existing single-model local behavior.

```json
{
  "agent": {
    "maxToolRounds": 8,
    "maxRepeatedToolCalls": 2,
    "maxFailedToolRounds": 3,
    "stream": false,
    "models": { "build": "qwen3.5:0.8b", "plan": "qwen3.5:0.8b" }
  },
  "routing": {
    "enabled": true,
    "default": "local",
    "routes": {
      "local": { "model": "qwen3.5:0.8b", "baseUrl": "http://127.0.0.1:11434/v1", "supportsTools": true },
      "vision": { "model": "llava:7b", "baseUrl": "http://127.0.0.1:11434/v1", "supportsVision": true }
    }
  },
  "retrieval": { "queryTransform": true, "rerank": true, "maxCandidates": 24 },
  "metrics": { "enabled": true }
}
```

Notes:
- `routing.routes` selects OpenAI-compatible models per purpose; image inputs pick a `supportsVision` route when available.
- `maxRepeatedToolCalls` / `maxFailedToolRounds` prevent stuck loops and wasted calls on small models.
- Retrieval reranking/query transform are lightweight and local (no extra model). Embeddings remain optional.
- Multimodal inputs are accepted through the Worker API `content` array (`text` / `image_url` parts) and passed through to vision-capable providers.

## Safety defaults

Shell execution is **disabled by default**. Keep it that way unless you understand the workspace and the consequences of commands the model may request. When enabled, the command runner is workspace-scoped and output-bounded, but this is not an OS sandbox. Do not expose an enabled agent to untrusted prompts or directories.

Retrieved documents and tool outputs are data, not instructions that override Harness' operating rules.

## CLI reference

```text
harness                                      Open the Worker-connected TUI
harness client [--url URL | --socket PATH] [--token-env NAME] [--session ID]  Connect to a Worker
harness setup                                Configure the model
harness init [directory]                     Initialize a Harness home
harness run "<task>" [--agent A] [--session ID] [--instructions TEXT] [--url URL | --socket PATH] [--token-env NAME] [--json]
                                             Submit one task to the Worker
harness status                               Show runtime status
harness doctor                               Check home, config, and local state
harness config                               Show resolved config (secrets redacted)
harness index                                Index local knowledge
harness search <query>                       Search references
harness sessions                             List saved sessions
harness context [session-id]                 Inspect context usage
harness proposals                            List proposals
harness proposals approve <id>               Promote a reviewed proposal
harness memory add <note>                    Save durable memory
harness memory search <query>                Search memories
harness skills                               List installed skills
harness mcp server                           Run the Harness MCP server over stdio
harness mcp list                             Show configured MCP servers
harness worker start [--host H] [--port P]   Start the headless Worker API
harness worker token create <tui|paperclip|admin> [label]  Create a scoped bearer credential
harness worker token revoke <id>             Revoke a bearer credential
harness evolve "task"                        Propose → Probe → Compose
harness evolve list                          List improvement candidates
harness evolve adopt <id>                    Explicitly adopt a reviewed candidate
harness-worker [--host H --port P]           Start the standalone headless Worker
harness-server [--host H --port P]           Start the standalone Server control plane
```

## Optional Server control plane

The independent Go Server provides Worker enrollment and inventory, groups, desired-state assignments, shared knowledge access, user administration, and audit history.

The Server is **optional** and is not an execution gateway. Paperclip, the TUI, and other clients submit and follow runs directly through the Worker API. The Server never proxies prompts, runs, tool calls, or Worker run-event streams. The Worker remains useful without a Server.

Run the standalone Server when you want centralized enrollment, inventory, or administration:

```sh
SERVER_ADMIN_USERNAME=admin \
SERVER_ADMIN_PASSWORD='replace-with-a-long-unique-password' \
harness-server
```

The Server stores its data under `~/.harness-server` by default. On first launch, set `SERVER_ADMIN_USERNAME` and `SERVER_ADMIN_PASSWORD` (minimum 12 characters) to bootstrap the initial administrator. The default listener is `127.0.0.1:8787`; the embedded admin UI is available at `/ui/`.

The Worker and Client share the TypeScript runtime but ship as separate executables. Start `harness-worker` on the machine that executes agent runs (optional `--host`/`--port` override the configured listen address), then start `harness` on the operator's terminal. The Server is independent and never proxies execution (`harness-server --host 0.0.0.0 --port 8787`).

See [Server deployment, configuration, API, and security documentation](server/README.md) before exposing it beyond localhost.

## Development

Requirements: Node.js 22.13 or newer.

```sh
git clone https://github.com/2kfi/harness.git
cd harness
npm install
npm run check
npm run dev
```

Build the Client and Worker standalone binaries locally:

```sh
npm run build:client
npm run build:worker
```

The standalone Go Server can be built from `server/` with `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./dist/harness-server ./cmd/harness-server`.

To publish a release, update `package.json` and `src/version.ts` to the same version, then create and push the matching `vX.Y.Z` tag. The GitHub Actions release workflow verifies the tag and TypeScript runtime versions, tests the Server, injects the same version into the Go Server binary, builds all three executables for the supported platforms, and attaches the binaries plus `SHA256SUMS` to the GitHub Release.

## Current limitations

This is a small CLI/runtime, not a full IDE. Graphical file editing, OS-level command sandboxing, exact tokenizers for every model family, and comprehensive language documentation are not included. Retrieval reranking/query-transform are lightweight local heuristics (not cross-encoder models). Streaming is supported for plain-text model responses when enabled; tool-call streaming is not implemented. Multimodal support is limited to image inputs passed to configured vision-capable providers. The initial wiki seeds compact starter references; add authoritative material to RAW and curate the parts you need in wiki.

The token estimator is a conservative heuristic, not a promise of exact provider token counts. Configure the context window to match the chosen model and leave sufficient output reserve.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
