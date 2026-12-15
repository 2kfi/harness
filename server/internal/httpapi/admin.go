package httpapi

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/2kfi/harness/server/internal/auth"
	"github.com/2kfi/harness/server/internal/domain"
)

func (s *Server) createEnrollmentToken(w http.ResponseWriter, r *http.Request) {
	token, err := randomSecret()
	if err != nil {
		writeError(w, 500, "internal_error", "Could not create enrollment token.", true)
		return
	}
	now := time.Now().UTC()
	expires := now.Add(time.Duration(s.cfg.EnrollmentTTLMinute) * time.Minute)
	user := userFromContext(r)
	_, err = s.db.DB.ExecContext(r.Context(),
		"INSERT INTO enrollment_tokens(token_hash,expires_at,created_by,created_at) VALUES(?,?,?,?)",
		hashSecret(token), expires.Format(time.RFC3339Nano), user.ID, now.Format(time.RFC3339Nano))
	if err != nil {
		writeError(w, 500, "internal_error", "Could not create enrollment token.", true)
		return
	}
	s.recordAudit("user", user.ID, "worker.enrollment_token_created", "", map[string]any{"expires_at": expires})
	writeJSON(w, 201, map[string]any{"token": token, "expires_at": expires, "single_use": true})
}

type workerInventory struct {
	WorkerVersion string `json:"worker_version"`
	Capabilities []string `json:"capabilities"`
	MCPServers []map[string]any `json:"mcp_servers"`
	Skills []map[string]any `json:"skills"`
	Node *domain.NodeInventory `json:"node,omitempty"`
}

type workerSyncError struct {
	Code string `json:"code"`
	Message string `json:"message"`
}

type workerActualState struct {
	ObservedAt string `json:"observed_at"`
	AppliedRevision *string `json:"applied_revision"`
	Inventory workerInventory `json:"inventory"`
	Telemetry *domain.NodeTelemetry `json:"telemetry,omitempty"`
	ModelAssignmentApplied *workerModelAppliedState `json:"model_assignment_applied,omitempty"`
	SyncError *workerSyncError `json:"sync_error"`
}

func encodeWorkerInventory(inventory workerInventory) (string, string, string) {
	capabilities, _ := json.Marshal(map[string]any{
		"worker_version": inventory.WorkerVersion,
		"capabilities": inventory.Capabilities,
		"mcp_servers": inventory.MCPServers,
		"skills": inventory.Skills,
	})
	installed, _ := json.Marshal(map[string]any{
		"mcp_servers": inventory.MCPServers,
		"skills": inventory.Skills,
	})
	metadata, _ := json.Marshal(map[string]any{"worker_version": inventory.WorkerVersion})
	return jsonOrEmpty(capabilities), jsonOrEmpty(installed), jsonOrEmpty(metadata)
}

func (s *Server) enrollWorker(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) { return }
	var input struct {
		EnrollmentToken string `json:"enrollment_token"`
		DisplayName string `json:"display_name"`
		Inventory workerInventory `json:"inventory"`
	}
	if err := decodeJSON(r, &input, 256*1024); err != nil ||
		input.EnrollmentToken == "" || requireText(input.DisplayName, 128, "display_name") != nil ||
		requireText(input.Inventory.WorkerVersion, 64, "worker_version") != nil ||
		len(input.Inventory.Capabilities) > 128 || len(input.Inventory.MCPServers) > 128 || len(input.Inventory.Skills) > 512 {
		writeError(w, 400, "invalid_enrollment", "A valid one-time enrollment token, display name, and inventory are required.", false)
		return
	}
	if input.Inventory.Node != nil {
		if err := validateNodeInventory(*input.Inventory.Node); err != nil {
			writeError(w,400,"invalid_inventory","Node inventory contains unsupported or out-of-range values.",false)
			return
		}
	}
	id, err := randomID("wrk")
	if err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	nodeID, err := randomID("node")
	if err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	credential, err := randomSecret()
	if err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	capabilities, installed, metadata := encodeWorkerInventory(input.Inventory)
	now := time.Now().UTC()
	tx, err := s.db.DB.BeginTx(r.Context(), nil)
	if err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	defer tx.Rollback()
	var expires string
	var consumed sql.NullString
	err = tx.QueryRowContext(r.Context(), "SELECT expires_at,consumed_at FROM enrollment_tokens WHERE token_hash=?", hashSecret(input.EnrollmentToken)).Scan(&expires, &consumed)
	expiry, parseErr := time.Parse(time.RFC3339Nano, expires)
	if err != nil || parseErr != nil || consumed.Valid || time.Now().After(expiry) {
		writeError(w, 401, "enrollment_token_invalid", "Enrollment token is expired, invalid, or already used.", false)
		return
	}
	result, err := tx.ExecContext(r.Context(), "UPDATE enrollment_tokens SET consumed_at=? WHERE token_hash=? AND consumed_at IS NULL",
		now.Format(time.RFC3339Nano), hashSecret(input.EnrollmentToken))
	if err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	changed, _ := result.RowsAffected()
	if changed != 1 {
		writeError(w, 401, "enrollment_token_invalid", "Enrollment token is expired, invalid, or already used.", false)
		return
	}
	_, err = tx.ExecContext(r.Context(),
		"INSERT INTO workers(id,name,credential_hash,capabilities_json,installed_json,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)",
		id, strings.TrimSpace(input.DisplayName), hashSecret(credential), capabilities, installed, metadata, now.Format(time.RFC3339Nano))
	if err != nil { writeError(w, 409, "worker_name_conflict", "Could not register Worker with that identity.", false); return }
	_, err = tx.ExecContext(r.Context(), "INSERT INTO nodes(id,worker_id,name,created_at,updated_at) VALUES(?,?,?,?,?)",
		nodeID,id,strings.TrimSpace(input.DisplayName),now.Format(time.RFC3339Nano),now.Format(time.RFC3339Nano))
	if err != nil { writeError(w, 500, "internal_error", "Could not create Node inventory record.", true); return }
	if input.Inventory.Node != nil {
		inventory := *input.Inventory.Node
		if inventory.CollectedAt.IsZero() { inventory.CollectedAt = now }
		payload, marshalErr := json.Marshal(inventory)
		fingerprintInventory := inventory
		fingerprintInventory.CollectedAt = time.Time{}
		fingerprintPayload, fingerprintErr := json.Marshal(fingerprintInventory)
		if marshalErr != nil || fingerprintErr != nil {
			writeError(w,400,"invalid_inventory","Node inventory could not be serialized.",false); return
		}
		fingerprint := sha256.Sum256(fingerprintPayload)
		_, err = tx.ExecContext(r.Context(),
			"INSERT INTO node_inventory_snapshots(worker_id,collected_at,inventory_json,inventory_hash) VALUES(?,?,?,?)",
			id,inventory.CollectedAt.UTC().Format(time.RFC3339Nano),string(payload),hex.EncodeToString(fingerprint[:]))
		if err != nil { writeError(w,500,"internal_error","Could not store Node inventory.",true); return }
	}
	_, err = tx.ExecContext(r.Context(), "UPDATE control_state SET version=version+1 WHERE id=1")
	if err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	if err := tx.Commit(); err != nil { writeError(w, 500, "internal_error", "Could not enroll Worker.", true); return }
	s.recordAudit("worker", id, "worker.enrolled", id, map[string]any{"name": strings.TrimSpace(input.DisplayName), "worker_version": input.Inventory.WorkerVersion})
	writeJSON(w, 201, map[string]any{
		"worker_id": id,
		"node_id": nodeID,
		"credential": credential,
		"credential_expires_at": nil,
	})
}

