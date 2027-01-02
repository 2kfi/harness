package config

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Config struct {
	ListenAddress       string `json:"listen_address"`
	DataDir             string `json:"data_dir"`
	DatabasePath        string `json:"database_path"`
	KnowledgeDir        string `json:"knowledge_dir"`
	TrustProxy          bool   `json:"trust_proxy"`
	SessionTTLHours     int    `json:"session_ttl_hours"`
	EnrollmentTTLMinute int    `json:"enrollment_ttl_minutes"`
	WorkerOfflineSecs   int    `json:"worker_offline_seconds"`
	AdminUsername       string `json:"-"`
	AdminPassword       string `json:"-"`
}

func Default() Config {
	home, _ := os.UserHomeDir()
	root := filepath.Join(home, ".harness-server")
	return Config{
		ListenAddress:       "127.0.0.1:8787",
		DataDir:             root,
		DatabasePath:        filepath.Join(root, "server.sqlite"),
		KnowledgeDir:        filepath.Join(root, "knowledge"),
		SessionTTLHours:     12,
		EnrollmentTTLMinute: 15,
		WorkerOfflineSecs:   90,
	}
}

func Load(configPath string) (Config, error) {
	cfg := Default()
	databaseConfigured, knowledgeConfigured := false, false
	if configPath == "" {
		configPath = strings.TrimSpace(os.Getenv("SERVER_CONFIG"))
	}
	if configPath != "" {
		data, err := os.ReadFile(configPath)
		if err != nil {
			return Config{}, err
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(data, &raw); err != nil {
			return Config{}, errors.New("invalid server configuration JSON")
		}
		var value string
		if field, ok := raw["database_path"]; ok && json.Unmarshal(field, &value) == nil && strings.TrimSpace(value) != "" {
			databaseConfigured = true
		}
		value = ""
		if field, ok := raw["knowledge_dir"]; ok && json.Unmarshal(field, &value) == nil && strings.TrimSpace(value) != "" {
			knowledgeConfigured = true
		}
		if err := json.Unmarshal(data, &cfg); err != nil {
			return Config{}, errors.New("invalid server configuration JSON")
		}
	}
	setString := func(key string, target *string) {
		if value, ok := os.LookupEnv(key); ok && strings.TrimSpace(value) != "" {
			*target = strings.TrimSpace(value)
		}
	}
	setString("SERVER_LISTEN", &cfg.ListenAddress)
	setString("SERVER_DATA_DIR", &cfg.DataDir)
	if value := strings.TrimSpace(os.Getenv("SERVER_DATABASE")); value != "" {
		cfg.DatabasePath = value
		databaseConfigured = true
	}
	if value := strings.TrimSpace(os.Getenv("SERVER_KNOWLEDGE_DIR")); value != "" {
		cfg.KnowledgeDir = value
		knowledgeConfigured = true
	}
	cfg.AdminUsername = strings.TrimSpace(os.Getenv("SERVER_ADMIN_USERNAME"))
	cfg.AdminPassword = os.Getenv("SERVER_ADMIN_PASSWORD")
	var err error
	if cfg.TrustProxy, err = envBool("SERVER_TRUST_PROXY", cfg.TrustProxy); err != nil {
		return Config{}, err
	}
	if cfg.SessionTTLHours, err = envInt("SERVER_SESSION_TTL_HOURS", cfg.SessionTTLHours); err != nil {
		return Config{}, err
	}
	if cfg.EnrollmentTTLMinute, err = envInt("SERVER_ENROLLMENT_TTL_MINUTES", cfg.EnrollmentTTLMinute); err != nil {
		return Config{}, err
	}
	if cfg.WorkerOfflineSecs, err = envInt("SERVER_WORKER_OFFLINE_SECONDS", cfg.WorkerOfflineSecs); err != nil {
		return Config{}, err
	}
	if cfg.ListenAddress == "" || cfg.DataDir == "" {
		return Config{}, errors.New("listen address and data directory are required")
	}
	if _, _, err := net.SplitHostPort(cfg.ListenAddress); err != nil {
		return Config{}, errors.New("listen_address must be a valid host:port")
	} else {
		host, portStr, _ := net.SplitHostPort(cfg.ListenAddress)
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return Config{}, errors.New("listen_address port must be between 1 and 65535")
		}
		_ = host
	}
	cfg.DataDir = expandHome(cfg.DataDir)
	if !databaseConfigured || strings.TrimSpace(cfg.DatabasePath) == "" {
		cfg.DatabasePath = filepath.Join(cfg.DataDir, "server.sqlite")
	} else {
		cfg.DatabasePath = expandHome(cfg.DatabasePath)
	}
	if !knowledgeConfigured || strings.TrimSpace(cfg.KnowledgeDir) == "" {
		cfg.KnowledgeDir = filepath.Join(cfg.DataDir, "knowledge")
	} else {
		cfg.KnowledgeDir = expandHome(cfg.KnowledgeDir)
	}
	if !filepath.IsAbs(cfg.DatabasePath) {
		cfg.DatabasePath = filepath.Join(cfg.DataDir, cfg.DatabasePath)
	}
	if !filepath.IsAbs(cfg.KnowledgeDir) {
		cfg.KnowledgeDir = filepath.Join(cfg.DataDir, cfg.KnowledgeDir)
	}
	if cfg.SessionTTLHours < 1 || cfg.SessionTTLHours > 720 {
		return Config{}, errors.New("session_ttl_hours must be between 1 and 720")
	}
	if cfg.EnrollmentTTLMinute < 1 || cfg.EnrollmentTTLMinute > 1440 {
		return Config{}, errors.New("enrollment_ttl_minutes must be between 1 and 1440")
	}
	if cfg.WorkerOfflineSecs < 10 || cfg.WorkerOfflineSecs > 86400 {
		return Config{}, errors.New("worker_offline_seconds must be between 10 and 86400")
	}
	return cfg, nil
}

func envBool(key string, fallback bool) (bool, error) {
	value, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(value) == "" {
		return fallback, nil
	}
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "true", "1":
		return true, nil
	case "false", "0":
		return false, nil
	default:
		return false, errors.New(key + " must be a boolean (true/false/1/0)")
	}
}

func envInt(key string, fallback int) (int, error) {
	value, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(value) == "" {
		return fallback, nil
	}
	parsed, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil {
		return 0, errors.New(key + " must be an integer")
	}
	return parsed, nil
}

func expandHome(value string) string {
	if value == "~" {
		home, _ := os.UserHomeDir()
		return home
	}
	if strings.HasPrefix(value, "~/") {
		home, _ := os.UserHomeDir()
		return filepath.Join(home, value[2:])
	}
	return filepath.Clean(value)
}
