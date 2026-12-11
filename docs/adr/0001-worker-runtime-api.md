# ADR 0001: Headless Worker service and public API boundary

- Status: Accepted for the initial Worker API v1
- Date: 2026-12-11
- Owners: Worker component

## Context

The existing Harness repository already has a working TypeScript AgentRuntime, OpenAI-compatible provider, context manager, SQLite transcript/knowledge storage, shell and filesystem tools, MCP client hub, and local skill loader. The existing TUI calls the runtime directly. Rewriting the runtime or moving it to Go would create unnecessary risk before stabilizing the client boundary.

The three-component architecture assigns execution to the Worker, interaction to clients, and optional fleet/resource coordination to the Server. Paperclip is a direct Worker API client, not a Server-proxied execution request.

## Decision

1. Keep the current Node.js/TypeScript runtime and agent loop.
2. Introduce a headless Worker service over a versioned HTTP API, also bound to a local Unix socket. Both transports share the same handlers and schemas.
3. Store API runs, ownership, idempotency keys, and ordered event records in the existing SQLite database. Event IDs are monotonically increasing database row IDs and can be resumed with Last-Event-ID.
4. Use credential-scoped bearer authentication for all TCP connections. Give Unix-socket requests a local profile only after the socket's owner-only filesystem permission has admitted the OS user.
5. Store bearer token digests rather than raw tokens. Keep Worker client credentials separate from the optional control-plane identity file.
6. Add cooperative AbortSignal propagation through model requests, context compaction, and built-in shell processes.
7. Keep prompt instructions and authorization independent. Client-provided instructions are appended as untrusted user content.
8. Let the Worker connect directly to configured MCP servers and retain local skill copies. The first API exposes read-only inventories; administration/OAuth lifecycle is not improvised in this PR.
9. Define a separately injected outbound control-plane transport interface. The Server component owns its API, enrollment implementation, assignments, and desired-state protocol. The Worker never proxies execution through it.
10. Keep public API types independent of SQLite rows, TypeScript runtime objects, provider SDK types, and MCP client classes.

## Consequences

- The existing TUI can migrate to the local API without changing the runtime implementation.
- External integrations can submit and follow runs directly using scoped service credentials.
- SSE streams can recover from client disconnects because event records survive in SQLite.
- A single response is currently emitted as one message.delta event because the existing model adapter does not stream. True provider token streaming remains a compatible future extension.
- Process-crash recovery for queued/running jobs, durable execution leases, concurrent run limits, and run retention/compaction require follow-up work.
- MCP OAuth, encrypted secret storage, mutation APIs, skills installation/version pinning, server assignment reconciliation, and TLS certificate lifecycle management remain explicit follow-ups. Remote HTTPS is supported with operator-provided certificate/key files; remote plaintext HTTP is rejected.

## Implementation plan followed

1. Inventory repository, architecture note, runtime, persistence, context, MCP, skills, CLI, tests, and CI.
2. Add API-owned types and credential profiles.
3. Extend SQLite with session ownership, runs, idempotency, and durable events.
4. Add abortable runtime/model/tool execution events.
5. Add local-socket and HTTP(S) service handlers and CLI entry points.
6. Publish protocol documentation, OpenAPI, and lifecycle/authentication tests.
7. Validate the change against the existing repository checks and record any environment limitation honestly.