func jsonOrEmpty(value []byte) string {
	if len(value) == 0 || string(value) == "null" { return "{}" }
	return string(value)
}

func (s *Server) heartbeat(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) { return }
	var input workerActualState
	if err := decodeJSON(r, &input, 512*1024); err != nil || input.Inventory.WorkerVersion == "" {
		writeError(w, 400, "invalid_request", "Heartbeat requires a valid Worker inventory.", false)
		return
	}
	if input.Inventory.Node != nil {
		if err := validateNodeInventory(*input.Inventory.Node); err != nil {
			writeError(w,400,"invalid_inventory","Node inventory contains unsupported or out-of-range values.",false)
			return
		}
	}
	if err := validateNodeTelemetry(input.Telemetry); err != nil {
		writeError(w,400,"invalid_telemetry","Node telemetry contains unsupported or out-of-range values.",false)
		return
	}
	capabilities, installed, metadata := encodeWorkerInventory(input.Inventory)
	// Use server receipt time for liveness; never trust a Worker-provided clock
	// to keep a disconnected or misconfigured Worker marked online.
	observed := time.Now().UTC().Format(time.RFC3339Nano)
	var appliedValue, syncStatus, syncError any
	if input.AppliedRevision != nil {
		applied, err := strconv.ParseInt(*input.AppliedRevision, 10, 64)
		if err != nil || applied < 0 {
			writeError(w, 400, "invalid_revision", "applied_revision must be null or a non-negative decimal revision.", false)
			return
		}
		var current int64
		if err := s.db.DB.QueryRowContext(r.Context(), "SELECT version FROM control_state WHERE id=1").Scan(&current); err != nil {
			writeError(w, 500, "internal_error", "Could not validate Worker revision.", true)
			return
		}
		if applied > current {
			writeError(w, 400, "revision_ahead", "applied_revision cannot be greater than the current Server revision.", false)
			return
		}
		appliedValue = applied
		syncStatus, syncError = "applied", ""
	}
	if input.SyncError != nil {
		syncStatus = "failed"
		syncError = truncate(input.SyncError.Code+": "+input.SyncError.Message, 2048)
	}
	workerID := workerIDFromContext(r)
	result, err := s.db.DB.ExecContext(r.Context(),
		"UPDATE workers SET last_seen_at=?,capabilities_json=?,installed_json=?,metadata_json=?,applied_version=COALESCE(?,applied_version),sync_status=COALESCE(?,sync_status),sync_error=COALESCE(?,sync_error) WHERE id=? AND status='active'",
		observed, capabilities, installed, metadata, appliedValue, syncStatus, syncError, workerID)
	if err != nil { writeError(w, 500, "internal_error", "Could not record heartbeat.", true); return }
	changed, _ := result.RowsAffected()
	if changed != 1 { writeError(w, 401, "worker_revoked", "Worker is no longer active.", false); return }
	if err := s.recordNodeObservation(r.Context(),workerID,input.Inventory.Node,input.Telemetry); err != nil {
		writeError(w,500,"internal_error","Could not persist Node inventory or telemetry.",true); return
	}
	var version int64
	_ = s.db.DB.QueryRowContext(r.Context(), "SELECT version FROM control_state WHERE id=1").Scan(&version)
	writeJSON(w, 200, map[string]any{"ok": true, "server_revision": strconv.FormatInt(version, 10), "received_at": time.Now().UTC()})
}

