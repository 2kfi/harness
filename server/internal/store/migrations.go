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
