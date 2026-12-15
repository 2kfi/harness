# ADR 0004: isolated Computers and scoped Secret Service

- **Status:** Accepted for Harness 2.0 PR4, with workload-scoped secret injection continuing in PR5.
- **Date:** 2026-12-14

## Context

The Worker currently has a host-local shell tool for standalone mode. Harness 2.0 needs managed execution environments that are separate from Nodes, Workers, and Agents. Provider credentials and workload secrets must never be copied into ordinary desired-state payloads, logs, prompts, or agent memory.

## Decisions

### 1. Managed fleet commands execute inside a rootless Computer

When control-plane enrollment is enabled, the Worker defaults to a managed persistent-agent Computer. Standalone mode remains local unless explicitly opted in. The default Docker CLI adapter:
- Requires a rootless Docker daemon by default.
- Uses only an operator-allowlisted image.
- Creates a Worker-managed workspace and package-cache mounts; caller-supplied host paths and arbitrary mounts are not accepted.
- Runs with network disabled, read-only root filesystem, all Linux capabilities dropped, no-new-privileges, bounded CPU/memory/PIDs, and bounded command time.
- Does not mount the Docker socket or host root into the workload.
- Executes shell commands through the bounded Computer executor, not a host shell, for managed Worker runs.

The Docker CLI is invoked with argument arrays, not interpolated host-shell commands. The container process runs as root only inside the rootless user namespace; the host identity remains the unprivileged rootless daemon user, and all capabilities are dropped. This permits managed bind-mounted workspace access without granting host-root privileges.

Persistent agent home data is separate from the container lifecycle and survives container rebuild/reset. Removing an ephemeral task Computer deletes its managed workspace. Removing a persistent Computer preserves its workspace unless an explicit purge is requested.

### 2. Environment Profiles are versioned and declarative

The first built-in profiles are `python-venv`, `python-kaggle`, `go-build`, and `node-typescript`. They use managed package caches and avoid installing from the public network by default. Package execution remains inside the isolated Computer. Profiles list required Secret References separately from setup commands.

### 3. Encrypt secrets at rest with AES-256-GCM

The Server stores Secret Reference metadata separately from versioned ciphertext. Each version uses a random nonce and authenticated metadata (Secret ID + version). The master key is provided only by `HARNESS_SECRET_MASTER_KEY` and is excluded from JSON configuration. Missing or incorrect keys fail startup when encrypted records exist. No base64 or obfuscation is treated as encryption.

### 4. Separate secret references, grants, and values

Secret References are opaque IDs. Grants carry a scope kind, scope ID, purpose, expiry, and revocation state. A global grant expresses eligibility only; a separate workload-specific grant is required for delivery. Current model-provider resolution requires a Worker/Node grant and checks the Worker's current assigned profile before returning anything.

A validate-only operation confirms eligibility without delivering a value. Rotation adds an encrypted version. Revocation blocks future resolution and bumps the control-plane revision. Secret values never enter audit metadata.

### 5. Do not inject a secret into an agent-visible shell

A general interactive shell can inspect its own environment and accessible files. Therefore PR4 does not inject `KAGGLE_TOKEN` into the interactive shell even though `python-kaggle` declares it as a required Secret Reference. PR5 must provide a scoped operation/process boundary for workload credentials before this is enabled.

## Consequences and deferred work

- Managed fleet Workers no longer need to run agent shell commands on the host.
- Existing standalone Worker operation remains supported.
- A rootless Docker daemon is required for managed computers; failure is explicit instead of silently falling back to host execution.
- The initial Computer manager is node-local. PR5 adds Server-owned Agent/Computer/Assignment references and scheduler binding.
- Project/team/agent/computer/assignment grant types are stored, but current model-provider resolution authorizes only Worker/Node-specific grants until PR5 provides workload context.
- Master-key rewrapping, Windows/macOS runtime parity, and broader GPU/platform probes remain follow-up work.

## References

- `Handoff.md`
- `docs/architecture/harness-2.0-contracts.md`
- `docs/protocol/model-registry-v1.md`
- `docs/protocol/secrets-v1.md`
