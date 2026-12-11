# Harness Architecture Thoughts

> Status: exploratory design note — not an implementation specification.
>
> Date: 2026-12-11
>
> Current direction: three cooperating parts — **Worker**, **Client**, and **Server**.

## The idea in one sentence

Harness should be a local-first agent runtime that can run by itself, expose a strong and stable API to clients, and optionally join a central server that manages multiple workers and shared resources.

The three parts should have strict responsibilities:

- **Worker:** executes the agent. It owns the runtime, context assembly, tools, MCP connections, skill copies, and its execution environment.
- **Client:** lets a person interact with a worker. The TUI is a first-class Harness experience, not an afterthought.
- **Server:** coordinates and manages workers, distributes configuration and shared resources, and provides a web-based administration surface. It should stay deliberately small, especially in the first versions.

The worker must remain useful without the server. A server outage should not make a locally running worker unusable.

---

# 1. Worker

The worker is the core of Harness. Most of the product's complexity and value belongs here.

It should be possible to run a worker as a background service, connect to it from a TUI or another client, and also run it in a headless/container environment without any terminal UI dependencies.

## 1.1 A serious, stable API

The API is one of the most important design decisions. It should be treated as a public product contract, not as a thin wrapper around internal functions.

The API needs to support future features without forcing clients, the server, or integrations to understand the worker's internal implementation.

### Design requirements

- Explicit API versioning from the beginning (for example, `/v1` for HTTP).
- A documented schema and generated/validated request and response types.
- Consistent error objects with stable error codes, useful messages, and retryability information.
- Long-running operations represented as runs with IDs, state, timestamps, and event streams.
- Durable event IDs and resumable event consumption after disconnects.
- Cancellation, timeouts, retries, and idempotency defined as API behavior.
- Capability discovery so clients can ask what a worker supports.
- Authentication and authorization even if the first deployment is local-only.
- Backward-compatibility rules and explicit deprecation policy.
- A clear separation between public API types and internal runtime types.

The API should expose concepts, not implementation details. A client should ask the worker to start a run, inspect its state, receive events, cancel it, manage resources, and query capabilities. It should not reach into internal agent classes or manipulate the context builder directly.

### Suggested API areas

| Area | Responsibility |
| --- | --- |
| Health and capabilities | Health, readiness, version, supported features |
| Runs | Create, inspect, stream events, cancel, retry |
| Sessions | Create, list, inspect, archive, configure |
| Context | Inspect context budget and sources; manage approved memory |
| Tools | List tools, inspect permissions, enable/disable within policy |
| MCP | Register, configure, authenticate, test, enable and disable servers |
| Skills | Install, update, pin, remove, inspect and synchronize skills |
| Configuration | Read effective configuration and update permitted settings |
| Files/workspace | Workspaces and controlled file access |
| Policy | Effective permissions, approval requirements and restrictions |

An OpenAPI document for the HTTP API would be useful. The same underlying API concepts should be available through a local Unix-domain socket. The socket is a transport choice, not a second API with different behavior.

## 1.2 MCP: local and global servers

MCP should be a first-class worker subsystem.

A worker needs to connect directly to MCP servers. The central server may distribute their definitions and credentials, but it should not have to proxy every tool call.

Support both:

- **Local MCP servers:** configured for one worker or one local environment.
- **Global MCP servers:** centrally managed and assigned to selected workers, groups, or projects.

Both should support servers that need no authentication and servers that use tokens or OAuth.

### Remote management

The management API should support:

- Adding, editing, testing, enabling, disabling, and removing an MCP server.
- Defining transport and connection settings.
- OAuth authorization flows, token refresh, revocation, and reconnect behavior.
- Secret/token storage that is protected at rest.
- Assigning a server globally, to a worker group, or to one worker.
- Showing connection state and useful diagnostics.
- Pinning configuration versions and rolling back a bad update.

A global MCP definition does not mean every worker receives every credential. Assignment and authorization must be explicit. A worker should receive only the credentials and scopes it needs.

For OAuth, the design must decide where the authorization callback terminates and how credentials are delivered securely to the worker. Tokens must not be written into ordinary skill files, logs, prompts, or unencrypted configuration. Secrets should be redacted from diagnostics.

The worker owns the actual connection to the MCP server and enforces local policy before invoking tools.

