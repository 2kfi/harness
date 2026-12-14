package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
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



func TestNodeInventoryAndTelemetryAreStoredSeparately(t *testing.T) {
	server, _, admin := newTestServer(t)
	client := server.Client()

	response, payload := requestJSON(t, client, server.URL+"/v1/admin/enrollment-tokens", http.MethodPost,
		map[string]any{}, admin.cookie, admin.csrf, "")
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("create enrollment token: status=%d body=%v", response.StatusCode, payload)
	}
	token, _ := payload["token"].(string)
	if token == "" { t.Fatal("enrollment token was empty") }

	collectedAt := time.Now().UTC().Format(time.RFC3339Nano)
	nodeInventory := map[string]any{
		"collected_at": collectedAt,
		"os": map[string]any{"name":"linux","distribution":"Debian GNU/Linux","version":"13","kernel":"6.12.0","architecture":"amd64"},
		"cpu": map[string]any{"model":"Test CPU","physical_cores":2,"logical_cores":4,"architecture":"x86_64"},
		"memory": map[string]any{"total_bytes":8589934592,"swap_total_bytes":2147483648},
		"storage": []any{map[string]any{"device":"/dev/test","filesystem":"ext4","total_bytes":100000000000,"available_bytes":50000000000}},
		"capabilities": []any{map[string]any{"name":"runtime.node","detected":true,"supported":true,"available":true,"permitted":true}},
	}
	enrollmentInventory := map[string]any{
		"worker_version":"0.3.0","capabilities":[]string{"sessions","runs","node-inventory","node-telemetry"},
		"mcp_servers":[]any{},"skills":[]any{},"node":nodeInventory,
	}
	response, payload = requestJSON(t, client, server.URL+"/v1/workers/enroll", http.MethodPost,
		map[string]any{"enrollment_token":token,"display_name":"Debnet","inventory":enrollmentInventory}, nil, "", "")
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("enroll node-aware Worker: status=%d body=%v", response.StatusCode, payload)
	}
	workerID, _ := payload["worker_id"].(string)
	nodeID, _ := payload["node_id"].(string)
	credential, _ := payload["credential"].(string)
	if workerID == "" || nodeID == "" || credential == "" {
		t.Fatalf("enrollment omitted Worker/Node identity or credential: %v", payload)
	}

	// Invalid telemetry must be rejected before it can refresh the Worker liveness clock.
	invalidTelemetry := map[string]any{
		"sampled_at":time.Now().UTC().Format(time.RFC3339Nano),"sample_interval_ms":30000,
		"cpu_utilization":150.0,"memory_available_bytes":4294967296,"worker_health":"healthy",
	}
	actual := map[string]any{
		"observed_at":time.Now().UTC().Format(time.RFC3339Nano),"applied_revision":nil,
		"inventory":enrollmentInventory,"telemetry":invalidTelemetry,
	}
	response, payload = requestJSON(t, client, server.URL+"/v1/worker/heartbeat", http.MethodPost, actual, nil, "", credential)
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid telemetry heartbeat: status=%d body=%v, want 400", response.StatusCode, payload)
	}
	response, payload = requestJSON(t, client, server.URL+"/v1/admin/nodes/"+nodeID, http.MethodGet,
		map[string]any{}, admin.cookie, "", "")
	if response.StatusCode != http.StatusOK || payload["online"] != false || payload["last_seen_at"] != nil {
		t.Fatalf("invalid telemetry must not refresh Worker liveness: status=%d body=%v", response.StatusCode, payload)
	}

	// A client-supplied Node ID is never trusted; the Server overwrites it with
	// the Node identity established during enrollment.
	validTelemetry := map[string]any{
		"node_id":"spoofed-node-id",
		"sampled_at":time.Now().UTC().Format(time.RFC3339Nano),
		"sample_interval_ms":30000,"cpu_utilization":12.5,
		"load_average":[]float64{0.5,0.4,0.3},
		"memory_available_bytes":4294967296,"swap_used_bytes":536870912,
		"storage_available_bytes":50000000000,
		"active_computers":1,"active_runs":2,"worker_health":"healthy",
	}
	actual["telemetry"] = validTelemetry
	response, payload = requestJSON(t, client, server.URL+"/v1/worker/heartbeat", http.MethodPost, actual, nil, "", credential)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("valid Node heartbeat: status=%d body=%v", response.StatusCode, payload)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/nodes", http.MethodGet,
		map[string]any{}, admin.cookie, "", "")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("list Nodes: status=%d body=%v", response.StatusCode, payload)
	}
	nodes, ok := payload["nodes"].([]any)
	if !ok || len(nodes) != 1 { t.Fatalf("expected one Node, got %#v", payload["nodes"]) }
	node, ok := nodes[0].(map[string]any)
	if !ok { t.Fatalf("Node response has wrong shape: %#v", nodes[0]) }
	if node["id"] != nodeID || node["worker_id"] != workerID || node["name"] != "Debnet" {
		t.Fatalf("Server Node identity mismatch: %#v", node)
	}
	if node["online"] != true || node["telemetry_stale"] != false {
		t.Fatalf("online/stale state incorrect: %#v", node)
	}
	static, ok := node["inventory"].(map[string]any)
	if !ok { t.Fatalf("static inventory missing: %#v", node["inventory"]) }
	osInfo, _ := static["os"].(map[string]any)
	if osInfo["distribution"] != "Debian GNU/Linux" {
		t.Fatalf("static OS inventory not preserved: %#v", static)
	}
	telemetry, ok := node["telemetry"].(map[string]any)
	if !ok { t.Fatalf("dynamic telemetry missing: %#v", node["telemetry"]) }
	if telemetry["node_id"] != nodeID {
		t.Fatalf("telemetry Node ID should be Server-owned %q, got %#v", nodeID, telemetry["node_id"])
	}
	if telemetry["cpu_utilization"] != 12.5 || telemetry["active_runs"] != float64(2) {
		t.Fatalf("dynamic telemetry fields missing: %#v", telemetry)
	}

	response, payload = requestJSON(t, client, server.URL+"/v1/admin/nodes/"+nodeID, http.MethodGet,
		map[string]any{}, admin.cookie, "", "")
	if response.StatusCode != http.StatusOK || payload["id"] != nodeID {
		t.Fatalf("get Node detail: status=%d body=%v", response.StatusCode, payload)
	}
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


