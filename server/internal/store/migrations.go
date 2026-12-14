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
