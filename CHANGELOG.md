# Changelog

## 0.4.0 — Pi TUI integration and platform QOL

- Vendored pi-mono TUI (`packages/tui`, MIT) into `src/pi-tui/` with attribution and rewired the Worker client TUI to pi-tui components.
- Fixed `harness run` client flag parsing leak and added fail-fast missing/unknown flag validation.
- Added strict numeric config parsing/range checks (TS) and strict server env bool/int parsing with key-named errors.
- Improved Worker observability: `x-request-id` on responses, structured internal-error logs, additive health fields, richer startup log/token hint.
- Improved Server QOL: `-h/--help`, version in startup/health, early listen-address validation.
- Aligned help/README with actual client TUI commands and documented `doctor/config` and client/worker flags.

## 0.3.3 — Host/port CLI overrides

- Added `--host` and `--port` flags to `harness-server`.
- Added `--host` and `--port` flags to `harness-worker` / `harness worker start`.

## 0.3.2 — Fix packaged CLI startup

- Fixed pkg-packaged ESM binary startup failure (`A dynamic import callback was not specified`) by using static imports in the CLI entrypoint.

## 0.3.1 — Small-model platform upgrades

- Added adaptive runtime safeguards: repeated tool-call loop detection, failed-round budgets, and per-run metrics.
- Added deterministic task-aware model routing with configurable routes and vision-route selection.
- Improved hybrid retrieval with optional query transform, lightweight local rerank, and near-duplicate dedupe (trust boundaries preserved).
- Added OpenAI-compatible multimodal message support (`text` + `image_url`) across runtime, DB, and Worker API.
- Added optional streaming for plain-text model responses.

## 0.3.0 — Separate Client, Worker, and Server binaries

- Publish the Worker API as a standalone `harness-worker` executable while preserving `harness` as the Client/TUI executable.
- Publish the independent Go control plane as `harness-server`.
- Build all three executables for Linux x64/ARM64, macOS x64/ARM64, and Windows x64 from a version-matched tag.
- Install all three executables with SHA-256 verification on Unix-like systems and Windows.

## 0.2.0 — Quality-of-life release

- Launch directly into a keyboard-driven terminal UI with `harness` or `harness chat`.
- Added persistent TUI sessions, prompt history, multiline input, transcript scrolling, slash commands, and a compact status footer.
- Moved default configuration, knowledge folders, skills, and SQLite state to `~/.harness`.
- Added `HARNESS_HOME` for relocating the complete Harness home.
- Added `harness setup` and owner-only config file permissions where supported.
- Preserved reading of legacy `harness.config.json` files.
- Added Unix and PowerShell one-line installation scripts.
- Added GitHub Actions release builds for Linux x64/ARM64, macOS x64/Apple Silicon, and Windows x64.
- Fixed the strict TypeScript optional-filter error in the MCP server.
- Updated docs and CI smoke checks.

## 0.1.0 — Initial runtime

- Model-agnostic OpenAI-compatible agent runtime.
- Persistent SQLite sessions, summaries, memory, and FTS5 knowledge retrieval.
- RAW/wiki/AI_out knowledge separation, skills, and MCP support.
- Evidence-oriented Propose → Probe → Compose harness improvement loop.
