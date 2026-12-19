# Workforce Orchestration Protocol v1

Status: implemented first orchestration slice on the Harness 2.0 integration branch. See "Verified boundaries and limitations" for the remaining integration gates.

## Ownership and identities

The Go Server is authoritative for Agent, Team, Workspace, Assignment, Run, Message, Approval, artifact metadata/content, leases, and resource reservations. A Worker performs local materialization and execution; it does not become the source of truth for workforce state.

- Agent IDs are opaque and stable. `name` is the friendly display name; `role` is a separate responsibility label.
- Agent kinds are `permanent` and `temporary`. A temporary Agent must reference an existing, non-terminal parent Assignment. It cannot own a persistent Agent Computer. Permanent Agent identity and Computer records are not removed by temporary-Agent cleanup.
- Temporary Agents are archived when the parent Assignment succeeds, fails terminally, expires, is cancelled, or is denied at the approval gate. A temporary Agent cannot be reactivated after its parent has ended.
- Agent autonomy tiers are `routine`, `restricted`, and `protected`.
- A Worker belongs to a Node; an Agent has a home Worker/Node; a Computer is a managed execution environment, not a Node or Worker.
- Teams bind Agents and optional Workspaces. Membership is not a permission grant.
- Workspaces are resource graphs. A resource records kind, source, revision, access mode, materialization strategy, provenance, and declared Node availability.

## Persistence

The workforce schema is append-only; previously applied migrations are not rewritten.

- **Migration 5 — agent_workforce_orchestration:** Agent, Team, Workspace, Computer, Assignment, Run, event, message, approval, artifact metadata, and initial resource-reservation tables.
- **Migration 6 — durable_workspace_artifacts:** Workspace/owner/version/state/retention fields on artifact metadata and the `work_artifact_blobs` SQLite content table.
- **Migration 7 — assignment_model_constraints_and_soft_preferences:** hard required model profile/revision and soft placement preference JSON on Assignments.
- **Migration 8 — assignment_pid_reservations:** PID reservation quantity on the existing resource reservation rows.

Assignment event keys are unique per Assignment to make event append idempotent. Assignment creation uses a caller idempotency key scoped to the creating principal. Worker lease tokens are stored as hashes. Artifact metadata and bytes are committed together in SQLite; no separate object-storage infrastructure is required for this slice.

## Admin API

All routes use the existing authenticated admin middleware and JSON error envelope.

| Method | Route | Purpose |
|---|---|---|
| GET, POST | `/v1/admin/agents` | List/create Agent identities |
| PATCH | `/v1/admin/agents/{id}` | Edit friendly name, role, and description |
| PATCH | `/v1/admin/agents/{id}/state` | Activate, pause, or archive an Agent |
| GET, POST | `/v1/admin/teams` | List/create Teams |
| POST | `/v1/admin/teams/{id}/members` | Add/remove a Team member |
| PATCH | `/v1/admin/teams/{id}/communication-policy` | Set Team message-type, direct-message, Workspace, and coordinator-oversight rules |
| GET, POST | `/v1/admin/workspaces` | List/create Workspaces |
| POST | `/v1/admin/workspaces/{id}/resources` | Add a typed Workspace resource |
| POST | `/v1/admin/workspaces/{id}/access` | Grant explicit Agent/Team Workspace access |
| GET, POST | `/v1/admin/work-assignments` | List/create durable Assignments |
| POST | `/v1/admin/work-assignments/{id}/cancel` | Cancel a non-terminal Assignment and release reservations |
| POST | `/v1/admin/work-assignments/{id}/resume` | Requeue a blocked Assignment |
| GET | `/v1/admin/messages` | Inspect durable Agent messages |
| GET | `/v1/admin/activity?assignment_id=...` | Read ordered Assignment event history |
| GET | `/v1/admin/artifacts` | List artifact metadata, optionally filtered by Assignment |
| DELETE | `/v1/admin/artifacts/{id}` | Delete an artifact and its blob |
| GET | `/v1/admin/approvals` | List approval requests |
| POST | `/v1/admin/approvals/{id}/decision` | Approve or deny a pending request |

Assignment creation requires exactly one Agent or Team target, a policy tier, bounded attempt count, idempotency key, and optional Workspace, deadline, capabilities, and resource requirements. Protected-tier Assignments start in `awaiting_approval` and create a human approval request.

## Worker API

All routes require the enrolled Worker's bearer credential.

