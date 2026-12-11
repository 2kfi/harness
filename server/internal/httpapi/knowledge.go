package httpapi

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const maxKnowledgeBytes = 10 * 1024 * 1024

func ensureDirectory(path string) error {
	if err := os.MkdirAll(path, 0700); err != nil { return err }
	if err := os.Chmod(path, 0700); err != nil && !errors.Is(err, os.ErrPermission) { return err }
	return nil
}

func validateKnowledgeLocation(namespace, project, relPath string) (string, string, error) {
	if namespace != "RAW" && namespace != "wiki" && namespace != "AI_out" {
		return "", "", errors.New("namespace must be RAW, wiki, or AI_out")
	}
	project = strings.TrimSpace(project)
	if project != "" {
		if len(project) > 96 || strings.ContainsAny(project, "/\\") || project == "." || project == ".." || strings.Contains(project, "..") {
			return "", "", errors.New("invalid project namespace")
		}
		for _, ch := range project {
			if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '-' || ch == '_' || ch == '.') {
				return "", "", errors.New("invalid project namespace")
			}
		}
	}
	relPath = strings.TrimSpace(strings.ReplaceAll(relPath, "\\", "/"))
	if relPath == "" || len(relPath) > 512 || strings.HasPrefix(relPath, "/") || strings.Contains(relPath, ":") {
		return "", "", errors.New("invalid knowledge path")
	}
	for _, part := range strings.Split(relPath, "/") {
		if part == "" || part == "." || part == ".." { return "", "", errors.New("invalid knowledge path") }
	}
	clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(relPath)))
	if clean == "." || strings.HasPrefix(clean, "../") || filepath.IsAbs(clean) {
		return "", "", errors.New("invalid knowledge path")
	}
	return project, clean, nil
}

func atomicWrite(path string, content []byte) error {
	dir := filepath.Dir(path)
	if err := ensureDirectory(dir); err != nil { return err }
	tmp, err := os.CreateTemp(dir, ".harness-tmp-*")
	if err != nil { return err }
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0600); err != nil { tmp.Close(); return err }
	if _, err := tmp.Write(content); err != nil { tmp.Close(); return err }
	if err := tmp.Sync(); err != nil { tmp.Close(); return err }
	if err := tmp.Close(); err != nil { return err }
	return os.Rename(tmpName, path)
}

func (s *Server) storeKnowledge(namespace, project, relPath string, content []byte, createdBy string, provenance map[string]any) (map[string]any, error) {
	project, relPath, err := validateKnowledgeLocation(namespace, project, relPath)
	if err != nil { return nil, err }
	if len(content) > maxKnowledgeBytes { return nil, errors.New("knowledge file exceeds 10 MiB") }
	provenanceJSON, _ := json.Marshal(provenance)
	sum := sha256.Sum256(content)
	hash := hex.EncodeToString(sum[:])
	now := time.Now().UTC().Format(time.RFC3339Nano)
	trust, status := "untrusted", "pending"
	switch namespace {
	case "RAW": trust, status = "source", "preserved"
	case "wiki": trust, status = "curated", "approved"
	}
	tx, err := s.db.DB.Begin()
	if err != nil { return nil, err }
	defer tx.Rollback()
	var id, current int64
	err = tx.QueryRow("SELECT id,current_version FROM knowledge_files WHERE namespace=? AND project_id=? AND rel_path=?", namespace, project, relPath).Scan(&id, &current)
	if errors.Is(err, sql.ErrNoRows) {
		result, insertErr := tx.Exec("INSERT INTO knowledge_files(namespace,project_id,rel_path,current_version,trust,status,provenance_json,updated_at) VALUES(?,?,?,0,?,?,?,?)",
			namespace, project, relPath, trust, status, string(provenanceJSON), now)
		if insertErr != nil { return nil, insertErr }
		id, err = result.LastInsertId()
		if err != nil { return nil, err }
		current = 0
	} else if err != nil { return nil, err }
	version := current + 1
	storageRel := filepath.ToSlash(filepath.Join(".versions", strconv.FormatInt(id, 10), fmt.Sprintf("%d.blob", version)))
	storagePath := filepath.Join(s.cfg.KnowledgeDir, filepath.FromSlash(storageRel))
	if err := atomicWrite(storagePath, content); err != nil { return nil, err }
	_, err = tx.Exec("INSERT INTO knowledge_versions(file_id,version,content_hash,byte_size,stored_path,created_by,provenance_json,created_at) VALUES(?,?,?,?,?,?,?,?)",
		id, version, hash, len(content), storageRel, createdBy, string(provenanceJSON), now)
	if err != nil { return nil, err }
	_, err = tx.Exec("UPDATE knowledge_files SET current_version=?,trust=?,status=?,provenance_json=?,updated_at=? WHERE id=?", version, trust, status, string(provenanceJSON), now, id)
	if err != nil { return nil, err }
	if err := tx.Commit(); err != nil { return nil, err }
	logicalProject := project
	if logicalProject == "" { logicalProject = "_global" }
	logical := filepath.Join(s.cfg.KnowledgeDir, namespace, logicalProject, filepath.FromSlash(relPath))
	_ = atomicWrite(logical, content)
	_, _ = s.bumpControlVersion()
	return map[string]any{"id":id,"namespace":namespace,"project_id":project,"path":relPath,"version":version,
		"sha256":hash,"bytes":len(content),"trust":trust,"status":status,"updated_at":now}, nil
}

