package httpapi

import (
	"net/http"
	"strings"
	"time"
)

func (s *Server) updateWorkerProject(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) { return }
	var input struct {
		ProjectID string `json:"project_id"`
		Action string `json:"action"`
	}
	if decodeJSON(r, &input, 16*1024) != nil || input.Action != "add" && input.Action != "remove" {
		writeError(w, 400, "invalid_project_assignment", "project_id and action (add or remove) are required.", false)
		return
	}
	project, _, err := validateKnowledgeLocation("wiki", strings.TrimSpace(input.ProjectID), "project-marker")
	if err != nil || project == "" {
		writeError(w, 400, "invalid_project", "A valid, non-empty project_id is required.", false)
		return
	}
	workerID := r.PathValue("id")
	if input.Action == "add" {
		_, err = s.db.DB.ExecContext(r.Context(), "INSERT OR IGNORE INTO worker_projects(worker_id,project_id,created_at) VALUES(?,?,?)",
			workerID, project, time.Now().UTC().Format(time.RFC3339Nano))
	} else {
		_, err = s.db.DB.ExecContext(r.Context(), "DELETE FROM worker_projects WHERE worker_id=? AND project_id=?", workerID, project)
	}
	if err != nil {
		writeError(w, 404, "worker_not_found", "Worker was not found.", false)
		return
	}
	_, _ = s.bumpControlVersion()
	user := userFromContext(r)
	s.recordAudit("user", user.ID, "worker.project_"+input.Action, workerID, map[string]any{"project_id": project})
	writeJSON(w, 200, map[string]any{"ok": true, "worker_id": workerID, "project_id": project})
}