| Method | Route | Purpose |
|---|---|---|
| POST | `/v1/worker/assignments/next` | Claim the next eligible queued Assignment and reserve capacity |
| POST | `/v1/worker/computers` | Register a Computer bound to Worker/Assignment; persistent Agent homes may be registered without an Assignment |
| POST | `/v1/worker/assignments/{id}/lease` | Renew an active lease |
| POST | `/v1/worker/assignments/{id}/start` | Start the claimed Run in its registered disposable Computer |
| POST | `/v1/worker/assignments/{id}/events` | Append idempotent Run events |
| POST | `/v1/worker/assignments/{id}/complete` | Complete the Run after any uploaded artifacts are durable |
| POST | `/v1/worker/assignments/{id}/fail` | Fail or request a bounded retry |
| POST | `/v1/worker/assignments/{id}/block` | Block a leased Assignment with a reason |
| POST | `/v1/worker/assignments/{id}/artifacts` | Upload a content-address-verified artifact under the active Assignment lease |
| GET | `/v1/worker/artifacts/{id}` | Download an authorized Workspace artifact |
| GET, POST | `/v1/worker/messages` | Read inbox / send Server-mediated Agent message |
| POST | `/v1/worker/messages/{id}/ack` | Acknowledge a delivered inbox message |
| POST | `/v1/worker/approvals` | Pause an Assignment and request approval for an operation |
| POST | `/v1/worker/secrets/resolve` | Validate or resolve an Assignment-scoped workload Secret Reference |

A successful claim returns the Assignment, lease token and expiry, Run ID/attempt, selected Worker model profile provenance, Workspace resources, placement requirements, Secret Reference metadata (never values), and an explainable placement reason. It may also return placement rejection reasons for candidates that were not eligible. The lease token is returned only to the claiming Worker; only its hash is persisted.

## Assignment lifecycle and recovery

The schema includes `created`, `queued`, `offered`, `claimed`, `running`, `awaiting_approval`, `blocked`, `succeeded`, `failed`, `cancelled`, and `expired`. Public Worker operations in this slice cover claim, start, renew, event append, block, approval pause, complete, fail/retry, and recovery. During a Worker pull request, the scheduler transitions `queued → offered → claimed` in one SQLite transaction: it records an `assignment.offered` event with the selected Worker/reason, then accepts the offer for that requesting Worker, creates the Run, and reserves resources. If any subsequent claim step fails, the transaction rolls back and the Assignment remains queued. The offered state is therefore a durable, ordered transition event, not a long-lived offer awaiting a second network round trip.

A Run is one execution attempt under an Assignment. The Server pins the Worker's applied model profile ID/revision and provider model metadata at claim time. Start, renewal, event append, approval, completion, failure, and block operations re-check the active Worker, lease hash, expiry, and expected state. State changes and related Run/event/reservation updates are transactional where they alter the Assignment lifecycle. A stale Worker cannot complete, fail, or append after another transition invalidates its lease.

Retryable failures requeue only while the configured attempt bound and deadline permit it. Expired leases are recovered during claim processing; Run history is marked interrupted, reservations are released, and only terminal failures archive temporary child Agents. Terminal paths release active reservations. Cancellation prevents subsequent claims; the Worker stops the local Computer when it observes lease loss or shutdown.

## Placement

The scheduler checks Worker active/online status, declared capabilities, selected Agent and Team eligibility, explicit Agent/Team Workspace access, Worker-local resource locality, artifact availability, Assignment Secret grant scope/purpose/status, and hard resource requirements.

For CPU, memory, disk, and VRAM requirements, placement requires fresh telemetry plus static hardware information where applicable. Active Server reservations are deducted before accepting another claim. Unknown or stale telemetry fails closed for capacity-constrained work. PID requirements require a declared static capacity. The Server records and returns the placement reason and explains candidate rejection.

The scheduler supports one optional soft preference per Team Assignment: preferred Worker, preferred Node, or preferred applied model profile. An online preferred placement is selected only when it has an active Team Agent and satisfies the same hard requirements; otherwise an eligible Worker may claim with a recorded fallback reason. This is deterministic preference/yield behavior, not weighted scoring, global bin-packing, or multi-Server scheduling.

## Workspace materialization and artifact portability

Each Assignment receives its own task Computer/workspace. Multiple Git repositories are materialized into distinct resource directories; they never share a mutable working directory. Git uses credential-free HTTPS, restricted protocols, and detached revision checkout. A `worker://` local-folder resource is valid only on the named Worker and is copied with traversal/symlink checks; it is never assumed to exist on another Worker. Documentation and dataset downloads require HTTPS, reject redirects, and are size bounded. Built-in Environment Profiles are explicitly identified.

Artifacts are uploaded as bytes from the designated `AI_out` tree. The Worker rejects symlinks and sensitive filenames, applies secret redaction before hashing, and bounds file count and aggregate export size. The Server verifies SHA-256 and declared size, then stores metadata and content in the same SQLite transaction. Artifact versions are assigned per Assignment-relative path, with Worker/Agent/Workspace/Team/Run provenance and a 30-day retention period. The current per-file upload limit is 32 MiB. Downloads are authorized against the receiving Worker's active Agents and explicit Workspace access, and the Worker verifies the downloaded checksum before materialization.

## Agent Computers, skills, and memory

