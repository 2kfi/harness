# Harness 2.0 shared control-plane contracts

**Status:** Contract foundation for the coordinated Harness 2.0 rollout. These types establish common vocabulary; they do not imply that every subsystem or endpoint is implemented yet.

## Architecture boundaries

Harness 2.0 preserves three existing runtime components:

- **Go Server:** durable control-plane authority for fleet inventory, desired configuration, policy, model and resource assignments, orchestration records, messages, approvals, and audit history.
- **TypeScript Worker:** node-local execution manager. It executes through the existing TypeScript agent runtime, manages local computers/workspaces, reports actual state, and enforces the final local permission boundary.
- **Client/TUI:** operator interaction and local chat client. It is not the scheduler or the source of truth.

The Server does not execute host commands and does not proxy model traffic in the default direct-provider mode. A typed assignment tells a Worker what work is requested; the Worker must validate it against local policy before execution.

## Entity distinctions

| Entity | Contract meaning |
|---|---|
| Node | Physical or virtual machine enrolled in the fleet. |
| Worker | Harness service installed on a Node. |
| Computer | Managed isolated execution environment on a Node. It is not the Node or Worker. |
| Agent | Durable identity with stable ID, mutable friendly name, and distinct role. |
| Team | Agents collaborating under explicit policy and resource bindings. |
| Workspace | Project context aggregating typed resources across locations. |
| Assignment | Durable unit of work and its lifecycle. |
| Run | One concrete execution attempt under an Assignment. |
| Model Profile | Versioned provider/model capability assignment, separate from credentials. |
| Environment Profile | Versioned reproducible workload preparation definition. |
| Secret Reference | Metadata handle to a protected value; never the value itself. |

IDs are opaque, stable identifiers and must not be derived from display names. Agent name and role are separate fields. A coordinator is an ordinary Agent record with a coordinator role, not a privileged hard-coded identity.

The Go DTO/domain contracts live in server/internal/domain. Database rows, HTTP DTOs, and TypeScript runtime objects must remain separate types; avoid leaking SQL rows or runtime implementation details over the wire.

## State ownership

| State | Authority | Notes |
|---|---|---|
| Desired assignments/configuration | Server | Versioned and addressed to an explicit Worker or eligible target. |
| Observed/applied state | Worker report, retained by Server | Includes observed revision, applied revision, sync result, and safe error details. |
| Local execution policy | Worker | The Server cannot override a stricter local restriction. |
| Static inventory | Worker observation, persisted by Server | Hardware/OS/runtime properties; refreshed separately from telemetry. |
| Dynamic telemetry | Worker observation, persisted by Server | Timestamped, sampled, and stale-aware; never overwrite static inventory with a heartbeat snapshot. |
| Run execution state | Worker execution, Server orchestration record | Server retains authoritative assignment lifecycle and event history; Worker owns the local process. |
| Secret values | Secret service | Never part of ordinary desired state, agent context, event payloads, logs, or normal config. |

A Worker may reject unsupported or locally prohibited desired state. Rejection must leave the last valid applied state intact and report a stable, redacted error code. Desired-state data is a request, not an authorization token.

## Revision semantics

- Revisions are non-negative decimal strings on the public protocol. Do not serialize a 64-bit revision as a floating-point JSON number.
- The Server increments a desired revision when effective desired state changes, not for reads or heartbeats.
- A Worker reports both the revision it observed and the revision it successfully applied.
- applied_revision advances only after validation and application succeed.
- A local rejection reports a stable code and safe message; it must not report the rejected revision as applied.
- An unchanged response may omit resource payloads, but must include the current revision.
- A running Run pins the exact Model Profile ID, profile revision, provider dialect, and provider-native model ID it started with.
- Offline Workers continue only under their last valid local state and cached grants. Disconnection must not widen permissions.

The DesiredStateEnvelope and AppliedStateEnvelope in this package define the normalized Harness 2.0 vocabulary. Existing Worker control-plane v1 payloads remain supported; adapters may map between the older revision / applied_revision fields and these envelopes. Do not silently change the existing Worker API v1 wire format.

## API compatibility and conventions

1. Preserve existing /v1 endpoint semantics and response fields. Add new fields and endpoints compatibly. A breaking change requires an explicit versioned migration plan and a new major API version.
2. Keep public request/response DTOs distinct from storage rows. Validate all inputs at the HTTP boundary; reject unknown enum values and out-of-range resource limits rather than guessing.
3. Use opaque string IDs, RFC 3339 timestamps, JSON UTF-8, stable error codes, and bounded response sizes.
4. Use one consistent error envelope per API family. Worker API v1 currently uses error.code, error.message, error.retryable, and error.request_id; new Server endpoints must document their envelope and not silently change existing clients.
5. Mutating requests should accept an Idempotency-Key where retries could otherwise duplicate work, dispatch, grants, approvals, or messages. The key is scoped to the authenticated principal and request body; reuse with a different body is a conflict.
6. Lists should be bounded and paginated. Cursor tokens are opaque; clients must not synthesize or inspect them.
7. Authenticate every endpoint and enforce the narrowest applicable scope. Human operator permissions, Worker identity, workload grants, and local Worker policy are separate authorities.
8. Record consequential changes in the audit stream with actor, action, target, timestamp, and redacted structured metadata. Never put secret values, authorization headers, or raw provider responses in audit details.
9. Desired-state endpoints must be safe to poll repeatedly. A Worker cannot use a stale or replayed response to gain new authority.

These conventions are additive to the current Worker API v1 and Server API. They do not claim that all of the above middleware and policies already exist in the current baseline.

## Extension and migration rules

The current Server has a monolithic initial schema initializer and a schema_migrations record for its initial schema. Feature PRs must not edit an already-applied schema in place. Before introducing new persistent feature tables, add a tested ordered migration runner that preserves existing databases and applies uniquely named, monotonically ordered migrations exactly once.

Keep feature implementation in cohesive packages under the existing server/internal layout. Each feature should own its storage/query code, service logic, HTTP handler registration, migration, and focused tests. The shared HTTP router should only compose feature route registrars; do not grow one giant handler file. Shared changes to common DTOs, authentication, or persistence interfaces require coordination through this foundation.

Do not add Redis, Kafka, or a distributed database without measured evidence that the current SQLite-backed single-Server deployment is insufficient.

## Deferred from this foundation

This PR provides shared types and architecture rules, not the implementations of node probing/telemetry, model providers, secret storage/delivery, Docker lifecycle, scheduling, assignment execution, durable messaging, or the fleet TUI. Those remain owned by their corresponding Harness 2.0 workstreams.
