package httpapi

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

)

type secretRecord struct {
	ID string `json:"id"`
	Name string `json:"name"`
	Description string `json:"description"`
	Version uint64 `json:"version"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
	Revoked bool `json:"revoked"`
}

func (s *Server) requireVault(w http.ResponseWriter) bool {
	if s.vault==nil || !s.vault.Available() {
		writeError(w,http.StatusServiceUnavailable,"secret_vault_unavailable","Secret storage is disabled because HARNESS_SECRET_MASTER_KEY is not configured.",false)
		return false
	}
	return true
}

func (s *Server) createSecret(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) || !s.requireVault(w) { return }
	var input struct {
		Name string `json:"name"`
		Description string `json:"description"`
		Value string `json:"value"`
	}
	if decodeJSON(r,&input,2*1024*1024)!=nil || requireText(input.Name,96,"name")!=nil ||
		len(input.Description)>512 || input.Value=="" || len(input.Value)>1024*1024 {
		writeError(w,400,"invalid_secret","A name, optional short description, and non-empty secret value are required.",false)
		return
	}
	id,err:=randomID("sec")
	if err!=nil { writeError(w,500,"internal_error","Could not create Secret Reference.",true);return }
	nonce,ciphertext,err:=s.vault.Encrypt(id,1,[]byte(input.Value))
	if err!=nil { writeError(w,400,"invalid_secret",err.Error(),false);return }
	user:=userFromContext(r)
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin secret transaction.",true);return }
	defer tx.Rollback()
	if _,err=tx.ExecContext(r.Context(),`INSERT INTO secrets(id,name,description,current_version,created_by,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?)`,id,strings.TrimSpace(input.Name),strings.TrimSpace(input.Description),1,user.ID,now,now);err!=nil {
		writeError(w,409,"secret_name_conflict","A Secret Reference with that name may already exist.",false);return
	}
	if _,err=tx.ExecContext(r.Context(),`INSERT INTO secret_versions(secret_id,version,nonce,ciphertext,created_by,created_at)
		VALUES(?,?,?,?,?,?)`,id,1,nonce,ciphertext,user.ID,now);err!=nil {
		writeError(w,500,"internal_error","Could not store encrypted secret version.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit secret record.",true);return }
	s.recordAudit("user",user.ID,"secret.created",id,map[string]any{"version":1,"encrypted_at_rest":true})
	writeJSON(w,201,secretRecord{ID:id,Name:strings.TrimSpace(input.Name),Description:strings.TrimSpace(input.Description),Version:1,CreatedAt:now,UpdatedAt:now})
}

func (s *Server) rotateSecret(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) || !s.requireVault(w) { return }
	var input struct { Value string `json:"value"` }
	if decodeJSON(r,&input,1024*1024+4096)!=nil || input.Value=="" || len(input.Value)>1024*1024 {
		writeError(w,400,"invalid_secret","A non-empty secret value up to 1 MiB is required.",false);return
	}
	id:=r.PathValue("id")
	user:=userFromContext(r)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin secret rotation.",true);return }
	defer tx.Rollback()
	var version uint64
	var revoked string
	if err=tx.QueryRowContext(r.Context(),"SELECT current_version,revoked_at FROM secrets WHERE id=?",id).Scan(&version,&revoked);err!=nil {
		if err==sql.ErrNoRows { writeError(w,404,"secret_not_found","Secret Reference was not found.",false) } else { writeError(w,500,"internal_error","Could not read Secret Reference.",true) }
		return
	}
	if revoked!="" { writeError(w,409,"secret_revoked","A revoked Secret Reference cannot be rotated.",false);return }
	version++
	nonce,ciphertext,err:=s.vault.Encrypt(id,version,[]byte(input.Value))
	if err!=nil { writeError(w,400,"invalid_secret","Secret value could not be encrypted.",false);return }
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	if _,err=tx.ExecContext(r.Context(),"INSERT INTO secret_versions(secret_id,version,nonce,ciphertext,created_by,created_at) VALUES(?,?,?,?,?,?)",id,version,nonce,ciphertext,user.ID,now);err!=nil {
		writeError(w,500,"internal_error","Could not write rotated secret version.",true);return
	}
	if _,err=tx.ExecContext(r.Context(),"UPDATE secrets SET current_version=?,updated_at=? WHERE id=?",version,now,id);err!=nil {
		writeError(w,500,"internal_error","Could not publish rotated secret version.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit secret rotation.",true);return }
	_,_=s.bumpControlVersion()
	s.recordAudit("user",user.ID,"secret.rotated",id,map[string]any{"version":version})
	writeJSON(w,200,map[string]any{"id":id,"version":strconv.FormatUint(version,10),"rotated_at":now})
}

func (s *Server) listSecrets(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT id,name,description,current_version,created_at,updated_at,revoked_at FROM secrets ORDER BY name COLLATE NOCASE`)
	if err!=nil { writeError(w,500,"internal_error","Could not list Secret References.",true);return }
	defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next() {
		var id,name,description,created,updated,revoked string
		var version uint64
		if err:=rows.Scan(&id,&name,&description,&version,&created,&updated,&revoked);err!=nil {
			writeError(w,500,"internal_error","Could not read Secret References.",true);return
		}
		items=append(items,map[string]any{
			"id":id,"name":name,"description":description,"version":strconv.FormatUint(version,10),
			"created_at":created,"updated_at":updated,"revoked":revoked!="",
		})
	}
	if err:=rows.Err();err!=nil { writeError(w,500,"internal_error","Could not read Secret References.",true);return }
	writeJSON(w,200,map[string]any{"secrets":items})
}

