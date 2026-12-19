package httpapi

import (
	"database/sql"
	"os"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"strconv"
	"sync"
	"time"

	"github.com/2kfi/harness/server/internal/auth"
	"github.com/2kfi/harness/server/internal/config"
	"github.com/2kfi/harness/server/internal/store"
	secretvault "github.com/2kfi/harness/server/internal/secrets"
)

const sessionCookie = "harness_server_session"

type Server struct {
	db        *store.Store
	cfg       config.Config
	vault     *secretvault.Vault
	mux       *http.ServeMux
	dummyHash string
	loginMu   sync.Mutex
	loginHits map[string][]time.Time
}

type User struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Role     string `json:"role"`
	CSRF     string `json:"csrf_token,omitempty"`
}

type contextKey string

const userContextKey contextKey = "harness-user"

func New(db *store.Store, cfg config.Config) (*Server, error) {
	if err := createPrivateDir(cfg.KnowledgeDir); err != nil {
		return nil, err
	}
	masterKey:=strings.TrimSpace(cfg.SecretMasterKey)
	if masterKey=="" { masterKey=strings.TrimSpace(os.Getenv("HARNESS_SECRET_MASTER_KEY")) }
	vault, err := secretvault.NewVault(masterKey)
	if err != nil {
		return nil, err
	}
	var storedSecrets int
	if err := db.DB.QueryRow("SELECT COUNT(*) FROM secrets").Scan(&storedSecrets); err != nil {
		return nil, fmt.Errorf("check secret vault state: %w", err)
	}
	if storedSecrets > 0 && !vault.Available() {
		return nil, errors.New("secret records exist but HARNESS_SECRET_MASTER_KEY is unavailable; refusing to start without decrypting or overwriting secrets")
	}
	if storedSecrets > 0 {
		var secretID string
		var version uint64
		var nonce,ciphertext []byte
		if err:=db.DB.QueryRow(`SELECT s.id,s.current_version,v.nonce,v.ciphertext
			FROM secrets s JOIN secret_versions v ON v.secret_id=s.id AND v.version=s.current_version
			WHERE s.revoked_at='' LIMIT 1`).Scan(&secretID,&version,&nonce,&ciphertext);err==nil {
			plaintext,err:=vault.Decrypt(secretID,version,nonce,ciphertext)
			if err!=nil { return nil,fmt.Errorf("HARNESS_SECRET_MASTER_KEY cannot decrypt existing secret records: %w",err) }
			for i:=range plaintext { plaintext[i]=0 }
		} else if err!=sql.ErrNoRows {
			return nil,fmt.Errorf("validate configured secret vault key: %w",err)
		}
	}
	dummy, err := auth.HashPassword("invalid-account-dummy-password")
	if err != nil {
		return nil, err
	}
	s := &Server{
		db: db, cfg: cfg, vault: vault, mux: http.NewServeMux(), dummyHash: dummy,
		loginHits: make(map[string][]time.Time),
	}
	s.routes()
	return s, nil
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", s.health)
	s.mux.HandleFunc("GET /readyz", s.ready)
	s.mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/ui/", http.StatusTemporaryRedirect)
			return
		}
		http.NotFound(w, r)
	})
	s.mux.HandleFunc("/ui/", s.uiHandler)

	s.mux.HandleFunc("POST /v1/auth/login", s.login)
	s.mux.Handle("POST /v1/auth/logout", s.userAPI(http.HandlerFunc(s.logout)))
	s.mux.Handle("GET /v1/auth/me", s.userAPI(http.HandlerFunc(s.me)))

	s.mux.HandleFunc("POST /v1/workers/enroll", s.enrollWorker)
	s.mux.Handle("POST /v1/worker/heartbeat", s.workerAPI(http.HandlerFunc(s.heartbeat)))
	s.mux.Handle("GET /v1/worker/desired-state", s.workerAPI(http.HandlerFunc(s.desiredState)))
	s.mux.Handle("POST /v1/worker/applied-state", s.workerAPI(http.HandlerFunc(s.appliedState)))
	s.mux.Handle("POST /v1/worker/secrets/resolve", s.workerAPI(http.HandlerFunc(s.resolveWorkerSecret)))
	s.mux.Handle("POST /v1/worker/assignments/next", s.workerAPI(http.HandlerFunc(s.claimNextAssignment)))
	s.mux.Handle("POST /v1/worker/computers", s.workerAPI(http.HandlerFunc(s.reportWorkerComputer)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/lease", s.workerAPI(http.HandlerFunc(s.renewAssignmentLease)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/start", s.workerAPI(http.HandlerFunc(s.startAssignmentRun)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/events", s.workerAPI(http.HandlerFunc(s.appendAssignmentEvents)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/complete", s.workerAPI(http.HandlerFunc(s.completeAssignment)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/artifacts", s.workerAPI(http.HandlerFunc(s.uploadWorkArtifact)))
	s.mux.Handle("GET /v1/worker/artifacts/{id}", s.workerAPI(http.HandlerFunc(s.workerDownloadArtifact)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/fail", s.workerAPI(http.HandlerFunc(s.failAssignment)))
	s.mux.Handle("POST /v1/worker/assignments/{id}/block", s.workerAPI(http.HandlerFunc(s.blockAssignment)))
	s.mux.Handle("GET /v1/worker/messages", s.workerAPI(http.HandlerFunc(s.listAgentMessages)))
	s.mux.Handle("POST /v1/worker/messages", s.workerAPI(http.HandlerFunc(s.sendAgentMessage)))
	s.mux.Handle("POST /v1/worker/messages/{id}/ack", s.workerAPI(http.HandlerFunc(s.acknowledgeAgentMessage)))
	s.mux.Handle("POST /v1/worker/approvals", s.workerAPI(http.HandlerFunc(s.requestApproval)))
	s.mux.Handle("GET /v1/worker/knowledge", s.workerAPI(http.HandlerFunc(s.workerKnowledgeList)))
	s.mux.Handle("GET /v1/worker/knowledge/file", s.workerAPI(http.HandlerFunc(s.workerKnowledgeRead)))
	s.mux.Handle("POST /v1/worker/knowledge/proposals", s.workerAPI(http.HandlerFunc(s.workerKnowledgeProposal)))

	admin := func(pattern string, handler http.HandlerFunc) {
		s.mux.Handle(pattern, s.adminAPI(handler))
	}
	admin("POST /v1/admin/enrollment-tokens", s.createEnrollmentToken)
	admin("GET /v1/admin/workers", s.listWorkers)
	admin("GET /v1/admin/workers/{id}", s.getWorker)
	admin("GET /v1/admin/computers", s.listAdminComputers)
	admin("GET /v1/admin/agents", s.listAgents)
	admin("POST /v1/admin/agents", s.createAgent)
	admin("PATCH /v1/admin/agents/{id}", s.updateAgentProfile)
	admin("PATCH /v1/admin/agents/{id}/state", s.updateAgentState)
	admin("GET /v1/admin/teams", s.listTeams)
	admin("POST /v1/admin/teams", s.createTeam)
	admin("PATCH /v1/admin/teams/{id}/communication-policy", s.updateTeamCommunicationPolicy)
	admin("POST /v1/admin/teams/{id}/members", s.updateTeamMember)
	admin("GET /v1/admin/workspaces", s.listWorkspaces)
	admin("POST /v1/admin/workspaces", s.createWorkspace)
	admin("POST /v1/admin/workspaces/{id}/resources", s.addWorkspaceResource)
	admin("POST /v1/admin/workspaces/{id}/access", s.grantWorkspaceAccess)
	admin("GET /v1/admin/work-assignments", s.listWorkAssignments)
	admin("POST /v1/admin/work-assignments/{id}/cancel", s.cancelWorkAssignment)
	admin("POST /v1/admin/work-assignments/{id}/resume", s.resumeBlockedAssignment)
	admin("POST /v1/admin/work-assignments", s.createWorkAssignment)
	admin("GET /v1/admin/messages", s.listAdminMessages)
	admin("GET /v1/admin/artifacts", s.listAdminWorkArtifacts)
	admin("DELETE /v1/admin/artifacts/{id}", s.deleteAdminWorkArtifact)
	admin("GET /v1/admin/approvals", s.listApprovals)
	admin("POST /v1/admin/approvals/{id}/decision", s.decideApproval)
	admin("GET /v1/admin/activity", s.listAssignmentActivity)
	admin("GET /v1/admin/nodes", s.listNodes)
	admin("GET /v1/admin/nodes/{id}", s.getNode)
	admin("GET /v1/admin/provider-connections", s.listProviderConnections)
	admin("POST /v1/admin/provider-connections", s.createProviderConnection)
	admin("GET /v1/admin/model-profiles", s.listModelProfiles)
	admin("GET /v1/admin/secrets", s.listSecrets)
	admin("POST /v1/admin/secrets", s.createSecret)
	admin("PUT /v1/admin/secrets/{id}", s.rotateSecret)
	admin("POST /v1/admin/secrets/{id}/grants", s.createSecretGrant)
	admin("DELETE /v1/admin/secrets/{id}/grants/{grantID}", s.revokeSecretGrant)
	admin("POST /v1/admin/secrets/{id}/revoke", s.revokeSecret)
	admin("POST /v1/admin/model-profiles", s.createModelProfile)
	admin("PUT /v1/admin/model-profiles/{id}", s.updateModelProfile)
	admin("GET /v1/admin/workers/{id}/model-assignment", s.getWorkerModelAssignment)
	admin("PUT /v1/admin/workers/{id}/model-assignment", s.assignWorkerModel)
	admin("DELETE /v1/admin/workers/{id}/model-assignment", s.removeWorkerModelAssignment)
	admin("GET /v1/admin/workers/{id}/labels", s.getWorkerLabels)
	admin("PUT /v1/admin/workers/{id}/labels", s.setWorkerLabels)
	admin("POST /v1/admin/workers/{id}/projects", s.updateWorkerProject)
	admin("POST /v1/admin/workers/{id}/revoke", s.revokeWorker)
	admin("POST /v1/admin/workers/{id}/rotate-credential", s.rotateWorkerCredential)
	admin("GET /v1/admin/groups", s.listGroups)
	admin("POST /v1/admin/groups", s.createGroup)
	admin("POST /v1/admin/groups/{id}/members", s.updateGroupMember)
	admin("GET /v1/admin/config", s.getConfig)
	admin("PUT /v1/admin/config", s.updateConfig)
	admin("POST /v1/admin/config/rollback", s.rollbackConfig)
	admin("GET /v1/admin/resources/{kind}", s.listResources)
	admin("POST /v1/admin/resources/{kind}", s.putResource)
	admin("POST /v1/admin/resources/{kind}/{id}/rollback", s.rollbackResource)
	admin("POST /v1/admin/assignments", s.assignResource)
	admin("DELETE /v1/admin/assignments", s.deleteAssignment)
	admin("GET /v1/admin/knowledge", s.listKnowledge)
	admin("POST /v1/admin/knowledge", s.putKnowledge)
	admin("POST /v1/admin/knowledge/access", s.setKnowledgeAccess)
	admin("POST /v1/admin/knowledge/{id}/promote", s.promoteKnowledge)
	admin("GET /v1/admin/users", s.listUsers)
	admin("POST /v1/admin/users", s.createUser)
	admin("PATCH /v1/admin/users/{id}", s.updateUser)
	admin("GET /v1/admin/audit", s.listAudit)
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.isSecure(r) && !(isLoopbackHost(r.Host) && isLoopbackRemote(r.RemoteAddr)) {
		writeError(w, http.StatusUpgradeRequired, "https_required", "HTTPS is required for non-local connections.", false)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) isSecure(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	// Only trust forwarded scheme from a reverse proxy on loopback. A remote
	// client cannot bypass HTTPS enforcement by forging X-Forwarded-Proto.
	if !s.cfg.TrustProxy || !strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
		return false
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil { return false }
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isLoopbackRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil { return false }
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isLoopbackHost(hostport string) bool {
	host := hostport
	if strings.Contains(hostport, ":") {
		var err error
		host, _, err = net.SplitHostPort(hostport)
		if err != nil {
			host = strings.Trim(hostport, "[]")
		}
	}
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "service": "harness-server", "api_version": "v1"})
}

func (s *Server) ready(w http.ResponseWriter, r *http.Request) {
	if err := s.db.DB.PingContext(r.Context()); err != nil {
		writeError(w, http.StatusServiceUnavailable, "not_ready", "Database is not ready.", true)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ready"})
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) {
		return
	}
	ip := clientIP(r, s.cfg.TrustProxy)
	if !s.loginAllowed(ip) {
		writeError(w, http.StatusTooManyRequests, "rate_limited", "Too many login attempts. Try again later.", true)
		return
	}
	var input struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSON(r, &input, 16*1024); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "A username and password are required.", false)
		return
	}
	var user User
	var passwordHash string
	var disabled int
	err := s.db.DB.QueryRowContext(r.Context(),
		"SELECT id,username,role,password_hash,disabled FROM users WHERE username=? COLLATE NOCASE",
		strings.TrimSpace(input.Username)).Scan(&user.ID, &user.Username, &user.Role, &passwordHash, &disabled)
	if err != nil {
		passwordHash = s.dummyHash
	}
	valid := auth.VerifyPassword(passwordHash, input.Password) && err == nil && disabled == 0
	if !valid {
		s.recordAudit("anonymous", "unknown", "auth.login_failed", "", map[string]any{"ip": ip})
		s.loginFailed(ip)
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "Invalid username or password.", false)
		return
	}
	s.loginSucceeded(ip)
	token, err := randomSecret()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "Could not create a session.", true)
		return
	}
	csrf, err := randomSecret()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "Could not create a session.", true)
		return
	}
	now := time.Now().UTC()
	expires := now.Add(time.Duration(s.cfg.SessionTTLHours) * time.Hour)
	if _, err := s.db.DB.ExecContext(r.Context(), "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at,created_at) VALUES(?,?,?,?,?)",
		hashSecret(token), user.ID, csrf, expires.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "Could not create a session.", true)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: token, Path: "/", HttpOnly: true,
		Secure: s.isSecure(r), SameSite: http.SameSiteStrictMode, Expires: expires,
		MaxAge: int(time.Until(expires).Seconds()),
	})
	s.recordAudit("user", user.ID, "auth.login_succeeded", "", map[string]any{"ip": ip})
	user.CSRF = csrf
	writeJSON(w, http.StatusOK, map[string]any{"user": user, "expires_at": expires})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	cookie, _ := r.Cookie(sessionCookie)
	if cookie != nil && cookie.Value != "" {
		_, _ = s.db.DB.ExecContext(r.Context(), "DELETE FROM sessions WHERE token_hash=?", hashSecret(cookie.Value))
	}
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: "", Path: "/", HttpOnly: true,
		Secure: s.isSecure(r), SameSite: http.SameSiteStrictMode, MaxAge: -1,
		Expires: time.Unix(1, 0),
	})
	s.recordAudit("user", user.ID, "auth.logout", "", nil)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	user := userFromContext(r)
	writeJSON(w, http.StatusOK, map[string]any{"user": user})
}

