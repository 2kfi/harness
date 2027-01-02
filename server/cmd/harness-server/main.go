package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/2kfi/harness/server/internal/auth"
	"github.com/2kfi/harness/server/internal/config"
	"github.com/2kfi/harness/server/internal/httpapi"
	"github.com/2kfi/harness/server/internal/store"
)

var version = "dev"

func main() {
	showVersion := flag.Bool("version", false, "Print version and exit")
	configPath := flag.String("config", "", "Path to JSON server configuration file")
	host := flag.String("host", "", "Listen host (overrides listen_address host)")
	port := flag.Int("port", 0, "Listen port (overrides listen_address port)")
	flag.Usage = func() {
		fmt.Fprintf(os.Stderr, "Harness Server %s\n\nUsage:\n  harness-server [--config PATH] [--host HOST] [--port PORT]\n  harness-server --version\n  harness-server --help\n\nOptions:\n", version)
		flag.PrintDefaults()
		fmt.Fprintln(os.Stderr, "\nEnvironment: SERVER_CONFIG, SERVER_LISTEN, SERVER_DATA_DIR, SERVER_DATABASE, SERVER_KNOWLEDGE_DIR, SERVER_ADMIN_USERNAME, SERVER_ADMIN_PASSWORD, SERVER_TRUST_PROXY, SERVER_SESSION_TTL_HOURS, SERVER_ENROLLMENT_TTL_MINUTES, SERVER_WORKER_OFFLINE_SECONDS")
	}
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}

	cfg, err := config.Load(*configPath)
	if err != nil { slog.Error("load configuration", "error", err); os.Exit(1) }
	if *host != "" || *port != 0 {
		h, p, err := splitListenAddress(cfg.ListenAddress)
		if err != nil { slog.Error("parse listen address", "error", err); os.Exit(1) }
		if strings.TrimSpace(*host) != "" { h = strings.TrimSpace(*host) }
		if *port != 0 {
			if *port < 1 || *port > 65535 { slog.Error("invalid port", "port", *port); os.Exit(1) }
			p = *port
		}
		cfg.ListenAddress = net.JoinHostPort(h, strconv.Itoa(p))
	}
	if err := os.MkdirAll(cfg.DataDir, 0700); err != nil { slog.Error("create data directory", "error", err); os.Exit(1) }
	if err := os.Chmod(cfg.DataDir, 0700); err != nil { slog.Error("secure data directory", "error", err); os.Exit(1) }

	db, err := store.Open(cfg.DatabasePath)
	if err != nil { slog.Error("open database", "error", err); os.Exit(1) }
	defer db.Close()

	if err := bootstrapAdministrator(db, cfg.AdminUsername, cfg.AdminPassword); err != nil {
		slog.Error("administrator bootstrap failed", "error", err)
		os.Exit(1)
	}
	api, err := httpapi.New(db, cfg, version)
	if err != nil { slog.Error("initialize server", "error", err); os.Exit(1) }

	server := &http.Server{
		Addr: cfg.ListenAddress, Handler: api,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 30 * time.Second,
		WriteTimeout: 60 * time.Second,
		IdleTimeout: 90 * time.Second,
		MaxHeaderBytes: 1 << 20,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil { slog.Error("graceful shutdown", "error", err) }
	}()
	slog.Info("Harness Server listening", "version", version, "address", cfg.ListenAddress, "database", cfg.DatabasePath, "data_dir", cfg.DataDir)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		slog.Error("HTTP server stopped", "error", err)
		os.Exit(1)
	}
}

func splitListenAddress(address string) (string, int, error) {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(address))
	if err != nil {
		// Allow bare ":8787" or "127.0.0.1:8787" forms; also tolerate host-only.
		return "", 0, fmt.Errorf("invalid listen address %q: %w", address, err)
	}
	if host == "" { host = "127.0.0.1" }
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return "", 0, fmt.Errorf("invalid listen port in %q", address)
	}
	return host, port, nil
}

func bootstrapAdministrator(db *store.Store, username, password string) error {
	var count int
	if err := db.DB.QueryRow("SELECT COUNT(*) FROM users").Scan(&count); err != nil { return err }
	if count > 0 { return nil }
	if username == "" || len(username) > 64 || strings.TrimSpace(username) != username || password == "" {
		return fmt.Errorf("no users exist: set SERVER_ADMIN_USERNAME and SERVER_ADMIN_PASSWORD (minimum 12 characters) for first-run bootstrap")
	}
	hash, err := auth.HashPassword(password)
	if err != nil { return err }
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil { return err }
	id := "usr_" + hex.EncodeToString(random)
	_, err = db.DB.Exec("INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,'administrator',?)",
		id, username, hash, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil { return fmt.Errorf("create initial administrator: %w", err) }
	slog.Info("created initial administrator account", "username", username)
	return nil
}