## 1.3 Skills: centrally managed, locally present

Skills should be manageable remotely, but every worker should have a local copy of the skill folder it is expected to use.

This is important for reliability, latency, and offline operation. A worker should not need to fetch a skill from the server every time it starts a run.

Support:

- Global skills assigned by the server.
- Worker-local skills installed directly on that worker.
- Project/workspace skills, where the project model requires them.
- Version pinning, update checks, rollback, and removal.
- A local cache containing the actual skill files.
- A clear view of which source supplied a skill and which version is active.

The worker should report its installed skill inventory and versions. The server can then reconcile desired state with actual state.

### Conflict and trust rules

A local skill must not silently override a centrally required security policy. Skill precedence needs to be explicit, visible, and deterministic.

A possible model:

1. Server policy defines what is allowed or prohibited.
2. Server-assigned skills provide centrally managed capabilities.
3. Project skills provide project-specific instructions.
4. Worker-local skills provide local extensions.
5. The worker resolves instruction composition according to a documented precedence model.

Skills are executable instructions, not harmless documentation. Installation should therefore include source identity, version, integrity hash, and review/trust status. A skill should never gain extra tool permissions merely because its text requests them.

## 1.4 Context management and system prompts

Context management should be a core subsystem, not a prompt string assembled ad hoc.

The worker should own context construction because it knows the model's context limit, current run, available tools, retrieved knowledge, skill content, and local execution state.

The system prompt should support three sources:

- **Default:** Harness-provided baseline prompt.
- **Server override:** centrally managed prompt or policy additions.
- **Client override:** explicit instructions supplied by the active client or session.

However, these should not be treated as three equally trusted strings that can overwrite one another.

### Suggested composition model

- **Hard safety and execution policy:** enforced by the worker; cannot be overridden by a normal prompt.
- **Server policy:** centrally managed restrictions and required behavior.
- **Worker defaults:** base Harness agent behavior.
- **Project/session instructions:** scoped instructions for the current work.
- **Client additions:** user-requested preferences or task-specific instructions.

A client should be able to customize the agent's behavior, but not bypass worker security policy. The API should expose the effective prompt composition (with secrets redacted) so debugging is possible.

Context management should include:

- Token budgeting by section and source.
- Priority-based inclusion and truncation.
- Conversation summarization and compaction.
- Retrieval from RAW/wiki/AI_out with trust-aware filtering.
- Tool-result compaction and deduplication.
- Context inspection explaining what was included and why.
- Model-specific context limits and formatting.
- Persistent memory with explicit scopes and provenance.

The existing knowledge distinction should remain:

- **RAW:** original source material; preserve it rather than silently rewriting it.
- **wiki:** curated and trusted knowledge.
- **AI_out:** generated or proposed material that is not trusted until reviewed.

AI_out must not automatically become trusted retrieval context. Proposals should retain provenance, worker identity, project scope, source references, and review status. Promotion into wiki should be explicit.

## 1.5 Tools and an isolated execution environment

The worker should own a well-defined execution environment. A Docker image is a strong default for headless and centrally managed workers.

The desired model is a worker that has its own filesystem/workspace, Linux user, installed packages, process space, environment variables, and tool permissions.

A worker may need to install packages or dependencies while working. It should be possible to give it sudo privileges **inside its own container**, without granting it host-level privileges.

Important distinction:

> Sudo inside a container is not host sudo. The worker must never receive the host's Docker socket, unrestricted host mounts, or host credentials as a shortcut.

### Container design questions

- Is the container ephemeral per run, persistent per worker, or a persistent base with disposable run workspaces?
- Which directories survive restarts and image upgrades?
- How are package installations persisted?
- Can a worker create a reproducible environment snapshot?
- How are CPU, RAM, disk, process count, and execution time limited?
- How are network access and outbound destinations controlled?
- How are dangerous tools gated behind approval?
- How does the worker recover after a container crash?

A useful starting model is a persistent worker identity and configuration, with isolated workspaces for individual tasks. The container can be rebuilt from a known image while explicitly mounted worker state survives. Package changes should either be ephemeral or captured in a deliberate environment specification; they should not accidentally mutate the base image.

The worker process and its tool execution environment should be separate security boundaries. The agent should not be able to silently grant itself more permissions by editing its own configuration.

