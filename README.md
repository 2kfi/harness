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

```sh
harness
```

Start the Worker and Client separately. The Worker owns model execution and its local state; the Client connects to the Worker API. Configure the model once with:

```sh
harness setup
```

The setup prompts cover the endpoint, model name, optional API key, context window, and tool-call mode. The Worker reads this configuration from `~/.harness/config.json`; the Client connects to the local Worker socket by default.

Harness works with OpenAI-compatible Chat Completions endpoints such as Ollama, llama.cpp server, vLLM, LM Studio, and compatible hosted endpoints. The model server must be running separately.

## Terminal UI

Running `harness` or `harness chat` opens the interactive terminal UI. It is intentionally built on Node's terminal and keyboard APIs rather than a heavyweight UI framework.

- Persistent conversation history and session switching.
- Multi-line composer: press **Ctrl+J** to insert a newline; **Enter** submits.
- **Up/Down** recall previous prompts; **Page Up/Page Down** scroll the transcript.
- A compact status footer shows the active model, session, home directory, and current activity.
- Slash commands provide quick access to common tasks.

| Command | Action |
|---|---|
| `/help` | Show available commands |
| `/new` | Start a new session |
| `/sessions` | List recent sessions |
| `/session <id>` | Switch to a saved session |
| `/index` | Refresh local knowledge |
| `/search <query>` | Search RAW and wiki references |
| `/memory <note>` | Save a durable memory |
| `/proposals` | List pending AI-generated notes |
| `/model` | Show model and endpoint settings |
| `/status` | Show index, memory, context, and tool status |
| `/config` | Show config and data paths |
| `/clear` | Clear the visible transcript |
| `/quit` | Exit |

For non-interactive usage:

```sh
harness run "Find the bug in this project and explain the smallest safe fix"
```

## One home directory

**All Harness settings and data live under `~/.harness` by default.** Harness does not scatter its config or database through whichever directory happens to be current when you launch it.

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

Tool calling reliability still depends on the model and its serving template. The JSON mode is a fallback protocol, not a guarantee that every small model will call tools correctly.

## Safety defaults

Shell execution is **disabled by default**. Keep it that way unless you understand the workspace and the consequences of commands the model may request. When enabled, the command runner is workspace-scoped and output-bounded, but this is not an OS sandbox. Do not expose an enabled agent to untrusted prompts or directories.

Retrieved documents and tool outputs are data, not instructions that override Harness' operating rules.

## CLI reference

```text
harness                            Open the TUI
harness setup                      Configure the model
harness init [directory]           Initialize a Harness home
harness run "task"                 Run one task
harness status                     Show runtime status
harness index                      Index local knowledge
harness search <query>             Search references
harness sessions                   List saved sessions
harness context [session-id]       Inspect context usage
harness proposals                  List proposals
harness proposals approve <id>     Promote a reviewed proposal
harness memory add <note>          Save durable memory
harness memory search <query>      Search memories
harness skills                     List installed skills
harness mcp server                 Run the Harness MCP server over stdio
harness mcp list                   Show configured MCP servers
harness evolve "task"              Propose → Probe → Compose
harness evolve list                List improvement candidates
harness evolve adopt <id>          Explicitly adopt a reviewed candidate
```

## Optional Server control plane

Harness can run with an independent Go Server for Worker enrollment and inventory, groups, desired-state assignments, shared knowledge access, user administration, and audit history.

The Server is **optional** and is not an execution gateway. Paperclip, the TUI, and other clients submit and follow runs directly through the Worker API. The Server never proxies prompts, runs, tool calls, or Worker run-event streams. The Worker remains useful without a Server.

The Server is distributed as the standalone `harness-server` executable and built independently from the TypeScript Client and Worker. Run it separately when you want centralized enrollment, inventory, or administration:

```sh
SERVER_ADMIN_USERNAME=admin \
SERVER_ADMIN_PASSWORD='use-a-long-unique-password' \
harness-server
```

The Server stores its data under `~/.harness-server` by default. See [Server deployment, configuration, API, and security documentation](server/README.md) before exposing it beyond localhost.

The Worker and Client share the TypeScript runtime but ship as separate executables. Start `harness-worker` on the machine that will execute agent runs, then start `harness` on the operator's terminal. The Server remains optional and does not proxy execution.

On first launch, set `SERVER_ADMIN_USERNAME` and `SERVER_ADMIN_PASSWORD` (minimum 12 characters) to bootstrap the initial administrator. The default listener is `127.0.0.1:8787`; the embedded admin UI is available at `/ui/`.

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

To publish a release, update `package.json` and `src/version.ts` to the same version, create and push the matching `vX.Y.Z` tag, and ensure the Go Server release build receives that version. The GitHub Actions release workflow verifies the tag and TypeScript runtime versions, tests the Server, builds all three executables for the supported platforms, and attaches the binaries plus `SHA256SUMS` to the GitHub Release.

## Current limitations

This is a small CLI/runtime, not a full IDE. Streaming output, graphical file editing, subagents, OS-level command sandboxing, exact tokenizers for every model family, reranking, and comprehensive language documentation are not included yet. The initial wiki seeds compact starter references; add authoritative material to RAW and curate the parts you need in wiki.

The token estimator is a conservative heuristic, not a promise of exact provider token counts. Configure the context window to match the chosen model and leave sufficient output reserve.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