func (s *Server) desiredState(w http.ResponseWriter, r *http.Request) {
	workerID := workerIDFromContext(r)
	var currentVersion, policyVersion int64
	var configJSON string
	if err := s.db.DB.QueryRowContext(r.Context(), "SELECT version FROM control_state WHERE id=1").Scan(&currentVersion); err != nil {
		writeError(w, 500, "internal_error", "Could not read Server revision.", true); return
	}
	_ = s.db.DB.QueryRowContext(r.Context(), "SELECT version,config_json FROM desired_config WHERE id=1").Scan(&policyVersion,&configJSON)
	currentRevision := r.URL.Query().Get("current_revision")
	if currentRevision == "" { currentRevision = r.URL.Query().Get("since_version") }
	if currentRevision != "" {
		parsed, err := strconv.ParseInt(currentRevision, 10, 64)
		if err != nil || parsed < 0 {
			writeError(w, 400, "invalid_revision", "current_revision must be a non-negative decimal revision.", false); return
		}
		if parsed > currentVersion {
			writeError(w, 400, "revision_ahead", "current_revision cannot be greater than the current Server revision.", false); return
		}
		if parsed == currentVersion {
			writeJSON(w, 200, map[string]any{"revision": strconv.FormatInt(currentVersion,10), "unchanged": true})
			return
		}
	}
	groups := []string{}
	rows, err := s.db.DB.QueryContext(r.Context(), "SELECT group_id FROM worker_group_members WHERE worker_id=?", workerID)
	if err == nil {
		for rows.Next() { var id string; if rows.Scan(&id) == nil { groups = append(groups, id) } }
		rows.Close()
	}
	projects := []string{}
	rows, err = s.db.DB.QueryContext(r.Context(), "SELECT project_id FROM worker_projects WHERE worker_id=?", workerID)
	if err == nil {
		for rows.Next() { var id string; if rows.Scan(&id) == nil { projects = append(projects, id) } }
		rows.Close()
	}
	groupSet, projectSet := map[string]bool{}, map[string]bool{}
	for _, id := range groups { groupSet[id] = true }
	for _, id := range projects { projectSet[id] = true }
	assignments, err := s.db.DB.QueryContext(r.Context(), "SELECT kind,resource_id,target_type,target_id,pinned_version FROM resource_assignments ORDER BY created_at DESC")
	if err != nil { writeError(w, 500, "internal_error", "Could not calculate Worker desired state.", true); return }
	type wanted struct { kind, id string; version int64; priority int }
	desired := map[string]wanted{}
	for assignments.Next() {
		var item wanted
		var targetType, targetID string
		var pinned sql.NullInt64
		if err := assignments.Scan(&item.kind, &item.id, &targetType, &targetID, &pinned); err != nil { continue }
		matched := false
		switch targetType {
		case "global": matched = true; item.priority = 1
		case "project": matched = projectSet[targetID]; item.priority = 2
		case "group": matched = groupSet[targetID]; item.priority = 3
		case "worker": matched = targetID == workerID; item.priority = 4
		}
		if !matched { continue }
		if pinned.Valid { item.version = pinned.Int64 }
		key := item.kind + ":" + item.id
		old, ok := desired[key]
		if !ok || item.priority > old.priority { desired[key] = item }
	}
	assignments.Close()
	keys := make([]string, 0, len(desired))
	for key := range desired { keys = append(keys, key) }
	sort.Strings(keys)
	resources := map[string][]map[string]any{"mcp": []map[string]any{}, "skill": []map[string]any{}}
	for _, key := range keys {
		item := desired[key]
		var name, definition, content, contentHash, sourceURL string
		var activeVersion int64
		if item.version > 0 {
			err = s.db.DB.QueryRowContext(r.Context(),
				"SELECT d.name,rv.version,rv.definition_json,rv.content,rv.content_hash,rv.source_url FROM resource_defs d JOIN resource_versions rv ON rv.kind=d.kind AND rv.resource_id=d.id WHERE d.kind=? AND d.id=? AND rv.version=?",
				item.kind, item.id, item.version).Scan(&name,&activeVersion,&definition,&content,&contentHash,&sourceURL)
		} else {
			err = s.db.DB.QueryRowContext(r.Context(),
				"SELECT d.name,rv.version,rv.definition_json,rv.content,rv.content_hash,rv.source_url FROM resource_defs d JOIN resource_versions rv ON rv.kind=d.kind AND rv.resource_id=d.id AND rv.version=d.version WHERE d.kind=? AND d.id=?",
				item.kind, item.id).Scan(&name,&activeVersion,&definition,&content,&contentHash,&sourceURL)
		}
		if err != nil { continue }
		entry := map[string]any{"id":item.id,"name":name,"version":activeVersion,"definition":decodeObject(definition),"sha256":contentHash,"source_url":sourceURL}
		if item.kind == "skill" { entry["content"] = content }
		resources[item.kind] = append(resources[item.kind], entry)
	}
	modelAssignment, modelAssignmentErr := s.loadWorkerModelAssignment(r.Context(),workerID)
	if modelAssignmentErr != nil && modelAssignmentErr != sql.ErrNoRows {
		writeError(w,500,"internal_error","Could not calculate Worker model assignment.",true);return
	}
	knowledge := []map[string]any{}
	rows, err = s.db.DB.QueryContext(r.Context(), "SELECT namespace,project_id,can_read,can_propose FROM knowledge_access WHERE worker_id=?", workerID)
	if err == nil {
		for rows.Next() {
			var namespace, project string; var canRead, canPropose int
			if rows.Scan(&namespace,&project,&canRead,&canPropose)==nil {
				knowledge=append(knowledge,map[string]any{"namespace":namespace,"project_id":project,"can_read":canRead==1,"can_propose":canPropose==1})
			}
		}
		rows.Close()
	}
	writeJSON(w, 200, map[string]any{
		"revision": strconv.FormatInt(currentVersion,10),
		"policy_revision": strconv.FormatInt(policyVersion,10),
		"mcp_assignments": resources["mcp"],
		"skill_assignments": resources["skill"],
		"shared_knowledge_assignments": knowledge,
		"model_assignment": modelAssignment,
		// Extra metadata is additive to WorkerDesiredState v1 and can be consumed by adapters.
		"version": currentVersion,
		"unchanged": false,
		"configuration": decodeObject(configJSON),
		"resources": resources,
		"knowledge_access": knowledge,
		"offline_behavior": "continue_with_last_valid_local_state",
	})
}

func nullInt64(value int64) any { if value < 1 { return nil }; return value }

