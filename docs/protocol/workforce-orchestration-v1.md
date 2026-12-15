# Workforce Orchestration Protocol v1

Status: implemented first vertical slice; evolving additively on Harness 2.0 integration branch.

## Ownership and identities

The Go Server is authoritative for Agent, Team, Workspace, Assignment, Run, Message, Approval, lease, and resource-reservation records. A Worker executes an Assignment locally and reports state; it does not become the source of truth for durable workforce state.

- Agent IDs are opaque and stable. `name` is the friendly display name; `role` is a separate responsibility label.
- Agent kinds are `permanent` and `temporary`. A temporary Agent must name its parent Assignment.
- Agent policy tiers are `routine`, `restricted`, and `protected`.
- A Worker belongs to a Node; an Agent has a home Worker/Node; a Computer is a managed execution environment, not a Node or Worker.
- Teams bind Agents and optional Workspaces. Team membership is not a permission grant.
- Workspaces are resource graphs. A resource records kind, source, revision, access mode, materialization strategy, provenance, and declared Node availability.

## Persistence

Migration 5 is append-only and introduces:

- `agents`, `teams`, `team_members`
- `workspaces`, `workspace_resources`, `agent_workspaces`, `team_workspaces`
- `managed_computers`
- `work_assignments`, `work_runs`, `assignment_events`
- `agent_messages`, `approval_requests`, `work_artifacts`, `resource_reservations`

Earlier migrations are not rewritten. Assignment event keys are unique per Assignment to make event append idempotent. Assignment creation uses a caller idempotency key scoped to the creating principal. Worker lease tokens are stored as hashes.

## Admin API

All routes use the existing authenticated admin middleware and existing JSON error envelope.

| Method | Route | Purpose |
|---|---|---|
| GET | `/v1/admin/computers` | List registered Worker Computers without host paths |
| GET, POST | `/v1/admin/agents` | List/create Agent identities |
| PATCH | `/v1/admin/agents/{id}` | Edit friendly name, role, and description |
| PATCH | `/v1/admin/agents/{id}/state` | Activate, pause, or archive an Agent |
| GET, POST | `/v1/admin/teams` | List/create Teams |
| POST | `/v1/admin/teams/{id}/members` | Add/remove a Team member |
| GET, POST | `/v1/admin/workspaces` | List/create Workspaces |
| POST | `/v1/admin/workspaces/{id}/resources` | Add a typed Workspace resource |
| POST | `/v1/admin/workspaces/{id}/access` | Grant explicit Agent/Team Workspace access |
| GET, POST | `/v1/admin/work-assignments` | List/create durable Assignments |
| POST | `/v1/admin/work-assignments/{id}/cancel` | Cancel a non-terminal Assignment and release its reservation |
| POST | `/v1/admin/work-assignments/{id}/resume` | Requeue a blocked Assignment |
| GET | `/v1/admin/messages` | Inspect durable Agent messages |
| GET | `/v1/admin/activity?assignment_id=...` | Read ordered Assignment event history |
| GET | `/v1/admin/approvals` | List approval requests |
| POST | `/v1/admin/approvals/{id}/decision` | Approve or deny a pending request |

Assignment creation requires exactly one Agent or Team target, a policy tier, bounded attempt count, idempotency key, and optional Workspace, deadline, capabilities, and resource requirements. Protected-tier Assignments start in `awaiting_approval` and create a human approval request.

## Worker API

All routes require the enrolled Worker's bearer credential.

| Method | Route | Purpose |
|---|---|---|
| POST | `/v1/worker/assignments/next` | Claim the next eligible queued Assignment |
| POST | `/v1/worker/computers` | Register a Computer bound to Worker/Assignment; persistent Agent homes may be registered without an Assignment |
| POST | `/v1/worker/assignments/{id}/lease` | Renew a lease |
| POST | `/v1/worker/assignments/{id}/start` | Start the claimed Run |
| POST | `/v1/worker/assignments/{id}/events` | Append idempotent Run events |
| POST | `/v1/worker/assignments/{id}/complete` | Complete the Run and record artifact metadata |
| POST | `/v1/worker/assignments/{id}/fail` | Fail or request a bounded retry |
| POST | `/v1/worker/assignments/{id}/block` | Block a leased Assignment with a reason |
| GET, POST | `/v1/worker/messages` | Read inbox / send Server-mediated message |
| POST | `/v1/worker/messages/{id}/ack` | Mark a message read |
| POST | `/v1/worker/approvals` | Request approval for an operation |

