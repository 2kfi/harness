package store

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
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
