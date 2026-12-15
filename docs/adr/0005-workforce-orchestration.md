# ADR 0005: Durable workforce orchestration and Worker execution bridge

- Status: Accepted for the Harness 2.0 first vertical slice
- Date: 2026-12-15
- Depends on: ADR 0001 control-plane foundations, PR2 fleet identity, PR3 model registry, PR4 Computer/Secret Service

## Context

Harness needs durable Agent, Team, Workspace, Assignment, Run, Message, and Approval state across multiple Workers. A Worker may disconnect while an Assignment is leased or executing. The Server must remain authoritative without becoming a shell executor or normal inference proxy.

## Decision

1. Persist workforce identities, Workspace resource references, Assignments, Runs, leases, ordered events, messages, approvals, Computer registrations, and resource reservations in the existing SQLite Server store.
2. Keep Agent identity separate from execution identity. Agent name and role are distinct; a Worker is attached to a Node; Computers are managed environments on a Node.
3. Treat an Assignment as durable intent and a Run as one bounded execution attempt.
4. Use Worker-initiated authenticated polling/claim, short bounded leases, hashed lease tokens, renewal, and idempotent event keys.
5. Pin model profile provenance when a Worker claims an Assignment; do not switch a model mid-Run.
6. Execute task work only inside PR4-managed disposable Computers, with Workspace resources explicitly materialized for the task.
7. Store agent-to-agent messages on the Server and deliver them through authenticated Worker inboxes. Enforce shared Team/Workspace/Assignment communication scope.
8. Keep approval records and human decisions on the Server, while preserving Worker-local enforcement as the final permission boundary.
9. Prefer explicit unsupported errors to pretending that unsupported resource types, transports, or artifact paths work.

## Consequences

- The Server retains durable history across Worker disconnects and can recover expired leases.
- Workers can operate from their last valid local state while disconnected, but this first orchestration slice requires an online claim to begin new work.
- SQLite remains the single-Server persistence boundary; multi-Server consensus and distributed databases are out of scope.
- The first scheduler is capability/resource-aware and explainable, but is not globally optimal.
- Some lifecycle states are reserved in schema before all public transition endpoints exist.
- Workspace materialization currently supports HTTPS Git, Worker-local folders, bounded HTTPS downloads, and built-in Environment Profile references; artifact/object-store transfer is not yet complete.
- Approval decisions are durable, but full protected-operation enforcement and real multi-Worker validation remain integration work.