func (s *Server) userAPI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := s.sessionUser(w, r)
		if !ok { return }
		if isMutation(r.Method) {
			csrf := r.Header.Get("X-CSRF-Token")
			if csrf == "" { csrf = r.FormValue("_csrf") }
			if subtle.ConstantTimeCompare([]byte(csrf), []byte(user.CSRF)) != 1 {
				writeError(w, http.StatusForbidden, "csrf_failed", "A valid CSRF token is required.", false)
				return
			}
		}
		ctx := context.WithValue(r.Context(), userContextKey, user)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Server) adminAPI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := s.sessionUser(w, r)
		if !ok {
			return
		}
		if isMutation(r.Method) {
			if user.Role != "administrator" {
				writeError(w, http.StatusForbidden, "forbidden", "Administrator role is required for this operation.", false)
				return
			}
			csrf := r.Header.Get("X-CSRF-Token")
			if csrf == "" {
				csrf = r.FormValue("_csrf")
			}
			if subtle.ConstantTimeCompare([]byte(csrf), []byte(user.CSRF)) != 1 {
				writeError(w, http.StatusForbidden, "csrf_failed", "A valid CSRF token is required.", false)
				return
			}
		}
		ctx := context.WithValue(r.Context(), userContextKey, user)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Server) sessionUser(w http.ResponseWriter, r *http.Request) (User, bool) {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil || cookie.Value == "" {
		writeError(w, http.StatusUnauthorized, "unauthenticated", "Sign in is required.", false)
		return User{}, false
	}
	var user User
	var expires string
	err = s.db.DB.QueryRowContext(r.Context(), "SELECT u.id,u.username,u.role,s.csrf_token,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND u.disabled=0",
		hashSecret(cookie.Value)).Scan(&user.ID, &user.Username, &user.Role, &user.CSRF, &expires)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthenticated", "Sign in is required.", false)
		return User{}, false
	}
	expiry, parseErr := time.Parse(time.RFC3339Nano, expires)
	if parseErr != nil || time.Now().After(expiry) {
		_, _ = s.db.DB.ExecContext(r.Context(), "DELETE FROM sessions WHERE token_hash=?", hashSecret(cookie.Value))
		writeError(w, http.StatusUnauthorized, "session_expired", "Your session has expired.", false)
		return User{}, false
	}
	return user, true
}