func (s *Server) appliedState(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) { return }
	var input workerActualState
	if err := decodeJSON(r, &input, 512*1024); err != nil || input.Inventory.WorkerVersion == "" {
		writeError(w, 400, "invalid_request", "Invalid Worker actual-state report.", false); return
	}
	if input.Inventory.Node != nil {
		if err := validateNodeInventory(*input.Inventory.Node); err != nil {
			writeError(w,400,"invalid_inventory","Node inventory contains unsupported or out-of-range values.",false)
			return
		}
	}
	if err := validateNodeTelemetry(input.Telemetry); err != nil {
		writeError(w,400,"invalid_telemetry","Node telemetry contains unsupported or out-of-range values.",false)
		return
	}
	var appliedVersion int64
	syncStatus, syncError := "unknown", ""
	if input.AppliedRevision != nil {
		parsed, err := strconv.ParseInt(*input.AppliedRevision, 10, 64)
		if err != nil || parsed < 0 {
			writeError(w, 400, "invalid_revision", "applied_revision must be null or a non-negative decimal revision.", false); return
		}
		appliedVersion = parsed
		syncStatus = "applied"
	}
	var currentVersion int64
	if err := s.db.DB.QueryRowContext(r.Context(), "SELECT version FROM control_state WHERE id=1").Scan(&currentVersion); err != nil {
		writeError(w, 500, "internal_error", "Could not validate applied revision.", true); return
	}
	if appliedVersion > currentVersion {
		writeError(w, 400, "revision_ahead", "applied_revision cannot be greater than the current Server revision.", false); return
	}
	workerID := workerIDFromContext(r)
	// A rejected assignment is allowed to report its sync error without claiming
	// that the desired model was applied. Successful reports must include the
	// exact current profile identity and revision.
	if input.SyncError == nil {
		if err:=s.validateAppliedModelAssignment(r.Context(),workerID,input.ModelAssignmentApplied);err!=nil {
			writeError(w,409,"model_assignment_mismatch","Reported applied model profile does not match current Server desired state.",false);return
		}
	} else if input.ModelAssignmentApplied != nil {
		writeError(w,409,"model_assignment_mismatch","A rejected desired state cannot also claim an applied model profile.",false);return
	}
	if input.SyncError != nil {
		syncStatus = "failed"
		syncError = truncate(input.SyncError.Code+": "+input.SyncError.Message, 2048)
	}
	capabilities, installed, metadata := encodeWorkerInventory(input.Inventory)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	result, err := s.db.DB.ExecContext(r.Context(),
		"UPDATE workers SET last_seen_at=?,applied_version=?,sync_status=?,sync_error=?,capabilities_json=?,installed_json=?,metadata_json=? WHERE id=? AND status='active'",
		now, appliedVersion, syncStatus, syncError, capabilities, installed, metadata, workerID)
	if err != nil { writeError(w,500,"internal_error","Could not store actual Worker state.",true); return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,401,"worker_revoked","Worker is no longer active.",false); return }
	if input.SyncError == nil {
		if err:=s.persistAppliedModelAssignment(r.Context(),workerID,input.ModelAssignmentApplied);err!=nil {
			writeError(w,500,"internal_error","Could not store applied model profile provenance.",true);return
		}
	}
	if err := s.recordNodeObservation(r.Context(),workerID,input.Inventory.Node,input.Telemetry); err != nil {
		writeError(w,500,"internal_error","Could not persist Node inventory or telemetry.",true); return
	}
	s.recordAudit("worker",workerID,"worker.applied_state_reported",workerID,map[string]any{"applied_revision":input.AppliedRevision,"sync_status":syncStatus})
	writeJSON(w,200,map[string]any{"ok":true,"revision":strconv.FormatInt(currentVersion,10)})
}

func (s *Server) listWorkers(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT id,name,status,capabilities_json,installed_json,metadata_json,last_seen_at,applied_version,sync_status,sync_error,created_at,revoked_at FROM workers ORDER BY created_at DESC")
	if err!=nil { writeError(w,500,"internal_error","Could not list Workers.",true); return }; defer rows.Close()
	result:=[]map[string]any{}
	cutoff:=time.Now().Add(-time.Duration(s.cfg.WorkerOfflineSecs)*time.Second)
	for rows.Next() {
		var id,name,status,capabilities,installed,metadata,syncStatus,syncError,created string
		var lastSeen,revoked sql.NullString; var applied int64
		if rows.Scan(&id,&name,&status,&capabilities,&installed,&metadata,&lastSeen,&applied,&syncStatus,&syncError,&created,&revoked)!=nil { continue }
		online:=false
		if lastSeen.Valid { if parsed,e:=time.Parse(time.RFC3339Nano,lastSeen.String); e==nil && parsed.After(cutoff) && status=="active" { online=true } }
		displayStatus:=status; if status=="active" && !online { displayStatus="offline" }
		result=append(result,map[string]any{"id":id,"name":name,"status":displayStatus,"online":online,
			"capabilities":decodeObject(capabilities),"installed":decodeObject(installed),"metadata":decodeObject(metadata),
			"last_seen_at":nullString(lastSeen),"applied_version":applied,"sync_status":syncStatus,"sync_error":syncError,
			"created_at":created,"revoked_at":nullString(revoked)})
	}
	writeJSON(w,200,map[string]any{"workers":result})
}

func (s *Server) getWorker(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id")
	var name,status,capabilities,installed,metadata,syncStatus,syncError,created string
	var lastSeen,revoked sql.NullString; var applied int64
	err:=s.db.DB.QueryRowContext(r.Context(),"SELECT name,status,capabilities_json,installed_json,metadata_json,last_seen_at,applied_version,sync_status,sync_error,created_at,revoked_at FROM workers WHERE id=?",id).
		Scan(&name,&status,&capabilities,&installed,&metadata,&lastSeen,&applied,&syncStatus,&syncError,&created,&revoked)
	if err!=nil { writeError(w,404,"worker_not_found","Worker was not found.",false); return }
	writeJSON(w,200,map[string]any{"id":id,"name":name,"status":status,"capabilities":decodeObject(capabilities),
		"installed":decodeObject(installed),"metadata":decodeObject(metadata),"last_seen_at":nullString(lastSeen),
		"applied_version":applied,"sync_status":syncStatus,"sync_error":syncError,"created_at":created,"revoked_at":nullString(revoked)})
}

func nullString(value sql.NullString) any { if value.Valid { return value.String }; return nil }

func (s *Server) revokeWorker(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id")
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE workers SET status='revoked',revoked_at=?,credential_hash='' WHERE id=? AND status='active'",
		time.Now().UTC().Format(time.RFC3339Nano),id)
	if err!=nil { writeError(w,500,"internal_error","Could not revoke Worker.",true); return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,404,"worker_not_active","Worker was not found or is already revoked.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"worker.revoked",id,nil)
	writeJSON(w,200,map[string]any{"ok":true,"worker_id":id,"revoked":true})
}

