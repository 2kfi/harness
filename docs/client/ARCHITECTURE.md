# Harness Client architecture

The Harness Client is a lightweight terminal application. The active chat remains a direct Worker API client; the operator workspace is a separate authenticated Server API client. The client does not proxy inference or replace the Agent Runtime.

## Process boundaries

```text
Terminal
  └─ Harness Client / TUI
       ├─ Worker API v1 (JSON + SSE)
       │    └─ Worker → Agent Runtime / model / tools / local policy
       └─ Harness Server admin API (JSON + session cookie)
            └─ Go Server → Nodes / Models / Agents / Workspaces / Assignments / Audit
```

The Worker remains authoritative for its local execution runtime, session transcript, tool policy, and run lifecycle. The Server is authoritative for fleet and workforce resources. The TUI keeps both connections separate: changing operator views never re-routes the active chat through the Server.

## Client modules

- `src/client/transport.ts`: Worker HTTP and Unix-domain socket transport, response limits, error normalization, bearer redaction, and SSE framing.
- `src/client/api.ts`: typed Worker API v1 endpoint wrapper.
- `src/client/config.ts`: local/remote Worker and optional Server connection discovery.
- `src/client/events.ts`: durable Worker SSE cursor tracking, run inspection after disconnect, and exponential reconnect.
- `src/client/runner.ts`: create a Worker run and translate public events into UI callbacks.
- `src/client/server-api.ts`: authenticated Harness Server JSON client, session-cookie handling, CSRF headers, idempotent Assignment creation, error normalization, HTTPS enforcement, and privileged-action prechecks.
- `src/client/operator.ts`: operator view contracts, explicit DTOs, formatting, and Server-backed fleet/workforce queries.
- `src/client/tui.ts`: conversation and operator rendering, keyboard navigation, session history, and action confirmation.
- `src/client/keyboard.ts`: pure multiline input editing helpers.
- `src/client/terminal.ts`: terminal control-sequence sanitization for untrusted text.

No UI module imports Go Server internals, Worker runtime classes, database handles, provider adapters, or computer lifecycle managers.

## Connection configuration

The Worker defaults remain unchanged.

Local Worker:
- Socket: `~/.harness/state/worker.sock`
- Authentication: OS socket access and the Worker's local transport profile.

Remote Worker:
- HTTPS and a scoped TUI bearer token from an environment variable.
- The token is never stored in client configuration, state, or rendered output.

Optional Server configuration belongs in the external client config file, outside the agent workspace:

```json
{
  "worker": {
    "url": "https://worker.example:4070"
  },
  "server": {
    "url": "https://harness.example"
  }
}
```

The same Server URL can be supplied using `HARNESS_SERVER_URL` or `--server-url URL`. Plain HTTP is accepted only for loopback development. URLs containing embedded credentials, query parameters, or fragments are rejected.

The TUI asks for the Server username and password interactively when the operator presses `L` in an operator view. The session cookie and CSRF token remain in memory only; they are never persisted to `client.json`, `client-state.json`, prompts, or logs. The client does not attempt to emulate a Server login or bypass authorization. Server endpoints independently enforce authentication, role checks, and CSRF validation.

## Navigation and chat behavior

`Ctrl+O` opens the navigation list. The operator can move through Chat, Fleet, Agents, Teams, Projects, Models, Computers, Activity, Messages, Approvals, and Settings using the arrow keys and Enter. Number keys select views while the navigation list is open. `Esc` returns to Chat.

The chat behavior remains Worker API v1:
- Enter submits; while a run is active, messages queue in the client.
- Ctrl+J inserts a newline.
- Up/Down recalls one-line prompt history.
- Page Up/Down scroll the transcript.
- Cancellation calls the Worker run-cancel endpoint.
- Ctrl+C and `/quit` detach the TUI; they abort the Client event-stream request only and do not send Worker cancellation.

Operator views refresh from real Server API responses. The client marks missing sensor measurements as “not reported” and stale telemetry as stale. A failed refresh replaces the previous view with an offline/error state; it does not continue presenting a cached Server snapshot as current.

## Offline and reconnect behavior

The Server is optional. Without `server.url` / `HARNESS_SERVER_URL`, chat and local Worker operations continue to work and operator views explain that no control-plane connection is configured. When the Server is unavailable or the login expires, operator views show a disconnected state. The operator can press `r` to refresh or `L` to sign in again.

The Worker remains a direct local connection. Server availability does not control whether an already-connected local Worker can execute runs.

Worker run recovery is unchanged: the client remembers the last run ID per Worker/session in `state/client-state.json` (mode `0600`), resumes the SSE stream from the last event ID, and inspects the run resource after disconnect. It never resubmits a run POST just because the stream disconnected. Messages typed while the Worker is disconnected remain an in-memory queue and are submitted after an explicit successful reconnect; an ambiguous submission failure is not blindly retried.

## Authorized actions

- Model assignment is shown only to authenticated administrator sessions. The TUI calls the existing Server model-assignment endpoint; the Server rechecks authorization and publishes desired state. The view distinguishes desired from applied profile revision.
- Approval decisions are limited to administrator sessions and require an explicit confirmation. The Server records the human decision. Approval is not a Worker permission grant; the Worker rechecks local policy when executing the operation.
- Assignment cancellation and blocked-Assignment requeue are administrator-only Activity actions. The TUI requires an explicit confirmation and calls the PR5 Server endpoints; the Server owns terminal transitions, audit records, and resource release.
- Assignment creation is available from Activity to administrator sessions. The client creates a unique idempotency key per explicit submission; the Server validates the Agent/Team target, Workspace access and policy tier, and owns placement and execution. Protected policy work enters the Server approval flow.
- The TUI never requests, displays, or stores provider credentials or Secret values.

Client-side role checks improve operator feedback only. They are not a security boundary.

## Current protocol dependencies and limitations

The operator views consume the existing Server contracts:
- PR2: `GET /v1/admin/nodes`, node detail and Worker inventory/sync metadata.
- PR3: provider connections, model profiles, and per-Worker desired/applied model assignments.
- PR5: Agents, Teams, Workspaces, Computers, Assignments, Messages, Activity, and Approvals.

The PR5 routes are consumed using the published workforce protocol. They must be integrated into the target branch and exercised against the real Server before the full operator workflow can be considered complete.

Known API gaps are intentionally visible:
- The current Server exposes Computer listing, not authorized start/stop/reset/remove actions. The Computers view is read-only until its lifecycle owner exposes those operations.
- The TUI displays Team communication policy metadata returned by the Server, but does not yet edit that policy.
- Assignment Activity is a bounded HTTP history snapshot; the current Server contract does not expose a resumable Server-side event stream or cursor replay for the TUI.
- The current Agent list does not expose a Server-to-Worker session handoff or an Agent-specific chat/session endpoint. The TUI preserves the Worker session but cannot yet open a distinct named Agent conversation.
- Team communication rules, Agent skills/memory references, full Workspace grant details, artifact download/open actions, and resource materialization status beyond the returned metadata are not all exposed by the current list DTOs.
- Worker-scoped unread inboxes exist, while the TUI currently uses the admin durable-message history view; per-Agent mark-read and reply actions are not exposed by the current admin route set.

These are protocol dependencies, not reasons to add a competing endpoint implementation in the client PR. The TUI never fabricates state to fill them.

## Paperclip boundary

Paperclip is a separate client with its own Worker credential. It does not participate in Server authentication or the Harness TUI's local Worker session.