func (s *Server) createSecretGrant(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		ScopeKind string `json:"scope_kind"`
		ScopeID string `json:"scope_id"`
		Purpose string `json:"purpose"`
		ExpiresAt string `json:"expires_at"`
	}
	if decodeJSON(r,&input,16*1024)!=nil { writeError(w,400,"invalid_secret_grant","Grant JSON is invalid.",false);return }
	allowed:=map[string]bool{"global":true,"worker":true,"node":true,"group":true,"project":true,"team":true,"agent":true,"computer":true,"assignment":true}
	if !allowed[input.ScopeKind] || requireText(input.Purpose,64,"purpose")!=nil || len(input.ScopeID)>128 ||
		(input.ScopeKind=="global" && input.ScopeID!="") || (input.ScopeKind!="global" && requireText(input.ScopeID,128,"scope_id")!=nil) {
		writeError(w,400,"invalid_secret_grant","Grant scope kind, scope ID, or purpose is invalid.",false);return
	}
	if input.Purpose=="*" { writeError(w,400,"invalid_secret_grant","Wildcard secret purposes are not supported.",false);return }
	expiresAt:=""
	if input.ExpiresAt!="" {
		expires,err:=time.Parse(time.RFC3339Nano,input.ExpiresAt)
		if err!=nil || !expires.After(time.Now()) {
			writeError(w,400,"invalid_secret_grant","expires_at must be a future RFC3339 timestamp.",false);return
		}
		expiresAt=expires.UTC().Format(time.RFC3339Nano)
	}
	id:=r.PathValue("id")
	var revoked string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT revoked_at FROM secrets WHERE id=?",id).Scan(&revoked);err!=nil {
		writeError(w,404,"secret_not_found","Secret Reference was not found.",false);return
	}
	if revoked!="" { writeError(w,409,"secret_revoked","Cannot grant a revoked Secret Reference.",false);return }
	switch input.ScopeKind {
	case "worker":
		var exists int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM workers WHERE id=? AND status='active'",input.ScopeID).Scan(&exists);err!=nil {
			writeError(w,404,"scope_not_found","Target Worker was not found or is inactive.",false);return
		}
	case "node":
		var exists int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM nodes WHERE id=?",input.ScopeID).Scan(&exists);err!=nil {
			writeError(w,404,"scope_not_found","Target Node was not found.",false);return
		}
	case "assignment":
		var exists int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM work_assignments WHERE id=?",input.ScopeID).Scan(&exists);err!=nil {
			writeError(w,404,"scope_not_found","Target Assignment was not found.",false);return
		}
	}
	grantID,err:=randomID("grt")
	if err!=nil { writeError(w,500,"internal_error","Could not create secret grant.",true);return }
	user:=userFromContext(r)
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	_,err=s.db.DB.ExecContext(r.Context(),`INSERT INTO secret_grants(id,secret_id,scope_kind,scope_id,purpose,expires_at,created_by,created_at)
		VALUES(?,?,?,?,?,?,?,?)`,grantID,id,input.ScopeKind,input.ScopeID,input.Purpose,expiresAt,user.ID,now)
	if err!=nil { writeError(w,409,"secret_grant_conflict","A matching grant could not be created.",false);return }
	_,_=s.bumpControlVersion()
	s.recordAudit("user",user.ID,"secret.grant_created",id,map[string]any{
		"grant_id":grantID,"scope_kind":input.ScopeKind,"scope_id":input.ScopeID,"purpose":input.Purpose,"expires_at":expiresAt,
	})
	writeJSON(w,201,map[string]any{"id":grantID,"secret_ref_id":id,"scope_kind":input.ScopeKind,"scope_id":input.ScopeID,"purpose":input.Purpose,"expires_at":expiresAt})
}

