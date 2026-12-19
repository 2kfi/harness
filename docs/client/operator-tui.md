# Operator TUI

The operator TUI extends the existing Worker-connected chat without replacing it. Use `Ctrl+O` to open the eleven-view navigation and `Esc` to return to the active chat.

## Configure the control plane

Add a Server URL to the external client settings file (not the agent workspace):

```json
{
  "worker": { "url": "https://worker.example:4070" },
  "server": { "url": "https://harness.example" }
}
```

Alternatively set `HARNESS_SERVER_URL` or pass `--server-url URL`. Remote connections require HTTPS. Plain HTTP is allowed only for loopback development.

In an operator view, press `L` and enter your Server account credentials. The password is not echoed. The Server session cookie and CSRF token live only in process memory and are not saved. Press `U` in Settings to sign out.

## Navigation

| Key | Action |
|---|---|
| Ctrl+O | Open / close navigation |
| Up / Down | Move through navigation, lists, or page scroll |
| Enter | Open a view or select a staged action |
| 1–9, 0, - | Select view while navigation is open |
| Esc | Cancel an action or return to Chat |
| r | Refresh current operator view |
| L | Sign in to the Server |
| A | Start Worker model assignment in Models; start approval flow in Approvals |
| D | Start approval denial in Approvals |
| C | In Activity, select a non-terminal Assignment and confirm cancellation |
| Shift+R | In Activity, select a blocked Assignment and confirm requeue |
| Y | Confirm an approval decision or Assignment submission |
| N | Create an Assignment in Activity; cancel a staged action in selection/confirmation dialogs |
| U | Sign out in Settings |
| ? | Show keyboard help |

## Views

- Chat: the existing local/remote Worker session, transcript, multiline composer, streaming run events, cancellation, history, and reconnect.
- Fleet: online/offline Nodes, applied sync revision, OS, CPU, memory/swap, GPU and storage inventory, runtime capabilities, available telemetry, active computers/runs, reservations, timestamps and stale status.
- Agents: friendly name, role, permanent/temporary kind, home Node/Worker, Computer, policy tier, current Assignment, and state.
- Teams: purpose, Coordinator, members, workspace bindings, communication-policy summary, and current Assignment.
- Projects: Workspace resources, source, revision, access mode, materialization metadata, provenance, and declared Node availability. Local folders are distinguished from portable resources.
- Models: redacted provider metadata, capabilities, Worker assignments, desired/applied profile revisions, and administrator-only assignment flow.
- Computers: persistent/ephemeral kind, runtime, Worker/Node, Agent/Assignment links, state and resource/network limits.
- Activity: recent Server audit events plus per-Assignment event history, ordered by timestamp. Administrators can press `N` to create an Assignment, enter title/instructions (Ctrl+J inserts a newline), choose an Agent or Team, optionally bind a Workspace, select a policy tier, review, and confirm.
- Messages: durable cross-Agent message history, sender/recipient names, kind, delivery/read state and body.
- Approvals: requesting Agent, operation, target Worker, related Node/Computer resolved through the Assignment and Computer records, exact returned scope, risk reason, timestamp, and decision history. Administrator decisions require explicit confirmation.
- Settings: Server connection, signed-in principal, role, local Worker boundary, security notes, and keyboard help.

Missing telemetry is labelled unavailable, missing individual measurements remain not reported, and stale/offline Node telemetry is marked historical rather than live. Unsupported and unavailable capabilities are shown explicitly. The client does not substitute zeros or inferred values.

## Current integration dependencies

The operator client consumes PR2/PR3 APIs and PR5 workforce APIs from `docs/protocol/workforce-orchestration-v1.md`. Agent, Team, Workspace, Assignment, Computer, Message, Approval, and Activity screens use Server-backed records. Activity supports administrator-only Assignment creation, cancellation of non-terminal Assignments, and requeueing of blocked Assignments. Both lifecycle actions require a second confirmation in the TUI; the Server remains authoritative for authorization, state transitions, audit history, and resource release.

Computer lifecycle controls remain read-only because the current Computer API exposes listing and Worker registration, not administrative start/stop/reset/remove. Activity is refreshed from bounded HTTP snapshots because the Server does not yet expose resumable Activity SSE. Per-Agent conversation/session routing and Admin message replies/acknowledgements are not exposed by the current API. Team communication-policy metadata is visible but not editable in this TUI. Workspace read/write grant details and materialization actions remain limited to the fields and operations currently returned by the Server. No UI-only substitute is provided.
