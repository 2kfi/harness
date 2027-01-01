# Harness Worker API v1

Status: initial stable contract (v1). Base path: /v1.

The Worker API controls one Worker runtime. It is not the Server API. Clients and integrations, including Paperclip, connect **directly to the Worker**. The Server does not proxy runs, tool calls, or run event streams.

## Transports and listener security

The same HTTP contract is served over:

- A local Unix-domain socket (default: $HARNESS_HOME/state/worker.sock, mode 0600). Access is granted to the operating-system account that can connect to the socket; that transport receives the local-client permission profile.
- HTTP bound to 127.0.0.1:4070 by default. TCP requests always require a scoped bearer credential, including loopback requests.
- HTTPS for non-loopback exposure. A non-loopback bind is rejected unless worker.allowRemote=true and both TLS certificate and key paths are configured. Plaintext remote HTTP is deliberately refused.

The default is local-only. Configure the listener in config.json or with HARNESS_WORKER_HOST, HARNESS_WORKER_PORT, HARNESS_WORKER_ALLOW_REMOTE, HARNESS_WORKER_TLS_CERT, and HARNESS_WORKER_TLS_KEY. Never expose an HTTP bearer token over plaintext remote transport.

Create credentials locally:

    harness worker token create tui "desktop client"
    harness worker token create paperclip "paperclip integration"
    harness worker token create admin "worker administrator"
    harness worker token revoke <credential-id>
    harness worker start

The token is displayed once. Only a SHA-256 digest is stored in state/worker-tokens.json, whose file mode is set to 0600. Use a secret manager for distributing the raw token to a remote client. Revocation is immediate on the next request.

### Permission profiles

| Profile | Scopes | Intended use |
|---|---|---|
| Unix socket | Local profile, including worker/MCP/skill/policy administration | Same-user local clients |
| tui | capabilities:read, session read/write, run read/write/cancel | Normal client interaction |
| paperclip | capabilities:read, run read/write/cancel | Direct task orchestration only |
| admin | Client scopes plus cross-owner read/cancel and administration scopes | Explicit remote administration |

A bearer token never receives more authority because of prompt text, client instructions, skills, or model output. Client instructions are untrusted supplemental user content. They cannot grant tool permissions or override Worker policy.

The current API does not expose remote credential, MCP configuration, skill installation, or policy mutation endpoints. Administration scopes are reserved for future additive API operations; local configuration and CLI administration remain authoritative in this release.

## JSON conventions and errors

Requests and responses use UTF-8 JSON. Timestamps are RFC 3339 UTC strings. IDs are opaque strings.

All API errors use this shape:

    {
      "error": {
        "code": "RUN_NOT_FOUND",
        "message": "Run does not exist.",
        "retryable": false,
        "request_id": "opaque-request-id"
      }
    }

Stable initial error codes include:

| HTTP | Code | Meaning |
|---:|---|---|
| 400 | INVALID_JSON, INVALID_BODY, INVALID_INPUT, INVALID_TIMEOUT, INVALID_IDEMPOTENCY_KEY, INVALID_EVENT_CURSOR | Request is malformed or outside limits |
| 401 | UNAUTHENTICATED | Missing, invalid, or revoked bearer credential |
| 403 | FORBIDDEN | Credential lacks required scope |
| 404 | NOT_FOUND, SESSION_NOT_FOUND, RUN_NOT_FOUND | Resource is unavailable to this principal |
| 409 | IDEMPOTENCY_CONFLICT | Key was previously used for a different request |
| 413 | BODY_TOO_LARGE | JSON body exceeds 1 MiB |
| 500 | INTERNAL_ERROR | Unexpected Worker failure; response text is redacted |

Messages intentionally avoid revealing whether a resource owned by another credential exists. Error messages, event data, and diagnostics redact configured provider/MCP secrets and bearer-like values.

## Endpoints

### GET /v1/health

Requires capabilities:read.

Returns status, api_version, started_at, and server_time.

### GET /v1/capabilities

Requires capabilities:read.

Returns API/Worker versions, enabled transports, supported features, scopes granted to the calling principal, and limits. streaming.provider_chunks=false documents that the current OpenAI-compatible adapter is non-streaming.

### GET /v1/sessions?limit=30

Requires sessions:read. The limit is clamped to 1–100. A principal sees only its own sessions unless granted sessions:read:any.

Returns { "sessions": WorkerSession[] }.

### POST /v1/sessions

Requires sessions:write.

Request: { "title": "Investigation" }

The title is optional (maximum 120 characters). Returns HTTP 201 and { "session": WorkerSession }.

### GET /v1/sessions/{session_id}