### Tools and shell

The worker should provide a consistent tool interface for:

- Shell/Bash execution.
- Controlled file operations.
- MCP tools.
- Skills that expose supported actions.
- Future integrations and custom tools.

Tool execution should have structured inputs and outputs, timeouts, cancellation, output limits, and auditable events. The shell environment should be predictable and documented.

A worker's permissions should be explicit: filesystem scope, network access, package installation, privileged operations, and approval requirements. Docker is isolation, not a complete security guarantee; host configuration and container privileges still matter.

## 1.6 Local-first and remote operation

The same worker should support both modes:

- **Standalone:** worker, client, local skills, local MCP configuration, and local knowledge.
- **Managed:** worker registers with a server and receives assigned policy, skills, MCP definitions, and shared-resource access.

The server should add management and coordination, not be required for the worker's basic runtime. When disconnected, a managed worker should continue only within its last valid policy and cached resources; sensitive actions may require a live authorization decision.

---

# 2. Client

The client is a first-class part of Harness. The initial client is a TUI, but the worker API should make other clients possible later.

The desired user experience is similar in spirit to tools such as OpenCode or Pi: a minimal, fast interface that feels native to terminal workflows.

## 2.1 Background service plus TUI

The worker runs as a background service. The TUI connects to it, preferably through a Unix-domain socket on local systems.

This separation gives us:

- A worker that can continue running if the TUI closes.
- Multiple clients that can connect to the same worker.
- A stable API for future web, desktop, editor, or automation clients.
- A headless worker with no TUI dependencies.
- A clean path to connect to remote workers later.

The TUI should not reimplement agent logic. It should be a client of the worker API.

## 2.2 The TUI should be minimal, but not an afterthought

Minimal does not mean unfinished or disposable. It should be one of the main ways people understand and use Harness.

Priorities:

- Fast startup and low resource use.
- Clear streaming output.
- Good keyboard navigation.
- Simple session and run management.
- Useful tool-call visibility without drowning the user in logs.
- Easy access to context usage and model information.
- Clear approval prompts for sensitive actions.
- Good handling of disconnects, worker restarts, and long-running tasks.
- A coherent visual identity and interaction model.

The interface should keep the common path simple while allowing deeper inspection when needed. Advanced management can live behind commands or focused panels rather than cluttering the main conversation.

## 2.3 Client configuration and overrides

The client can request session-level settings and provide task-specific instructions. The worker remains authoritative about what is allowed.

A client should be able to connect to:

- A local worker through a Unix socket.
- A local worker through loopback HTTP when appropriate.
- A remote worker through an authenticated transport.

The local socket should have OS-level permissions and should not be exposed to other users by default.

---

# 3. Server

The server is a control plane for managing workers. It should be intentionally simple at first.

The initial goal is not to build a huge agent platform. The goal is to manage workers and make them usable by systems such as Paperclip.

## 3.1 Responsibilities

The server should handle:

- User authentication and sessions.
- Worker registration, identity, status, and health.
- Worker groups, labels, and assignments.
- Central configuration and policy distribution.
- Global skills and MCP definitions.
- Shared knowledge access and synchronization.
- Worker inventory and capability reporting.
- Audit events and basic operational visibility.
- A stable API for external orchestrators, including Paperclip.

The server should not execute worker shell commands itself. It should send authorized work or configuration to a worker, and the worker should execute it within its own policy boundary.

## 3.2 Keep the server thin

The server should not duplicate the worker runtime, prompt assembly, tool execution, or MCP execution.

It should own coordination and shared state. Workers own execution.

For the first version, a simple deployment is preferable: one server process, a local database, and filesystem-backed shared knowledge. Avoid introducing a distributed database, message broker, or complex microservice architecture before there is a demonstrated need.

Workers should initiate outbound connections to the server where possible. This avoids requiring every worker to expose an inbound management port. A versioned HTTP API with event streaming or long polling is a reasonable starting point.

The protocol should account for:
- Worker registration and revocation.
- Heartbeats and health state.
- Task leases with expiration.
- Durable event IDs and reconnect/resume.
- Idempotency for task submission and completion.
- Cancellation and timeout behavior.
- At-least-once delivery with idempotent handling.

