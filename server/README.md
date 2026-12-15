# Harness Server

Standalone control plane for Harness Workers. This module is deliberately separate from the TypeScript Worker runtime and TUI, and does not require Node.js at build time or run time.

## Boundary

The Server owns enrollment, Worker identity and inventory, heartbeat metadata, groups and labels, desired configuration, MCP/skill definitions and assignments, shared knowledge namespaces and access control, human accounts/sessions, the administration UI, and audit events.

**It is not an agent gateway or execution broker.** It does not accept agent prompts, submit runs, forward tool or MCP calls, stream Worker run events, or relay cancellation. No run-proxy endpoint exists. Paperclip, the TUI, and other execution clients connect directly to the Worker API. The Server is optional to a standalone Worker and is not on the run execution path.

The Worker-owned local socket described by PR #1 is `~/.harness/state/worker.sock`; it belongs to the Worker process and is not a Server socket. The Server exposes its own HTTP API and does not mount, own, or proxy the Worker socket.

The Server never executes shell commands or host operations on Workers. It does not accept Docker sockets or unrestricted host credentials. Worker-side policy remains the enforcement boundary.

## Build and run

Requirements: Go 1.26 or newer.

From the repository root:

```sh
cd server
go mod tidy
go test ./...
go vet ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./dist/harness-server ./cmd/harness-server
./dist/harness-server --version
./dist/harness-server
```

The SQLite driver is pure Go; `CGO_ENABLED=0` avoids a dependency on system SQLite headers or a C toolchain.

The default listener is `127.0.0.1:8787`. The default data directory is `~/.harness-server`. The embedded administration UI is at http://127.0.0.1:8787/ui/.

### First administrator

On first launch, the Server refuses to start without an initial administrator identity. Provide the credentials through environment variables:

```sh
SERVER_ADMIN_USERNAME=admin \
SERVER_ADMIN_PASSWORD='use-a-long-unique-password' \
./dist/harness-server
```

Passwords must be at least 12 characters. The initial account is created only when the database has no users. After bootstrap, these variables are ignored. Create further users through the administrator API. Do not place the password in a committed configuration file or shell history; use your service manager's protected environment/secret facility.

### Configuration

The Server accepts an optional JSON file:

```sh
./dist/harness-server --config /etc/harness-server/config.json
```

Example:

```json
{
  "listen_address": "127.0.0.1:8787",
  "data_dir": "/var/lib/harness-server",
  "database_path": "server.sqlite",
  "knowledge_dir": "knowledge",
  "trust_proxy": false,
  "session_ttl_hours": 12,
  "enrollment_ttl_minutes": 15,
  "worker_offline_seconds": 90
}
```

Relative database and knowledge paths are resolved below `data_dir`. Environment variables override supported fields:

| Variable | Purpose |
|---|---|
| `SERVER_CONFIG` | Config file path when `--config` is omitted |
| `SERVER_LISTEN` | Listen address |
| `SERVER_DATA_DIR` | Data directory |
| `SERVER_DATABASE` | SQLite database path |
| `SERVER_KNOWLEDGE_DIR` | Knowledge blob root |
| `SERVER_SESSION_TTL_HOURS` | Human session lifetime (1–720 hours) |
| `SERVER_ENROLLMENT_TTL_MINUTES` | One-time enrollment token lifetime (1–1440 minutes) |
| `SERVER_WORKER_OFFLINE_SECONDS` | Heartbeat age after which an active Worker is shown offline |
| `SERVER_TRUST_PROXY` | Trust an HTTPS forwarded-protocol header from a loopback reverse proxy |

`SERVER_ADMIN_USERNAME` and `SERVER_ADMIN_PASSWORD` are first-run bootstrap inputs only. They are not read from the JSON configuration.

## Storage and backup

The default data layout is:

```text
~/.harness-server/
├── server.sqlite
├── server.sqlite-wal
├── server.sqlite-shm
└── knowledge/
    ├── RAW/
    ├── wiki/
    ├── AI_out/
    └── .versions/
        └── <file-id>/<version>.blob
```