func (s *Server) workerAPI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := strings.TrimSpace(r.Header.Get("Authorization"))
		if !strings.HasPrefix(header, "Bearer ") {
			writeError(w, http.StatusUnauthorized, "worker_unauthenticated", "A Worker credential is required.", false)
			return
		}
		token := strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
		if token == "" {
			writeError(w, http.StatusUnauthorized, "worker_unauthenticated", "A Worker credential is required.", false)
			return
		}
		var workerID string
		var status string
		err := s.db.DB.QueryRowContext(r.Context(), "SELECT id,status FROM workers WHERE credential_hash=?",
			hashSecret(token)).Scan(&workerID, &status)
		if err != nil || status != "active" {
			writeError(w, http.StatusUnauthorized, "worker_credential_invalid", "Worker credential is invalid or revoked.", false)
			return
		}
		ctx := context.WithValue(r.Context(), contextKey("worker-id"), workerID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func workerIDFromContext(r *http.Request) string {
	value, _ := r.Context().Value(contextKey("worker-id")).(string)
	return value
}

func userFromContext(r *http.Request) User {
	value, _ := r.Context().Value(userContextKey).(User)
	return value
}

func (s *Server) loginAllowed(ip string) bool {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	now := time.Now()
	hits := s.loginHits[ip]
	kept := hits[:0]
	for _, hit := range hits {
		if now.Sub(hit) < 15*time.Minute {
			kept = append(kept, hit)
		}
	}
	s.loginHits[ip] = kept
	return len(kept) < 10
}

func (s *Server) loginFailed(ip string) {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	s.loginHits[ip] = append(s.loginHits[ip], time.Now())
}

func (s *Server) loginSucceeded(ip string) {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	delete(s.loginHits, ip)
}

func (s *Server) recordAudit(actorType, actorID, action, target string, details any) {
	if details == nil {
		details = map[string]any{}
	}
	encoded, err := json.Marshal(details)
	if err != nil {
		encoded = []byte("{}")
	}
	_, _ = s.db.DB.Exec("INSERT INTO audit_events(actor_type,actor_id,action,target,details_json,created_at) VALUES(?,?,?,?,?,?)",
		actorType, actorID, action, target, string(encoded), time.Now().UTC().Format(time.RFC3339Nano))
}

func (s *Server) bumpControlVersion() (int64, error) {
	_, err := s.db.DB.Exec("UPDATE control_state SET version=version+1 WHERE id=1")
	if err != nil {
		return 0, err
	}
	var version int64
	err = s.db.DB.QueryRow("SELECT version FROM control_state WHERE id=1").Scan(&version)
	return version, err
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, code, message string, retryable bool) {
	writeJSON(w, status, map[string]any{
		"error": map[string]any{"code": code, "message": message, "retryable": retryable},
	})
}

func decodeJSON(r *http.Request, target any, maxBytes int64) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return err
	}
	if int64(len(data)) > maxBytes {
		return errors.New("request body too large")
	}
	if err := json.Unmarshal(data, target); err != nil {
		return err
	}
	return nil
}

