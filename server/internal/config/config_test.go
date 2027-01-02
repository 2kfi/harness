package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func clearConfigEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"SERVER_CONFIG", "SERVER_LISTEN", "SERVER_DATA_DIR", "SERVER_DATABASE",
		"SERVER_KNOWLEDGE_DIR", "SERVER_ADMIN_USERNAME", "SERVER_ADMIN_PASSWORD",
		"SERVER_TRUST_PROXY", "SERVER_SESSION_TTL_HOURS", "SERVER_ENROLLMENT_TTL_MINUTES",
		"SERVER_WORKER_OFFLINE_SECONDS",
	} {
		t.Setenv(key, "")
	}
}

func TestLoadStorageDefaultsFollowConfiguredDataDir(t *testing.T) {
	clearConfigEnv(t)
	root := t.TempDir()
	dataDir := filepath.Join(root, "custom-data")
	configPath := filepath.Join(root, "config.json")
	if err := os.WriteFile(configPath, []byte(`{"data_dir":`+quote(dataDir)+`}`), 0600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	cfg, err := Load(configPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.DatabasePath != filepath.Join(dataDir, "server.sqlite") {
		t.Fatalf("database path = %q, want under data dir %q", cfg.DatabasePath, dataDir)
	}
	if cfg.KnowledgeDir != filepath.Join(dataDir, "knowledge") {
		t.Fatalf("knowledge path = %q, want under data dir %q", cfg.KnowledgeDir, dataDir)
	}
}

func TestLoadResolvesExplicitRelativeStoragePathsAgainstDataDir(t *testing.T) {
	clearConfigEnv(t)
	root := t.TempDir()
	dataDir := filepath.Join(root, "custom-data")
	configPath := filepath.Join(root, "config.json")
	payload := `{"data_dir":`+quote(dataDir)+`,"database_path":"db/server.sqlite","knowledge_dir":"shared"}`
	if err := os.WriteFile(configPath, []byte(payload), 0600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	cfg, err := Load(configPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.DatabasePath != filepath.Join(dataDir, "db", "server.sqlite") {
		t.Fatalf("database path = %q", cfg.DatabasePath)
	}
	if cfg.KnowledgeDir != filepath.Join(dataDir, "shared") {
		t.Fatalf("knowledge path = %q", cfg.KnowledgeDir)
	}
}

func quote(value string) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func TestLoadRejectsMalformedBoolEnv(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("SERVER_TRUST_PROXY", "definitely")
	_, err := Load("")
	if err == nil || err.Error() != "SERVER_TRUST_PROXY must be a boolean (true/false/1/0)" {
		t.Fatalf("err = %v", err)
	}
}

func TestLoadRejectsMalformedIntEnv(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("SERVER_SESSION_TTL_HOURS", "12h")
	_, err := Load("")
	if err == nil || err.Error() != "SERVER_SESSION_TTL_HOURS must be an integer" {
		t.Fatalf("err = %v", err)
	}
}

func TestLoadRejectsInvalidListenAddress(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("SERVER_LISTEN", "not-a-hostport")
	_, err := Load("")
	if err == nil || err.Error() != "listen_address must be a valid host:port" {
		t.Fatalf("err = %v", err)
	}
}
