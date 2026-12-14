package store

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

type Store struct {
	DB *sql.DB
}

func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, fmt.Errorf("create database directory: %w", err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	for _, pragma := range []string{
		"PRAGMA journal_mode=WAL",
		"PRAGMA foreign_keys=ON",
		"PRAGMA busy_timeout=5000",
		"PRAGMA synchronous=NORMAL",
	} {
		if _, err := db.Exec(pragma); err != nil {
			db.Close()
			return nil, fmt.Errorf("configure SQLite (%s): %w", pragma, err)
		}
	}
	// Secure any pre-existing database and sidecars immediately after WAL is
	// enabled, then repeat after migrations because SQLite may create WAL/SHM
	// files on its first write.
	if err := secureSQLiteFiles(path); err != nil {
		db.Close()
		return nil, err
	}
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	if err := secureSQLiteFiles(path); err != nil {
		db.Close()
		return nil, err
	}
	return &Store{DB: db}, nil
}

func secureSQLiteFiles(databasePath string) error {
	// WAL and SHM live beside the database and inherit the process umask.
	for _, file := range []string{databasePath, databasePath + "-wal", databasePath + "-shm"} {
		if err := os.Chmod(file, 0600); err != nil {
			if file != databasePath && os.IsNotExist(err) {
				continue
			}
			return fmt.Errorf("secure database file %q: %w", file, err)
		}
	}
	return nil
}

func (s *Store) Close() error { return s.DB.Close() }

func migrate(db *sql.DB) error {
	const schema = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('administrator','operator')),
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS enrollment_tokens (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  installed_json TEXT NOT NULL DEFAULT '{}',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  last_seen_at TEXT,
  applied_version INTEGER NOT NULL DEFAULT 0,
  sync_status TEXT NOT NULL DEFAULT 'unknown',
  sync_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS worker_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS worker_group_members (
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES worker_groups(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(worker_id, group_id)
);
CREATE TABLE IF NOT EXISTS worker_projects (
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(worker_id, project_id)
);
CREATE TABLE IF NOT EXISTS worker_labels (
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY(worker_id,label)
);
CREATE TABLE IF NOT EXISTS control_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  version INTEGER NOT NULL
);
INSERT OR IGNORE INTO control_state(id,version) VALUES(1,1);
CREATE TABLE IF NOT EXISTS desired_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  version INTEGER NOT NULL,
  config_json TEXT NOT NULL
);
INSERT OR IGNORE INTO desired_config(id,version,config_json) VALUES(1,1,'{}');
CREATE TABLE IF NOT EXISTS config_revisions (
  version INTEGER PRIMARY KEY,
  config_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS resource_defs (
  kind TEXT NOT NULL CHECK(kind IN ('mcp','skill')),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  definition_json TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(kind,id)
);
CREATE TABLE IF NOT EXISTS resource_versions (
  kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  definition_json TEXT NOT NULL DEFAULT '{}',
  content TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY(kind,resource_id,version),
  FOREIGN KEY(kind,resource_id) REFERENCES resource_defs(kind,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS resource_assignments (
  kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK(target_type IN ('global','group','worker','project')),
  target_id TEXT NOT NULL DEFAULT '',
  pinned_version INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY(kind,resource_id,target_type,target_id),
  FOREIGN KEY(kind,resource_id) REFERENCES resource_defs(kind,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS knowledge_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL CHECK(namespace IN ('RAW','wiki','AI_out')),
  project_id TEXT NOT NULL DEFAULT '',
  rel_path TEXT NOT NULL,
  current_version INTEGER NOT NULL,
  trust TEXT NOT NULL,
  status TEXT NOT NULL,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE(namespace,project_id,rel_path)
);
CREATE TABLE IF NOT EXISTS knowledge_versions (
  file_id INTEGER NOT NULL REFERENCES knowledge_files(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  stored_path TEXT NOT NULL,
  created_by TEXT NOT NULL,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY(file_id,version)
);
CREATE TABLE IF NOT EXISTS knowledge_access (
  worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  namespace TEXT NOT NULL CHECK(namespace IN ('RAW','wiki','AI_out')),
  project_id TEXT NOT NULL DEFAULT '',
  can_read INTEGER NOT NULL DEFAULT 1,
  can_propose INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(worker_id,namespace,project_id)
);
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_lookup ON knowledge_files(namespace,project_id,rel_path);
CREATE INDEX IF NOT EXISTS idx_assignments_target ON resource_assignments(target_type,target_id);
CREATE INDEX IF NOT EXISTS idx_workers_last_seen ON workers(last_seen_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_credential_hash ON workers(credential_hash) WHERE credential_hash <> '';
INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(1,datetime('now'));
INSERT OR IGNORE INTO config_revisions(version,config_json,created_by,created_at) VALUES(1,'{}','system',datetime('now'));
`
	if _, err := db.Exec(schema); err != nil {
		return fmt.Errorf("apply initial database schema: %w", err)
	}
	if err := applyMigrations(db); err != nil {
		return err
	}
	return nil
}
