# ADR 0002: Harness 2.0 control-plane contract foundation

- **Status:** Accepted as the coordinated implementation contract; feature behavior remains subject to its owning PR and acceptance tests.
- **Date:** 2026-12-14
- **Scope:** Go Server domain contracts and compatibility rules shared by the Harness 2.0 workstreams.

## Context

The initial repository already contains a Go control-plane Server, a TypeScript Worker API/runtime, and a lightweight TUI. The initial Server manages enrollment, inventory, assignments for existing resources, shared knowledge, users, and audit records. The Worker API v1 is a separate execution interface. The initial implementation does not yet provide the full node intelligence, model registry, secret vault, managed computer lifecycle, or durable assignment scheduler described by the Harness 2.0 handoff.

Harness 2.0 must extend this baseline without replacing the TypeScript agent loop, breaking the Worker API, or treating the Server as a remote shell or model-token proxy.

## Decisions

### 1. Keep execution and control planes separate

The Go Server owns canonical fleet and orchestration state. TypeScript Workers execute locally, report actual state, and enforce local policy. The Client/TUI provides operator interaction. The Server sends typed control messages and assignments; it does not execute host operations. Direct provider access is the initial model-traffic mode; any inference gateway must be explicit.

### 2. Establish a shared domain vocabulary

Add server/internal/domain as the home for transport-safe Harness 2.0 domain contracts. IDs are opaque and stable; display names are mutable. Node, Worker, Computer, Agent, Team, Workspace, Assignment, and Run are distinct concepts. Agent name and role are separate fields. Model profiles and provider connections are separate from secret values.

These contracts are not database rows, and their existence does not imply that the corresponding service or API endpoint has shipped.

### 3. Desired state is not authorization

The Server publishes versioned desired state. Workers validate every assignment against detected/supported capabilities, present resource availability, and local policy. Applied revisions advance only after successful validation and application. A rejection preserves the last valid state and returns a stable redacted error.

The current Worker control-plane v1 fields remain compatible. New normalized envelopes are mapped at the boundary rather than silently changing the existing /v1 payload shape.

### 4. Separate hardware inventory from telemetry

Static or slowly changing inventory (OS, CPU, RAM capacity, GPU models, storage, container runtime) and dynamic telemetry (available memory, load, free disk/VRAM, active runs, reservations, health) have separate types, update cadence, retention, and stale semantics. A heartbeat is not a permanent hardware snapshot.

### 5. Keep credentials out of ordinary control messages

Provider connections refer to secrets by opaque reference. Secret values are absent from shared domain DTOs and must not enter ordinary desired-state payloads, prompts, run events, logs, artifacts, or agent memory. A dedicated authenticated, scoped secret-delivery channel is required before centrally managed provider credentials can be used by Workers.

### 6. Preserve versioned API and migration compatibility

Existing Worker API v1 behavior is preserved. New capabilities use additive fields/endpoints where possible; incompatible semantics require a separately versioned API and migration plan. Do not rewrite an applied database migration. Feature-specific persistence must use new ordered migrations that can upgrade existing user databases.

### 7. Compose feature modules

Feature PRs own cohesive modules: their migration, storage/query methods, services, HTTP handlers, tests, and focused documentation. The shared router composes route registrars rather than accumulating business logic. Common contract and authentication changes are coordinated rather than duplicated across workstreams.

## Consequences

- PRs 2–6 can share a vocabulary without depending on a single large redesign commit.
- Feature code remains responsible for proving its behavior; the domain package is not counted as feature completion.
- The first implementation remains SQLite-backed and single-Server-instance. No distributed infrastructure is introduced preemptively.
- Integration must test the real two-node vertical slice and must distinguish implemented behavior from planned or deferred capabilities.

## References

- Handoff.md
- docs/architecture/harness-2.0-contracts.md
- docs/adr/0001-worker-runtime-api.md
- docs/protocol/worker-api-v1.md