## 3.3 Web UI and authentication

A small web UI is useful for administration and visibility.

Initial pages could include:

- Login.
- Dashboard with worker health and status.
- Worker detail page with capabilities, version, and assigned resources.
- Worker groups and assignments.
- Global MCP server management.
- Global skill management.
- Shared knowledge overview.
- Users and access control.
- Audit log and recent events.

Usernames and passwords are enough for an initial authentication method, but the implementation should use sound security practices from the beginning.

### Authentication requirements

- Never store plaintext passwords.
- Hash passwords with **Argon2id** using a maintained library and appropriate parameters.
- Use secure, HTTP-only, SameSite cookies for browser sessions.
- Use CSRF protection for state-changing browser requests.
- Rate-limit login attempts and add progressive delays.
- Provide session expiration, logout, and session revocation.
- Store secrets and signing keys outside the source repository.
- Require HTTPS outside localhost/development.
- Avoid leaking whether a username exists during login.
- Keep audit records for authentication and administrative actions.

Start with a small role model, such as administrator and operator/read-only, and refine it only when actual use cases demand more. Worker credentials should be separate from human user credentials and scoped to one worker identity. A worker must be revocable without changing every other worker's credentials.

## 3.4 Shared knowledge

The server can become the canonical home for shared RAW, wiki, and AI_out resources.

Workers should have explicit access to the namespaces and projects they need. Sharing should not mean that every worker automatically sees every project's knowledge.

A possible initial model:

- Global knowledge.
- Project knowledge.
- Worker-local knowledge.
- Per-run/task context.

RAW should preserve source material. Wiki should contain curated knowledge. AI_out should hold generated proposals with provenance and review state.

The server can provide search and retrieval APIs, but workers should be able to cache permitted material for resilience. Synchronization should be versioned so workers can tell whether their local copy is stale.

## 3.5 Paperclip integration

Paperclip is an important target integration, so the server API should be designed with external orchestration in mind.

The server should expose a clean, documented way to submit work to a selected worker or worker group, follow run events, inspect completion, and cancel a run.

Do not make Paperclip-specific assumptions part of the worker's internal agent runtime. Build a stable integration boundary so Paperclip is one client of the Harness server API, alongside the TUI and future clients.

A small adapter should translate between Paperclip's task/run lifecycle and Harness's run API. It should not need to know how the worker builds prompts or invokes tools.

---

# 4. Architecture boundaries

The most important rule is to keep ownership clear:

| Concern | Owner |
| --- | --- |
| Agent runtime and model interaction | Worker |
| Context assembly and compaction | Worker |
| Actual MCP connections and tool calls | Worker |
| Local skill copies and execution | Worker |
| Tool sandbox and local permissions | Worker |
| Interactive terminal experience | Client |
| Local client-to-worker transport | Worker API |
| Worker identity and assignment | Server |
| Global resource distribution | Server |
| Shared knowledge and namespaces | Server |
| Human account management and web UI | Server |
| External orchestration integration | Server API / adapter |

The server may define desired state, but the worker reports actual state and executes within its own enforced limits. The client may request behavior, but the worker enforces policy.

This gives us a useful separation:

**Worker owns execution. Client owns interaction. Server owns coordination.**

---

# 5. API and protocol strategy

The public API should be transport-independent in its concepts, even if HTTP is the first remote transport.

A reasonable initial shape:

- Local: Unix-domain socket.
- Remote: HTTPS.
- Streaming: Server-Sent Events (SSE) initially.
- Payloads: JSON with explicit schema/version.
- Authentication: local OS socket permissions; scoped credentials or mutual TLS for remote worker/server communication.
- Documentation: OpenAPI for HTTP endpoints plus protocol documentation for event semantics.

Do not build multiple transports before the API contract is stable. Start with one implementation and keep the transport layer separate from runtime services.

The worker API and server API are different contracts:

- The **worker API** manages one runtime and its resources.
- The **server API** manages worker identities, assignments, shared resources, and orchestration.

A server should not expose a worker's local control socket directly to the internet.

---

# 6. Suggested delivery phases

These are proposed milestones, not commitments to a specific release schedule.

## Phase 0 — Design and boundaries