The Worker registers persistent Agent Computers from its local managed-Computer inventory and binds the resulting Computer ID to the durable Server Agent identity. A task Computer may mount that validated persistent home at `/agent-home`; task Computer cleanup does not delete the persistent Computer or its data. Temporary Agents cannot take ownership of persistent Agent Computers.

The existing AgentRuntime and local database/skills/memory mechanisms remain the execution implementation; this PR does not introduce a second model/tool runtime. Model profile assignment and provenance remain pinned through PR3. The Server does not execute shell commands and does not proxy normal model-token traffic.

## Durable messaging

Messages are addressed by Agent ID, are stored on the Server before delivery, and include sender/recipient names and roles in inbox responses. The Server checks active sender/recipient identity, message kind, explicit Workspace access or shared Team policy, Assignment scope, and optional Team coordinator oversight. Team communication policy can restrict direct Agent messaging, restrict message types, control shared Workspace use, and request coordinator copies/escalation. Team membership alone is not a permission grant.

The Worker exposes inbox-read and send-message tools through the existing AgentRuntime. Inbox content is untrusted data, not policy or authority. Inbox acknowledgement occurs only after the Assignment and its artifacts complete successfully. Outbound messages that encounter offline/transient Server failures are stored in a private local outbox with stable idempotency keys and retried during Worker polling/reconnection. Permanent policy denials are retained for operator review instead of silently discarded. This provides at-least-once delivery; recipients should use message IDs/idempotency semantics and acknowledgements to avoid repeated effects.

## Secret delivery and Worker policy

Assignment Secret References are resolved only by the authenticated Worker, scoped to the Assignment ID, active lease, Secret Reference ID, Worker identity, and declared purpose. A selected Environment Profile's required environment names must match the Assignment References exactly. The Worker validates the grant, resolves the value, and injects it only into the disposable task Computer. Secret-bearing Computers deny arbitrary shell execution. The `python-kaggle` profile exposes only the fixed non-shell Kaggle dataset/competition download operation. The Assignment grant remains named `KAGGLE_TOKEN`; the Computer creates a protected `KAGGLE_API_TOKEN` compatibility alias for the official Kaggle CLI. Before each operation, the Worker revalidates the grant; expired, revoked, wrong-purpose, unauthorized, or unreachable Secret Service requests fail closed. **The disposable Computer currently runs with `--network none` and the profile installs from the Worker-local offline wheel cache. Therefore automated CI proves the fake-credential grant, injection, redaction, and fixed-operation path, but does not prove a live Kaggle service download.** A separately designed, constrained egress path and provisioned Kaggle wheel are required before live Kaggle downloads can work.

Resolved values are not passed to AgentRuntime prompts, approval details, events, metadata, or normal tool output. Worker artifact collection and outbound messaging redact the active workload values before hashing/queueing/sending. Computer metadata stores names of required secret variables only. CI uses fake credentials.

Agent prompts, model output, roles, skills, Team membership, and Server assignment claims are not the policy boundary. The Worker invokes its authorization hook immediately before each AgentRuntime tool call. This slice allows a bounded operation set for routine autonomy; restricted autonomy is narrower; protected autonomy is read-only by default. Unlisted operations, including arbitrary MCP operations, are paused for human approval. A policy pause moves the Assignment to `awaiting_approval` and releases/ends the local execution Computer; the Server's approval decision requeues or cancels the Assignment, and the next Run revalidates policy. Server approval never independently grants Worker permissions.

## Verified boundaries and limitations

- Go integration tests exercise separate Worker identities, cross-Worker Server-mediated messaging, message authorization/oversight, lease recovery, reservations, artifacts, and temporary-Agent cleanup.
- TypeScript tests exercise fake `KAGGLE_TOKEN` grant validation/resolution/injection, revocation before workload use, non-shell workload invocation, Computer restart cleanup, idempotent Computer start, session-history/artifact/message redaction, inbox/outbox behavior, and approval pausing.
- Go integration tests cover two separate Worker identities, concurrent claims, capacity reservations including PIDs, hard model compatibility, soft placement preference/fallback, Team messaging and oversight, approval pause/requeue, artifact transfer/access/integrity, lease recovery, and temporary-Agent cleanup.
- The GitHub Actions Server CI run includes `gofmt`, `go test -race ./...`, `go vet ./...`, standalone build, and Server version smoke test. The TypeScript CI run includes `npm run check`, CLI/Worker smoke tests, installer syntax, status smoke test, and package dry-run.
- CI tests do not constitute a real Debnet/Deb3 hardware acceptance run. No physical two-Worker execution/disconnect test or live Kaggle download has been run.
- Local-folder resources remain Worker-local; cross-Worker portability is provided through explicit artifact upload/download, not by pretending a host path is shared.
- SQLite remains a single-Server persistence boundary. Object storage, multi-Server consensus, advanced soft-preference scheduling, scheduled routines, autonomous skill promotion, and the PR6 operator TUI are outside this PR.
