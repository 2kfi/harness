package httpapi

import (
	"net/http"
	"regexp"
	"time"
)

var labelNamePattern = regexp.MustCompile("^[A-Za-z0-9_.-]{1,64}$")

func (s *Server) getWorkerLabels(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rows, err := s.db.DB.QueryContext(r.Context(),
		"SELECT label,value FROM worker_labels WHERE worker_id=? ORDER BY label", id)
	if err != nil {
		writeError(w, 500, "internal_error", "Could not read Worker labels.", true)
		return
	}
	defer rows.Close()
	labels := map[string]string{}
	for rows.Next() {
		var key, value string
		if rows.Scan(&key, &value) == nil {
			labels[key] = value
		}
	}
	var exists int
	if err := s.db.DB.QueryRowContext(r.Context(), "SELECT 1 FROM workers WHERE id=?", id).Scan(&exists); err != nil {
		writeError(w, 404, "worker_not_found", "Worker was not found.", false)
		return
	}
	writeJSON(w, 200, map[string]any{"worker_id": id, "labels": labels})
}

func (s *Server) setWorkerLabels(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w, r) { return }
	var input struct {
		Labels map[string]string `json:"labels"`
	}
	if decodeJSON(r, &input, 32*1024) != nil || input.Labels == nil || len(input.Labels) > 64 {
		writeError(w, 400, "invalid_labels", "labels must be a JSON object containing at most 64 entries.", false)
		return
	}
	for key, value := range input.Labels {
		if !labelNamePattern.MatchString(key) || len(value) > 128 {
			writeError(w, 400, "invalid_label", "Label keys must use letters, numbers, dot, underscore or dash (max 64); values are limited to 128 characters.", false)
			return
		}
	}
	id := r.PathValue("id")
	tx, err := s.db.DB.BeginTx(r.Context(), nil)
	if err != nil { writeError(w, 500, "internal_error", "Could not update Worker labels.", true); return }
	defer tx.Rollback()
	var exists int
	if err := tx.QueryRowContext(r.Context(), "SELECT 1 FROM workers WHERE id=?", id).Scan(&exists); err != nil {
		writeError(w, 404, "worker_not_found", "Worker was not found.", false)
		return
	}
	if _, err := tx.ExecContext(r.Context(), "DELETE FROM worker_labels WHERE worker_id=?", id); err != nil {
		writeError(w, 500, "internal_error", "Could not update Worker labels.", true)
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for key, value := range input.Labels {
		if _, err := tx.ExecContext(r.Context(), "INSERT INTO worker_labels(worker_id,label,value,updated_at) VALUES(?,?,?,?)", id, key, value, now); err != nil {
			writeError(w, 500, "internal_error", "Could not update Worker labels.", true)
			return
		}
	}
	if _, err := tx.ExecContext(r.Context(), "UPDATE control_state SET version=version+1 WHERE id=1"); err != nil {
		writeError(w, 500, "internal_error", "Could not update Worker labels.", true)
		return
	}
	if err := tx.Commit(); err != nil {
		writeError(w, 500, "internal_error", "Could not update Worker labels.", true)
		return
	}
	user := userFromContext(r)
	s.recordAudit("user", user.ID, "worker.labels_updated", id, map[string]any{"label_count": len(input.Labels)})
	writeJSON(w, 200, map[string]any{"worker_id": id, "labels": input.Labels})
}
