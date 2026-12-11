package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/2kfi/harness/server/internal/auth"
	"github.com/2kfi/harness/server/internal/config"
	"github.com/2kfi/harness/server/internal/store"
)

type testSession struct {
	cookie *http.Cookie
	csrf   string
}

func newTestServer(t *testing.T) (*httptest.Server, *store.Store, testSession) {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "server.sqlite"))
	if err != nil { t.Fatalf("open database: %v", err) }
	t.Cleanup(func() { _ = db.Close() })

	password := "test-administrator-password"
	hash, err := auth.HashPassword(password)
	if err != nil { t.Fatalf("hash admin password: %v", err) }
	if _, err := db.DB.Exec("INSERT INTO users(id,username,password_hash,role,created_at) VALUES('admin-1','admin',?,'administrator','2026-01-01T00:00:00Z')", hash); err != nil {
		t.Fatalf("seed administrator: %v", err)
	}
	cfg := config.Default()
	cfg.DataDir = dir
	cfg.DatabasePath = filepath.Join(dir, "server.sqlite")
	cfg.KnowledgeDir = filepath.Join(dir, "knowledge")
	cfg.SessionTTLHours = 1
	cfg.EnrollmentTTLMinute = 15
	cfg.WorkerOfflineSecs = 90
	api, err := New(db, cfg)
	if err != nil { t.Fatalf("create API: %v", err) }
	server := httptest.NewServer(api)
	t.Cleanup(server.Close)

	response, payload := requestJSON(t, server.Client(), server.URL+"/v1/auth/login", http.MethodPost,
		map[string]any{"username":"admin","password":password}, nil, "", "")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("login status=%d body=%v", response.StatusCode, payload)
	}
	var session testSession
	if len(response.Cookies()) == 0 { t.Fatal("login did not set a session cookie") }
	session.cookie = response.Cookies()[0]
	user, ok := payload["user"].(map[string]any)
	if !ok { t.Fatalf("login response has no user object: %#v", payload) }
	session.csrf, _ = user["csrf_token"].(string)
	if session.csrf == "" { t.Fatal("login did not return CSRF token") }
	return server, db, session
}

func requestJSON(t *testing.T, client *http.Client, url, method string, body any, cookie *http.Cookie, csrf, workerCredential string) (*http.Response, map[string]any) {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil { t.Fatalf("marshal request: %v", err) }
	req, err := http.NewRequest(method, url, bytes.NewReader(encoded))
	if err != nil { t.Fatalf("create request: %v", err) }
	req.Header.Set("Content-Type", "application/json")
	if cookie != nil { req.AddCookie(cookie) }
	if csrf != "" { req.Header.Set("X-CSRF-Token", csrf) }
	if workerCredential != "" { req.Header.Set("Authorization", "Bearer "+workerCredential) }
	resp, err := client.Do(req)
	if err != nil { t.Fatalf("send request: %v", err) }
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil { t.Fatalf("read response: %v", err) }
	payload := map[string]any{}
	if len(data) > 0 { _ = json.Unmarshal(data, &payload) }
	return resp, payload
}