func (s *Server) rotateWorkerCredential(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id"); credential,err:=randomSecret()
	if err!=nil { writeError(w,500,"internal_error","Could not rotate Worker credential.",true); return }
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE workers SET credential_hash=? WHERE id=? AND status='active'",hashSecret(credential),id)
	if err!=nil { writeError(w,500,"internal_error","Could not rotate Worker credential.",true); return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,404,"worker_not_active","Worker was not found or is revoked.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"worker.credential_rotated",id,nil)
	writeJSON(w,200,map[string]any{"worker_id":id,"credential":credential,"credential_displayed_once":true})
}

func (s *Server) listGroups(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT g.id,g.name,g.created_at,COUNT(m.worker_id) FROM worker_groups g LEFT JOIN worker_group_members m ON m.group_id=g.id GROUP BY g.id ORDER BY g.name")
	if err!=nil { writeError(w,500,"internal_error","Could not list Worker groups.",true); return }; defer rows.Close()
	groups:=[]map[string]any{}
	for rows.Next() { var id,name,created string; var count int; if rows.Scan(&id,&name,&created,&count)==nil { groups=append(groups,map[string]any{"id":id,"name":name,"created_at":created,"worker_count":count}) } }
	writeJSON(w,200,map[string]any{"groups":groups})
}

func (s *Server) createGroup(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { Name string `json:"name"` }
	if decodeJSON(r,&input,16*1024)!=nil || requireText(input.Name,96,"name")!=nil { writeError(w,400,"invalid_group","A group name of at most 96 characters is required.",false); return }
	id,err:=randomID("grp"); if err!=nil { writeError(w,500,"internal_error","Could not create group.",true); return }
	_,err=s.db.DB.ExecContext(r.Context(),"INSERT INTO worker_groups(id,name,created_at) VALUES(?,?,?)",id,strings.TrimSpace(input.Name),time.Now().UTC().Format(time.RFC3339Nano))
	if err!=nil { writeError(w,409,"group_exists","A group with that name already exists.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"group.created",id,map[string]any{"name":input.Name})
	writeJSON(w,201,map[string]any{"id":id,"name":strings.TrimSpace(input.Name)})
}

func (s *Server) updateGroupMember(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	groupID:=r.PathValue("id")
	var input struct { WorkerID string `json:"worker_id"`; Action string `json:"action"` }
	if decodeJSON(r,&input,16*1024)!=nil || input.WorkerID=="" || (input.Action!="add" && input.Action!="remove") {
		writeError(w,400,"invalid_membership","worker_id and action (add or remove) are required.",false); return
	}
	var err error
	if input.Action=="add" {
		_,err=s.db.DB.ExecContext(r.Context(),"INSERT OR IGNORE INTO worker_group_members(worker_id,group_id,created_at) VALUES(?,?,?)",input.WorkerID,groupID,time.Now().UTC().Format(time.RFC3339Nano))
	} else {
		_,err=s.db.DB.ExecContext(r.Context(),"DELETE FROM worker_group_members WHERE worker_id=? AND group_id=?",input.WorkerID,groupID)
	}
	if err!=nil { writeError(w,404,"membership_target_not_found","Worker or group was not found.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"group.membership_"+input.Action,groupID,map[string]any{"worker_id":input.WorkerID})
	writeJSON(w,200,map[string]any{"ok":true})
}

func (s *Server) getConfig(w http.ResponseWriter,r *http.Request) {
	var version int64; var configJSON string
	_=s.db.DB.QueryRowContext(r.Context(),"SELECT version,config_json FROM desired_config WHERE id=1").Scan(&version,&configJSON)
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT version,created_by,created_at FROM config_revisions ORDER BY version DESC LIMIT 30")
	revisions:=[]map[string]any{}
	if err==nil { defer rows.Close(); for rows.Next() { var v int64; var by,at string; if rows.Scan(&v,&by,&at)==nil { revisions=append(revisions,map[string]any{"version":v,"created_by":by,"created_at":at}) } } }
	writeJSON(w,200,map[string]any{"version":version,"configuration":decodeObject(configJSON),"revisions":revisions})
}

func (s *Server) updateConfig(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { Configuration map[string]any `json:"configuration"` }
	if decodeJSON(r,&input,512*1024)!=nil || input.Configuration==nil || containsSecretValue(input.Configuration) {
		writeError(w,400,"invalid_configuration","Configuration must be a JSON object and must not contain secret values.",false); return
	}
	encoded,_:=json.Marshal(input.Configuration); var current int64
	_=s.db.DB.QueryRowContext(r.Context(),"SELECT version FROM desired_config WHERE id=1").Scan(&current)
	next:=current+1; user:=userFromContext(r)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil); if err!=nil { writeError(w,500,"internal_error","Could not update configuration.",true); return }; defer tx.Rollback()
	_,err=tx.ExecContext(r.Context(),"UPDATE desired_config SET version=?,config_json=? WHERE id=1",next,string(encoded))
	if err==nil { _,err=tx.ExecContext(r.Context(),"INSERT INTO config_revisions(version,config_json,created_by,created_at) VALUES(?,?,?,?)",next,string(encoded),user.ID,time.Now().UTC().Format(time.RFC3339Nano)) }
	if err==nil { _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1") }
	if err!=nil { writeError(w,500,"internal_error","Could not update configuration.",true); return }
	if tx.Commit()!=nil { writeError(w,500,"internal_error","Could not update configuration.",true); return }
	s.recordAudit("user",user.ID,"config.updated","global",map[string]any{"config_version":next})
	writeJSON(w,200,map[string]any{"version":next,"configuration":input.Configuration})
}

func (s *Server) rollbackConfig(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { Version int64 `json:"version"` }
	if decodeJSON(r,&input,16*1024)!=nil || input.Version<1 { writeError(w,400,"invalid_version","A positive revision version is required.",false); return }
	var contents string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT config_json FROM config_revisions WHERE version=?",input.Version).Scan(&contents); err!=nil { writeError(w,404,"revision_not_found","Configuration revision was not found.",false); return }
	var current int64; _=s.db.DB.QueryRowContext(r.Context(),"SELECT version FROM desired_config WHERE id=1").Scan(&current)
	next:=current+1; user:=userFromContext(r)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil); if err!=nil { writeError(w,500,"internal_error","Could not roll back configuration.",true); return }; defer tx.Rollback()
	_,err=tx.ExecContext(r.Context(),"UPDATE desired_config SET version=?,config_json=? WHERE id=1",next,contents)
	if err==nil { _,err=tx.ExecContext(r.Context(),"INSERT INTO config_revisions(version,config_json,created_by,created_at) VALUES(?,?,?,?)",next,contents,user.ID,time.Now().UTC().Format(time.RFC3339Nano)) }
	if err==nil { _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1") }
	if err!=nil || tx.Commit()!=nil { writeError(w,500,"internal_error","Could not roll back configuration.",true); return }
	s.recordAudit("user",user.ID,"config.rolled_back","global",map[string]any{"source_version":input.Version,"new_version":next})
	writeJSON(w,200,map[string]any{"version":next,"source_version":input.Version,"configuration":decodeObject(contents)})
}

func safeSourceURL(raw string) bool {
	if strings.TrimSpace(raw) == "" { return true }
	parsed, err := url.Parse(raw)
	if err != nil || !parsed.IsAbs() || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return false
	}
	return parsed.User == nil && parsed.RawQuery == "" && parsed.Fragment == ""
}

func containsSecretValue(value any) bool {
	switch item := value.(type) {
	case map[string]any:
		for key, child := range item {
			lower := strings.ToLower(key)
			if strings.HasSuffix(lower, "_ref") {
				continue
			}
			sensitive := lower == "token" || strings.HasSuffix(lower, "_token") || strings.HasSuffix(lower, "token") ||
				strings.Contains(lower, "password") || strings.Contains(lower, "secret") ||
				strings.Contains(lower, "credential") || strings.Contains(lower, "authorization") ||
				lower == "api_key" || strings.HasSuffix(lower, "_api_key") || strings.HasSuffix(lower, "apikey") ||
				lower == "private_key" || strings.HasSuffix(lower, "_private_key") ||
				lower == "env" || lower == "environment" || lower == "headers" ||
				lower == "header" || lower == "auth" || lower == "oauth" || lower == "authentication"
			if sensitive {
				return true
			}
			if lower == "url" || strings.HasSuffix(lower, "_url") {
				if raw, ok := child.(string); ok && !safeSourceURL(raw) {
					return true
				}
			}
			if containsSecretValue(child) {
				return true
			}
		}
	case []any:
		for _, child := range item {
			if containsSecretValue(child) {
				return true
			}
		}
	}
	return false
}

func (s *Server) listResources(w http.ResponseWriter,r *http.Request) {
	kind:=r.PathValue("kind")
	if kind!="mcp" && kind!="skill" { writeError(w,404,"resource_kind_not_found","Resource kind must be mcp or skill.",false); return }
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT id,name,version,definition_json,content_hash,source_url,created_at,updated_at FROM resource_defs WHERE kind=? ORDER BY name",kind)
	if err!=nil { writeError(w,500,"internal_error","Could not list resources.",true); return }; defer rows.Close()
	result:=[]map[string]any{}
	for rows.Next() { var id,name,definition,hash,source,created,updated string; var version int64
		if rows.Scan(&id,&name,&version,&definition,&hash,&source,&created,&updated)==nil { result=append(result,map[string]any{"id":id,"name":name,"version":version,"definition":decodeObject(definition),"sha256":hash,"source_url":source,"created_at":created,"updated_at":updated}) }
	}
	writeJSON(w,200,map[string]any{"kind":kind,"resources":result})
}

func (s *Server) putResource(w http.ResponseWriter,r *http.Request) {
	kind:=r.PathValue("kind")
	if kind!="mcp" && kind!="skill" { writeError(w,404,"resource_kind_not_found","Resource kind must be mcp or skill.",false); return }
	if !allowJSON(w,r) { return }
	var input struct { ID string `json:"id"`; Name string `json:"name"`; Definition map[string]any `json:"definition"`; Content string `json:"content"`; SourceURL string `json:"source_url"` }
	if decodeJSON(r,&input,2*1024*1024)!=nil || requireText(input.Name,160,"name")!=nil { writeError(w,400,"invalid_resource","A valid resource name and JSON body are required.",false); return }
	if input.ID=="" { id,err:=randomID(kind); if err!=nil { writeError(w,500,"internal_error","Could not create resource.",true); return }; input.ID=id }
	if len(input.ID)>128 || strings.ContainsAny(input.ID, " /\\") { writeError(w,400,"invalid_resource_id","Resource ID contains invalid characters.",false); return }
	definition:=input.Definition; if definition==nil { definition=map[string]any{} }
	if kind=="mcp" && (containsSecretValue(definition) || input.Content != "") { writeError(w,400,"secret_material_rejected","MCP definitions cannot contain inline content or secret-bearing fields. Use opaque *_ref fields for external secret references.",false); return }
	if !safeSourceURL(input.SourceURL) { writeError(w,400,"unsafe_source_url","source_url must not contain userinfo, query parameters, or fragments.",false); return }
	if kind=="skill" && (strings.TrimSpace(input.Content)=="" || len(input.Content)>1024*1024) { writeError(w,400,"invalid_skill_content","Skill content must be non-empty and no larger than 1 MiB.",false); return }
	definitionJSON,_:=json.Marshal(definition)
	digestInput:=append(append([]byte{},definitionJSON...),[]byte(input.Content)...)
	sum:=sha256.Sum256(digestInput); contentHash:=hex.EncodeToString(sum[:])
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil); if err!=nil { writeError(w,500,"internal_error","Could not save resource.",true); return }; defer tx.Rollback()
	var version int64
	err=tx.QueryRowContext(r.Context(),"SELECT COALESCE(MAX(version),0) FROM resource_versions WHERE kind=? AND resource_id=?",kind,input.ID).Scan(&version)
	if err != nil {
		writeError(w,500,"internal_error","Could not determine resource version.",true)
		return
	}
	if version == 0 {
		version=1
		_,err=tx.ExecContext(r.Context(),"INSERT INTO resource_defs(kind,id,name,version,definition_json,content_hash,source_url,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
			kind,input.ID,strings.TrimSpace(input.Name),version,string(definitionJSON),contentHash,strings.TrimSpace(input.SourceURL),now,now)
	} else {
		version++
		_,err=tx.ExecContext(r.Context(),"UPDATE resource_defs SET name=?,version=?,definition_json=?,content_hash=?,source_url=?,updated_at=? WHERE kind=? AND id=?",
			strings.TrimSpace(input.Name),version,string(definitionJSON),contentHash,strings.TrimSpace(input.SourceURL),now,kind,input.ID)
	}
	if err==nil { _,err=tx.ExecContext(r.Context(),"INSERT INTO resource_versions(kind,resource_id,version,definition_json,content,content_hash,source_url,created_at) VALUES(?,?,?,?,?,?,?,?)",kind,input.ID,version,string(definitionJSON),input.Content,contentHash,strings.TrimSpace(input.SourceURL),now) }
	if err==nil { _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1") }
	if err!=nil { writeError(w,500,"internal_error","Could not save resource.",true); return }
	if tx.Commit()!=nil { writeError(w,500,"internal_error","Could not save resource.",true); return }
	user:=userFromContext(r); s.recordAudit("user",user.ID,"resource."+kind+"_updated",input.ID,map[string]any{"version":version,"sha256":contentHash})
	writeJSON(w,201,map[string]any{"id":input.ID,"kind":kind,"version":version,"sha256":contentHash})
}

func (s *Server) rollbackResource(w http.ResponseWriter,r *http.Request) {
	kind,id:=r.PathValue("kind"),r.PathValue("id")
	if kind!="mcp" && kind!="skill" { writeError(w,404,"resource_kind_not_found","Resource kind must be mcp or skill.",false); return }
	if !allowJSON(w,r) { return }
	var input struct { Version int64 `json:"version"` }
	if decodeJSON(r,&input,16*1024)!=nil || input.Version<1 { writeError(w,400,"invalid_version","A positive resource version is required.",false); return }
	var targetDefinition,targetHash,targetSource string
	err:=s.db.DB.QueryRowContext(r.Context(),"SELECT definition_json,content_hash,source_url FROM resource_versions WHERE kind=? AND resource_id=? AND version=?",kind,id,input.Version).Scan(&targetDefinition,&targetHash,&targetSource)
	if err!=nil { writeError(w,404,"resource_version_not_found","Resource version was not found.",false); return }
	_,err=s.db.DB.ExecContext(r.Context(),"UPDATE resource_defs SET version=?,definition_json=?,content_hash=?,source_url=?,updated_at=? WHERE kind=? AND id=?",
		input.Version,targetDefinition,targetHash,targetSource,time.Now().UTC().Format(time.RFC3339Nano),kind,id)
	if err!=nil { writeError(w,404,"resource_not_found","Resource was not found.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"resource.rolled_back",id,map[string]any{"kind":kind,"version":input.Version})
	writeJSON(w,200,map[string]any{"kind":kind,"id":id,"version":input.Version})
}

func (s *Server) assignResource(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		Kind string `json:"kind"`
		ResourceID string `json:"resource_id"`
		TargetType string `json:"target_type"`
		TargetID string `json:"target_id"`
		PinnedVersion int64 `json:"pinned_version"`
	}
	if decodeJSON(r,&input,32*1024)!=nil || (input.Kind!="mcp" && input.Kind!="skill") ||
		(input.TargetType!="global" && input.TargetType!="group" && input.TargetType!="worker" && input.TargetType!="project") ||
		input.ResourceID=="" || (input.TargetType!="global" && input.TargetID=="") {
		writeError(w,400,"invalid_assignment","kind, resource_id, and a valid target are required.",false); return
	}
	if input.TargetType=="worker" {
		var exists int; if s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM workers WHERE id=?",input.TargetID).Scan(&exists)!=nil { writeError(w,404,"target_not_found","Worker target was not found.",false); return }
	}
	if input.TargetType=="group" {
		var exists int; if s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM worker_groups WHERE id=?",input.TargetID).Scan(&exists)!=nil { writeError(w,404,"target_not_found","Group target was not found.",false); return }
	}
	if input.TargetType=="project" && len(input.TargetID)>128 { writeError(w,400,"invalid_project","Project target is too long.",false); return }
	if input.PinnedVersion>0 {
		var exists int; if s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM resource_versions WHERE kind=? AND resource_id=? AND version=?",input.Kind,input.ResourceID,input.PinnedVersion).Scan(&exists)!=nil {
			writeError(w,404,"resource_version_not_found","Pinned resource version was not found.",false); return
		}
	}
	_,err:=s.db.DB.ExecContext(r.Context(),"INSERT INTO resource_assignments(kind,resource_id,target_type,target_id,pinned_version,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(kind,resource_id,target_type,target_id) DO UPDATE SET pinned_version=excluded.pinned_version,created_at=excluded.created_at",
		input.Kind,input.ResourceID,input.TargetType,input.TargetID,nullInt64(input.PinnedVersion),time.Now().UTC().Format(time.RFC3339Nano))
	if err!=nil { writeError(w,404,"resource_not_found","Resource was not found.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"resource.assigned",input.ResourceID,map[string]any{"kind":input.Kind,"target_type":input.TargetType,"target_id":input.TargetID,"pinned_version":input.PinnedVersion})
	writeJSON(w,200,map[string]any{"ok":true})
}

func (s *Server) deleteAssignment(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) { return }
	var input struct {
		Kind string `json:"kind"`
		ResourceID string `json:"resource_id"`
		TargetType string `json:"target_type"`
		TargetID string `json:"target_id"`
	}
	if decodeJSON(r, &input, 32*1024) != nil || (input.Kind != "mcp" && input.Kind != "skill") ||
		(input.TargetType != "global" && input.TargetType != "group" && input.TargetType != "worker" && input.TargetType != "project") ||
		input.ResourceID == "" || (input.TargetType != "global" && input.TargetID == "") {
		writeError(w, 400, "invalid_assignment", "kind, resource_id, and a valid target are required.", false)
		return
	}
	result, err := s.db.DB.ExecContext(r.Context(),
		"DELETE FROM resource_assignments WHERE kind=? AND resource_id=? AND target_type=? AND target_id=?",
		input.Kind, input.ResourceID, input.TargetType, input.TargetID)
	if err != nil { writeError(w, 500, "internal_error", "Could not remove resource assignment.", true); return }
	changed, _ := result.RowsAffected()
	if changed != 1 { writeError(w, 404, "assignment_not_found", "Resource assignment was not found.", false); return }
	_, _ = s.bumpControlVersion()
	user := userFromContext(r)
	s.recordAudit("user", user.ID, "resource.unassigned", input.ResourceID, map[string]any{
		"kind": input.Kind, "target_type": input.TargetType, "target_id": input.TargetID,
	})
	writeJSON(w, 200, map[string]any{"ok": true, "removed": true})
}

func (s *Server) listUsers(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT id,username,role,disabled,created_at FROM users ORDER BY username")
	if err!=nil { writeError(w,500,"internal_error","Could not list users.",true); return }; defer rows.Close()
	users:=[]map[string]any{}
	for rows.Next() { var id,username,role,created string; var disabled int; if rows.Scan(&id,&username,&role,&disabled,&created)==nil { users=append(users,map[string]any{"id":id,"username":username,"role":role,"disabled":disabled==1,"created_at":created}) } }
	writeJSON(w,200,map[string]any{"users":users})
}

func (s *Server) createUser(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { Username string `json:"username"`; Password string `json:"password"`; Role string `json:"role"` }
	if decodeJSON(r,&input,16*1024)!=nil || requireText(input.Username,64,"username")!=nil || (input.Role!="administrator" && input.Role!="operator") {
		writeError(w,400,"invalid_user","A username and role (administrator or operator) are required.",false); return
	}
	hash,err:=auth.HashPassword(input.Password); if err!=nil { writeError(w,400,"invalid_password",err.Error(),false); return }
	id,err:=randomID("usr"); if err!=nil { writeError(w,500,"internal_error","Could not create user.",true); return }
	_,err=s.db.DB.ExecContext(r.Context(),"INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?,?)",id,strings.TrimSpace(input.Username),hash,input.Role,time.Now().UTC().Format(time.RFC3339Nano))
	if err!=nil { writeError(w,409,"username_exists","A user with that username already exists.",false); return }
	user:=userFromContext(r); s.recordAudit("user",user.ID,"user.created",id,map[string]any{"username":input.Username,"role":input.Role})
	writeJSON(w,201,map[string]any{"id":id,"username":strings.TrimSpace(input.Username),"role":input.Role})
}

func (s *Server) updateUser(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { Role string `json:"role"`; Disabled *bool `json:"disabled"`; Password string `json:"password"` }
	if decodeJSON(r,&input,16*1024)!=nil { writeError(w,400,"invalid_user","Invalid user update.",false); return }
	id:=r.PathValue("id"); var role string; var disabled int
	if s.db.DB.QueryRowContext(r.Context(),"SELECT role,disabled FROM users WHERE id=?",id).Scan(&role,&disabled)!=nil { writeError(w,404,"user_not_found","User was not found.",false); return }
	newRole:=role; if input.Role!="" { newRole=input.Role }
	if newRole!="administrator" && newRole!="operator" { writeError(w,400,"invalid_role","Role must be administrator or operator.",false); return }
	newDisabled:=disabled==1; if input.Disabled!=nil { newDisabled=*input.Disabled }
	if role=="administrator" && disabled==0 && (newRole!="administrator" || newDisabled) {
		var count int; _=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM users WHERE role='administrator' AND disabled=0").Scan(&count)
		if count<=1 { writeError(w,409,"last_admin","The last active administrator cannot be demoted or disabled.",false); return }
	}
	if input.Password!="" {
		hash,err:=auth.HashPassword(input.Password); if err!=nil { writeError(w,400,"invalid_password",err.Error(),false); return }
		_,_=s.db.DB.ExecContext(r.Context(),"UPDATE users SET password_hash=? WHERE id=?",hash,id)
		_,_=s.db.DB.ExecContext(r.Context(),"DELETE FROM sessions WHERE user_id=?",id)
	}
	_,err:=s.db.DB.ExecContext(r.Context(),"UPDATE users SET role=?,disabled=? WHERE id=?",newRole,boolInt(newDisabled),id)
	if err!=nil { writeError(w,500,"internal_error","Could not update user.",true); return }
	user:=userFromContext(r); s.recordAudit("user",user.ID,"user.updated",id,map[string]any{"role":newRole,"disabled":newDisabled,"password_reset":input.Password!=""})
	writeJSON(w,200,map[string]any{"id":id,"role":newRole,"disabled":newDisabled})
}

func boolInt(value bool) int { if value { return 1 }; return 0 }

func (s *Server) listAudit(w http.ResponseWriter,r *http.Request) {
	limit:=100
	if value:=r.URL.Query().Get("limit"); value!="" { if n,err:=strconv.Atoi(value); err==nil && n>0 && n<=500 { limit=n } }
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT id,actor_type,actor_id,action,target,details_json,created_at FROM audit_events ORDER BY id DESC LIMIT ?",limit)
	if err!=nil { writeError(w,500,"internal_error","Could not read audit log.",true); return }; defer rows.Close()
	events:=[]map[string]any{}
	for rows.Next() { var id int64; var actorType,actorID,action,target,details,created string
		if rows.Scan(&id,&actorType,&actorID,&action,&target,&details,&created)==nil { events=append(events,map[string]any{"id":id,"actor_type":actorType,"actor_id":actorID,"action":action,"target":target,"details":decodeObject(details),"created_at":created}) }
	}
	writeJSON(w,200,map[string]any{"events":events})
}

func truncate(value string,max int) string { if len(value)>max { return value[:max] }; return value }
