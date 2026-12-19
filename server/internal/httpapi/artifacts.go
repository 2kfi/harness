package httpapi

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"
)

const (
	maxWorkArtifactBytes = 32 << 20
	workArtifactRetention = 30 * 24 * time.Hour
)

func validWorkArtifactPath(value string) bool {
	if value==""||len(value)>512||strings.ContainsAny(value,"\\\\\r\n\x00")||path.IsAbs(value){return false}
	clean:=path.Clean(value)
	return clean==value&&strings.HasPrefix(clean,"AI_out/")&&clean!="AI_out/.."&&clean!="AI_out/."
}

func (s *Server) purgeExpiredWorkArtifacts(r *http.Request) {
	_,_=s.db.DB.ExecContext(r.Context(),"DELETE FROM work_artifacts WHERE retention_until<>'' AND retention_until<=?",time.Now().UTC().Format(time.RFC3339Nano))
}

func (s *Server) uploadWorkArtifact(w http.ResponseWriter,r *http.Request) {
	workerID:=workerIDFromContext(r)
	assignmentID:=r.PathValue("id")
	leaseToken:=r.Header.Get("X-Harness-Assignment-Lease")
	if leaseToken==""||len(leaseToken)>256{
		writeError(w,400,"artifact_lease_required","A current Assignment lease is required for artifact upload.",false);return
	}
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,leaseToken)
	if err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}
	var assignmentState string
	if err=s.db.DB.QueryRowContext(r.Context(),"SELECT state FROM work_assignments WHERE id=? AND assigned_worker_id=?",assignmentID,workerID).Scan(&assignmentState);err!=nil||assignmentState!="running"{
		writeError(w,409,"artifact_assignment_not_running","Artifacts can only be uploaded by the Worker running the active Assignment.",false);return
	}

	name:=strings.TrimSpace(r.Header.Get("X-Harness-Artifact-Name"))
	mediaType:=strings.TrimSpace(r.Header.Get("X-Harness-Artifact-Media-Type"))
	relativePath:=r.Header.Get("X-Harness-Artifact-Path")
	expectedHash:=strings.ToLower(strings.TrimSpace(r.Header.Get("X-Harness-Artifact-SHA256")))
	expectedSize:=r.Header.Get("X-Harness-Artifact-Size")
	if requireText(name,200,"artifact.name")!=nil||strings.ContainsAny(name,"/\\\\\r\n\x00")||
		!validWorkArtifactPath(relativePath)||len(mediaType)>128||strings.ContainsAny(mediaType,"\r\n\x00"){
		writeError(w,400,"invalid_artifact_metadata","Artifact name, media type and safe AI_out-relative path are required.",false);return
	}
	if _,_,err:=mime.ParseMediaType(mediaType);err!=nil{
		writeError(w,400,"invalid_artifact_media_type","Artifact media type is invalid.",false);return
	}
	if len(expectedHash)!=64{
		writeError(w,400,"invalid_artifact_checksum","Artifact SHA-256 checksum is required.",false);return
	}
	if _,err:=hex.DecodeString(expectedHash);err!=nil{
		writeError(w,400,"invalid_artifact_checksum","Artifact SHA-256 checksum must be hexadecimal.",false);return
	}
	if r.ContentLength>maxWorkArtifactBytes{
		writeError(w,413,"artifact_too_large","Artifact exceeds the 32 MiB per-file limit.",false);return
	}
	body,err:=io.ReadAll(io.LimitReader(r.Body,maxWorkArtifactBytes+1))
	if err!=nil{writeError(w,400,"artifact_read_failed","Artifact content could not be read.",false);return}
	if len(body)==0||len(body)>maxWorkArtifactBytes{
		writeError(w,413,"artifact_size_invalid","Artifact must contain between 1 byte and 32 MiB.",false);return
	}
	if expectedSize!=""&&expectedSize!=fmt.Sprint(len(body)){
		writeError(w,400,"artifact_size_mismatch","Artifact content length does not match the declared size.",false);return
	}
	sum:=sha256.Sum256(body)
	actualHash:=hex.EncodeToString(sum[:])
	if actualHash!=expectedHash{
		writeError(w,400,"artifact_checksum_mismatch","Artifact SHA-256 verification failed.",false);return
	}

	now:=time.Now().UTC()
	retentionUntil:=now.Add(workArtifactRetention).Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil{writeError(w,500,"internal_error","Could not begin artifact transaction.",true);return}
	defer tx.Rollback()
	var workspaceID,teamID,agentID string
	if err=tx.QueryRowContext(r.Context(),`SELECT a.workspace_id,a.team_id,r.agent_id
		FROM work_assignments a JOIN work_runs r ON r.assignment_id=a.id AND r.attempt=a.attempt
		WHERE a.id=? AND a.assigned_worker_id=? AND r.id=? AND r.worker_id=?`,assignmentID,workerID,runID,workerID).Scan(&workspaceID,&teamID,&agentID);err!=nil{
		writeError(w,403,"artifact_scope_invalid","Artifact is not associated with the current Assignment Run.",false);return
	}
	var version int
	if err=tx.QueryRowContext(r.Context(),"SELECT COALESCE(MAX(version),0)+1 FROM work_artifacts WHERE assignment_id=? AND relative_path=?",assignmentID,relativePath).Scan(&version);err!=nil{
		writeError(w,500,"internal_error","Could not determine artifact version.",true);return
	}
	artifactID,err:=randomID("art")
	if err!=nil{writeError(w,500,"internal_error","Could not create artifact identity.",true);return}
	provenance:=map[string]any{
		"worker_id":workerID,"run_id":runID,"assignment_id":assignmentID,
		"agent_id":agentID,"workspace_id":workspaceID,"team_id":teamID,
		"checksum_verified":true,"storage":"sqlite_blob",
	}
	_,err=tx.ExecContext(r.Context(),`INSERT INTO work_artifacts(
		id,assignment_id,run_id,worker_id,name,media_type,relative_path,checksum_sha256,size_bytes,
		provenance_json,created_at,workspace_id,owner_agent_id,team_id,version,state,retention_until
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`,
		artifactID,assignmentID,runID,workerID,name,mediaType,relativePath,actualHash,len(body),jsonBytes(provenance),
		now.Format(time.RFC3339Nano),workspaceID,agentID,teamID,version,retentionUntil)
	if err!=nil{writeError(w,500,"internal_error","Could not persist artifact metadata.",true);return}
	if _,err=tx.ExecContext(r.Context(),"INSERT INTO work_artifact_blobs(artifact_id,content,created_at) VALUES(?,?,?)",artifactID,body,now.Format(time.RFC3339Nano));err!=nil{
		writeError(w,500,"internal_error","Could not persist artifact content.",true);return
	}
	if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"artifact-upload:"+artifactID,"artifact.uploaded","worker",workerID,map[string]any{
		"artifact_id":artifactID,"name":name,"relative_path":relativePath,"version":version,"size_bytes":len(body),"checksum_sha256":actualHash,
	});err!=nil{writeError(w,500,"internal_error","Could not record artifact upload event.",true);return}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit artifact upload.",true);return}
	s.recordAudit("worker",workerID,"artifact.uploaded",artifactID,map[string]any{"assignment_id":assignmentID,"run_id":runID,"version":version,"size_bytes":len(body),"checksum_sha256":actualHash})
	writeJSON(w,201,map[string]any{
		"id":artifactID,"assignment_id":assignmentID,"run_id":runID,"workspace_id":workspaceID,
		"owner_agent_id":agentID,"team_id":teamID,"name":name,"media_type":mediaType,
		"relative_path":relativePath,"version":version,"checksum_sha256":actualHash,"size_bytes":len(body),
		"state":"available","retention_until":retentionUntil,
	})
}