func (s *Server) revokeSecretGrant(w http.ResponseWriter,r *http.Request) {
	secretID,grantID:=r.PathValue("id"),r.PathValue("grantID")
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE secret_grants SET revoked_at=? WHERE id=? AND secret_id=? AND revoked_at=''",now,grantID,secretID)
	if err!=nil { writeError(w,500,"internal_error","Could not revoke secret grant.",true);return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,404,"secret_grant_not_found","Secret grant was not found or already revoked.",false);return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"secret.grant_revoked",secretID,map[string]any{"grant_id":grantID})
	writeJSON(w,200,map[string]any{"ok":true,"revoked":true})
}

func (s *Server) revokeSecret(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id")
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE secrets SET revoked_at=?,updated_at=? WHERE id=? AND revoked_at=''",now,now,id)
	if err!=nil { writeError(w,500,"internal_error","Could not revoke Secret Reference.",true);return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,404,"secret_not_found","Secret Reference was not found or already revoked.",false);return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"secret.revoked",id,nil)
	writeJSON(w,200,map[string]any{"ok":true,"revoked":true})
}

func (s *Server) resolveWorkerSecret(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) || !s.requireVault(w) { return }
	var input struct {
		SecretRefID string `json:"secret_ref_id"`
		ModelProfileID string `json:"model_profile_id"`
		AssignmentID string `json:"assignment_id"`
		LeaseToken string `json:"lease_token"`
		Purpose string `json:"purpose"`
		ValidateOnly bool `json:"validate_only"`
	}
	if decodeJSON(r,&input,16*1024)!=nil || !strings.HasPrefix(input.SecretRefID,"sec_") || len(input.SecretRefID)>128 ||
		(input.ModelProfileID=="")== (input.AssignmentID=="") || requireText(input.Purpose,96,"purpose")!=nil {
		writeError(w,400,"invalid_secret_resolution","Secret resolution request is invalid.",false);return
	}
	workerID:=workerIDFromContext(r)
	var grantID string
	if input.ModelProfileID!="" {
		if requireText(input.ModelProfileID,128,"model_profile_id")!=nil || input.Purpose!="model_provider" {
			writeError(w,400,"invalid_secret_resolution","Provider Secret resolution scope is invalid.",false);return
		}
		var assignedSecret,assignedProfile string
		err:=s.db.DB.QueryRowContext(r.Context(),`SELECT m.id,p.secret_ref_id
			FROM worker_model_assignments a JOIN model_profiles m ON m.id=a.model_profile_id
			JOIN provider_connections p ON p.id=m.provider_connection_id
			JOIN workers w ON w.id=a.worker_id
			WHERE a.worker_id=? AND m.id=? AND w.status='active'`,workerID,input.ModelProfileID).Scan(&assignedProfile,&assignedSecret)
		if err!=nil || assignedProfile!=input.ModelProfileID || assignedSecret!=input.SecretRefID || assignedSecret=="" {
			writeError(w,403,"secret_scope_denied","This Worker is not authorized to resolve that Secret Reference for the requested model profile.",false);return
		}
		var nodeID string
		_ = s.db.DB.QueryRowContext(r.Context(),"SELECT id FROM nodes WHERE worker_id=?",workerID).Scan(&nodeID)
		err=s.db.DB.QueryRowContext(r.Context(),`SELECT g.id FROM secret_grants g JOIN secrets s ON s.id=g.secret_id
			WHERE g.secret_id=? AND s.revoked_at='' AND g.revoked_at='' AND g.purpose=?
			AND (g.expires_at='' OR g.expires_at>?)
			AND ((g.scope_kind='worker' AND g.scope_id=?) OR (g.scope_kind='node' AND g.scope_id=?))
			ORDER BY CASE g.scope_kind WHEN 'worker' THEN 0 ELSE 1 END LIMIT 1`,
			input.SecretRefID,input.Purpose,time.Now().UTC().Format(time.RFC3339Nano),workerID,nodeID).Scan(&grantID)
		if err!=nil {
			writeError(w,403,"secret_grant_missing","An explicit Worker or Node grant is required; a global eligibility grant alone does not authorize delivery.",false);return
		}
	} else {
		if !validIdentifier(input.AssignmentID,128) || !strings.HasPrefix(input.Purpose,"workload_env:") {
			writeError(w,400,"invalid_secret_resolution","Assignment Secret resolution scope is invalid.",false);return
		}
		if _,err:=s.validateAssignmentLease(r.Context(),workerID,input.AssignmentID,input.LeaseToken);err!=nil {
			writeError(w,403,"secret_assignment_scope_denied","An active Worker Assignment lease is required for workload Secret resolution.",false);return
		}
		var refsJSON string
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT secret_refs_json FROM work_assignments WHERE id=? AND assigned_worker_id=?",input.AssignmentID,workerID).Scan(&refsJSON);err!=nil {
			writeError(w,403,"secret_assignment_scope_denied","Assignment Secret Reference is unavailable to this Worker.",false);return
		}
		var refs []struct { SecretRefID string `json:"secret_ref_id"`; Purpose string `json:"purpose"` }
		if json.Unmarshal([]byte(refsJSON),&refs)!=nil { writeError(w,500,"internal_error","Could not validate Assignment Secret References.",true);return }
		declared:=false
		for _,ref:=range refs { if ref.SecretRefID==input.SecretRefID && ref.Purpose==input.Purpose { declared=true;break } }
		if !declared { writeError(w,403,"secret_assignment_scope_denied","Secret Reference was not declared by this Assignment.",false);return }
		err:=s.db.DB.QueryRowContext(r.Context(),`SELECT g.id FROM secret_grants g JOIN secrets s ON s.id=g.secret_id
			WHERE g.secret_id=? AND g.scope_kind='assignment' AND g.scope_id=? AND g.purpose=?
			AND s.revoked_at='' AND g.revoked_at='' AND (g.expires_at='' OR g.expires_at>?) LIMIT 1`,
			input.SecretRefID,input.AssignmentID,input.Purpose,time.Now().UTC().Format(time.RFC3339Nano)).Scan(&grantID)
		if err!=nil { writeError(w,403,"secret_grant_missing","An active explicit Assignment grant is required for workload Secret delivery.",false);return }
	}
	var version uint64
	var nonce,ciphertext []byte
	var revoked string
	if err:=s.db.DB.QueryRowContext(r.Context(),`SELECT s.current_version,s.revoked_at,v.nonce,v.ciphertext
		FROM secrets s JOIN secret_versions v ON v.secret_id=s.id AND v.version=s.current_version WHERE s.id=?`,input.SecretRefID).Scan(&version,&revoked,&nonce,&ciphertext);err!=nil || revoked!="" {
		writeError(w,404,"secret_not_found","Secret Reference is unavailable.",false);return
	}
	if input.ValidateOnly {
		writeJSON(w,200,map[string]any{"authorized":true,"version":strconv.FormatUint(version,10)})
		return
	}
	value,err:=s.vault.Decrypt(input.SecretRefID,version,nonce,ciphertext)
	if err!=nil { writeError(w,500,"secret_decryption_failed","Secret could not be authenticated.",false);return }
	defer func(){ for i:=range value { value[i]=0 } }()
	audit:=map[string]any{"grant_id":grantID,"purpose":input.Purpose,"version":version}
	if input.ModelProfileID!="" { audit["model_profile_id"]=input.ModelProfileID } else { audit["assignment_id"]=input.AssignmentID }
	s.recordAudit("worker",workerID,"secret.resolved",input.SecretRefID,audit)
	writeJSON(w,200,map[string]any{"value":string(value),"version":strconv.FormatUint(version,10)})
}

