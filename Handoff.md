# Harness 2.0 — Product & Architecture Handoff

**Project:** [`2kfi/harness`](https://github.com/2kfi/harness)  
**Document type:** Product vision, architecture direction, and implementation handoff  
**Status:** Proposed direction — use this as the north star for design and implementation decisions  
**Prepared:** 14 December 2026

---

## 0. The north star

Harness is evolving from a local-first agent harness into a **distributed operating platform for teams of AI agents**.

It should let an operator manage a fleet of computers, give persistent agents names and responsibilities, assign them isolated computers, organize them into teams, and let those teams work across projects made from multiple repositories, local folders, datasets, documentation, and environments.

A user should be able to say:

> “Atlas, ask James on Debnet to audit `2kfi/llm-pico` for security issues. If he needs specialist help, coordinate with the security agent on Deb3. Keep me informed and ask before making sensitive host changes.”

Harness should turn that request into durable, observable work. It should select an appropriate Worker and model, prepare the right workspace and environment, execute inside the authorized computer, let agents coordinate, preserve progress through interruptions, and return a useful result.

**Harness is not Paperclip. It is not merely a task tracker, a chatbot, or a collection of CLI commands. It is an agent workforce and infrastructure orchestration system.**

The model is replaceable. The agent's identity, responsibilities, memory, relationships, and work history persist.

### Non-negotiable product principles

1. **The TUI is a first-class interactive product.** Keep a Pi/OpenCode-like conversation and operator experience. Do not make the primary workflow a pile of CLI commands.
2. **Agents are durable identities, not disposable prompts.** Names, roles, skills, memory, and responsibilities are distinct concepts.
3. **Workers are execution nodes.** They advertise capabilities, manage computers, execute work locally, and report state.
4. **The Server is the control plane.** It coordinates the fleet, schedules work, assigns models and resources, routes messages, manages policies, and retains durable orchestration state.
5. **The Server chooses the model for each Worker.** Provider setup and model selection are centrally managed, not manually configured on every node.
6. **Projects are workspaces.** A project can aggregate multiple Git repositories, local folders, documentation, datasets, environments, and other resources.
7. **Autonomy is bounded by explicit policy.** Agents can be highly autonomous inside their computers; host and infrastructure operations remain separately authorized.
8. **Keep the runtime light.** Reuse the existing TypeScript agent runtime and compact TUI. Keep the Go Server focused on orchestration and fleet management.
9. **Local-first still matters.** A Worker and its local agent experience should remain useful when disconnected from the Server, subject to its last valid policy and locally available resources.
10. **No implicit privilege escalation.** Prompt text, model output, team membership, or a skill cannot grant permissions.

---

## 1. Decisions already made

These are product decisions, not open questions.

| Area | Decision | Consequence |
|---|---|---|
| Agent identity | **Hybrid** | Persistent named specialists can spawn temporary task agents. |
| Computers | **Hybrid** | Permanent agents can have persistent computers; tasks can use disposable workspaces/computers. |
| Communication | **Hybrid** | Agents can message each other through Server-mediated messaging, with coordinator/CEO visibility and oversight. |
| Autonomy | **Tiered** | Routine work can be autonomous; restricted and protected operations require policy checks or human approval. |
| Projects | **Workspace model** | One project can combine repositories, local folders, datasets, documentation, and other resources from different places. |
| Node capabilities | **Required** | Every node advertises hardware, runtime, capabilities, and changing resource availability. |
| Agent identity fields | **Friendly name + role** | “James” is the friendly name; “Security Engineer” is the role. Neither should be hardcoded as the other. |
| Model management | **Centralized by Server** | The Server selects the provider/model profile for each Worker and publishes revisioned assignments. |
| Operator experience | **Pi/OpenCode-like** | The primary interface remains an interactive TUI with chat, live activity, and fleet controls—not CLI-only administration. |

### Naming example

An agent record should look conceptually like this:

```yaml
id: agent_01J...
name: James
role: Security Engineer
kind: permanent
home_node: debnet
computer: james-main
team_memberships:
  - llm-pico-security
model_assignment: inherited-from-worker
```

The CEO is also just an agent with a coordinator role. For example, `Atlas` may be the friendly name and `Fleet Coordinator` the role. There must not be a magic hardcoded `CEO` identity.

---

## 2. System architecture

Harness should have four clear execution-facing layers plus shared control-plane services.

```text
                         OPERATOR
                            |
                +-------------------------+
                |      HARNESS CLIENT     |
                | Pi/OpenCode-style TUI   |
                | Chat, fleet, projects,  |
                | teams, agents, approvals|
                +------------+------------+
                             |
                    HTTPS / local socket
                             |
                +------------v------------+
                |    HARNESS SERVER       |
                |       Go control plane  |
                |                         |
                | Nodes & capabilities    |
                | Agents & teams          |
                | Workspaces & assignments|
                | Task scheduler           |
                | Agent messaging          |
                | Model registry           |
                | Secrets & policies       |
                | Audit & durable events   |
                +-----+--------------+----+
                      |              |
             control  |              | control
             protocol|              | protocol
                      |              |
             +--------v-----+  +-----v----------+
             | Debnet       |  | Deb3           |
             | harness-     |  | harness-worker |
             | worker       |  |                |
             |              |  |                |
             | Docker       |  | Docker         |
             | computers    |  | computers      |
             | agents       |  | agents         |
             +--------------+  +----------------+
                      \              /
                       \            /
                  +-----v----------v-----+
                  | External model APIs  |
                  | OpenAI / Anthropic / |
                  | compatible endpoints|
                  +----------------------+
```

The diagram is conceptual: a Server may also run on the operator's personal PC, but an agent running on that PC is still an ordinary agent attached to a Worker/node. Do not conflate the coordinator agent with the Server process.

### Responsibilities and boundaries

**Harness Client — interaction**
- Provides the interactive operator experience and agent conversations.
- Shows live runs, tool activity, messages, node health, resource usage, approvals, and results.
- Can connect to the local Worker for an offline/local session, and to the Server for fleet-wide work.
- Does not become the scheduler or source of truth.

**Harness Server — control plane and orchestration**
- Owns the canonical fleet, agent, team, workspace, model-assignment, policy, and orchestration records.
- Selects Workers and dispatches durable assignments.
- Stores task state, leases, event history, message inboxes, approval records, and audit events.
- Publishes desired state to Workers and reconciles reported actual state.
- Routes agent messages and artifact references between nodes.
- Does not execute shell commands on a host and does not need to proxy model traffic in the default direct-provider mode.

**Harness Worker — node-local execution manager**
- Runs on each enrolled node.
- Reports hardware, runtime inventory, capabilities, and resource telemetry.
- Reconciles Server-assigned models, policies, skills, environment profiles, and workload definitions.
- Manages Docker computers and task workspaces according to local policy.
- Executes agent runs using the existing TypeScript runtime.
- Streams durable progress/events to the Server and retains enough local state to continue safely through temporary disconnection.
- Enforces the final local permission boundary. A Server assignment is not permission to violate local Worker policy.

**Computer — isolated execution environment**
- Usually a Docker container plus explicitly managed persistent volumes and project mounts.
- Has its own filesystem, environment variables, installed tools, resource limits, and network policy.
- Is not the Worker itself and is not a physical node.

### Important architecture change from the current design

The initial Harness Server was documented as an optional inventory/configuration control plane that did **not** dispatch agent runs. Harness 2.0 needs to evolve beyond that boundary: the Server must own durable task scheduling and assignment delivery, while the Worker remains responsible for actual execution.

This does **not** mean turning the Server into a model proxy or remote shell. The Server sends a typed assignment/control message; the Worker claims and executes it locally, then reports events and results.

Keep the Server out of the model-token path unless the optional inference-gateway mode is selected.

---

## 3. Core domain model

Keep these as distinct first-class entities. Do not overload “worker”, “agent”, “container”, and “project” to mean the same thing.

| Entity | Meaning | Example |
|---|---|---|
| **Node** | A physical or virtual machine enrolled in the fleet. | `debnet`, `deb3`, `personal-pc` |
| **Worker** | Harness's node-local service installed on a Node. | Worker `worker_debnet` |
| **Computer** | A managed execution environment on a Node. | `james-main`, `security-audit-014` |
| **Agent** | A persistent or temporary AI identity with a name and role. | `James` — `Security Engineer` |
| **Team** | A group of agents collaborating on a mission or ongoing responsibility. | `llm-pico-security` |
| **Project / Workspace** | A resource collection and working context, potentially spanning repositories and nodes. | `Mini-Mate` |
| **Assignment** | A durable unit of work allocated to an agent/Worker. | Audit `2kfi/llm-pico` |
| **Run** | One concrete execution attempt of an assignment by a Worker. | James's current audit run |
| **Model Profile** | A centrally defined provider + model configuration. | `coding-small`, `coordinator-large` |
| **Environment Profile** | A reproducible tool/runtime environment. | `python-kaggle`, `go-build` |
| **Secret** | A protected credential/value bound to an explicit scope. | `kaggle/main-token` |
| **Artifact** | A file, patch, report, log bundle, or other output produced by work. | `security-report.md` |
| **Message** | A durable communication item between agents or people. | James asks Atlas for a reviewer |

### Relationship sketch

- A Node has one Worker identity and can host many Computers.
- A Worker manages the Computers on its Node and can host multiple Agents.
- An Agent has a friendly name, role, persistent identity, memory, skills, and policy bindings.
- A permanent Agent may have a home Computer; a temporary Agent may use a task-scoped Computer.
- An Agent may participate in multiple Teams and Projects, subject to explicit access.
- A Project/Workspace aggregates resources; it is not synonymous with one Git repository or one machine directory.
- An Assignment belongs to a Project/Workspace and is assigned to an Agent, Team, or scheduling target; execution occurs through a Worker.
- A Run is an attempt, not the long-lived identity of the assignment.

Use stable opaque IDs internally. Friendly names and labels are editable display fields, not database identity keys.

---

## 4. Nodes: hardware inventory and capability-aware scheduling

**Node intelligence is mandatory, not a nice-to-have.** Every Worker should advertise both relatively static inventory and dynamic availability.

### Static or slowly changing inventory

- OS distribution, version, kernel, architecture.
- CPU model, architecture, physical/logical cores, instruction capabilities where useful.
- Total RAM and swap.
- GPU vendor/model, count, VRAM, compute/runtime capability, and driver/runtime availability.
- Storage devices/filesystems, total and available capacity, and relevant mount capabilities.
- Docker/container runtime version, rootless support, cgroup mode, available runtimes.
- Worker version, supported API versions, enabled features.
- Network reachability and supported transports, without collecting unnecessary private network details.
- Installed environment/runtime capabilities, such as Python, Go, CUDA, or special accelerators.

### Dynamic telemetry

- Available CPU and memory, swap pressure, storage headroom.
- GPU utilization and available VRAM where exposed by the platform.
- Current computer/agent/run counts.
- Reserved vs. unreserved resources.
- Health, heartbeat age, sync status, and last reported errors.

Static inventory and dynamic telemetry should be separate data structures and update intervals. Do not treat a single heartbeat snapshot as a permanent hardware record.

### Scheduling requirements

The scheduler should support hard requirements and soft preferences:

- Hard: a compatible GPU is required; minimum RAM; required architecture; required capability; secret/environment access; project resource availability.
- Soft: prefer a node with free RAM, local cache, lower load, a nearby dataset, or lower execution cost.
- Capacity: reserve CPU, memory, VRAM, disk, and concurrent-run slots before dispatch where possible.
- Reliability: account for node health, recent failure rate, Worker version, and task restartability.

A task must not be placed on a node merely because it is online. The scheduler must explain why a candidate node was selected or rejected.

Inventory is reported by a Worker and is therefore useful for scheduling, but it is not itself a security guarantee. Local enforcement and runtime checks remain authoritative.

---

## 5. Centralized model and provider management

This is a foundational Harness 2.0 feature.

**The Server chooses the model for each Worker.** Operators configure provider connections and models centrally; nodes should not require a human to manually enter provider, endpoint, model, and API-key settings during setup.

The model is an assigned capability of the Worker, not a property that an agent must permanently own. A later policy may permit agent-level overrides, but the first implementation should be Worker-scoped as requested.

### Model Registry concepts

Keep provider connections separate from model profiles.

**Provider connection** describes how to reach a provider:
- Provider family and API dialect.
- Endpoint/base URL and relevant API version.
- Authentication/secret reference.
- Organization/project/account metadata where needed.
- Connection status and health-check metadata.

**Model profile** describes what the Worker is allowed to use:
- Provider connection ID.
- Provider-native model ID.
- API dialect: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or a supported OpenAI-compatible protocol.
- Context window and output limit.
- Tool/function calling support and relevant constraints.
- Streaming support and event mapping.
- Structured output/JSON capabilities where supported.
- Request timeout and retry policy.
- Default generation parameters and policy limits.

The profile must not pretend every provider has identical semantics. Build provider adapters behind one internal Harness model interface, but preserve provider-native differences where they matter.

### Assignment and reconciliation

1. Operator adds or updates a provider connection in the Server.
2. Operator creates model profiles from that connection.
3. Operator assigns a profile to a Worker (with a global default and optional group/node targeting for administration convenience).
4. Server increments the desired-state revision.
5. Worker receives the assignment through the control-plane protocol.
6. Worker validates that the profile is supported by its runtime and local policy.
7. Worker reports applied state, or a stable, redacted sync error.
8. New runs use the assigned profile. A running run pins its model profile and revision so a mid-run configuration update cannot silently swap its model.

The Worker should expose its currently assigned model/profile in its capabilities/status API so the TUI can display it. A user should not have to SSH into nodes or edit `config.json` to change a Worker model.

### Credential delivery: security requirements

Do not put provider API keys in ordinary desired-state JSON, assignment payloads, logs, model-visible context, or TUI output.

The Server should own encrypted provider secrets and issue narrowly authorized access to the Workers assigned to use them. Support two transport modes:

**Mode A — Direct provider access (good initial default)**
- Worker calls the provider directly.
- Worker obtains the assigned credential only through a dedicated authenticated secret-delivery channel, never from ordinary desired state.
- Keep decrypted credentials in memory where practical; do not write them into normal Worker configuration or project files.
- Apply strict redaction to logs, diagnostics, tool outputs, and event payloads.
- Reconcile credential rotation/revocation and define what happens to in-flight runs.
- If a provider supports ephemeral scoped tokens, prefer them. Do not claim that a long-lived provider key becomes revocable merely because Harness stops sending it; a key already delivered to a node may require provider-side rotation.

**Mode B — Central inference gateway (optional)**
- Provider credentials remain on the Server/gateway.
- Worker sends authorized inference requests to the gateway; provider traffic leaves from the gateway.
- This is useful when keys must never reach nodes, but adds a network hop, central availability dependency, and model-traffic bandwidth/load.

The architecture should support both without changing the Agent Runtime's provider interface. Do not make the Server an inference proxy by accident: gateway mode must be explicit and visible.

### Provider adapters

Initial target support:

1. OpenAI Chat Completions API.
2. OpenAI Responses API.
3. Anthropic Messages API.
4. Generic OpenAI-compatible endpoint for self-hosted/local inference.

The internal adapter should normalize messages, tool calls, streaming events, usage, cancellation, and errors. It must not erase provider differences that the runtime needs to know about. Test tool calling and streaming separately for each adapter.

The current repository's provider implementation is OpenAI-compatible and currently issues non-streaming Chat Completions requests. Treat Responses, Anthropic, and true provider-token streaming as explicit adapter work, not as a config-only change.

---

## 6. Computers and execution isolation

The hybrid computer model is:

### Persistent agent computer

A permanent Agent can have a stable home environment with:
- Agent home/configuration and approved local state.
- Installed skills and tools.
- Language runtimes and package caches.
- Persistent memory storage or a controlled mount to the Agent's memory store.
- Project-independent preferences that are allowed by policy.

### Ephemeral task computer/workspace

A task can get a disposable execution environment with:
- A clean task workspace or isolated Git worktree/clone.
- Only the relevant project resources mounted or fetched.
- Task-specific dependencies and environment variables.
- Bounded CPU, memory, disk, process count, and runtime duration.
- Explicit network permissions.
- A clear artifact export path.

A permanent computer should not mean an immutable long-running container. Separate the container lifecycle from persistent volumes and identity state so a computer can be rebuilt from a versioned image/configuration without losing approved persistent data.

### Isolation defaults

- Rootless containers where supported.
- No Docker socket inside agent computers by default.
- No unrestricted host bind mounts.
- No host root or unrestricted host shell just because an agent is called Guardian or Infrastructure Engineer.
- CPU/memory/PID/disk limits and task timeouts.
- Explicit network policy and outbound access controls where practical.
- Separate credentials and filesystems between agents/tasks by default.
- Sensitive host operations go through narrow Worker capabilities with their own authorization and audit trail.

Agents should have significant freedom inside their allocated computer. Host-level actions are separate capabilities, not implicit extensions of container access.

---

## 7. Environments and scoped secrets (including Kaggle)

A reusable **Environment Profile** describes how a workload is prepared. Example profiles:

- `python-venv`
- `python-kaggle`
- `go-build`
- `node-typescript`
- `cuda-training`

A Python/Kaggle profile may define Python version, virtual-environment behavior, dependency lockfile, package cache, startup checks, and expected tools. It may reference a secret such as `KAGGLE_TOKEN` without containing the secret value itself.

### Secret targeting model

Support scopes such as:
- Global availability (eligible nodes only).
- Specific node.
- Node group.
- Specific project/workspace.
- Team or Agent.
- Specific Computer or Assignment.

The operator must be able to configure one Kaggle credential globally, for a particular node, or for selected nodes. A global scope means the credential is eligible to be used by matching workloads; it must **not** mean every process on every node receives it automatically.

Use explicit, inspectable grants and deny-by-default behavior. Show the effective secret bindings before dispatch. Do not let project/team membership silently grant unrelated secrets.

### Secret safety

- Store secret values encrypted at rest using a defined key-management strategy.
- Keep references and values separate.
- Deliver only to the Worker/workload that has an explicit grant.
- Inject at runtime; never bake secret values into container images, Git repositories, logs, telemetry, audit events, or agent memory.
- Redact secret values and common encoded/derived forms from diagnostics where feasible.
- Do not expose full environment dumps to the model.
- Support rotation, revocation, access audit, and a clear policy for already-running workloads.

The same mechanism should support GitHub tokens, Kaggle credentials, cloud credentials, deployment keys, and other integrations.

---

## 8. Projects are dynamic workspaces

A Project is a workspace definition that can combine resources from different locations and nodes.

Example:

```text
Project: Mini-Mate
├── Repositories
│   ├── 2kfi/mini-mate-alpha-poc
│   └── 2kfi/harness
├── Local folders
│   ├── research-notes/
│   └── experiments/
├── Documentation
├── Datasets
├── Environment profiles
├── Team memberships
├── Agent assignments
├── Shared project knowledge
└── Artifacts and task history
```

Resources should be typed references, not just paths pasted into prompts. A resource record should identify its source, version/revision, access rules, expected location/materialization method, and whether the resource is read-only or writable.

### Cross-node workspace behavior

A local folder on the personal PC is not automatically present on Debnet. Harness must explicitly define how a resource becomes available on a target node:
- Clone/fetch a repository.
- Synchronize a versioned directory or artifact.
- Mount a permitted shared filesystem.
- Download a dataset from a configured object store.
- Use a node-local cache with an integrity/version check.

Do not imply that arbitrary local folders are magically shared across nodes.

For concurrent repository work, default to isolated worktrees or independent clones per task/agent. Avoid multiple agents silently editing the same checkout. Preserve branch, commit, diff, and artifact provenance.

A project may have several Teams and Agents, but project membership must not automatically grant unrestricted access to every resource or secret in the workspace.

---

## 9. Teams, messaging, delegation, and coordination

Agents should communicate through a durable Server-mediated messaging layer. It should feel like agents can talk to each other, but should not require direct unrestricted network connectivity between their containers.

### Communication behavior

- Each Agent has a durable inbox and outgoing message history.
- Messages are routed by Agent ID, with friendly names used for display.
- A coordinator can observe team activity and receive escalations.
- Agents may communicate directly through the messaging service when policy permits; the coordinator does not need to relay every message.
- Disconnected nodes queue outbound events/messages locally and deliver them after reconnection where safe.
- Messages should carry typed references to tasks, runs, projects, and artifacts instead of copying huge payloads into chat.

### Suggested message types

- `message`
- `task_request`
- `delegation`
- `help_request`
- `blocker`
- `artifact_ready`
- `review_request`
- `approval_request`
- `task_completed`
- `status_update`

### Example: James asks for help

1. Operator asks Atlas (Fleet Coordinator) to assign James on Debnet a security audit.
2. Server creates a durable Assignment and picks an eligible Worker.
3. Debnet Worker claims the assignment and starts James in his authorized computer.
4. James inspects the repository and discovers a question requiring deeper security expertise.
5. James sends a `help_request` to Atlas, including a concise problem statement and artifact references.
6. Atlas selects a security specialist on Deb3 and creates a related sub-assignment.
7. The two agents exchange findings through Server-routed messages.
8. James incorporates or responds to the findings, runs tests, and produces a report/patch.
9. Worker sends final state and artifacts; Atlas summarizes the outcome for the operator.

The coordinator is an agent, not a privileged Server subsystem. The Server must still be able to schedule, recover, and route work if the coordinator is offline.

---

## 10. Autonomy, routines, and self-development

Use policy tiers that are explicit and enforceable by the Worker.

| Tier | Meaning | Examples |
|---|---|---|
| **Routine** | Agent may act autonomously inside its assigned computer and scope. | Inspect files, run tests, update its task branch, prepare reports. |
| **Restricted** | Specific actions require a policy check, constrained capability, or approval. | Access a sensitive dataset, publish a package, change deployment config. |
| **Protected** | Human approval is mandatory. | Host-level changes, privilege changes, secret grants, destructive infrastructure actions. |

The policy is attached to the Agent, Computer, Assignment, and/or operation as appropriate. The effective permission set is the intersection of all applicable grants and local Worker policy. A more permissive project or agent setting must not override a stricter Worker policy.

### Persistent responsibilities and routines

Permanent agents should be able to own ongoing responsibilities, for example:
- Guardian: monitor assigned hosts and report maintenance needs.
- Archivist: maintain project documentation and knowledge proposals.
- James: review assigned repositories for security issues.
- Atlas: coordinate assignments and escalations.

Routine execution should be scheduled and observable. A routine has a trigger, policy, scope, timeout, run history, and notification behavior.

### Self-development

Borrow the useful ideas of persistent skills and evidence-driven harness improvement:
- Detect a repeated workflow or missing capability.
- Propose a new skill or an improvement to an existing one.
- Probe/test it inside a disposable environment.
- Record evidence, test results, and provenance.
- Promote the candidate according to policy.
- Roll back or supersede a poor version.

Agents may create candidate skills and improvement proposals autonomously. Do not let an agent silently rewrite the core Harness runtime, global policy, provider credentials, or its own permission boundary. Core-harness changes should remain reviewable, tested, versioned, and explicitly adopted.

---

## 11. Durable orchestration and recovery

The Server should own durable orchestration state. The Worker should own local execution state and enforce the final boundary.

### Assignment lifecycle

A useful initial state machine:

```text
created -> queued -> offered -> claimed -> running
                                  |          |
                                  |          +-> awaiting_approval
                                  |          +-> blocked
                                  |          +-> succeeded
                                  |          +-> failed
                                  |          +-> cancelled
                                  +-> expired / requeued
```

A run is an execution attempt under an Assignment. If a Worker disappears, the Server must distinguish:
- Worker is temporarily offline but may resume.
- Run is still executing but heartbeat/event stream is delayed.
- Run lease expired and may be safely restarted.
- Run was interrupted and requires operator decision.

### Required mechanics

- Durable task/assignment queue.
- Worker claim/lease protocol with expiry and renewal.
- Idempotency keys for dispatch and event ingestion.
- Durable ordered events and resumable subscriptions.
- Cancellation and deadlines.
- Explicit retry policy and maximum attempts.
- Checkpoints/artifact persistence where supported.
- Recovery policy for interrupted runs.
- Resource reservations and release on terminal states.
- Audit trail for assignment, model, secret, policy, and approval changes.

Do not promise that arbitrary tasks can resume at the exact same instruction after a process crash. Initially, resume orchestration safely from a checkpoint or re-run from a clean task workspace where that is reliable; otherwise mark the run interrupted and make the recovery decision visible.

### Messaging and event delivery

Use durable messages/events and Worker-initiated control-plane connections. Polling/long-polling is acceptable for the first implementation; add streaming or push delivery when justified. Do not introduce Kafka/Redis just to avoid designing a simple durable SQLite-backed queue at the initial scale.

---

## 12. The operator experience: Pi/OpenCode style, fleet-aware

The primary interface should feel like a lightweight coding-agent TUI, not a traditional infrastructure dashboard.

Keep the familiar interaction loop:
- Conversational composer and transcript.
- Streaming assistant output when supported by the provider.
- Visible tool activity and run status.
- Interrupt/cancel and resume.
- Session history and context visibility.
- Current agent name, role, Worker/node, computer, and assigned model visible in a compact status area.

Add fleet navigation around that core:
- Fleet: nodes, health, capabilities, reservations, online/offline/sync status.
- Agents: names, roles, responsibilities, assignments, memory/skills status.
- Teams: membership, current work, inboxes, blockers.
- Projects: resource graph, repositories, folders, datasets, environments, artifacts.
- Models: provider connections, model profiles, Worker assignments, health.
- Approvals: pending sensitive operations with enough context to make a decision.
- Activity: live assignments, runs, messages, and audit events.

The TUI should allow an operator to change a Worker model through an interactive selection/configuration experience. Do not require SSH plus manual config edits. CLI commands remain useful for installing, starting, diagnosing, and scripting the services, but are not the main way to manage the workforce.

A minimal embedded web/admin surface may complement the TUI for browser access, but it must not displace the lightweight interactive client or turn Harness into a large web-only product.

---

## 13. Current repository baseline and migration constraints

This handoff extends the existing project; it does not authorize a rewrite.

The repository documentation inspected for this handoff describes:

- `harness`: interactive TUI/client.
- `harness-worker`: headless execution Worker.
- `harness-server`: optional Go control-plane service.
- A TypeScript agent runtime with an OpenAI-compatible provider, context management, SQLite-backed state, MCP support, and local skills.
- A Worker API v1 with scoped credentials, local Unix socket and HTTP(S) transports, sessions/runs, cancellation, durable run events, and resumable SSE.
- A Go Server with Worker enrollment/inventory, groups/labels, desired-state assignments, managed resources, shared knowledge, user/session administration, and audit history.

Useful current documents to re-read before implementation:

- [Repository README](https://github.com/2kfi/harness/blob/main/README.md)
- [Server README and current control-plane contract](https://github.com/2kfi/harness/blob/main/server/README.md)
- [ADR 0001 — Worker runtime API boundary](https://github.com/2kfi/harness/blob/main/docs/adr/0001-worker-runtime-api.md)
- [Worker API v1 protocol](https://github.com/2kfi/harness/blob/main/docs/protocol/worker-api-v1.md)
- [OpenAI-compatible provider implementation](https://github.com/2kfi/harness/blob/main/src/providers/openai-compatible.ts)
- [Worker configuration](https://github.com/2kfi/harness/blob/main/src/config.ts)

### Preserve

- The TypeScript runtime and existing agent loop.
- The lightweight TUI approach.
- The standalone Worker binary/service.
- The Go Server as the control plane.
- Existing Worker API compatibility unless an explicit versioned migration is approved.
- Local-first operation and existing knowledge/skills concepts where they fit the new domain model.

### Evolve

- Extend the Server from inventory/configuration management into durable orchestration.
- Implement real Worker desired-state synchronization and task assignment/claim delivery.
- Add node capability inventory and resource telemetry.
- Add the Model Registry and secure model assignment/credential delivery.
- Add Agent, Computer, Team, Project/Workspace, Assignment, and Message domain entities.
- Add scoped Environment Profiles and Secret Management.
- Add an operator TUI that can manage the fleet while retaining Pi-like agent interaction.

### Do not assume documentation and implementation are perfectly synchronized

The current Server documentation and Worker API/ADR describe some boundaries at different stages of implementation. Before changing code, inspect the actual `main` branch, database migrations, transport adapters, and tests. Update the relevant ADRs and protocol docs so the final contract matches the shipped code. Do not treat a README statement as proof that a feature is implemented or absent without checking its code and tests.

---

## 14. Suggested repository organization

Keep the existing top-level structure where practical. This is a conceptual target, not a mandate to move every file immediately.

```text
harness/
├── src/
│   ├── agent/             # Agent loop, context, tool execution
│   ├── providers/         # Provider-neutral interface + adapters
│   ├── worker/            # Worker API, auth, run execution, sync client
│   ├── computer/          # Local computer/runtime management
│   ├── environments/      # Environment profile application
│   ├── skills/            # Skill loading and validation
│   └── client/            # Lightweight interactive TUI
│
├── server/
│   ├── nodes/             # Enrollment, inventory, telemetry, capabilities
│   ├── agents/            # Persistent and temporary agent identities
│   ├── computers/         # Desired/actual computer state and lifecycle
│   ├── teams/             # Membership and collaboration settings
│   ├── projects/          # Workspace/resource graph and access
│   ├── assignments/       # Durable assignment lifecycle and leases
│   ├── scheduler/         # Capability/resource-aware placement
│   ├── messaging/         # Durable agent inboxes and routing
│   ├── models/            # Provider connections, profiles, assignments
│   ├── secrets/           # Encrypted secrets, grants, delivery, rotation
│   ├── environments/      # Versioned environment profiles
│   ├── policies/          # Autonomy tiers and operation grants
│   ├── artifacts/         # Artifact metadata and storage references
│   └── audit/             # Immutable or append-only audit history
│
├── docs/
│   ├── architecture/
│   ├── adr/
│   ├── protocol/
│   ├── security/
│   └── roadmap/
│
└── Handoff.md             # This product/architecture handoff
```

Prefer cohesive packages and clear interfaces over creating a package for every table. The actual directory layout should follow the repository's existing Go conventions.

---

## 15. Implementation roadmap

Build end-to-end slices. Avoid implementing every database entity before proving that real nodes can perform real work.

### Phase 0 — Domain and protocol foundations

- Re-audit the actual repository and existing Worker/Server protocol.
- Write/update ADRs for node inventory, desired state, orchestration, model assignments, and computer management.
- Define stable IDs and typed API contracts for Node, Worker, Agent, Computer, Team, Workspace, Assignment, Run, and Model Profile.
- Define desired-state vs. actual-state ownership and revision behavior.
- Decide initial persistence and migration strategy.

**Exit criteria:** architecture docs and protocol types agree; no breaking Worker API change is hidden inside an unrelated feature.

### Phase 1 — Node intelligence

- Expand enrollment/heartbeat inventory.
- Add static hardware/capability inventory and dynamic telemetry separately.
- Add labels/groups and capability reporting.
- Add Worker sync/applied-state reporting for the new fields.
- Expose node inventory and health in the TUI.

**Exit criteria:** Debnet and Deb3 appear with accurate CPU, RAM, storage, Docker, OS, and capability data; stale/offline nodes are clearly identified.

### Phase 2 — Central model registry

- Add provider connections and model profiles.
- Add Server-side Worker model assignments and desired-state revisions.
- Add a dedicated secure credential retrieval/delivery mechanism; never put raw keys in ordinary desired state.
- Add Worker reconciliation, validation, and applied-model reporting.
- Implement provider adapter interface and tests.
- Start with the current OpenAI-compatible provider; add Responses and Anthropic adapters as separate tested implementations.
- Display the assigned model in the TUI and allow changing it through the interactive UI.

**Exit criteria:** change Debnet's assigned model in the Server/TUI and verify that Debnet applies it without editing local Worker configuration or restarting the whole fleet. Verify that secrets never appear in logs/events/config files.

### Phase 3 — Agent and computer lifecycle

- Add permanent/temporary Agent identities with friendly name + role.
- Assign Agents to Workers/nodes.
- Add persistent agent computer definitions and disposable task workspaces.
- Implement rootless/default isolation settings and resource caps.
- Add lifecycle, health, reset, rebuild, and cleanup behavior.

**Exit criteria:** create James on Debnet, give him a persistent computer, and create/clean an isolated task workspace without losing James's identity or approved persistent state.

### Phase 4 — Workspaces and resources

- Add Projects/Workspaces and typed resource references.
- Add Git repository provisioning and per-task worktrees/clones.
- Add local-folder synchronization/materialization strategy.
- Add documentation, dataset, artifact, and environment profile resources.
- Add explicit access control and provenance.

**Exit criteria:** a project can contain at least two repositories and a local/documentation resource, and a task can materialize the permitted subset on a different node.

### Phase 5 — Durable orchestration and scheduler

- Add Assignment records, queue, Worker claim/lease protocol, retries, cancellation, and recovery state.
- Add node capability/resource-aware placement and reservations.
- Add durable event ingestion and replay.
- Add artifact handoff and completion reporting.
- Make dispatch idempotent and auditable.

**Exit criteria:** submit a real assignment from the operator client, have a Worker claim and execute it, survive a Worker disconnect safely, and show the authoritative status and result from the Server.

### Phase 6 — Teams and communication

- Add durable Agent inboxes and typed messages.
- Add help requests, delegation, blockers, review requests, and artifact references.
- Add coordinator visibility and escalation policies.
- Add multi-node team assignments.

**Exit criteria:** James on Debnet can request help from a specialist on Deb3, receive a response, and continue the original assignment without the operator manually copying messages between nodes.

### Phase 7 — Environment and secrets

- Add Environment Profiles and runtime provisioning.
- Add encrypted secret storage and explicit grants.
- Add global, node, group, project, agent, computer, and task targeting.
- Add secret delivery/injection, redaction, rotation, revocation, and audit.
- Implement a Python virtual-environment profile and a Kaggle profile using `KAGGLE_TOKEN` as a scoped secret reference.

**Exit criteria:** a selected node can run a Kaggle-enabled Python task, while an unselected node and unrelated agent cannot access the credential. No token is persisted in source, image layers, logs, or task artifacts.

### Phase 8 — Autonomy and self-development

- Add routines/schedules for permanent agents.
- Add skill candidate creation, testing, versioning, and promotion.
- Add evidence-based improvement proposals and safe rollback.
- Add evaluation, usage/cost budgets, and per-agent limits.

**Exit criteria:** an agent can propose and test a reusable skill in isolation, and the system records evidence and promotes it only under the configured policy.

### Phase 9 — TUI and operator polish

TUI work should begin early enough to validate every phase, but this phase makes the full experience cohesive:
- Fleet, agents, teams, and project navigation.
- Pi-like live agent conversations and tool traces.
- Model assignment and provider status views.
- Approval inbox and audit/activity timeline.
- Resource telemetry and scheduler explanation.
- Offline/local mode and reconnect/resume behavior.

**Exit criteria:** the operator can manage the full workflow without SSHing into nodes or manually editing Worker configuration.

---

## 16. First complete vertical slice

The first milestone should prove the architecture across two real machines before investing in self-development or a large UI.

1. Enroll Debnet and Deb3.
2. Collect and display their hardware inventories.
3. Register James (`Security Engineer`) and a security specialist (`Security Analyst`).
4. Create James's persistent computer on Debnet.
5. Assign a model centrally to the Debnet Worker.
6. Create a workspace containing `2kfi/llm-pico`.
7. Submit a security-audit assignment from the interactive Harness Client.
8. Have Debnet claim and execute the assignment inside James's computer/task workspace.
9. Let James send a help request to the specialist on Deb3 through durable Server messaging.
10. Return the specialist's findings to James.
11. Produce a report and optional patch artifact.
12. Display the final result, run history, model used, node used, resource use, and approvals in the TUI.

This slice validates the essential product promise: persistent agents, multiple nodes, isolated computers, central model management, workspace resources, and cross-node teamwork.

---

## 17. Engineering guardrails and explicit non-goals

### Do

- Preserve the current runtime unless a measured limitation requires a change.
- Keep the Server's orchestration protocol typed, versioned, and testable.
- Treat desired state as a request; Workers validate it against local policy before applying it.
- Record model/profile revision on every run.
- Keep task history and messages durable and resumable.
- Use explicit secret grants and auditable approvals.
- Prefer small, composable services and SQLite-backed durability at the initial scale.
- Keep the interactive client responsive and lightweight.
- Make failures and sync drift visible instead of silently retrying forever.

### Do not

- Do not turn Harness into Paperclip or a generic project-management clone.
- Do not make the Server execute arbitrary shell commands on nodes.
- Do not require provider keys to be manually installed on every Worker.
- Do not put raw credentials in desired-state JSON, prompts, event streams, logs, or ordinary config files.
- Do not give containers the Docker socket or unrestricted host access by default.
- Do not treat agent prompts, roles, or team membership as permission grants.
- Do not make every agent message pass through the CEO; use durable messaging with policy-based oversight.
- Do not make projects equivalent to a single repository or a single local directory.
- Do not spawn unlimited agents or runs; enforce budgets, concurrency, and resource reservations.
- Do not let self-development silently modify core runtime, security policy, or privileges.
- Do not make the CLI the primary management interface.
- Do not add Redis/Kafka/microservices without a demonstrated need.

---

## 18. Definition of success

Harness 2.0 is succeeding when the operator can:

- See what machines exist, what hardware they have, what they can do, and how busy they are.
- Assign models and provider configurations centrally per Worker.
- Create named, persistent agents with clear roles and responsibilities.
- Give agents persistent computers and disposable task workspaces.
- Build workspaces from multiple repositories, folders, datasets, and documentation.
- Form teams that cooperate across physical nodes.
- Let agents ask each other for help through durable messaging.
- Run scheduled responsibilities and safely develop reusable skills.
- Grant secrets and host capabilities only to explicitly authorized workloads.
- Interrupt, inspect, recover, and audit work.
- Manage all of this through a lightweight Pi/OpenCode-style interactive client.

**The central idea to protect:** Harness is an operating system for an AI workforce. It manages the relationship between people, agents, computers, nodes, models, projects, and permissions. It should make distributed agents feel like one coordinated workforce without hiding where work actually runs or what authority it has.