A successful claim returns the Assignment, lease token and expiry, Run ID/attempt, selected Worker model profile provenance, workspace resources, and placement requirements. The lease token is returned only to the claiming Worker; only its hash is persisted.

## Assignment lifecycle

The schema supports these states: `created`, `queued`, `offered`, `claimed`, `running`, `awaiting_approval`, `blocked`, `succeeded`, `failed`, `cancelled`, and `expired`.

The implemented first slice creates queued or approval-waiting Assignments, supports Agent profile edits and lifecycle state, claims eligible queued work, renews bounded leases, records Runs/events, completes or fails work, retries retryable failures up to `max_attempts`, blocks and resumes work, cancels non-terminal Assignments, and expires overdue queued/leased work during claim recovery. The schema reserves additional states for subsequent lifecycle operations; not every state currently has a public transition endpoint.

A Run is one execution attempt under an Assignment. The Server pins the Worker's applied model profile ID/revision and provider model metadata at claim time. The Worker executes inside a PR4-managed disposable Computer and sends progress/completion back to the Server. Expired leases are recovered server-side; duplicate claims are guarded by transactional state updates.

## Placement

The initial scheduler evaluates active Worker status, heartbeat freshness, Agent home Worker or Team membership, reported capability requirements, and declared resource requirements. It records a placement reason and resource reservation. This is a first-fit capability-aware scheduler, not a cost optimizer or globally optimal bin-packer. Resource reservations and telemetry are separate concepts.

## Workspace materialization

Persistent Agent Computers are registered by the Worker and visible to operators through `/v1/admin/computers`. When an Assignment targets an Agent with a persistent Computer, the claim includes that Computer ID; the Worker mounts the validated persistent home read/write at `/agent-home` inside the disposable task Computer. Task Computer removal does not remove the persistent home. The Worker accepts only a persistent Computer record created by its own managed Computer manager, never an arbitrary host path.

The Worker currently supports:
- Git repositories over credential-free HTTPS, cloned into a task workspace with protocol restrictions and detached revision checkout.
- Local folders only from the authenticated Worker's configured local workspace root; traversal and symlink paths are rejected.
- Documentation/dataset downloads over HTTPS, with redirect refusal and a 2 GiB bound.
- Environment Profile references for the PR4 built-in profiles.

Unsupported artifact/object-store materialization fails closed rather than treating metadata as a local path. Each resource is materialized into an isolated task workspace and its declared access mode is applied.

## Durable messaging

Messages are addressed by Agent ID and retain friendly sender/recipient name and role in Worker inbox responses. Supported kinds include message, task_request, delegation, help_request, blocker, review_request, artifact_ready, approval_request, task_completed, and status_update. The Server checks shared Team or Workspace reachability and Assignment scope, persists the message before delivery, and supports idempotent send and read acknowledgement. The coordinator is not required to relay all messages.

## Approval and policy boundary

The Server persists approval requests and decisions and returns the decision to the control plane. A Server approval is not itself a Worker permission grant: the Worker must independently enforce its local policy before executing a protected operation. Full policy-tier enforcement across every tool and the real two-Worker approval workflow remain part of the integration gate.

## Security constraints

- Do not place credentials in Assignment instructions, message bodies, events, artifacts, or Workspace source URLs.
- Worker assignment transport requires HTTPS off loopback and refuses redirects.
- Computer registration is tied to the authenticated Worker and the Assignment.
- Local paths are rooted to the enrolled Worker's configured workspace root.
- Git and HTTPS downloads are bounded and reject unsafe redirects/protocols.
- Secret resolution remains in PR4's scoped Secret Service; Team membership does not grant secret access.

## Current limitations

This version does not yet expose Team communication-policy editing, a complete cross-node local-folder sync/object-store/artifact transfer service, or a TUI. Temporary-Agent archival/cleanup and full protected-operation enforcement require integration work. The final Debnet/Deb3 acceptance scenario is not certified by CI.