func (s *Server) readKnowledge(id int64, version int64) ([]byte, map[string]any, error) {
	var namespace, project, relPath, trust, status string
	var current int64
	err := s.db.DB.QueryRow("SELECT namespace,project_id,rel_path,current_version,trust,status FROM knowledge_files WHERE id=?", id).Scan(&namespace,&project,&relPath,&current,&trust,&status)
	if err != nil { return nil,nil,err }
	if version < 1 { version = current }
	var storedPath,hash,createdBy,provenance string
	var byteSize int64
	err = s.db.DB.QueryRow("SELECT stored_path,content_hash,byte_size,created_by,provenance_json FROM knowledge_versions WHERE file_id=? AND version=?",id,version).Scan(&storedPath,&hash,&byteSize,&createdBy,&provenance)
	if err != nil { return nil,nil,err }
	clean := filepath.Clean(filepath.FromSlash(storedPath))
	if filepath.IsAbs(clean) || strings.HasPrefix(clean,".."+string(filepath.Separator)) || !strings.HasPrefix(clean,".versions"+string(filepath.Separator)) {
		return nil,nil,errors.New("invalid stored knowledge path")
	}
	content,err:=os.ReadFile(filepath.Join(s.cfg.KnowledgeDir,clean))
	if err!=nil { return nil,nil,err }
	sum := sha256.Sum256(content)
	if hex.EncodeToString(sum[:]) != hash { return nil,nil,errors.New("stored knowledge content failed SHA-256 verification") }
	metadata:=map[string]any{"id":id,"namespace":namespace,"project_id":project,"path":relPath,"version":version,
		"sha256":hash,"bytes":byteSize,"trust":trust,"status":status,"created_by":createdBy,"provenance":decodeObject(provenance)}
	return content,metadata,nil
}

func (s *Server) listKnowledge(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT id,namespace,project_id,rel_path,current_version,trust,status,provenance_json,updated_at FROM knowledge_files ORDER BY namespace,project_id,rel_path")
	if err!=nil { writeError(w,500,"internal_error","Could not list shared knowledge.",true); return }; defer rows.Close()
	files:=[]map[string]any{}
	for rows.Next() {
		var id,version int64; var namespace,project,relPath,trust,status,provenance,updated string
		if rows.Scan(&id,&namespace,&project,&relPath,&version,&trust,&status,&provenance,&updated)==nil {
			files=append(files,map[string]any{"id":id,"namespace":namespace,"project_id":project,"path":relPath,"version":version,"trust":trust,"status":status,"provenance":decodeObject(provenance),"updated_at":updated})
		}
	}
	writeJSON(w,200,map[string]any{"files":files})
}