- Inventory the current Harness runtime.
- Define worker responsibilities and public API concepts.
- Define run/session/event lifecycle.
- Decide configuration and policy precedence.
- Define local and managed modes.
- Document the security model and threat boundaries.

## Phase 1 — Worker service and local client

- Extract the current runtime behind stable interfaces.
- Add a background worker service.
- Add a versioned local API.
- Add Unix-domain socket support.
- Make the TUI a real API client.
- Preserve standalone operation.

## Phase 2 — Worker resources

- Implement MCP management and direct worker connections.
- Add OAuth/token lifecycle and secret handling.
- Implement local skill storage and versioning.
- Add context inspection and robust context budgeting.
- Formalize tool permissions and isolated execution.

## Phase 3 — Server control plane

- Add worker registration and identity.
- Add heartbeats, status, and capability inventory.
- Add worker groups and configuration assignment.
- Add global skills and MCP distribution.
- Add shared knowledge namespaces and synchronization.
- Add basic web UI and secure user authentication.

## Phase 4 — Orchestration integration

- Add durable task submission and run tracking.
- Add event streaming, reconnect, cancellation, and idempotency.
- Add Paperclip adapter/integration.
- Test worker disconnection, server restart, duplicate delivery, and recovery.

## Phase 5 — Packaging and deployment

- Publish a small headless worker image.
- Keep the TUI and server separately installable.
- Provide baseline CPU builds where practical.
- Make worker resource limits and persistent storage explicit.
- Document single-machine, homelab, and remote-server deployments.

---

# 7. Open decisions

These questions should be answered before committing to implementation details:

1. **Worker lifetime:** one persistent container per worker, one container per task, or a persistent worker container with disposable task workspaces?
2. **Worker implementation language:** keep the current TypeScript runtime initially, or move the headless worker to Go? Avoid a rewrite until the API and runtime boundaries are understood.
3. **Model access:** does the worker connect directly to model providers, use a server-side model router, or support both?
4. **Knowledge caching:** which shared files/indexes are cached locally, and how are changes synchronized?
5. **Offline policy:** what can a managed worker do while disconnected, and which actions require live server authorization?
6. **OAuth flow:** does the user authorize from the server UI and securely provision a token to the worker, or does the worker complete the OAuth flow itself?
7. **Skill trust:** which skill sources are trusted, and which require explicit approval before installation?
8. **Multi-user access:** can multiple users connect to one worker, and how are their sessions and permissions isolated?
9. **Paperclip boundary:** does Paperclip talk only to the Harness server, or can it also target a standalone worker?
10. **Local embedding:** should we eventually offer a library/SDK for applications that want to embed Harness capabilities, in addition to the daemon API?

These are real architectural decisions, not details to hide inside an implementation.

---

# 8. Risks and things to avoid

- **Do not make the server mandatory.** That would undermine local-first use and make the worker fragile.
- **Do not let prompt text grant permissions.** Instructions and authorization are separate systems.
- **Do not let global configuration leak secrets.** Definitions, assignments, and credentials need separate handling.
- **Do not treat Docker as magic security.** Avoid privileged containers, host Docker socket mounts, and broad host filesystem mounts.
- **Do not auto-trust AI_out.** Shared generated content can poison the knowledge base if promoted without review.
- **Do not overbuild the server.** Start with a small control plane and a database that matches the initial scale.
- **Do not rewrite the runtime prematurely.** First stabilize the API and extract clear interfaces; language and packaging decisions can follow evidence.
- **Do not make the TUI an afterthought.** It is a core product surface and should shape the API alongside headless use.

---

# 9. Overall assessment

This is a strong direction. The three-part split is understandable, extensible, and a good fit for both standalone use and a managed multi-worker environment.

The strongest part is the worker-first approach: one runtime that can be used by a local TUI, a remote server, Paperclip, or another client without duplicating agent logic.

The biggest risks are security boundaries, configuration precedence, and scope creep. In particular, OAuth secrets, tool permissions, container privileges, and shared knowledge need deliberate designs before implementation.

**Recommendation:** keep the three-part architecture, make the worker API the first major design artifact, and build the local worker-service/TUI relationship before building the server UI. Then add the server as an optional control plane. This proves the core architecture without making every early development step depend on distributed infrastructure.

This document captures the current direction and open questions. It is intentionally a living thought document, not a final specification.
