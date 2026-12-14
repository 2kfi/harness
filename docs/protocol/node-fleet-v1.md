# Node and Worker fleet API v1

This document records the initial Harness 2.0 fleet-intelligence increment. It extends the existing Worker control-plane v1 payload additively; older Workers that send only worker_version, capabilities, mcp_servers, and skills remain accepted.

## Identity

- A **Node** is the physical or virtual machine.
- A **Worker** is the Harness service enrolled on that Node.
- Enrollment creates distinct opaque worker_id and node_id values. The Server owns both identities and the relationship between them.
- A Worker may have only one Node record in this increment. Existing Workers are backfilled by database migration 2.
- A reported telemetry node_id is ignored and replaced with the Server-owned Node ID.

## Worker enrollment and observations

Existing endpoints are retained:

| Method and path | Authentication | Behavior |
|---|---|---|
| POST /v1/workers/enroll | One-time enrollment token | Creates Worker and Node identities; returns both IDs and the Worker credential once. |
| POST /v1/worker/heartbeat | Worker bearer credential | Refreshes liveness and stores optional inventory and telemetry. |
| GET /v1/worker/desired-state | Worker bearer credential | Returns the existing desired-state v1 envelope and revision. |
| POST /v1/worker/applied-state | Worker bearer credential | Reports the applied revision and sync result; accepts optional inventory and telemetry. |
| GET /v1/admin/nodes | Authenticated Server user | Lists Node records and latest observation summaries. |
| GET /v1/admin/nodes/{id} | Authenticated Server user | Returns one Node and its most recent static and dynamic observations. |

The Worker adds an optional inventory.node object. It describes static or slowly changing host facts:
- OS name/distribution/version, kernel and architecture.
- CPU model, architecture, physical/logical core counts and detected feature tokens.
- Total RAM and swap capacity.
- Detectable GPUs, models, VRAM and runtime.
- Accessible filesystem capacity and available space.
- Optional Docker server version, rootless detection and cgroup details.
- Detected runtime versions and machine-readable capabilities.

The Worker adds an optional top-level telemetry object. It reports sampled values, not inventory:
- Sample timestamp and sampling interval.
- CPU utilization and load averages where supported.
- Available RAM, used swap and available storage.
- GPU utilization/free VRAM where supported.
- Active computer/run counts when known, reservations, and Worker health.

Missing commands/sensors/platform interfaces are represented as missing values. GPU, Docker, Python, Go, Linux /proc, and filesystem probes are best-effort. A missing optional probe does not prevent standalone Worker startup. The initial collector recognizes NVIDIA telemetry through nvidia-smi; it does not claim generic vendor coverage.

## Persistence and retention

Migration 2 adds:
- nodes, one Node record per enrolled Worker.
- node_inventory_snapshots, with content fingerprints to avoid storing an identical inventory every heartbeat. The last five distinct snapshots per Worker are retained.
- node_telemetry, a time-series table. Samples are retained for up to seven days and capped at 10,000 rows per Worker.

Inventory and telemetry are stored separately and exposed separately. Each Node response includes inventory_collected_at, telemetry_sampled_at, telemetry_received_at, and telemetry_stale. Liveness uses Server receipt time, not the Worker clock. An offline Worker is marked offline when its last heartbeat exceeds the configured Worker offline threshold.

The API currently returns a bounded list (default 100, maximum 500); cursor pagination is not implemented in this increment.

## Worker behavior and security

Fleet reporting is opt-in through configuration:
- HARNESS_CONTROL_PLANE_ENABLED=true
- HARNESS_SERVER_URL=https://... (plain HTTP is accepted only for loopback)
- HARNESS_SERVER_DISPLAY_NAME=Debnet
- HARNESS_CONTROL_PLANE_INTERVAL_MS=30000
- HARNESS_SERVER_ENROLLMENT_TOKEN must be injected through the process/service environment for first enrollment, not stored in the workspace .env.

The Worker stores its Server credential under the user's private configuration directory, outside the agent workspace, with restrictive permissions. The one-time enrollment token is removed from the Worker process environment before the API listeners accept runs. A failed Server connection does not stop local Worker operation; the last locally stored applied revision is retained for retry.

This increment reports Node capabilities and observations. It intentionally does not apply non-empty model, MCP, skill, knowledge, or general configuration assignments. Such desired state is reported as UNSUPPORTED_DESIRED_STATE; the Worker must not claim a revision was applied when it cannot enforce the requested resources. PRs 3–5 own those execution contracts.

## Validation

The Server validates inventory and telemetry bounds before updating liveness or observations. Static inventory has bounded list/string sizes and storage arithmetic checks. Telemetry utilization values must be finite and within 0–100; GPU indexes and sample intervals are bounded. Unknown optional measurements are omitted rather than synthesized.