func (s *Server) workerDownloadArtifact(w http.ResponseWriter,r *http.Request) {
	s.purgeExpiredWorkArtifacts(r)
	workerID:=workerIDFromContext(r)
	artifactID:=r.PathValue("id")
	var assignmentID,ownerWorker,workspaceID,ownerAgent,name,mediaType,relativePath,checksum,retentionUntil string
	var size int64
	var content []byte
	err:=s.db.DB.QueryRowContext(r.Context(),`SELECT a.assignment_id,a.worker_id,a.workspace_id,a.owner_agent_id,a.name,a.media_type,a.relative_path,
		a.checksum_sha256,a.size_bytes,a.retention_until,b.content
		FROM work_artifacts a JOIN work_artifact_blobs b ON b.artifact_id=a.id
		WHERE a.id=? AND a.state='available'`,artifactID).Scan(&assignmentID,&ownerWorker,&workspaceID,&ownerAgent,&name,&mediaType,&relativePath,&checksum,&size,&retentionUntil,&content)
	if err==sql.ErrNoRows{writeError(w,404,"artifact_not_found","Artifact content is unavailable.",false);return}
	if err!=nil{writeError(w,500,"internal_error","Could not read artifact content.",true);return}
	if retentionUntil!=""{
		expires,e:=time.Parse(time.RFC3339Nano,retentionUntil)
		if e!=nil||!expires.After(time.Now().UTC()){
			_,_=s.db.DB.ExecContext(r.Context(),"DELETE FROM work_artifacts WHERE id=?",artifactID)
			writeError(w,410,"artifact_expired","Artifact retention period has expired.",false);return
		}
	}
	authorized:=false
	if workspaceID==""&&ownerWorker==workerID{
		var ownerActive int
		_=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agents WHERE id=? AND home_worker_id=? AND state='active'",ownerAgent,workerID).Scan(&ownerActive)
		authorized=ownerActive==1
	}
	if workspaceID!=""{
		rows,e:=s.db.DB.QueryContext(r.Context(),"SELECT id FROM agents WHERE home_worker_id=? AND state='active' ORDER BY id",workerID)
		if e!=nil{writeError(w,500,"internal_error","Could not inspect Worker artifact access.",true);return}
		agentIDs:=[]string{}
		for rows.Next(){var id string;if rows.Scan(&id)==nil{agentIDs=append(agentIDs,id)}}
		rowsErr:=rows.Err();_=rows.Close()
		if rowsErr!=nil{writeError(w,500,"internal_error","Could not inspect Worker artifact access.",true);return}
		for _,agentID:=range agentIDs{if s.agentHasWorkspaceAccess(r.Context(),agentID,workspaceID){authorized=true;break}}
	}
	if !authorized{
		writeError(w,403,"artifact_access_denied","This Worker has no active Agent with access to the Artifact Workspace.",false);return
	}
	sum:=sha256.Sum256(content)
	if hex.EncodeToString(sum[:])!=checksum||int64(len(content))!=size{
		writeError(w,500,"artifact_integrity_failed","Stored artifact content failed integrity verification.",false);return
	}
	w.Header().Set("Content-Type",mediaType)
	w.Header().Set("Content-Length",fmt.Sprint(len(content)))
	w.Header().Set("X-Harness-Artifact-Name",name)
	w.Header().Set("X-Harness-Artifact-Media-Type",mediaType)
	w.Header().Set("X-Harness-Artifact-Path",relativePath)
	w.Header().Set("X-Harness-Artifact-ID",artifactID)
	w.Header().Set("X-Harness-Artifact-SHA256",checksum)
	w.Header().Set("X-Harness-Artifact-Version",func()string{
		var version int
		_=s.db.DB.QueryRowContext(r.Context(),"SELECT version FROM work_artifacts WHERE id=?",artifactID).Scan(&version)
		return fmt.Sprint(version)
	}())
	w.Header().Set("Content-Disposition",mime.FormatMediaType("attachment",map[string]string{"filename":name}))
	w.WriteHeader(http.StatusOK)
	_,_=w.Write(content)
}

