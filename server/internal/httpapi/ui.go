package httpapi

import (
	"database/sql"
	"embed"
	"encoding/json"
	"html/template"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed templates/*.html
var uiFiles embed.FS

type pageData struct {
	Title       string
	Username    string
	Role        string
	CSRF        string
	Active      string
	Columns     []string
	Rows        [][]string
	Summary     []string
	Detail      string
	ShowToken   bool
	ShowGroup   bool
	WorkerID    string
}

func (s *Server) uiHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.URL.Path == "/ui/login" {
		s.renderLogin(w)
		return
	}
	user, ok := s.uiSession(r)
	if !ok {
		http.Redirect(w, r, "/ui/login", http.StatusSeeOther)
		return
	}
	data, err := s.makePage(r.URL.Path, user)
	if err != nil {
		writeError(w, 500, "ui_error", "Could not load this administration page.", true)
		return
	}
	tmpl, err := template.ParseFS(uiFiles, "templates/page.html")
	if err != nil { http.Error(w, "UI unavailable", 500); return }
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := tmpl.Execute(w, data); err != nil { return }
}

func (s *Server) renderLogin(w http.ResponseWriter) {
	tmpl, err := template.ParseFS(uiFiles, "templates/login.html")
	if err != nil { http.Error(w, "UI unavailable", 500); return }
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = tmpl.Execute(w, nil)
}

func (s *Server) uiSession(r *http.Request) (User, bool) {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil || cookie.Value == "" { return User{}, false }
	var user User
	var expires string
	err = s.db.DB.QueryRowContext(r.Context(),
		"SELECT u.id,u.username,u.role,s.csrf_token,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND u.disabled=0",
		hashSecret(cookie.Value)).Scan(&user.ID,&user.Username,&user.Role,&user.CSRF,&expires)
	if err != nil { return User{}, false }
	expiry, err := time.Parse(time.RFC3339Nano, expires)
	if err != nil || time.Now().After(expiry) { return User{}, false }
	return user, true
}

func (s *Server) makePage(path string, user User) (pageData,error) {
	key := strings.TrimPrefix(strings.TrimSuffix(path,"/"),"/ui/")
	if key == "" { key = "dashboard" }
	data:=pageData{Title:"Dashboard",Username:user.Username,Role:user.Role,CSRF:user.CSRF,Active:key}
	switch {
	case key=="dashboard":
		data.Summary = []string{}
		var workers, online, groups, mcp, skills, proposals, users int
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM workers WHERE status='active'").Scan(&workers)
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM workers WHERE status='active' AND last_seen_at>=?",time.Now().Add(-time.Duration(s.cfg.WorkerOfflineSecs)*time.Second).UTC().Format(time.RFC3339Nano)).Scan(&online)
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM worker_groups").Scan(&groups)
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM resource_defs WHERE kind='mcp'").Scan(&mcp)
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM resource_defs WHERE kind='skill'").Scan(&skills)
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM knowledge_files WHERE namespace='AI_out' AND status='pending'").Scan(&proposals)
		_ = s.db.DB.QueryRow("SELECT COUNT(*) FROM users WHERE disabled=0").Scan(&users)
		data.Summary=[]string{strconv.Itoa(workers)+" active Workers",strconv.Itoa(online)+" online",strconv.Itoa(groups)+" groups",strconv.Itoa(mcp)+" MCP definitions",strconv.Itoa(skills)+" skills",strconv.Itoa(proposals)+" pending AI_out proposals",strconv.Itoa(users)+" active users"}
		data.Columns=[]string{"Worker","Status","Last heartbeat","Applied version","Sync"}
		rows,err:=s.db.DB.Query("SELECT id,name,status,last_seen_at,applied_version,sync_status FROM workers ORDER BY created_at DESC LIMIT 10")
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var id,name,status,sync string; var last sql.NullString; var version int64; if rows.Scan(&id,&name,&status,&last,&version,&sync)==nil { seen:="never"; if last.Valid { seen=last.String }; data.Rows=append(data.Rows,[]string{name,status,seen,strconv.FormatInt(version,10),sync}) } }
	case key=="workers":
		data.Title="Worker inventory"; data.ShowToken=true
		data.Columns=[]string{"Name","ID","Status","Last heartbeat","Applied","Sync"}
		rows,err:=s.db.DB.Query("SELECT id,name,status,last_seen_at,applied_version,sync_status FROM workers ORDER BY created_at DESC")
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var id,name,status,sync string; var last sql.NullString; var version int64; if rows.Scan(&id,&name,&status,&last,&version,&sync)==nil { seen:="never"; if last.Valid { seen=last.String }; data.Rows=append(data.Rows,[]string{name,id,status,seen,strconv.FormatInt(version,10),sync}) } }
	case strings.HasPrefix(key,"workers/"):
		id:=strings.TrimPrefix(key,"workers/")
		data.Title="Worker details"; data.WorkerID=id
		var name,status,caps,installed,metadata,syncStatus,syncError,created string; var last sql.NullString; var version int64
		err:=s.db.DB.QueryRow("SELECT name,status,capabilities_json,installed_json,metadata_json,last_seen_at,applied_version,sync_status,sync_error,created_at FROM workers WHERE id=?",id).
			Scan(&name,&status,&caps,&installed,&metadata,&last,&version,&syncStatus,&syncError,&created)
		if err!=nil { return data,err }
		detail:=map[string]any{"id":id,"name":name,"status":status,"capabilities":decodeObject(caps),"installed":decodeObject(installed),"metadata":decodeObject(metadata),"last_seen_at":last.String,"applied_version":version,"sync_status":syncStatus,"sync_error":syncError,"created_at":created}
		encoded,_:=json.MarshalIndent(detail,"","  "); data.Detail=string(encoded)
		data.Columns=[]string{"Group"}
		groups,err:=s.db.DB.Query("SELECT g.name FROM worker_groups g JOIN worker_group_members m ON m.group_id=g.id WHERE m.worker_id=? ORDER BY g.name",id)
		if err==nil { defer groups.Close(); for groups.Next() { var name string; if groups.Scan(&name)==nil { data.Rows=append(data.Rows,[]string{name}) } } }
	case key=="groups":
		data.Title="Worker groups"; data.ShowGroup=true
		data.Columns=[]string{"Name","ID","Workers","Created"}
		rows,err:=s.db.DB.Query("SELECT g.name,g.id,COUNT(m.worker_id),g.created_at FROM worker_groups g LEFT JOIN worker_group_members m ON m.group_id=g.id GROUP BY g.id ORDER BY g.name")
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var name,id,created string; var count int; if rows.Scan(&name,&id,&count,&created)==nil { data.Rows=append(data.Rows,[]string{name,id,strconv.Itoa(count),created}) } }
	case key=="mcp" || key=="skills":
		kind:="mcp"; if key=="skills" { kind="skill"; data.Title="Global skills" } else { data.Title="Global MCP definitions" }
		data.Columns=[]string{"Name","ID","Version","SHA-256","Updated"}
		rows,err:=s.db.DB.Query("SELECT name,id,version,content_hash,updated_at FROM resource_defs WHERE kind=? ORDER BY name",kind)
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var name,id,hash,updated string; var version int; if rows.Scan(&name,&id,&version,&hash,&updated)==nil { data.Rows=append(data.Rows,[]string{name,id,strconv.Itoa(version),hash,updated}) } }
	case key=="knowledge":
		data.Title="Shared knowledge"; data.Columns=[]string{"Namespace","Project","Path","Version","Trust","Review status"}
		rows,err:=s.db.DB.Query("SELECT namespace,project_id,rel_path,current_version,trust,status FROM knowledge_files ORDER BY namespace,project_id,rel_path")
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var namespace,project,path,trust,status string; var version int; if rows.Scan(&namespace,&project,&path,&version,&trust,&status)==nil { data.Rows=append(data.Rows,[]string{namespace,project,path,strconv.Itoa(version),trust,status}) } }
	case key=="users":
		data.Title="Users and roles"; data.Columns=[]string{"Username","ID","Role","Disabled","Created"}
		rows,err:=s.db.DB.Query("SELECT username,id,role,disabled,created_at FROM users ORDER BY username")
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var username,id,role,created string; var disabled int; if rows.Scan(&username,&id,&role,&disabled,&created)==nil { data.Rows=append(data.Rows,[]string{username,id,role,strconv.FormatBool(disabled==1),created}) } }
	case key=="audit":
		data.Title="Audit log"; data.Columns=[]string{"Time","Actor","Action","Target","Details"}
		rows,err:=s.db.DB.Query("SELECT created_at,actor_type||':'||actor_id,action,target,details_json FROM audit_events ORDER BY id DESC LIMIT 200")
		if err!=nil { return data,err }; defer rows.Close()
		for rows.Next() { var at,actor,action,target,details string; if rows.Scan(&at,&actor,&action,&target,&details)==nil { data.Rows=append(data.Rows,[]string{at,actor,action,target,details}) } }
	default:
		data.Title="Not found"; data.Detail="This administration page does not exist."
	}
	return data,nil
}
