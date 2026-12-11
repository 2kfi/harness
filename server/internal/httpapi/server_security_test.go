package httpapi

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/2kfi/harness/server/internal/config"
	"github.com/2kfi/harness/server/internal/store"
)

func TestRemoteHTTPRequiresTLSAndCannotSpoofProxyHeader(t *testing.T) {
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "server.sqlite"))
	if err != nil { t.Fatalf("open database: %v", err) }
	defer db.Close()

	cfg := config.Default()
	cfg.DataDir = dir
	cfg.DatabasePath = filepath.Join(dir, "server.sqlite")
	cfg.KnowledgeDir = filepath.Join(dir, "knowledge")
	cfg.TrustProxy = true
	api, err := New(db, cfg)
	if err != nil { t.Fatalf("create server: %v", err) }

	remote := httptest.NewRequest(http.MethodGet, "http://example.test/healthz", nil)
	remote.RemoteAddr = "198.51.100.42:40000"
	remote.Header.Set("X-Forwarded-Proto", "https")
	response := httptest.NewRecorder()
	api.ServeHTTP(response, remote)
	if response.Code != http.StatusUpgradeRequired {
		t.Fatalf("remote client spoofing X-Forwarded-Proto: got %d, want 426", response.Code)
	}

	proxy := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/healthz", nil)
	proxy.RemoteAddr = "127.0.0.1:40000"
	proxy.Header.Set("X-Forwarded-Proto", "https")
	proxyResponse := httptest.NewRecorder()
	api.ServeHTTP(proxyResponse, proxy)
	if proxyResponse.Code != http.StatusOK {
		t.Fatalf("loopback HTTPS reverse proxy request: got %d, want 200", proxyResponse.Code)
	}

	plainRemote := httptest.NewRequest(http.MethodGet, "http://example.test/healthz", nil)
	plainRemote.RemoteAddr = "198.51.100.42:40000"
	plainResponse := httptest.NewRecorder()
	api.ServeHTTP(plainResponse, plainRemote)
	if plainResponse.Code != http.StatusUpgradeRequired {
		t.Fatalf("remote plaintext HTTP: got %d, want 426", plainResponse.Code)
	}
}