func (s *Server) listAdminWorkArtifacts(w http.ResponseWriter,r *http.Request) {
	s.purgeExpiredWorkArtifacts(r)
	limit:=100
	if raw:=r.URL.Query().Get("limit");raw!=""{
		var n int
		if _,err:=fmt.Sscanf(raw,"%d",&n);err!=nil||n<1||n>500{writeError(w,400,"invalid_limit","limit must be between 1 and 500.",false);return}
		limit=n
	}
	assignmentID:=r.URL.Query().Get("assignment_id")
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT id,assignment_id,run_id,worker_id,workspace_id,owner_agent_id,team_id,name,media_type,
		relative_path,checksum_sha256,size_bytes,version,state,retention_until,created_at
		FROM work_artifacts WHERE (?='' OR assignment_id=?) ORDER BY created_at DESC,id DESC LIMIT ?`,assignmentID,assignmentID,limit)
	if err!=nil{writeError(w,500,"internal_error","Could not list artifacts.",true);return}
	defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next(){
		var id,assignment,run,worker,workspace,agent,team,name,mediaType,relative,checksum,state,retention,created string
		var size int64
		var version int
		if err=rows.Scan(&id,&assignment,&run,&worker,&workspace,&agent,&team,&name,&mediaType,&relative,&checksum,&size,&version,&state,&retention,&created);err!=nil{
			writeError(w,500,"internal_error","Could not read artifact metadata.",true);return
		}
		items=append(items,map[string]any{"id":id,"assignment_id":assignment,"run_id":run,"worker_id":worker,"workspace_id":workspace,
			"owner_agent_id":agent,"team_id":team,"name":name,"media_type":mediaType,"relative_path":relative,
			"checksum_sha256":checksum,"size_bytes":size,"version":version,"state":state,"retention_until":retention,"created_at":created})
	}
	if err=rows.Err();err!=nil{writeError(w,500,"internal_error","Could not read artifact metadata.",true);return}
	writeJSON(w,200,map[string]any{"artifacts":items})
}

func (s *Server) deleteAdminWorkArtifact(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id")
	result,err:=s.db.DB.ExecContext(r.Context(),"DELETE FROM work_artifacts WHERE id=?",id)
	if err!=nil{writeError(w,500,"internal_error","Could not delete artifact.",true);return}
	changed,_:=result.RowsAffected()
	if changed!=1{writeError(w,404,"artifact_not_found","Artifact was not found.",false);return}
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"artifact.deleted",id,map[string]any{})
	writeJSON(w,200,map[string]any{"id":id,"deleted":true})
}