func (s *Server) putKnowledge(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		Namespace string `json:"namespace"`
		ProjectID string `json:"project_id"`
		Path string `json:"path"`
		Content string `json:"content"`
		Provenance map[string]any `json:"provenance"`
	}
	if err:=decodeJSON(r,&input,maxKnowledgeBytes+1024); err!=nil { writeError(w,400,"invalid_knowledge","Invalid knowledge payload or file too large.",false); return }
	user:=userFromContext(r)
	result,err:=s.storeKnowledge(input.Namespace,input.ProjectID,input.Path,[]byte(input.Content),user.ID,input.Provenance)
	if err!=nil { writeError(w,400,"knowledge_rejected",err.Error(),false); return }
	s.recordAudit("user",user.ID,"knowledge.file_written",input.Namespace+":"+input.ProjectID+":"+input.Path,map[string]any{"file_id":result["id"],"version":result["version"]})
	writeJSON(w,201,result)
}

func (s *Server) setKnowledgeAccess(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		WorkerID string `json:"worker_id"`
		Namespace string `json:"namespace"`
		ProjectID string `json:"project_id"`
		CanRead bool `json:"can_read"`
		CanPropose bool `json:"can_propose"`
	}
	if decodeJSON(r,&input,16*1024)!=nil || input.WorkerID=="" || (input.Namespace!="RAW" && input.Namespace!="wiki" && input.Namespace!="AI_out") {
		writeError(w,400,"invalid_knowledge_access","worker_id and a valid namespace are required.",false); return
	}
	project,_,err:=validateKnowledgeLocation(input.Namespace,input.ProjectID,"access-marker")
	if err!=nil { writeError(w,400,"invalid_project",err.Error(),false); return }
	if input.CanPropose && input.Namespace!="AI_out" { writeError(w,400,"invalid_permission","Workers may propose content only into AI_out.",false); return }
	_,err=s.db.DB.ExecContext(r.Context(),"INSERT INTO knowledge_access(worker_id,namespace,project_id,can_read,can_propose,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(worker_id,namespace,project_id) DO UPDATE SET can_read=excluded.can_read,can_propose=excluded.can_propose",
		input.WorkerID,input.Namespace,project,boolInt(input.CanRead),boolInt(input.CanPropose),time.Now().UTC().Format(time.RFC3339Nano))
	if err!=nil { writeError(w,404,"worker_not_found","Worker was not found.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"knowledge.access_updated",input.WorkerID,map[string]any{"namespace":input.Namespace,"project_id":project,"can_read":input.CanRead,"can_propose":input.CanPropose})
	writeJSON(w,200,map[string]any{"ok":true})
}

func (s *Server) workerKnowledgeList(w http.ResponseWriter,r *http.Request) {
	workerID:=workerIDFromContext(r)
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT f.id,f.namespace,f.project_id,f.rel_path,f.current_version,f.trust,f.status,f.updated_at FROM knowledge_files f JOIN knowledge_access a ON a.namespace=f.namespace AND a.project_id=f.project_id WHERE a.worker_id=? AND a.can_read=1 ORDER BY f.namespace,f.project_id,f.rel_path",workerID)
	if err!=nil { writeError(w,500,"internal_error","Could not list Worker knowledge.",true); return }; defer rows.Close()
	files:=[]map[string]any{}
	for rows.Next() {
		var id,version int64; var namespace,project,path,trust,status,updated string
		if rows.Scan(&id,&namespace,&project,&path,&version,&trust,&status,&updated)==nil {
			files=append(files,map[string]any{"id":id,"namespace":namespace,"project_id":project,"path":path,"version":version,"trust":trust,"status":status,"updated_at":updated})
		}
	}
	writeJSON(w,200,map[string]any{"files":files})
}

func (s *Server) workerKnowledgeRead(w http.ResponseWriter,r *http.Request) {
	namespace,project,relPath:=r.URL.Query().Get("namespace"),r.URL.Query().Get("project_id"),r.URL.Query().Get("path")
	project,relPath,err:=validateKnowledgeLocation(namespace,project,relPath)
	if err!=nil { writeError(w,400,"invalid_knowledge_path",err.Error(),false); return }
	var canRead int
	err=s.db.DB.QueryRowContext(r.Context(),"SELECT can_read FROM knowledge_access WHERE worker_id=? AND namespace=? AND project_id=?",workerIDFromContext(r),namespace,project).Scan(&canRead)
	if err!=nil || canRead!=1 { writeError(w,403,"knowledge_access_denied","Worker is not assigned this knowledge namespace.",false); return }
	var id int64
	if err=s.db.DB.QueryRowContext(r.Context(),"SELECT id FROM knowledge_files WHERE namespace=? AND project_id=? AND rel_path=?",namespace,project,relPath).Scan(&id); err!=nil {
		writeError(w,404,"knowledge_file_not_found","Knowledge file was not found.",false); return
	}
	content,metadata,err:=s.readKnowledge(id,0)
	if err!=nil { writeError(w,500,"knowledge_read_failed","Could not read knowledge file.",true); return }
	metadata["content"]=string(content)
	writeJSON(w,200,metadata)
}

func (s *Server) workerKnowledgeProposal(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		ProjectID string `json:"project_id"`
		Path string `json:"path"`
		Content string `json:"content"`
		Provenance map[string]any `json:"provenance"`
	}
	if err:=decodeJSON(r,&input,maxKnowledgeBytes+1024); err!=nil { writeError(w,400,"invalid_knowledge","Invalid proposal payload or file too large.",false); return }
	project,path,err:=validateKnowledgeLocation("AI_out",input.ProjectID,input.Path)
	if err!=nil { writeError(w,400,"invalid_knowledge_path",err.Error(),false); return }
	var canPropose int
	err=s.db.DB.QueryRowContext(r.Context(),"SELECT can_propose FROM knowledge_access WHERE worker_id=? AND namespace='AI_out' AND project_id=?",workerIDFromContext(r),project).Scan(&canPropose)
	if err!=nil || canPropose!=1 { writeError(w,403,"knowledge_proposal_denied","Worker is not allowed to submit proposals to this project.",false); return }
	workerID:=workerIDFromContext(r)
	provenance:=input.Provenance
	if provenance==nil { provenance=map[string]any{} }
	provenance["worker_id"]=workerID
	provenance["submitted_at"]=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.storeKnowledge("AI_out",project,path,[]byte(input.Content),workerID,provenance)
	if err!=nil { writeError(w,400,"knowledge_rejected",err.Error(),false); return }
	s.recordAudit("worker",workerID,"knowledge.proposal_submitted",project+":"+path,map[string]any{"file_id":result["id"]})
	writeJSON(w,201,result)
}