Requires sessions:read. Returns session metadata and the stored transcript. Internal DB rows, summaries, context-manager objects, and provider classes are not exposed.

### POST /v1/runs

Requires runs:write. Request:

    {
      "session_id": "optional-existing-session-id",
      "input": "Inspect the repository and explain the failure.",
      "content": [
        { "type": "text", "text": "Describe this image" },
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }
      ],
      "client_instructions": "Prefer concise explanations.",
      "timeout_ms": 180000
    }

- input is required (1–100,000 characters) unless `content` provides the text.
- `content` is optional and supports multimodal OpenAI-compatible parts (`text`, `image_url`). Image URLs must be `data:image/*;base64,...` or `https://...`.
- session_id is optional. When omitted, the Worker creates a session owned by the credential that submitted the run.
- client_instructions is optional (maximum 20,000 characters) and is appended as untrusted user content.
- timeout_ms is optional; default 180,000, minimum 1,000, maximum 600,000.
- Supply an optional Idempotency-Key header (1–128 characters). Keys are scoped to the credential. Repeating a key with the same request returns the original run; reusing it with a different request returns HTTP 409.
- A newly accepted run returns HTTP 202, a Location: /v1/runs/{run_id} header, and { "run": WorkerRun }. An idempotent replay returns HTTP 200.

### GET /v1/runs/{run_id}

Requires runs:read. Returns the public run representation, including terminal result/error when available. A run is visible only to its owner unless the caller has runs:read:any.

### GET /v1/runs/{run_id}/events

Requires runs:read. Returns Server-Sent Events. Every event has a durable integer ID represented as a string, a timestamp, type, run ID, and structured data.

Resume with the standard Last-Event-ID header, or the equivalent ?after={id} query parameter. The Worker replays persisted events with a greater ID before waiting for new events. Disconnecting does not remove event history; event rows are retained in the Worker SQLite database.

Initial event names:

| Event | Data |
|---|---|
| run.accepted | run_id, session_id |
| run.started | run_id, session_id, deadline_at |
| message.delta | delta |
| tool.started | call_id, name |
| tool.completed | call_id, name, success, duration_ms |
| run.cancel_requested | run_id |
| run.completed | run_id, usage/tool statistics when available |
| run.failed | run_id, stable code, safe message, retryable |
| run.cancelled | run_id |

Each SSE data value is a JSON WorkerEvent object. Since the current provider adapter requests non-streaming completions, message.delta currently carries the complete user-visible assistant response in one chunk. The event name and schema are reserved for true incremental chunks when provider streaming is implemented.

Tool events intentionally omit arguments and raw tool output. Sensitive tool payloads must not be copied into the event log.

### POST /v1/runs/{run_id}/cancel

Requires runs:cancel. A credential can cancel its own runs. Cross-credential cancellation requires runs:cancel:any. The response acknowledges the request; inspect the run or subscribe to events for the terminal cancelled state. Cancellation is cooperative: active model requests and built-in shell processes receive an abort signal; third-party MCP calls may finish at their transport boundary before the runtime notices cancellation.

### Read-only resource inventories

- GET /v1/mcp/servers requires mcp:read and reports configured server name, transport, connection state, tool count, and a redacted diagnostic.
- GET /v1/skills requires skills:read and reports worker-local skills with relative path, source/trust label, and SHA-256 integrity digest.

MCP connections are direct from Worker to MCP servers. The Server may distribute future desired-state definitions but must never proxy tool calls. Full OAuth enrollment/refresh/rotation and remote install/update management are intentionally deferred rather than implemented with an insecure plaintext-token shortcut.

## Run state machine

    queued -> running -> completed
                      -> failed
                      -> cancelled

- queued: accepted and recorded, waiting for execution.
- running: the Worker runtime has started.
- completed: runtime returned a final result.
- failed: execution failed or its deadline elapsed. A timeout is RUN_TIMEOUT.
- cancelled: a client or Worker shutdown requested cancellation.

The initial implementation executes accepted runs immediately in-process. Runs and events are durable in SQLite, but automatic recovery/requeue of an interrupted non-terminal run after a process crash is not yet implemented; such records remain inspectable and require a later recovery policy.

## Compatibility policy

- The URL prefix /v1 is a major-version boundary. Additive optional response fields, new event types, and new endpoints may be added without changing existing meanings.
- Existing fields, enum meanings, error codes, permissions, event IDs, and request semantics are stable within v1.
- Removing/renaming fields, changing state semantics, or tightening required request fields requires a new major API version.
- Deprecated fields/endpoints will be documented with a replacement and at least one minor release of overlap before removal, except for urgent security fixes.
- API schemas are independent of TypeScript runtime/database classes. OpenAPI is the machine-readable HTTP contract.