The database stores identities, password hashes, hashed session/enrollment/Worker credentials, desired state, resource metadata and versions, knowledge metadata/provenance/ACLs, and audit events. Knowledge file bodies are stored in the filesystem. The main SQLite database and its WAL/SHM sidecars are explicitly restricted to owner-only mode (0600) where supported.

For a consistent offline backup, stop the Server and copy the entire data directory, including the SQLite database and the complete `knowledge/` tree. To back up while running, use SQLite's online backup facility (for example, `sqlite3 server.sqlite ".backup 'server-backup.sqlite'"`) and copy the knowledge directory from a filesystem snapshot or during a quiesced write window. Do not copy only `server.sqlite` while WAL writes are active.

Restore the complete backup directory, preserve restrictive permissions, then start the Server. The schema migration is applied automatically at startup and is safe to run on an existing database. Test restores before depending on them.

## TLS and reverse proxies

Plain HTTP is accepted only for loopback clients using a loopback Host. All non-local connections must use HTTPS. The Server does not terminate TLS itself; terminate HTTPS at a trusted reverse proxy or use a TLS-capable deployment wrapper.

For a same-host reverse proxy:
1. Bind the Server to loopback (the default).
2. Configure the proxy to terminate HTTPS and forward to `127.0.0.1:8787`.
3. Have the proxy overwrite, not append to or trust from the client, `X-Forwarded-Proto: https`.
4. Have the proxy set `X-Forwarded-For` from the source address it actually observed (or append that observed address as the right-most entry).
5. Set `SERVER_TRUST_PROXY=true` only when the proxy connects from loopback. The Server uses the forwarded address for login throttling only when the immediate TCP peer is loopback.

The forwarded scheme is trusted only when the TCP peer is loopback, so a remote client cannot bypass HTTPS enforcement by forging `X-Forwarded-Proto`. Do not expose the backend listener directly to untrusted networks. If the reverse proxy is on a different machine, use TLS from the proxy to the Server instead of enabling the loopback proxy exception.

## Worker enrollment and synchronization

The Worker initiates all connections to the Server. This is a separate control-plane protocol, corresponding to the `WorkerControlPlaneTransport` and `WorkerActualState` / `WorkerDesiredState` types in PR #1. It never carries prompts, runs, tool calls, or run events.

1. An administrator creates a short-lived, one-use enrollment token using `POST /v1/admin/enrollment-tokens`.
2. The Worker sends `POST /v1/workers/enroll` with the Worker contract field names:

```json
{
  "enrollment_token": "one-time-token",
  "display_name": "worker-node-1",
  "inventory": {
    "worker_version": "0.2.0",
    "capabilities": ["sessions", "runs", "mcp_tools"],
    "mcp_servers": [],
    "skills": []
  }
}
```

3. The Server returns a `WorkerIdentity`-compatible response: `worker_id`, `credential`, and `credential_expires_at` (null until expiring credentials are supported). The credential is shown once; only its SHA-256 hash is stored.
4. The Worker periodically sends its `WorkerActualState` to `POST /v1/worker/heartbeat`, authenticated with the Worker credential.
5. The Worker requests `GET /v1/worker/desired-state?current_revision=N`. The response follows the shared `WorkerDesiredState` contract in PR #1: a decimal-string `revision`, optional `policy_revision`, `mcp_assignments`, `skill_assignments`, and `shared_knowledge_assignments`, plus typed additive fields `unchanged`, `version`, `configuration`, `resources`, `knowledge_access`, and `offline_behavior`. The Worker must validate configuration and resource definitions against local policy before applying them; the Server response is desired state, not an override of local security policy.
6. After reconciling assignments, the Worker reports its latest `WorkerActualState` to `POST /v1/worker/applied-state`.

The actual-state payload follows the Worker contract:

```json
{
  "observed_at": "2026-12-11T16:00:00Z",
  "applied_revision": "3",
  "inventory": {
    "worker_version": "0.2.0",
    "capabilities": ["sessions", "runs"],
    "mcp_servers": [],
    "skills": []
  },
  "sync_error": null
}
```

`applied_revision` is null before the Worker has applied a Server revision. When synchronization fails, `sync_error` contains a stable code and safe message. Revisions are decimal strings so they match the Worker API's public control-plane interface. `current_revision` equal to the current Server revision returns `unchanged: true`; the Worker may then skip resource reconciliation.

Resource assignments are explicit and may target all Workers, one group, one Worker, or a project. The Server returns the assigned MCP and skill definitions plus exact knowledge namespace/project permissions. No project implicitly inherits another project's access.

The Server stores no live run state. A disconnected Worker should continue with its last valid local configuration and cached resources according to its local policy. Its inventory status becomes `offline` after the configured heartbeat age; offline status does not by itself revoke its credential. On reconnection it heartbeats and reconciles desired state.

Expired or consumed enrollment tokens cannot be reused. Revoking a Worker immediately makes its credential invalid for future Server requests. Rotating a credential immediately invalidates the old credential; deliver the new value to the affected Worker through a secure out-of-band channel before it next needs Server access. A Server restart preserves identities, revocations, resources, and desired state in SQLite; active sessions remain valid until their normal expiry or explicit revocation.

**Integration status:** PR #1 defines and tests the typed Worker control-plane contract, including the current Server desired-state response fields. It still does not ship the concrete HTTP transport or background synchronization loop. This PR implements the matching server-side protocol; end-to-end enrollment and reconciliation become active when that Worker-side adapter is added.

## Authentication and security model

- Human passwords use Argon2id (64 MiB memory, 3 iterations, parallelism 2); plaintext passwords are never stored.
- Human sessions use random bearer tokens whose SHA-256 hashes are stored in SQLite. Browser cookies are HttpOnly, SameSite=Strict, and Secure on HTTPS.
- State-changing cookie-authenticated API calls require an `X-CSRF-Token`.
- Login attempts are limited to 10 failures per source IP in a rolling 15-minute window. Behind a trusted loopback proxy, the Server keys this limit from the proxy-reported client address; direct clients cannot override it with a forwarded header. Invalid usernames and passwords share the same response.
- Administrator is the only write role. Operator sessions can read administration data but cannot mutate it.
- Worker bearer credentials are distinct from human sessions and individually revocable/rotatable.
- Administrative and authentication events are recorded in the audit log.
- The Server does not issue shell commands or invoke tools on Workers.

### MCP credential limitation

MCP definitions reject ordinary fields named like passwords, tokens, secrets, credentials, or authorization material. An opaque field such as `access_token_ref` can represent an external secret reference. This PR does **not** implement an encrypted secret vault, OAuth authorization/refresh, or secret-value delivery to Workers. A reference is metadata, not a working credential; a Worker must not assume it can resolve one. Keep authenticated MCP credentials out of definitions and provision them out of band until a dedicated secret-provider interface and encrypted delivery protocol are implemented.

## Administration WebUI

The Server embeds a responsive TypeScript management client at `/ui/`. It is part of this Go binary; no separate WebUI backend, Node runtime, or execution service is required. Source lives in `webui/`, and generated static files are embedded from `internal/httpapi/static/`.

Build the client from `server/`:

```sh
cd webui
npm install
npm run check
npm run build
cd ..
go test ./...
go vet ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./dist/harness-server ./cmd/harness-server
```

The UI uses the authenticated `/v1` APIs with HttpOnly session cookies and CSRF headers. It does not independently implement scheduling, permissions, secret delivery, or Computer lifecycle. The Server middleware remains authoritative. Pages refresh from the currently exposed APIs; missing routes and stale/missing telemetry are indicated rather than filled with sample data. The Server currently has no SSE event stream or historical telemetry endpoint, so the UI does not present synthetic streaming or trend charts.