func TestCentralModelRegistryAssignsAndTracksWorkerProfile(t *testing.T) {
	server, _, admin := newTestServer(t)
	client := server.Client()
	adminRequest:=func(path,method string,body any)(*http.Response,map[string]any){
		return requestJSON(t,client,server.URL+path,method,body,admin.cookie,admin.csrf,"")
	}
	response,payload:=adminRequest("/v1/admin/provider-connections",http.MethodPost,map[string]any{
		"name":"Local Ollama","provider_family":"openai_compatible","dialect":"openai_compatible",
		"base_url":"http://127.0.0.1:11434/v1",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create local provider: status=%d body=%v",response.StatusCode,payload) }
	connectionID,_:=payload["id"].(string)
	if connectionID=="" { t.Fatalf("provider response missing ID: %v",payload) }

	response,payload=adminRequest("/v1/admin/model-profiles",http.MethodPost,map[string]any{
		"name":"Qwen Local","provider_connection_id":connectionID,"provider_model_id":"qwen3.5",
		"dialect":"openai_compatible","context_window_tokens":32768,"output_limit_tokens":4096,
		"tool_calling":"native","structured_output":true,"streaming":true,
		"timeout_seconds":120,"retry_limit":2,"generation_defaults":map[string]float64{"temperature":0.2},
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create model profile: status=%d body=%v",response.StatusCode,payload) }
	profileID,_:=payload["id"].(string)
	if profileID=="" || payload["revision"]!="1" { t.Fatalf("invalid model profile response: %v",payload) }

	response,payload=adminRequest("/v1/admin/enrollment-tokens",http.MethodPost,map[string]any{})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Worker enrollment token: status=%d body=%v",response.StatusCode,payload) }
	enrollmentToken,_:=payload["token"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/workers/enroll",http.MethodPost,map[string]any{
		"enrollment_token":enrollmentToken,"display_name":"Model Test Worker",
		"inventory":map[string]any{"worker_version":"0.3.0","capabilities":[]string{"worker-api-v1"},"mcp_servers":[]any{},"skills":[]any{}},
	},nil,"","")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("enroll Worker: status=%d body=%v",response.StatusCode,payload) }
	workerID,_:=payload["worker_id"].(string)
	credential,_:=payload["credential"].(string)
	if workerID=="" || credential=="" { t.Fatalf("Worker enrollment incomplete: %v",payload) }

	response,payload=adminRequest("/v1/admin/workers/"+workerID+"/model-assignment",http.MethodPut,map[string]any{"model_profile_id":profileID})
	if response.StatusCode!=http.StatusOK || payload["model_profile_id"]!=profileID {
		t.Fatalf("assign model profile: status=%d body=%v",response.StatusCode,payload)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/desired-state",http.MethodGet,map[string]any{},nil,"",credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("get Worker desired state: status=%d body=%v",response.StatusCode,payload) }
	desiredRevision,_:=payload["revision"].(string)
	// A Worker cannot claim the overall desired revision while omitting the
	// centrally assigned model profile from its applied-state report.
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/applied-state",http.MethodPost,map[string]any{
		"observed_at":time.Now().UTC().Format(time.RFC3339Nano),"applied_revision":desiredRevision,
		"inventory":map[string]any{"worker_version":"0.3.0","capabilities":[]string{"worker-api-v1"},"mcp_servers":[]any{},"skills":[]any{}},
	},nil,"",credential)
	if response.StatusCode!=http.StatusConflict {
		t.Fatalf("applied-state without model provenance must be rejected: status=%d body=%v",response.StatusCode,payload)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/desired-state",http.MethodGet,map[string]any{},nil,"",credential)
	if response.StatusCode!=http.StatusOK {
		t.Fatalf("re-fetch desired state after rejected report: status=%d body=%v",response.StatusCode,payload)
	}
	assignment,ok:=payload["model_assignment"].(map[string]any)
	if !ok { t.Fatalf("model assignment missing from desired state: %v",payload) }
	if assignment["profile_id"]!=profileID || assignment["profile_revision"]!="1" ||
		assignment["provider_model_id"]!="qwen3.5" || assignment["base_url"]!="http://127.0.0.1:11434/v1" {
		t.Fatalf("incorrect desired model assignment: %#v",assignment)
	}
	if _,exists:=assignment["api_key"];exists { t.Fatalf("raw API credential field found in desired state: %#v",assignment) }

	inventory:=map[string]any{"worker_version":"0.3.0","capabilities":[]string{"worker-api-v1"},"mcp_servers":[]any{},"skills":[]any{}}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/applied-state",http.MethodPost,map[string]any{
		"observed_at":time.Now().UTC().Format(time.RFC3339Nano),"applied_revision":desiredRevision,
		"inventory":inventory,
		"model_assignment_applied":map[string]any{
			"profile_id":profileID,"profile_revision":"1","provider_dialect":"openai_compatible","provider_model_id":"qwen3.5",
		},
	},nil,"",credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("report applied model profile: status=%d body=%v",response.StatusCode,payload) }

	response,payload=adminRequest("/v1/admin/workers/"+workerID+"/model-assignment",http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK { t.Fatalf("get Worker model assignment: status=%d body=%v",response.StatusCode,payload) }
	applied,ok:=payload["applied"].(map[string]any)
	if !ok || applied["matches_desired"]!=true || applied["profile_revision"]!="1" {
		t.Fatalf("Server did not record applied model profile: %#v",payload)
	}

	response,payload=adminRequest("/v1/admin/model-profiles/"+profileID,http.MethodPut,map[string]any{
		"name":"Qwen Local","provider_connection_id":connectionID,"provider_model_id":"qwen3.5-updated",
		"dialect":"openai_compatible","context_window_tokens":32768,"output_limit_tokens":4096,
		"tool_calling":"native","structured_output":true,"streaming":true,
		"timeout_seconds":120,"retry_limit":2,"generation_defaults":map[string]float64{"temperature":0.15},
	})
	if response.StatusCode!=http.StatusOK || payload["revision"]!="2" {
		t.Fatalf("update model profile revision: status=%d body=%v",response.StatusCode,payload)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/desired-state?current_revision="+desiredRevision,http.MethodGet,map[string]any{},nil,"",credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("poll updated profile: status=%d body=%v",response.StatusCode,payload) }
	updated,ok:=payload["model_assignment"].(map[string]any)
	if !ok || updated["profile_revision"]!="2" || updated["provider_model_id"]!="qwen3.5-updated" {
		t.Fatalf("Worker did not receive the new immutable profile revision: %#v",payload)
	}

	response,payload=adminRequest("/v1/admin/provider-connections",http.MethodPost,map[string]any{
		"name":"Remote API","provider_family":"openai","dialect":"openai_chat_completions",
		"base_url":"https://api.example/v1",
	})
	if response.StatusCode!=http.StatusBadRequest {
		t.Fatalf("remote provider without Secret Reference should fail closed: status=%d body=%v",response.StatusCode,payload)
	}
	response,payload=adminRequest("/v1/admin/provider-connections",http.MethodPost,map[string]any{
		"name":"Remote API Secured","provider_family":"openai","dialect":"openai_chat_completions",
		"base_url":"https://api.example/v1","secret_ref_id":"sec_test_opaque",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create reference-backed provider: status=%d body=%v",response.StatusCode,payload) }
	if strings.Contains(fmt.Sprint(payload),"sec_test_opaque") || payload["credential_configured"]!=true {
		t.Fatalf("admin provider response leaked the reference or did not redact it: %v",payload)
	}
	response,payload=adminRequest("/v1/admin/provider-connections",http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK || strings.Contains(fmt.Sprint(payload),"sec_test_opaque") {
		t.Fatalf("provider registry list exposed secret references: status=%d body=%v",response.StatusCode,payload)
	}
}


func TestSecretVaultScopedResolutionRotationAndRevocation(t *testing.T) {
	t.Setenv("HARNESS_SECRET_MASTER_KEY","AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
	server,_,admin:=newTestServer(t)
	client:=server.Client()
	adminRequest:=func(path,method string,body any)(*http.Response,map[string]any){
		return requestJSON(t,client,server.URL+path,method,body,admin.cookie,admin.csrf,"")
	}

	response,payload:=adminRequest("/v1/admin/secrets",http.MethodPost,map[string]any{
		"name":"Provider credential","description":"test-only","value":"never-return-this-secret",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Secret Reference: status=%d body=%v",response.StatusCode,payload) }
	secretID,_:=payload["id"].(string)
	if !strings.HasPrefix(secretID,"sec_") || strings.Contains(fmt.Sprint(payload),"never-return-this-secret") {
		t.Fatalf("secret response leaked value or had invalid ID: %v",payload)
	}

	response,payload=adminRequest("/v1/admin/provider-connections",http.MethodPost,map[string]any{
		"name":"Remote API","provider_family":"openai","dialect":"openai_chat_completions",
		"base_url":"https://api.example/v1","secret_ref_id":secretID,
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create secret-backed provider connection: status=%d body=%v",response.StatusCode,payload) }
	connectionID,_:=payload["id"].(string)
	response,payload=adminRequest("/v1/admin/model-profiles",http.MethodPost,map[string]any{
		"name":"Secured Model","provider_connection_id":connectionID,"provider_model_id":"gpt-test",
		"dialect":"openai_chat_completions","context_window_tokens":16384,"output_limit_tokens":2048,
		"tool_calling":"native","streaming":true,"timeout_seconds":60,"retry_limit":1,
		"generation_defaults":map[string]float64{"temperature":0.1},
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create model profile: status=%d body=%v",response.StatusCode,payload) }
	profileID,_:=payload["id"].(string)

	response,payload=adminRequest("/v1/admin/enrollment-tokens",http.MethodPost,map[string]any{})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create enrollment token: status=%d body=%v",response.StatusCode,payload) }
	enrollmentToken,_:=payload["token"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/workers/enroll",http.MethodPost,map[string]any{
		"enrollment_token":enrollmentToken,"display_name":"Secret Test Worker",
		"inventory":map[string]any{"worker_version":"0.3.0","capabilities":[]string{"worker-api-v1"},"mcp_servers":[]any{},"skills":[]any{}},
	},nil,"","")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("enroll Worker: status=%d body=%v",response.StatusCode,payload) }
	workerID,_:=payload["worker_id"].(string)
	credential,_:=payload["credential"].(string)

	response,payload=adminRequest("/v1/admin/workers/"+workerID+"/model-assignment",http.MethodPut,map[string]any{"model_profile_id":profileID})
	if response.StatusCode!=http.StatusOK { t.Fatalf("assign model: status=%d body=%v",response.StatusCode,payload) }

	// A Worker without a matching grant must be able to report rejection
	// without falsely advancing the desired revision or claiming the model.
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/applied-state",http.MethodPost,map[string]any{
		"observed_at":time.Now().UTC().Format(time.RFC3339Nano),
		"applied_revision":nil,
		"inventory":map[string]any{"worker_version":"0.3.0","capabilities":[]string{"worker-api-v1"},"mcp_servers":[]any{},"skills":[]any{}},
		"sync_error":map[string]any{"code":"SECRET_GRANT_NOT_AUTHORIZED","message":"A scoped secret grant is required."},
	},nil,"",credential)
	if response.StatusCode!=http.StatusOK {
		t.Fatalf("Worker must be able to report rejected secret assignment: status=%d body=%v",response.StatusCode,payload)
	}

	resolve:=func()(*http.Response,map[string]any) {
		return requestJSON(t,client,server.URL+"/v1/worker/secrets/resolve",http.MethodPost,map[string]any{
			"secret_ref_id":secretID,"model_profile_id":profileID,"purpose":"model_provider",
		},nil,"",credential)
	}
	response,payload=resolve()
	if response.StatusCode!=http.StatusForbidden || payload["error"]==nil {
		t.Fatalf("global eligibility must not deliver a secret without Worker grant: status=%d body=%v",response.StatusCode,payload)
	}

	response,payload=adminRequest("/v1/admin/secrets/"+secretID+"/grants",http.MethodPost,map[string]any{
		"scope_kind":"global","scope_id":"","purpose":"model_provider",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create global eligibility grant: status=%d body=%v",response.StatusCode,payload) }
	response,payload=resolve()
	if response.StatusCode!=http.StatusForbidden {
		t.Fatalf("global grant must not authorize automatic injection: status=%d body=%v",response.StatusCode,payload)
	}

	response,payload=adminRequest("/v1/admin/secrets/"+secretID+"/grants",http.MethodPost,map[string]any{
		"scope_kind":"worker","scope_id":workerID,"purpose":"model_provider",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Worker grant: status=%d body=%v",response.StatusCode,payload) }
	grantID,_:=payload["id"].(string)
	response,payload=resolve()
	if response.StatusCode!=http.StatusOK || payload["value"]!="never-return-this-secret" {
		t.Fatalf("resolve authorized provider secret: status=%d body=%v",response.StatusCode,payload)
	}

	response,payload=adminRequest("/v1/admin/secrets",http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK || strings.Contains(fmt.Sprint(payload),"never-return-this-secret") {
		t.Fatalf("secret list exposed a value: status=%d body=%v",response.StatusCode,payload)
	}

	response,payload=adminRequest("/v1/admin/secrets/"+secretID,http.MethodPut,map[string]any{"value":"rotated-test-secret"})
	if response.StatusCode!=http.StatusOK { t.Fatalf("rotate secret: status=%d body=%v",response.StatusCode,payload) }
	response,payload=resolve()
	if response.StatusCode!=http.StatusOK || payload["value"]!="rotated-test-secret" {
		t.Fatalf("resolve rotated secret: status=%d body=%v",response.StatusCode,payload)
	}
	var versionCount int
	if err:=server.db.DB.QueryRow("SELECT COUNT(*) FROM secret_versions WHERE secret_id=?",secretID).Scan(&versionCount);err!=nil {
		t.Fatalf("read secret version history: %v",err)
	}
	if versionCount!=2 { t.Fatalf("secret versions=%d, want original and rotated versions",versionCount) }

	response,payload=adminRequest("/v1/admin/secrets/"+secretID+"/grants/"+grantID,http.MethodDelete,map[string]any{})
	if response.StatusCode!=http.StatusOK { t.Fatalf("revoke Worker grant: status=%d body=%v",response.StatusCode,payload) }
	response,payload=resolve()
	if response.StatusCode!=http.StatusForbidden {
		t.Fatalf("revoked grant still resolved a secret: status=%d body=%v",response.StatusCode,payload)
	}

	response,payload=adminRequest("/v1/admin/secrets/"+secretID+"/revoke",http.MethodPost,map[string]any{})
	if response.StatusCode!=http.StatusOK { t.Fatalf("revoke Secret Reference: status=%d body=%v",response.StatusCode,payload) }
	response,payload=adminRequest("/v1/admin/secrets",http.MethodGet,map[string]any{})
	if strings.Contains(fmt.Sprint(payload),"rotated-test-secret") {
		t.Fatalf("secret value leaked from audit/list response: %v",payload)
	}
}
