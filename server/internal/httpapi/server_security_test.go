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


func TestClientIPTrustsForwardedAddressOnlyFromLoopbackProxy(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "http://example.test/v1/auth/login", nil)
	request.RemoteAddr = "127.0.0.1:8787"
	// When a proxy appends the peer address, the right-most value is the
	// address actually observed by the trusted proxy.
	request.Header.Set("X-Forwarded-For", "203.0.113.77, 198.51.100.42")
	if got, want := clientIP(request, true), "198.51.100.42"; got != want {
		t.Fatalf("trusted proxy client IP = %q, want %q", got, want)
	}

	// A direct remote caller cannot spoof the throttle key using the header.
	request.RemoteAddr = "198.51.100.9:54321"
	if got, want := clientIP(request, true), "198.51.100.9"; got != want {
		t.Fatalf("untrusted peer client IP = %q, want %q", got, want)
	}

	// Forwarding metadata is ignored when proxy trust is disabled.
	request.RemoteAddr = "127.0.0.1:8787"
	if got, want := clientIP(request, false), "127.0.0.1"; got != want {
		t.Fatalf("untrusted proxy mode client IP = %q, want %q", got, want)
	}
}