func (s *Server) promoteKnowledge(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	id,err:=strconv.ParseInt(r.PathValue("id"),10,64)
	if err!=nil || id<1 { writeError(w,400,"invalid_file_id","A valid knowledge file ID is required.",false); return }
	var input struct { DestinationPath string `json:"destination_path"` }
	if decodeJSON(r,&input,16*1024)!=nil { writeError(w,400,"invalid_request","Invalid promotion payload.",false); return }
	var namespace,project,sourcePath string
	err=s.db.DB.QueryRowContext(r.Context(),"SELECT namespace,project_id,rel_path FROM knowledge_files WHERE id=?",id).Scan(&namespace,&project,&sourcePath)
	if err!=nil || namespace!="AI_out" { writeError(w,404,"proposal_not_found","AI_out proposal was not found.",false); return }
	content,metadata,err:=s.readKnowledge(id,0)
	if err!=nil { writeError(w,500,"knowledge_read_failed","Could not read proposal content.",true); return }
	dest:=strings.TrimSpace(input.DestinationPath)
	if dest=="" { dest=sourcePath }
	user:=userFromContext(r)
	provenance:=map[string]any{"promoted_from_file_id":id,"source_namespace":"AI_out","source_version":metadata["version"],"approved_by":user.ID,"approved_at":time.Now().UTC().Format(time.RFC3339Nano),"source_provenance":metadata["provenance"]}
	result,err:=s.storeKnowledge("wiki",project,dest,content,user.ID,provenance)
	if err!=nil { writeError(w,400,"promotion_rejected",err.Error(),false); return }
	_,_=s.db.DB.ExecContext(r.Context(),"UPDATE knowledge_files SET status='promoted' WHERE id=?",id)
	s.recordAudit("user",user.ID,"knowledge.proposal_promoted",strconv.FormatInt(id,10),map[string]any{"wiki_file_id":result["id"]})
	writeJSON(w,201,map[string]any{"promoted":true,"source_file_id":id,"wiki_file":result})
}