func allowJSON(w http.ResponseWriter, r *http.Request) bool {
	mediaType := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
	if mediaType != "application/json" {
		writeError(w, http.StatusUnsupportedMediaType, "content_type_required", "Content-Type must be application/json.", false)
		return false
	}
	return true
}

func randomSecret() (string, error) {
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(value), nil
}

func randomID(prefix string) (string, error) {
	value, err := randomSecret()
	if err != nil {
		return "", err
	}
	return prefix + "_" + value[:20], nil
}

func hashSecret(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func isMutation(method string) bool {
	return method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch || method == http.MethodDelete
}

func clientIP(r *http.Request, trustProxy bool) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return "unknown"
	}
	peer := net.ParseIP(strings.Trim(host, "[]"))
	if peer == nil {
		return "unknown"
	}

	// Trust forwarding metadata only when the immediate TCP peer is loopback,
	// matching isSecure's same-host reverse-proxy trust boundary. Prefer the
	// right-most valid address because a proxy may append the peer it observed
	// after an untrusted incoming X-Forwarded-For chain.
	if trustProxy && peer.IsLoopback() {
		forwarded := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		for i := len(forwarded) - 1; i >= 0; i-- {
			if candidate := net.ParseIP(strings.TrimSpace(forwarded[i])); candidate != nil {
				return candidate.String()
			}
		}
	}
	return peer.String()
}

func fmtSscanInt64(value string, target *int64) (int, error) {
	n, err := strconv.ParseInt(value, 10, 64)
	if err != nil { return 0, err }
	*target = n
	return 1, nil
}

func requireText(value string, max int, field string) error {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > max {
		return fmt.Errorf("%s is required and must be at most %d characters", field, max)
	}
	return nil
}

func decodeObject(data string) map[string]any {
	value := map[string]any{}
	if err := json.Unmarshal([]byte(data), &value); err != nil {
		return map[string]any{}
	}
	return value
}

func createPrivateDir(path string) error {
	if err := ensureDirectory(path); err != nil {
		return err
	}
	return nil
}
