package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestOpenRestrictsDatabaseAndWALSidecarPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not enforced on Windows")
	}
	directory := filepath.Join(t.TempDir(), "private-data")
	if err := os.MkdirAll(directory, 0755); err != nil {
		t.Fatalf("create data directory: %v", err)
	}
	databasePath := filepath.Join(directory, "server.sqlite")
	database, err := Open(databasePath)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	defer database.Close()

	if _, err := database.DB.Exec(
		"INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u1','test','hash','administrator','2026-01-01T00:00:00Z')",
	); err != nil {
		t.Fatalf("write database row: %v", err)
	}

	for _, file := range []string{databasePath, databasePath + "-wal", databasePath + "-shm"} {
		info, err := os.Stat(file)
		if err != nil {
			t.Fatalf("stat %s: %v", filepath.Base(file), err)
		}
		if got := info.Mode().Perm(); got&0077 != 0 {
			t.Errorf("%s permissions = %04o, want no group/other access", filepath.Base(file), got)
		}
	}
}


func TestOrderedNodeMigrationUpgradesLegacyDatabaseOnce(t *testing.T) {
	databasePath := filepath.Join(t.TempDir(), "legacy.sqlite")
	db, err := sql.Open("sqlite", databasePath)
	if err != nil { t.Fatal(err) }
	defer db.Close()
	legacy := `
CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);
CREATE TABLE workers(id TEXT PRIMARY KEY,name TEXT NOT NULL,last_seen_at TEXT,created_at TEXT NOT NULL);
INSERT INTO workers(id,name,created_at) VALUES('wrk_existing','Debnet','2026-12-01T00:00:00Z');
INSERT INTO schema_migrations(version,applied_at) VALUES(1,'2026-12-01T00:00:00Z');
`
	if _, err := db.Exec(legacy); err != nil { t.Fatalf("create legacy schema: %v", err) }
	if err := applyMigrations(db); err != nil { t.Fatalf("apply versioned migrations: %v", err) }
	if err := applyMigrations(db); err != nil { t.Fatalf("reapply versioned migrations: %v", err) }

	var version int
	if err := db.QueryRow("SELECT MAX(version) FROM schema_migrations").Scan(&version); err != nil || version != 7 {
		t.Fatalf("schema version = %d, err=%v; want version 7", version, err)
	}
	var nodeID, nodeName string
	if err := db.QueryRow("SELECT id,name FROM nodes WHERE worker_id='wrk_existing'").Scan(&nodeID,&nodeName); err != nil {
		t.Fatalf("legacy Worker was not backfilled into a Node: %v", err)
	}
	if nodeID != "node_wrk_existing" || nodeName != "Debnet" {
		t.Fatalf("unexpected backfilled node: id=%q name=%q", nodeID,nodeName)
	}
}

func TestNodeObservationPersistenceAndSnapshotDeduplication(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "nodes.sqlite"))
	if err != nil { t.Fatal(err) }
	defer db.Close()
	if _, err := db.DB.Exec("INSERT INTO workers(id,name,credential_hash,created_at) VALUES('wrk_1','test','hash','2026-12-01T00:00:00Z')"); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	first := []byte(`{"os":{"name":"linux"}}`)
	if err := db.SaveNodeInventory(context.Background(),"wrk_1",now,first,"hash-a"); err != nil { t.Fatal(err) }
	if err := db.SaveNodeInventory(context.Background(),"wrk_1",now.Add(time.Minute),first,"hash-a"); err != nil { t.Fatal(err) }
	for i:=0;i<7;i++ {
		body:=[]byte(fmt.Sprintf(`{"version":%d}`,i))
		if err := db.SaveNodeInventory(context.Background(),"wrk_1",now.Add(time.Duration(i)*time.Minute),body,fmt.Sprintf("hash-%d",i)); err != nil { t.Fatal(err) }
	}
	var snapshots int
	if err := db.DB.QueryRow("SELECT COUNT(*) FROM node_inventory_snapshots WHERE worker_id='wrk_1'").Scan(&snapshots); err != nil { t.Fatal(err) }
	if snapshots != 5 { t.Fatalf("inventory snapshots retained = %d, want 7", snapshots) }

	for i:=0;i<5;i++ {
		sample:=[]byte(fmt.Sprintf(`{"sample":%d}`,i))
		when:=now.Add(time.Duration(i)*time.Second)
		if err := db.SaveNodeTelemetry(context.Background(),"wrk_1",when,when,sample); err != nil { t.Fatal(err) }
	}
	var samples int
	if err := db.DB.QueryRow("SELECT COUNT(*) FROM node_telemetry WHERE worker_id='wrk_1'").Scan(&samples); err != nil { t.Fatal(err) }
	if samples != 5 { t.Fatalf("telemetry samples stored = %d, want 7", samples) }
}

func TestModelRegistryMigrationCreatesVersionedTables(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(),"models.sqlite"))
	if err != nil { t.Fatal(err) }
	defer db.Close()
	for _, table := range []string{"provider_connections","model_profiles","worker_model_assignments"} {
		var name string
		if err := db.DB.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name=?",table).Scan(&name); err != nil || name!=table {
			t.Fatalf("migration table %q missing: name=%q err=%v",table,name,err)
		}
	}
	var version int
	if err:=db.DB.QueryRow("SELECT MAX(version) FROM schema_migrations").Scan(&version);err!=nil || version != 7 {
		t.Fatalf("schema version=%d err=%v, want 7",version,err)
	}
}

func TestSecretVaultMigrationCreatesVersionAndGrantTables(t *testing.T) {
	db,err:=Open(filepath.Join(t.TempDir(),"secrets.sqlite"))
	if err!=nil { t.Fatal(err) }
	defer db.Close()
	for _,table:=range []string{"secrets","secret_versions","secret_grants"} {
		var name string
		if err:=db.DB.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name=?",table).Scan(&name);err!=nil || name!=table {
			t.Fatalf("secret migration table %q missing: name=%q err=%v",table,name,err)
		}
	}
	var version int
	if err:=db.DB.QueryRow("SELECT MAX(version) FROM schema_migrations").Scan(&version);err!=nil || version!=7 {
		t.Fatalf("schema version=%d err=%v, want 7",version,err)
	}
}


func TestWorkforceMigrationCreatesDurableOrchestrationTables(t *testing.T) {
	db,err:=Open(filepath.Join(t.TempDir(),"workforce.sqlite"))
	if err!=nil { t.Fatal(err) }
	defer db.Close()
	for _,table:=range []string{
		"agents","teams","team_members","workspaces","workspace_resources",
		"agent_workspaces","team_workspaces","managed_computers","work_assignments",
		"work_runs","assignment_events","agent_messages","approval_requests",
		"work_artifacts","work_artifact_blobs","resource_reservations",
	} {
		var name string
		if err:=db.DB.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name=?",table).Scan(&name);err!=nil || name!=table {
			t.Fatalf("workforce table %q missing: name=%q err=%v",table,name,err)
		}
	}
	var version int
	if err:=db.DB.QueryRow("SELECT MAX(version) FROM schema_migrations").Scan(&version);err!=nil || version!=7 {
		t.Fatalf("schema version=%d err=%v, want 7",version,err)
	}
}
