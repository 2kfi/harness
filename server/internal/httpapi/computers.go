package httpapi

import (
	"fmt"
	"net/http"
	"time"
)

func (s *Server) reportWorkerComputer(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{
		ID string `json:"id"`
		Name string `json:"name"`
		Kind string `json:"kind"`
		Image string `json:"image"`
		State string `json:"state"`
		Limits map[string]int64 `json:"limits"`
		NetworkPolicy map[string]any `json:"network_policy"`
		AssignmentID string `json:"assignment_id"`
		AgentID string `json:"agent_id"`
	}
	if decodeJSON(r,&input,16*1024)!=nil || !validIdentifier(input.ID,64) || len(input.ID)<8 ||
		requireText(input.Name,128,"name")!=nil || len(input.Image)>256 ||
		(input.Kind!="persistent"&&input.Kind!="ephemeral") ||
		(input.State!="created"&&input.State!="running"&&input.State!="stopped"&&input.State!="failed"&&input.State!="removed") ||
		len(input.Limits)>16 || len(input.NetworkPolicy)>16 {
		writeError(w,400,"invalid_computer","Computer identity, kind, image, lifecycle state, and bounded policy are required.",false);return
	}
	workerID:=workerIDFromContext(r)
	var nodeID string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT id FROM nodes WHERE worker_id=?",workerID).Scan(&nodeID);err!=nil{
		writeError(w,403,"worker_node_missing","An enrolled Worker must have a Node identity before registering Computers.",false);return
	}
	if input.AssignmentID!="" {
		var matched int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM work_assignments a JOIN work_runs rr ON rr.assignment_id=a.id AND rr.attempt=a.attempt WHERE a.id=? AND a.assigned_worker_id=? AND rr.agent_id=? AND a.state IN ('claimed','running')",
			input.AssignmentID,workerID,input.AgentID).Scan(&matched);err!=nil||matched!=1{
			writeError(w,403,"computer_assignment_scope_denied","Computer is not bound to an active Assignment and Agent on this Worker.",false);return
		}
	}
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	_,err:=s.db.DB.ExecContext(r.Context(),`INSERT INTO managed_computers(id,worker_id,node_id,agent_id,assignment_id,name,kind,runtime,image,state,limits_json,network_policy_json,created_at,updated_at)
		VALUES(?,?,?,?,?, ?,?,'docker',?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET agent_id=excluded.agent_id,assignment_id=excluded.assignment_id,name=excluded.name,kind=excluded.kind,image=excluded.image,state=excluded.state,limits_json=excluded.limits_json,network_policy_json=excluded.network_policy_json,updated_at=excluded.updated_at
		WHERE managed_computers.worker_id=excluded.worker_id AND managed_computers.node_id=excluded.node_id`,
		input.ID,workerID,nodeID,input.AgentID,input.AssignmentID,input.Name,input.Kind,input.Image,input.State,jsonBytes(input.Limits),jsonBytes(input.NetworkPolicy),now,now)
	if err!=nil{writeError(w,409,"computer_registration_conflict","Computer could not be registered for this Worker.",false);return}
	s.recordAudit("worker",workerID,"computer."+input.State,input.ID,map[string]any{"assignment_id":input.AssignmentID,"agent_id":input.AgentID,"kind":input.Kind})
	writeJSON(w,200,map[string]any{"id":input.ID,"worker_id":workerID,"node_id":nodeID,"state":input.State,"updated_at":now})
}

func (s *Server) listAdminComputers(w http.ResponseWriter,r *http.Request) {
	limit:=100
	if raw:=r.URL.Query().Get("limit");raw!="" { var n int; if _,err:=fmt.Sscanf(raw,"%d",&n);err!=nil||n<1||n>500 { writeError(w,400,"invalid_limit","limit must be between 1 and 500.",false);return };limit=n }
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT id,worker_id,node_id,agent_id,assignment_id,name,kind,runtime,image,state,limits_json,network_policy_json,created_at,updated_at FROM managed_computers ORDER BY updated_at DESC,id LIMIT ?`,limit)
	if err!=nil { writeError(w,500,"internal_error","Could not list managed Computers.",true);return };defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next(){
		var id,worker,node,agent,assignment,name,kind,runtime,image,state,limits,network,created,updated string
		if err:=rows.Scan(&id,&worker,&node,&agent,&assignment,&name,&kind,&runtime,&image,&state,&limits,&network,&created,&updated);err!=nil { writeError(w,500,"internal_error","Could not read managed Computer records.",true);return }
		items=append(items,map[string]any{"id":id,"worker_id":worker,"node_id":node,"agent_id":agent,"assignment_id":assignment,"name":name,"kind":kind,"runtime":runtime,"image":image,"state":state,"limits":decodeObject(limits),"network_policy":decodeObject(network),"created_at":created,"updated_at":updated})
	}
	if err:=rows.Err();err!=nil { writeError(w,500,"internal_error","Could not read managed Computer records.",true);return }
	writeJSON(w,200,map[string]any{"computers":items})
}
