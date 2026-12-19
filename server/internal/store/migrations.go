package store

import (
	"database/sql"
	"fmt"
	"strings"
)

// migration is an append-only database change. Never edit a migration after it
// has been applied to a user's database.
type migration struct {
	version int
	name    string
	sql     string
}

var migrations = []migration{
	{
		version: 2,
		name:    "node_intelligence",
		sql: `
CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL UNIQUE REFERENCES workers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_nodes_worker ON nodes(worker_id);
INSERT INTO nodes(id,worker_id,name,created_at,updated_at)
SELECT 'node_' || id,id,name,created_at,COALESCE(last_seen_at,created_at) FROM workers;

CREATE TABLE node_inventory_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  collected_at TEXT NOT NULL,
  inventory_json TEXT NOT NULL,
  inventory_hash TEXT NOT NULL,
  UNIQUE(worker_id,inventory_hash)
);
CREATE INDEX idx_node_inventory_latest ON node_inventory_snapshots(worker_id,id DESC);

CREATE TABLE node_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  sampled_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  telemetry_json TEXT NOT NULL
);
CREATE INDEX idx_node_telemetry_latest ON node_telemetry(worker_id,id DESC);
CREATE INDEX idx_node_telemetry_sampled ON node_telemetry(worker_id,sampled_at DESC);
`,
	},
	{
		version: 3,
		name:    "central_model_registry",
		sql: `
CREATE TABLE provider_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  provider_family TEXT NOT NULL,
  dialect TEXT NOT NULL CHECK(dialect IN ('openai_chat_completions','openai_responses','anthropic_messages','openai_compatible')),
  base_url TEXT NOT NULL,
  api_version TEXT NOT NULL DEFAULT '',
  secret_ref_id TEXT NOT NULL DEFAULT '',
  health_status TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE model_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  provider_connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE RESTRICT,
  provider_model_id TEXT NOT NULL,
  dialect TEXT NOT NULL CHECK(dialect IN ('openai_chat_completions','openai_responses','anthropic_messages','openai_compatible')),
  context_window_tokens INTEGER NOT NULL CHECK(context_window_tokens > 0),
  output_limit_tokens INTEGER NOT NULL CHECK(output_limit_tokens > 0),
  tool_calling TEXT NOT NULL CHECK(tool_calling IN ('native','none')),
  structured_output INTEGER NOT NULL DEFAULT 0,
  streaming INTEGER NOT NULL DEFAULT 0,
  timeout_seconds INTEGER NOT NULL DEFAULT 180,
  retry_limit INTEGER NOT NULL DEFAULT 2,
  generation_defaults_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_model_profiles_connection ON model_profiles(provider_connection_id);
CREATE TABLE worker_model_assignments (
  worker_id TEXT PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  model_profile_id TEXT NOT NULL REFERENCES model_profiles(id) ON DELETE RESTRICT,
  assigned_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE workers ADD COLUMN applied_model_profile_id TEXT NOT NULL DEFAULT '';
ALTER TABLE workers ADD COLUMN applied_model_profile_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE workers ADD COLUMN applied_provider_dialect TEXT NOT NULL DEFAULT '';
ALTER TABLE workers ADD COLUMN applied_provider_model_id TEXT NOT NULL DEFAULT '';
`,
	},
	{
		version: 4,
		name:    "scoped_secret_vault",
		sql: `
CREATE TABLE secrets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  current_version INTEGER NOT NULL,
  revoked_at TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE secret_versions (
  secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(secret_id,version)
);
CREATE TABLE secret_grants (
  id TEXT PRIMARY KEY,
  secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('global','worker','node','group','project','team','agent','computer','assignment')),
  scope_id TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL,
  expires_at TEXT NOT NULL DEFAULT '',
  revoked_at TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_secret_grants_lookup ON secret_grants(secret_id,scope_kind,scope_id,purpose,revoked_at);
CREATE INDEX idx_secret_versions_latest ON secret_versions(secret_id,version DESC);
`,
	},

	{
		version: 5,
		name: "agent_workforce_orchestration",
		sql: `
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK(kind IN ('permanent','temporary')),
  home_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  home_worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE RESTRICT,
  computer_id TEXT NOT NULL DEFAULT '',
  parent_assignment_id TEXT NOT NULL DEFAULT '',
  policy_tier TEXT NOT NULL CHECK(policy_tier IN ('routine','restricted','protected')),
  state TEXT NOT NULL CHECK(state IN ('active','paused','archived')) DEFAULT 'active',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_agents_worker_state ON agents(home_worker_id,state);
CREATE INDEX idx_agents_name ON agents(name COLLATE NOCASE);

CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  purpose TEXT NOT NULL DEFAULT '',
  coordinator_agent_id TEXT NOT NULL DEFAULT '',
  communication_policy_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  member_role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  PRIMARY KEY(team_id,agent_id)
);
CREATE INDEX idx_team_members_agent ON team_members(agent_id,team_id);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workspace_resources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('git_repository','local_folder','documentation','dataset','artifact','environment_profile')),
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  revision TEXT NOT NULL DEFAULT '',
  access_mode TEXT NOT NULL CHECK(access_mode IN ('read_only','read_write')),
  materialization TEXT NOT NULL CHECK(materialization IN ('git_clone','sync','download','local_cache','artifact')),
  provenance_json TEXT NOT NULL DEFAULT '{}',
  available_node_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_workspace_resources_workspace ON workspace_resources(workspace_id,kind);
CREATE TABLE agent_workspaces (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  access_mode TEXT NOT NULL CHECK(access_mode IN ('read_only','read_write')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(agent_id,workspace_id)
);
CREATE TABLE team_workspaces (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(team_id,workspace_id)
);

CREATE TABLE managed_computers (
  id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL DEFAULT '',
  assignment_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('persistent','ephemeral')),
  runtime TEXT NOT NULL DEFAULT 'docker',
  image TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('created','running','stopped','failed','removed')),
  limits_json TEXT NOT NULL DEFAULT '{}',
  network_policy_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_managed_computers_worker ON managed_computers(worker_id,state);
CREATE INDEX idx_managed_computers_agent ON managed_computers(agent_id);

CREATE TABLE work_assignments (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  team_id TEXT NOT NULL DEFAULT '',
  assigned_worker_id TEXT NOT NULL DEFAULT '',
  computer_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK(state IN ('created','queued','offered','claimed','running','awaiting_approval','blocked','succeeded','failed','cancelled','expired')),
  policy_tier TEXT NOT NULL CHECK(policy_tier IN ('routine','restricted','protected')),
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  required_capabilities_json TEXT NOT NULL DEFAULT '[]',
  resource_requirements_json TEXT NOT NULL DEFAULT '{}',
  secret_refs_json TEXT NOT NULL DEFAULT '[]',
  placement_reason TEXT NOT NULL DEFAULT '',
  lease_token_hash TEXT NOT NULL DEFAULT '',
  lease_expires_at TEXT NOT NULL DEFAULT '',
  deadline_at TEXT NOT NULL DEFAULT '',
  last_error_json TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(created_by,idempotency_key),
  CHECK((agent_id <> '') <> (team_id <> ''))
);
CREATE INDEX idx_work_assignments_queue ON work_assignments(state,created_at);
CREATE INDEX idx_work_assignments_worker ON work_assignments(assigned_worker_id,state);
CREATE INDEX idx_work_assignments_lease ON work_assignments(state,lease_expires_at);

CREATE TABLE work_runs (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES work_assignments(id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE RESTRICT,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  computer_id TEXT NOT NULL DEFAULT '',
  local_run_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK(state IN ('claimed','running','completed','failed','cancelled','interrupted')),
  attempt INTEGER NOT NULL,
  model_profile_id TEXT NOT NULL DEFAULT '',
  model_profile_revision TEXT NOT NULL DEFAULT '',
  provider_dialect TEXT NOT NULL DEFAULT '',
  provider_model_id TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '',
  error_json TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  finished_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_work_runs_assignment ON work_runs(assignment_id,attempt);
CREATE INDEX idx_work_runs_worker_state ON work_runs(worker_id,state);

CREATE TABLE assignment_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id TEXT NOT NULL REFERENCES work_assignments(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL DEFAULT '',
  event_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('user','worker','agent','system')),
  actor_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(assignment_id,event_key)
);
CREATE INDEX idx_assignment_events_history ON assignment_events(assignment_id,sequence);

CREATE TABLE agent_messages (
  id TEXT PRIMARY KEY,
  from_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  to_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('message','task_request','delegation','help_request','blocker','review_request','artifact_ready','approval_request','task_completed','status_update')),
  body TEXT NOT NULL,
  assignment_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT NOT NULL DEFAULT '',
  read_at TEXT NOT NULL DEFAULT '',
  UNIQUE(from_agent_id,idempotency_key)
);
CREATE INDEX idx_agent_messages_inbox ON agent_messages(to_agent_id,created_at,id);
CREATE INDEX idx_agent_messages_assignment ON agent_messages(assignment_id,created_at);

CREATE TABLE approval_requests (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES work_assignments(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL DEFAULT '',
  requested_by_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE RESTRICT,
  operation TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  risk_reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','denied','expired','cancelled')),
  requested_at TEXT NOT NULL,
  decided_by TEXT NOT NULL DEFAULT '',
  decided_at TEXT NOT NULL DEFAULT '',
  decision_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_approval_requests_status ON approval_requests(status,requested_at);

CREATE TABLE work_artifacts (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES work_assignments(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL DEFAULT '',
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  relative_path TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_work_artifacts_assignment ON work_artifacts(assignment_id,created_at);

CREATE TABLE resource_reservations (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES work_assignments(id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  cpu_millicores INTEGER NOT NULL DEFAULT 0,
  memory_bytes INTEGER NOT NULL DEFAULT 0,
  disk_bytes INTEGER NOT NULL DEFAULT 0,
  vram_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('active','released')) DEFAULT 'active',
  created_at TEXT NOT NULL,
  released_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_resource_reservations_worker ON resource_reservations(worker_id,status);
`,
	},
	{
		version: 6,
		name: "durable_workspace_artifacts",
		sql: `
ALTER TABLE work_artifacts ADD COLUMN workspace_id TEXT NOT NULL DEFAULT '';
ALTER TABLE work_artifacts ADD COLUMN owner_agent_id TEXT NOT NULL DEFAULT '';
ALTER TABLE work_artifacts ADD COLUMN team_id TEXT NOT NULL DEFAULT '';
ALTER TABLE work_artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE work_artifacts ADD COLUMN state TEXT NOT NULL DEFAULT 'metadata_only';
ALTER TABLE work_artifacts ADD COLUMN retention_until TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_work_artifacts_workspace ON work_artifacts(workspace_id,created_at);
CREATE INDEX idx_work_artifacts_version ON work_artifacts(assignment_id,relative_path,version);
CREATE TABLE work_artifact_blobs (
  artifact_id TEXT PRIMARY KEY REFERENCES work_artifacts(id) ON DELETE CASCADE,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL
);
`,
	},
	{
		version: 7,
		name: "assignment_model_constraints_and_soft_preferences",
		sql: `
ALTER TABLE work_assignments ADD COLUMN required_model_profile_id TEXT NOT NULL DEFAULT '';
ALTER TABLE work_assignments ADD COLUMN required_model_profile_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE work_assignments ADD COLUMN soft_preferences_json TEXT NOT NULL DEFAULT '{}';
`,
	},
	{
		version: 8,
		name: "assignment_pid_reservations",
		sql: `
ALTER TABLE resource_reservations ADD COLUMN pids INTEGER NOT NULL DEFAULT 0;
`,
	},
}

func applyMigrations(db *sql.DB) error {
	var current int
	if err := db.QueryRow("SELECT COALESCE(MAX(version),0) FROM schema_migrations").Scan(&current); err != nil {
		return fmt.Errorf("read schema migration version: %w", err)
	}
	for _, item := range migrations {
		if item.version <= current {
			continue
		}
		if item.version != current+1 {
			return fmt.Errorf("database migration sequence gap: current=%d next=%d (%s)", current, item.version, item.name)
		}
		tx, err := db.Begin()
		if err != nil {
			return fmt.Errorf("begin migration %d (%s): %w", item.version, item.name, err)
		}
		for _, statement := range strings.Split(item.sql, ";") {
			statement = strings.TrimSpace(statement)
			if statement == "" {
				continue
			}
			if _, err = tx.Exec(statement); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("apply migration %d (%s): %w", item.version, item.name, err)
			}
		}
		if _, err = tx.Exec("INSERT INTO schema_migrations(version,applied_at) VALUES(?,datetime('now'))", item.version); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("record migration %d (%s): %w", item.version, item.name, err)
		}
		if err = tx.Commit(); err != nil {
			return fmt.Errorf("commit migration %d (%s): %w", item.version, item.name, err)
		}
		current = item.version
	}
	return nil
}
