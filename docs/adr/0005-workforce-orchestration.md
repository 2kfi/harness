# ADR 0005: Durable workforce orchestration and Worker execution bridge

- Status: Accepted; implemented first workforce slice, with integration gates documented
- Date: 2026-12-15
- Depends on: ADR 0001 control-plane foundations, PR2 fleet identity, PR3 model registry, PR4 Computer/Secret Service

## Context

Harness needs durable Agent, Team, Workspace, Assignment, Run, Message, Artifact, and Approval state across multiple Workers. A Worker may disconnect while an Assignment is leased or executing. The Server must remain authoritative without becoming a shell executor or normal inference proxy.

## Decision

1. Persist workforce identities, Workspace resource references, Assignments, Runs, leases, ordered events, durable Agent messages, approvals, artifact metadata and blobs, Computer registrations, and resource reservations in existing SQLite. Keep migrations append-only: Migration 5 introduces workforce tables, 6 adds durable artifact blobs/versioning, 7 adds hard model/soft placement requirements, and 8 adds PID reservations.
2. Keep Agent identity separate from execution identity. Agent name and role are distinct; a Worker is attached to a Node; Computers are managed environments on a Node.
3. Treat an Assignment as durable intent and a Run as one bounded execution attempt.
4. Use Worker-initiated authenticated polling/claim, short bounded leases, hashed lease tokens, renewal, and idempotent event keys. Lease-protected state changes use compare-and-set checks and transactions.
5. Pin model profile provenance when a Worker claims an Assignment; do not switch a model mid-Run.
6. Execute task work only through the existing AgentRuntime and PR4-managed disposable Computers. The Go Server does not run shell commands or proxy ordinary model-token traffic.
7. Store Agent messages on the Server before delivery. Enforce Team communication policy and explicit Workspace/Assignment scope independently of prompts. Keep an encrypted/non-secret Worker identity separate from the outbox, and persist offline outbound messages locally with idempotency keys.
8. Keep approval records and human decisions on the Server, while enforcing autonomy tiers and operation-level authorization in the Worker immediately before tool execution.
9. Resolve workload Secret References through PR4 Secret Service, bind grants to Worker/Assignment/lease/purpose, and inject values only into disposable Computers. Use fixed non-shell workload operations for secret-bearing tasks.
10. Store cross-Worker artifact bytes in SQLite in this slice, verify integrity on upload/download, track provenance/version, and apply bounded retention. Keep Worker-local folders Worker-local.
11. Prefer explicit unsupported errors to pretending that unsupported resource types, transports, or artifact paths work.

## Consequences

- Server state survives Worker disconnects. Expired leases can be recovered and reservations released before a new claim.
- Worker outboxes survive process restarts; message delivery is at-least-once and uses stable idempotency keys. Inbound items are acknowledged after the associated Assignment has completed.
- Temporary Agents have explicit live parent Assignments and are archived on terminal parent paths; permanent Agent identity and Computer data are excluded from this cleanup.
- SQLite remains a single-Server persistence boundary; multi-Server consensus and object storage are not introduced.
- Scheduling is explainable and capacity aware; it enforces one optional Worker/Node/model soft preference by yielding to an eligible online preferred Worker and falling back with a reason. It is not a weighted optimizer or global bin-packer.
- Local-folder resources remain Worker-local; portable cross-Worker file transfer uses the artifact API.
- CI proves API/service behavior using fake external dependencies, not attached physical nodes. Real Debnet/Deb3 hardware acceptance remains a separate integration gate.
- The Kaggle credential grant is injected as `KAGGLE_TOKEN` and aliased to the official CLI's `KAGGLE_API_TOKEN` inside the protected Computer env file. Because task Computers currently have no network and the profile uses an offline wheel cache, live Kaggle downloads remain disabled until a constrained egress path and package provisioning are designed and validated.