## Versioned management API

All endpoints below are under `/v1`. JSON errors use:

```json
{
  "error": {
    "code": "stable_error_code",
    "message": "Readable description",
    "retryable": false
  }
}
```

Human API authentication:

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/auth/login` | Username/password login; returns a session cookie and CSRF token |
| POST | `/auth/logout` | Revoke current session |
| GET | `/auth/me` | Current user |

Worker enrollment and inventory:

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/admin/enrollment-tokens` | Create a single-use enrollment token (admin) |
| POST | `/workers/enroll` | Exchange a token for Worker ID and credential |
| GET | `/admin/workers` | List Worker inventory and online/sync status |
| GET | `/admin/workers/{id}` | Worker details |
| POST | `/admin/workers/{id}/revoke` | Revoke one Worker |
| POST | `/admin/workers/{id}/rotate-credential` | Rotate one Worker credential |
| GET / PUT | `/admin/workers/{id}/labels` | Read or replace Worker labels |
| POST | `/admin/workers/{id}/projects` | Add/remove project membership |

Worker control/synchronization (Worker bearer credential):

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/worker/heartbeat` | Report `WorkerActualState` inventory and heartbeat |
| GET | `/worker/desired-state` | Pull `WorkerDesiredState` assignments using `current_revision` |
| POST | `/worker/applied-state` | Report the latest `WorkerActualState` and applied revision |

Groups, config, and managed resources (human session; admin for writes):

| Method | Endpoint | Purpose |
|---|---|---|
| GET / POST | `/admin/groups` | List/create Worker groups |
| POST | `/admin/groups/{id}/members` | Add/remove a Worker from a group |
| GET / PUT | `/admin/config` | Read/update global desired configuration |
| POST | `/admin/config/rollback` | Create a new desired-state revision from an older config |
| GET / POST | `/admin/resources/mcp` | List/create or update MCP definitions |
| GET / POST | `/admin/resources/skill` | List/create or update skill packages |
| POST | `/admin/resources/{kind}/{id}/rollback` | Activate a prior MCP/skill version |
| POST / DELETE | `/admin/assignments` | Assign or remove a resource assignment |

Shared knowledge:

| Method | Endpoint | Purpose |
|---|---|---|
| GET / POST | `/admin/knowledge` | List or write canonical RAW/wiki/AI_out content |
| POST | `/admin/knowledge/access` | Grant/revoke exact Worker namespace/project access |
| POST | `/admin/knowledge/{id}/promote` | Explicitly promote an AI_out proposal to wiki |
| GET | `/worker/knowledge` | List knowledge assigned to the Worker |
| GET | `/worker/knowledge/file` | Fetch a permitted file and metadata |
| POST | `/worker/knowledge/proposals` | Submit a permitted AI_out proposal |

Users and audit:

| Method | Endpoint | Purpose |
|---|---|---|
| GET / POST | `/admin/users` | List/create users |
| PATCH | `/admin/users/{id}` | Change role, disable account, or reset password |
| GET | `/admin/audit` | Read audit events |

The enrollment endpoint is intentionally public but accepts only a valid, unused, unexpired token. All other human management endpoints require a human session. Worker synchronization endpoints accept only a Worker bearer credential.

## Operational notes and current limitations

- One Server process owns a local SQLite database and filesystem store. SQLite WAL is used; no Redis, Kafka, or distributed storage is required.
- This initial version has no push channel; Workers poll desired state.
- There is no automatic conflict resolver for simultaneous knowledge edits. Versions are retained; updates to the same namespace/project/path become successive versions.
- Knowledge file bodies are UTF-8 strings in the current JSON management interface and limited to 10 MiB.
- OAuth and encrypted secret delivery are intentionally deferred as described above.
- Worker local policy, offline-cache behavior, installation, and enforcement must be implemented by the Worker. The Server only publishes assignments and records reported state.
- There is no Paperclip dependency or execution integration in this binary.
