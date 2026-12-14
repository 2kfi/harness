# ADR 0003: centralized model profiles and provider adapters

- **Status:** Accepted for Harness 2.0 PR3; protected credential delivery remains contingent on PR4.
- **Date:** 2026-12-14
- **Scope:** Server-managed provider connections, model profiles, per-Worker assignment, and TypeScript provider/runtime integration.

## Context

Harness already has a working TypeScript agent loop and a local OpenAI-compatible provider configuration. Harness 2.0 requires the Server to select which model profile a Worker uses while preserving standalone operation and preventing provider credentials from entering normal desired state, logs, prompts, or agent memory.

## Decisions

### 1. Separate connection, profile, and assignment

A Provider Connection represents an endpoint, API dialect, family, and optional Secret Reference. A Model Profile represents provider-native model ID, token limits, tool/structured-output/streaming capabilities, timeout/retries, generation defaults, and a revision. A Worker Model Assignment selects one profile for one Worker.

Connection and profile edits are audited. Profile revisions and the Server control revision are updated transactionally. The initial implementation assigns profiles per Worker; broad group/default targeting can be added later without changing the individual assignment contract.

### 2. Use explicit provider dialect adapters

The provider-neutral TypeScript interface preserves the existing agent loop and normalizes:
- OpenAI Chat Completions.
- OpenAI Responses.
- Anthropic Messages.
- Generic OpenAI-compatible Chat Completions.

The adapter is responsible for each dialect's endpoint, authentication headers, message/tool serialization, response normalization, usage conversion, SSE handling, timeout/cancellation, and error mapping. Unsupported operations fail explicitly. The Server does not infer provider compatibility from a family name alone.

### 3. Direct provider access is the initial mode

The Worker calls the provider endpoint directly. The Server does not proxy model-token traffic, rewrite provider API semantics, or become an inference gateway. A gateway is a separately scoped future mode.

### 4. Desired state carries references, never values

The Server's Worker desired state can include a Secret Reference ID but never a raw credential. Provider connections do not accept API key fields. Remote endpoints require HTTPS and an opaque `sec_` reference; plain HTTP is allowed only for loopback services.

Until PR4 provides the encrypted vault, scoped grants, and authenticated secret delivery, the PR3 Worker rejects secret-backed assignments as `SECRET_RESOLVER_UNAVAILABLE`. The `ProviderSecretResolver` interface establishes the runtime boundary, but there is no plaintext fallback or credential copied to a normal configuration file. PR4 must provide an implementation and ensure grants are checked at resolution time.

### 5. Reconcile and report exact assignment revisions

An assignment is validated locally and stored outside the agent workspace with restrictive permissions. The Worker reports the exact profile ID, profile revision, dialect, and native model ID it applied. The Server compares that report to current desired state before persisting applied provenance. A mismatch does not count as success.

If the local model assignment file disappears or does not match the saved local profile identity, the Worker forces a full desired-state poll. A corrupt or unreadable assignment fails closed rather than falling back to another provider.

### 6. Pin each Run to an immutable provider snapshot

The Worker constructs a provider snapshot for each new run. Updates to model assignment or profile revisions apply to later runs only. A run records profile ID/revision, provider connection ID, dialect, and provider-native model ID in its start/completion event and persisted Worker run result.

### 7. Keep standalone mode compatible

When no centrally assigned profile exists, the Worker uses the existing local provider configuration, including `HARNESS_BASE_URL`, `HARNESS_MODEL`, and its local key source. The local path is not silently overwritten by Server-managed state, and central assignments do not require a restart to take effect.

## Consequences

- Operators can select a distinct model profile for each Worker and observe desired/applied state.
- Provider adapters can evolve without rewriting the agent loop.
- Provider API dialect differences remain explicit instead of being flattened into a false universal API.
- Remote credentials cannot be used centrally until PR4's Secret Service is integrated.
- Current PR3 includes the registry, assignment, adapter, and provenance behavior; it does not claim the Secret Service has shipped.
- The first implementation remains direct-provider and SQLite-backed.

## References

- `Handoff.md`
- `docs/architecture/harness-2.0-contracts.md`
- `docs/protocol/model-registry-v1.md`
- `docs/protocol/worker-api-v1.md`