func TestControlPlaneEnrollmentDesiredStateAndRevocation(t *testing.T) {
	server, db, admin := newTestServer(t)
	client := server.Client()

	// Operator sessions may read inventory but cannot mutate administration state.
	var adminHash string
	if err := db.DB.QueryRow("SELECT password_hash FROM users WHERE id='admin-1'").Scan(&adminHash); err != nil { t.Fatal(err) }
	if _, err := db.DB.Exec("INSERT INTO users(id,username,password_hash,role,created_at) VALUES('operator-1','operator',?,'operator','2026-01-01T00:00:00Z')", adminHash); err != nil { t.Fatal(err) }
	operatorToken, _ := randomSecret()
	operatorCSRF, _ := randomSecret()
	operatorExpiry := time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano)
	if _, err := db.DB.Exec("INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at,created_at) VALUES(?,?,?,?,?)",
		hashSecret(operatorToken), "operator-1", operatorCSRF, operatorExpiry, time.Now().UTC().Format(time.RFC3339Nano)); err != nil { t.Fatal(err) }
	operatorCookie := &http.Cookie{Name:sessionCookie,Value:operatorToken,Path:"/",HttpOnly:true}
	response, payload := requestJSON(t, client, server.URL+"/v1/admin/workers", http.MethodGet,
		map[string]any{}, operatorCookie, "", "")
	if response.StatusCode != http.StatusOK { t.Fatalf("operator read inventory: got %d, want 200", response.StatusCode) }
	response, _ = requestJSON(t, client, server.URL+"/v1/admin/config", http.MethodPut,
		map[string]any{"configuration":map[string]any{"mode":"safe"}}, operatorCookie, operatorCSRF, "")
	if response.StatusCode != http.StatusForbidden { t.Fatalf("operator mutation: got %d, want 403", response.StatusCode) }

	// Mutating browser-facing endpoints reject requests without a CSRF token.
	response, _ = requestJSON(t, client, server.URL+"/v1/admin/config", http.MethodPut,
		map[string]any{"configuration":map[string]any{"mode":"safe"}}, admin.cookie, "", "")
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("config update without CSRF: got %d, want 403", response.StatusCode)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/enrollment-tokens", http.MethodPost,
		map[string]any{}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("create enrollment token: status=%d body=%v", response.StatusCode, payload)
	}
	token, _ := payload["token"].(string)
	if token == "" { t.Fatal("enrollment token was empty") }

	response, payload = requestJSON(t, client, server.URL+"/v1/workers/enroll", http.MethodPost,
		map[string]any{"enrollment_token":token,"display_name":"worker-test","inventory":map[string]any{"worker_version":"0.2.0","capabilities":[]string{"sessions","runs"},"mcp_servers":[]any{},"skills":[]any{}}}, nil, "", "")
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("enroll Worker: status=%d body=%v", response.StatusCode, payload)
	}
	workerID, _ := payload["worker_id"].(string)
	credential, _ := payload["credential"].(string)
	if workerID == "" || credential == "" { t.Fatalf("enrollment did not return identity and credential: %v", payload) }
	if value, ok := payload["credential_expires_at"]; !ok || value != nil { t.Fatalf("enrollment should follow WorkerIdentity and report no expiry: %v", payload) }

	// Enrollment credentials are single-use and cannot create another identity.
	response, _ = requestJSON(t, client, server.URL+"/v1/workers/enroll", http.MethodPost,
		map[string]any{"enrollment_token":token,"display_name":"worker-duplicate","inventory":map[string]any{"worker_version":"0.2.0","capabilities":[]string{},"mcp_servers":[]any{},"skills":[]any{}}}, nil, "", "")
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("reuse enrollment token: got %d, want 401", response.StatusCode)
	}

	actualState := map[string]any{"observed_at":time.Now().UTC().Format(time.RFC3339Nano),"applied_revision":nil,"inventory":map[string]any{"worker_version":"0.2.0","capabilities":[]string{"sessions","runs"},"mcp_servers":[]any{},"skills":[]any{}}}
	response, payload = requestJSON(t, client, server.URL+"/v1/worker/heartbeat", http.MethodPost,
		actualState, nil, "", credential)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("Worker heartbeat: status=%d body=%v", response.StatusCode, payload)
	}

	// A Worker credential cannot be used to enter the human administration API.
	response, _ = requestJSON(t, client, server.URL+"/v1/admin/workers", http.MethodGet, map[string]any{}, nil, "", credential)
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("Worker credential on admin API: got %d, want 401", response.StatusCode)
	}

	// MCP definitions reject raw credential material; secret references are permitted.
	response, _ = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-test","name":"Test MCP","definition":map[string]any{"url":"https://example.invalid","access_token":"never-store-me"}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("MCP secret material: got %d, want 400", response.StatusCode)
	}

	response, _ = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-url-secret","name":"Unsafe URL","source_url":"https://example.invalid/config?access_token=secret","definition":map[string]any{"transport":"http"}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("MCP source URL query secret: got %d, want 400", response.StatusCode)
	}

	response, _ = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-inline-headers","name":"Unsafe headers","definition":map[string]any{"transport":"http","headers":map[string]any{"Authorization":"Bearer secret"}}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("MCP inline headers: got %d, want 400", response.StatusCode)
	}

	response, _ = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-camel-secret","name":"Camel secret","definition":map[string]any{"apiKey":"not-allowed"}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("MCP camelCase API key: got %d, want 400", response.StatusCode)
	}

	response, _ = requestJSON(t, client, server.URL+"/v1/admin/resources/skill", http.MethodPost,
		map[string]any{"id":"skill-unsafe-url","name":"Unsafe skill URL","content":"# Skill","source_url":"file:///etc/passwd"},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("non-HTTP skill source URL: got %d, want 400", response.StatusCode)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-test","name":"Test MCP","definition":map[string]any{"transport":"http","url":"https://example.invalid","access_token_ref":"vault/mcp/test"}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("create MCP definition: status=%d body=%v", response.StatusCode, payload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-test","name":"Test MCP","definition":map[string]any{"transport":"http","url":"https://example.invalid","description":"version two"}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusCreated || payload["version"] != float64(2) {
		t.Fatalf("update MCP definition: status=%d body=%v", response.StatusCode, payload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp/mcp-test/rollback", http.MethodPost,
		map[string]any{"version":1}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("rollback MCP definition: status=%d body=%v", response.StatusCode, payload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/resources/mcp", http.MethodPost,
		map[string]any{"id":"mcp-test","name":"Test MCP","definition":map[string]any{"transport":"http","url":"https://example.invalid","description":"version three"}},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusCreated || payload["version"] != float64(3) {
		t.Fatalf("version after rollback must remain monotonic: status=%d body=%v", response.StatusCode, payload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/assignments", http.MethodPost,
		map[string]any{"kind":"mcp","resource_id":"mcp-test","target_type":"worker","target_id":workerID},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("assign MCP: status=%d body=%v", response.StatusCode, payload)
	}

	// Publish a Server-owned configuration and verify that the Worker receives
	// it through the same typed desired-state response as its resource assignments.
	response, payload = requestJSON(t, client, server.URL+"/v1/admin/config", http.MethodPut,
		map[string]any{"configuration":map[string]any{"mode":"safe","allow_shell":false}}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("publish desired configuration: status=%d body=%v", response.StatusCode, payload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/worker/desired-state", http.MethodGet,
		map[string]any{}, nil, "", credential)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("pull desired state: status=%d body=%v", response.StatusCode, payload)
	}
	revision, ok := payload["revision"].(string)
	if !ok || revision == "" { t.Fatalf("desired state must expose a revision string: %v", payload) }
	policyRevision, ok := payload["policy_revision"].(string)
	if !ok || policyRevision == "" { t.Fatalf("desired state must expose a policy revision string: %v", payload) }
	mcps, ok := payload["mcp_assignments"].([]any)
	if !ok || len(mcps) != 1 { t.Fatalf("expected exactly one assigned MCP, got %#v", payload["mcp_assignments"]) }
	configuration, ok := payload["configuration"].(map[string]any)
	if !ok || configuration["mode"] != "safe" || configuration["allow_shell"] != false {
		t.Fatalf("desired state must carry the typed configuration extension: %#v", payload["configuration"])
	}
	resources, ok := payload["resources"].(map[string]any)
	if !ok { t.Fatalf("desired state must include resources: %#v", payload["resources"]) }
	resourceMCPs, ok := resources["mcp"].([]any)
	if !ok || len(resourceMCPs) != 1 { t.Fatalf("resources.mcp must mirror assigned MCPs: %#v", resources["mcp"]) }
	if payload["offline_behavior"] != "continue_with_last_valid_local_state" {
		t.Fatalf("unexpected offline behavior: %#v", payload["offline_behavior"])
	}
	if _, ok := payload["knowledge_access"].([]any); !ok {
		t.Fatalf("desired state must include knowledge_access: %#v", payload["knowledge_access"])
	}

	unchangedResponse, unchangedPayload := requestJSON(t, client, server.URL+"/v1/worker/desired-state?current_revision="+revision, http.MethodGet,
		map[string]any{}, nil, "", credential)
	if unchangedResponse.StatusCode != http.StatusOK || unchangedPayload["unchanged"] != true {
		t.Fatalf("current revision should return unchanged state: status=%d body=%v", unchangedResponse.StatusCode, unchangedPayload)
	}
	if unchangedPayload["revision"] != revision {
		t.Fatalf("unchanged response must retain the exact revision: got %#v want %q", unchangedPayload["revision"], revision)
	}
	if _, exists := unchangedPayload["configuration"]; exists {
		t.Fatalf("unchanged response should omit the configuration payload: %#v", unchangedPayload)
	}
	aheadResponse, aheadPayload := requestJSON(t, client, server.URL+"/v1/worker/desired-state?current_revision=999999", http.MethodGet,
		map[string]any{}, nil, "", credential)
	if aheadResponse.StatusCode != http.StatusBadRequest {
		t.Fatalf("future revision should be rejected: status=%d body=%v", aheadResponse.StatusCode, aheadPayload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/assignments", http.MethodDelete,
		map[string]any{"kind":"mcp","resource_id":"mcp-test","target_type":"worker","target_id":workerID},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK { t.Fatalf("unassign MCP: status=%d body=%v", response.StatusCode, payload) }
	response, payload = requestJSON(t, client, server.URL+"/v1/worker/desired-state", http.MethodGet,
		map[string]any{}, nil, "", credential)
	if response.StatusCode != http.StatusOK { t.Fatalf("pull state after unassignment: status=%d body=%v", response.StatusCode, payload) }
	revision, _ = payload["revision"].(string)
	mcps, _ = payload["mcp_assignments"].([]any)
	if len(mcps) != 0 { t.Fatalf("unassigned MCP remained in Worker state: %#v", mcps) }

	// Knowledge access is opt-in and exact to a namespace + project.
	response, payload = requestJSON(t, client, server.URL+"/v1/admin/knowledge/access", http.MethodPost,
		map[string]any{"worker_id":workerID,"namespace":"AI_out","project_id":"proj-a","can_read":true,"can_propose":true},
		admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK { t.Fatalf("grant knowledge access: status=%d body=%v", response.StatusCode, payload) }

	response, payload = requestJSON(t, client, server.URL+"/v1/worker/knowledge/proposals", http.MethodPost,
		map[string]any{"project_id":"proj-a","path":"notes/proposal.md","content":"Proposed note","provenance":map[string]any{"task":"test"}},
		nil, "", credential)
	if response.StatusCode != http.StatusCreated { t.Fatalf("submit proposal: status=%d body=%v", response.StatusCode, payload) }
	fileID, ok := payload["id"].(float64)
	if !ok || fileID < 1 { t.Fatalf("proposal response has no file ID: %v", payload) }

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/knowledge/"+strconv.FormatInt(int64(fileID),10)+"/promote", http.MethodPost,
		map[string]any{"destination_path":"notes/approved.md"}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("promote AI_out proposal: status=%d body=%v", response.StatusCode, payload)
	}
	var promoted int
	if err := db.DB.QueryRow("SELECT COUNT(*) FROM knowledge_files WHERE namespace='wiki' AND project_id='proj-a' AND rel_path='notes/approved.md' AND status='approved'").Scan(&promoted); err != nil || promoted != 1 {
		t.Fatalf("promoted content should be a separate curated wiki entry (count=%d, err=%v)", promoted, err)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/worker/knowledge/file?namespace=AI_out&project_id=proj-b&path=notes/proposal.md",
		http.MethodGet, map[string]any{}, nil, "", credential)
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-project knowledge read: got %d, want 403 (body=%v)", response.StatusCode, payload)
	}

	appliedRevision := revision
	actualState["applied_revision"] = appliedRevision
	response, payload = requestJSON(t, client, server.URL+"/v1/worker/applied-state", http.MethodPost,
		actualState, nil, "", credential)
	if response.StatusCode != http.StatusOK { t.Fatalf("report actual state: status=%d body=%v", response.StatusCode, payload) }

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/workers/"+workerID+"/labels", http.MethodPut,
		map[string]any{"labels":map[string]string{"pool":"cpu","region":"home-lab"}}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK { t.Fatalf("set Worker labels: status=%d body=%v", response.StatusCode, payload) }
	response, payload = requestJSON(t, client, server.URL+"/v1/admin/workers/"+workerID+"/labels", http.MethodGet,
		map[string]any{}, admin.cookie, "", "")
	if response.StatusCode != http.StatusOK { t.Fatalf("get Worker labels: status=%d body=%v", response.StatusCode, payload) }
	labels, _ := payload["labels"].(map[string]any)
	if labels["pool"] != "cpu" { t.Fatalf("Worker labels not stored: %v", payload) }

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/workers/"+workerID+"/revoke", http.MethodPost,
		map[string]any{}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusOK { t.Fatalf("revoke Worker: status=%d body=%v", response.StatusCode, payload) }
	response, _ = requestJSON(t, client, server.URL+"/v1/worker/heartbeat", http.MethodPost,
		map[string]any{}, nil, "", credential)
	if response.StatusCode != http.StatusUnauthorized { t.Fatalf("revoked Worker heartbeat: got %d, want 401", response.StatusCode) }
}
