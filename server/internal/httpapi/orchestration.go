package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

const (
	assignmentLeaseTTL = 90 * time.Second
	maxAssignmentLease = 5 * time.Minute
)

func jsonBytes(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}

func resourceNumber(values map[string]any,key string) int64 { value,ok:=values[key].(float64); if !ok || value < 0 { return 0 }; return int64(value) }

func decodeStringArray(raw string) []string { var value []string; if json.Unmarshal([]byte(raw), &value) != nil || value == nil { return []string{} }; return value }

func decodeJSONMap(raw string) map[string]any {
	var value map[string]any
	if json.Unmarshal([]byte(raw), &value) != nil || value == nil { return map[string]any{} }
	return value
}

func validPolicyTier(value string) bool {
	return value == "routine" || value == "restricted" || value == "protected"
}

func validIdentifier(value string, max int) bool {
	if value == "" || len(value) > max { return false }
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.') { return false }
	}
	return true
}

func safeWorkspaceSource(kind, source string) bool {
	if len(source) == 0 || len(source) > 2048 || strings.ContainsAny(source, "\r\n\x00") { return false }
	switch kind {
	case "git_repository", "documentation":
		parsed, err := url.Parse(source)
		return err == nil && parsed.Scheme == "https" && parsed.Hostname() != "" && parsed.User == nil && parsed.RawQuery == "" && parsed.Fragment == ""
	case "local_folder":
		if !strings.HasPrefix(source, "worker://") { return false }
		parts := strings.Split(strings.TrimPrefix(source, "worker://"), "/")
		if len(parts) < 2 || !validIdentifier(parts[0], 128) { return false }
		for _, part := range parts[1:] { if part == "" || part == "." || part == ".." { return false } }
		return path.Clean(strings.Join(parts[1:], "/")) == strings.Join(parts[1:], "/")
	case "dataset":
		return strings.HasPrefix(source, "https://") || strings.HasPrefix(source, "s3://") || safeWorkspaceSource("local_folder", source)
	case "artifact":
		return strings.HasPrefix(source, "artifact://") && validIdentifier(strings.TrimPrefix(source, "artifact://"), 192)
	case "environment_profile":
		return strings.HasPrefix(source, "env://") && validIdentifier(strings.TrimPrefix(source, "env://"), 128)
	default:
		return false
	}
}

func (s *Server) listAgents(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.DB.QueryContext(r.Context(), `SELECT id,name,role,description,kind,home_node_id,home_worker_id,computer_id,parent_assignment_id,policy_tier,state,created_at,updated_at FROM agents ORDER BY name COLLATE NOCASE,id`)
	if err != nil { writeError(w, 500, "internal_error", "Could not list agents.", true); return }
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var id,name,role,description,kind,node,worker,computer,parent,tier,state,created,updated string
		if err := rows.Scan(&id,&name,&role,&description,&kind,&node,&worker,&computer,&parent,&tier,&state,&created,&updated); err != nil {
			writeError(w,500,"internal_error","Could not read agent records.",true); return
		}
		items=append(items,map[string]any{"id":id,"name":name,"role":role,"description":description,"kind":kind,"home_node_id":node,"home_worker_id":worker,"computer_id":computer,"parent_assignment_id":parent,"policy_tier":tier,"state":state,"created_at":created,"updated_at":updated})
	}
	if err:=rows.Err();err!=nil { writeError(w,500,"internal_error","Could not read agent records.",true); return }
	writeJSON(w,200,map[string]any{"agents":items})
}

func (s *Server) createAgent(w http.ResponseWriter, r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		Name string `json:"name"`
		Role string `json:"role"`
		Description string `json:"description"`
		Kind string `json:"kind"`
		HomeNodeID string `json:"home_node_id"`
		HomeWorkerID string `json:"home_worker_id"`
		ComputerID string `json:"computer_id"`
		ParentAssignmentID string `json:"parent_assignment_id"`
		PolicyTier string `json:"policy_tier"`
	}
	if decodeJSON(r,&input,32*1024)!=nil || requireText(input.Name,96,"name")!=nil || requireText(input.Role,128,"role")!=nil ||
		len(input.Description)>2000 || (input.Kind!="permanent" && input.Kind!="temporary") ||
		!validPolicyTier(input.PolicyTier) || !validIdentifier(input.HomeNodeID,128) || !validIdentifier(input.HomeWorkerID,128) {
		writeError(w,400,"invalid_agent","Name, role, kind, home Node/Worker, and a valid policy tier are required.",false); return
	}
	var workerExists int
	if err:=s.db.DB.QueryRowContext(r.Context(),`SELECT COUNT(*) FROM workers w JOIN nodes n ON n.worker_id=w.id WHERE w.id=? AND n.id=? AND w.status='active'`,input.HomeWorkerID,input.HomeNodeID).Scan(&workerExists);err!=nil || workerExists!=1 {
		writeError(w,400,"invalid_agent_home","The selected active Worker does not belong to the selected Node.",false); return
	}
	if input.ComputerID!="" {
		var count int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM managed_computers WHERE id=? AND worker_id=? AND state<>'removed'",input.ComputerID,input.HomeWorkerID).Scan(&count);err!=nil || count!=1 {
			writeError(w,400,"invalid_agent_computer","The persistent Computer must exist on the Agent's home Worker.",false); return
		}
	}
	if input.Kind=="temporary" {
		if !validIdentifier(input.ParentAssignmentID,128) {
			writeError(w,400,"temporary_agent_parent_required","Temporary Agents must be bound to a parent Assignment.",false); return
		}
		if input.ComputerID!="" {
			writeError(w,400,"temporary_agent_computer_denied","Temporary Agents cannot own persistent Agent Computers; task Computers are Assignment-scoped.",false); return
		}
		var parentState string
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT state FROM work_assignments WHERE id=?",input.ParentAssignmentID).Scan(&parentState);err!=nil {
			writeError(w,400,"temporary_agent_parent_missing","The parent Assignment must exist before a temporary Agent can be created.",false); return
		}
		if parentState=="succeeded" || parentState=="failed" || parentState=="cancelled" || parentState=="expired" {
			writeError(w,409,"temporary_agent_parent_terminal","A temporary Agent cannot be created under a terminal Assignment.",false); return
		}
	} else if input.ParentAssignmentID!="" {
		writeError(w,400,"permanent_agent_parent_invalid","Permanent Agents are durable identities and must not be bound to a temporary parent Assignment.",false); return
	}
	id,err:=randomID("agt"); if err!=nil { writeError(w,500,"internal_error","Could not create Agent identity.",true); return }
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	user:=userFromContext(r)
	_,err=s.db.DB.ExecContext(r.Context(),`INSERT INTO agents(id,name,role,description,kind,home_node_id,home_worker_id,computer_id,parent_assignment_id,policy_tier,state,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?, 'active',?,?,?)`,
		id,strings.TrimSpace(input.Name),strings.TrimSpace(input.Role),strings.TrimSpace(input.Description),input.Kind,input.HomeNodeID,input.HomeWorkerID,input.ComputerID,input.ParentAssignmentID,input.PolicyTier,user.ID,now,now)
	if err!=nil { writeError(w,409,"agent_conflict","Could not create Agent; its identity or home may conflict.",false); return }
	_,_=s.bumpControlVersion()
	s.recordAudit("user",user.ID,"agent.created",id,map[string]any{"kind":input.Kind,"home_worker_id":input.HomeWorkerID,"policy_tier":input.PolicyTier})
	writeJSON(w,201,map[string]any{"id":id,"name":strings.TrimSpace(input.Name),"role":strings.TrimSpace(input.Role),"kind":input.Kind,"home_node_id":input.HomeNodeID,"home_worker_id":input.HomeWorkerID,"computer_id":input.ComputerID,"policy_tier":input.PolicyTier,"state":"active","created_at":now})
}

func (s *Server) updateAgentProfile(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { Name string `json:"name"`; Role string `json:"role"`; Description string `json:"description"` }
	if decodeJSON(r,&input,8*1024)!=nil || requireText(input.Name,96,"name")!=nil || requireText(input.Role,128,"role")!=nil || len(input.Description)>2000 {
		writeError(w,400,"invalid_agent_profile","A bounded friendly name, distinct role, and description are required.",false); return
	}
	id:=r.PathValue("id")
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE agents SET name=?,role=?,description=?,updated_at=? WHERE id=?",strings.TrimSpace(input.Name),strings.TrimSpace(input.Role),strings.TrimSpace(input.Description),time.Now().UTC().Format(time.RFC3339Nano),id)
	if err!=nil { writeError(w,409,"agent_profile_conflict","Could not update Agent profile.",false); return }
	changed,_:=result.RowsAffected(); if changed!=1 { writeError(w,404,"agent_not_found","Agent was not found.",false); return }
	_,_=s.bumpControlVersion();user:=userFromContext(r);s.recordAudit("user",user.ID,"agent.profile_updated",id,map[string]any{"name":strings.TrimSpace(input.Name),"role":strings.TrimSpace(input.Role)})
	writeJSON(w,200,map[string]any{"id":id,"name":strings.TrimSpace(input.Name),"role":strings.TrimSpace(input.Role),"description":strings.TrimSpace(input.Description)})
}

func (s *Server) updateAgentState(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { State string `json:"state"` }
	if decodeJSON(r,&input,8*1024)!=nil || (input.State!="active" && input.State!="paused" && input.State!="archived") {
		writeError(w,400,"invalid_agent_state","State must be active, paused, or archived.",false); return
	}
	id:=r.PathValue("id")
	if input.State=="active" {
		var kind,parent string
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT kind,parent_assignment_id FROM agents WHERE id=?",id).Scan(&kind,&parent);err!=nil {
			writeError(w,404,"agent_not_found","Agent was not found.",false); return
		}
		if kind=="temporary" {
			var parentState string
			if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT state FROM work_assignments WHERE id=?",parent).Scan(&parentState);err!=nil ||
				parentState=="succeeded" || parentState=="failed" || parentState=="cancelled" || parentState=="expired" {
				writeError(w,409,"temporary_agent_parent_terminal","A temporary Agent cannot be reactivated after its parent Assignment has ended.",false); return
			}
		}
	}
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE agents SET state=?,updated_at=? WHERE id=?",input.State,time.Now().UTC().Format(time.RFC3339Nano),id)
	if err!=nil { writeError(w,500,"internal_error","Could not update Agent state.",true); return }
	changed,_:=result.RowsAffected(); if changed!=1 { writeError(w,404,"agent_not_found","Agent was not found.",false); return }
	_,_=s.bumpControlVersion()
	user:=userFromContext(r); s.recordAudit("user",user.ID,"agent.state_changed",id,map[string]any{"state":input.State})
	writeJSON(w,200,map[string]any{"id":id,"state":input.State})
}

type teamCommunicationPolicy struct {
	AllowAgentToAgent *bool `json:"allow_agent_to_agent,omitempty"`
	AllowSharedWorkspace *bool `json:"allow_shared_workspace,omitempty"`
	AllowedMessageTypes []string `json:"allowed_message_types,omitempty"`
	CoordinatorOversight bool `json:"coordinator_oversight,omitempty"`
	EscalateKinds []string `json:"escalate_kinds,omitempty"`
}

var workforceMessageKinds = map[string]bool{
	"message":true,"task_request":true,"delegation":true,"help_request":true,"blocker":true,
	"review_request":true,"artifact_ready":true,"approval_request":true,"task_completed":true,"status_update":true,
}

func parseTeamCommunicationPolicy(raw string)(teamCommunicationPolicy,error){
	policy:=teamCommunicationPolicy{}
	if strings.TrimSpace(raw)=="" { raw="{}" }
	if err:=json.Unmarshal([]byte(raw),&policy);err!=nil{return policy,err}
	if len(policy.AllowedMessageTypes)>10||len(policy.EscalateKinds)>10{return policy,fmt.Errorf("message type policy exceeds its limit")}
	seen:=map[string]bool{}
	for _,kind:=range policy.AllowedMessageTypes{
		if !workforceMessageKinds[kind]||seen[kind]{return policy,fmt.Errorf("allowed_message_types contains an unsupported or duplicate message kind")}
		seen[kind]=true
	}
	seen=map[string]bool{}
	for _,kind:=range policy.EscalateKinds{
		if !workforceMessageKinds[kind]||seen[kind]{return policy,fmt.Errorf("escalate_kinds contains an unsupported or duplicate message kind")}
		seen[kind]=true
	}
	return policy,nil
}

func teamPolicyAllows(policy teamCommunicationPolicy,kind string)bool{
	if policy.AllowAgentToAgent!=nil&&!*policy.AllowAgentToAgent{return false}
	if policy.AllowedMessageTypes==nil{return true}
	for _,allowed:=range policy.AllowedMessageTypes{if allowed==kind{return true}}
	return false
}

func teamPolicyWantsOversight(policy teamCommunicationPolicy,kind string)bool{
	if policy.CoordinatorOversight{return true}
	for _,escalated:=range policy.EscalateKinds{if escalated==kind{return true}}
	return false
}

func (s *Server) listTeams(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.DB.QueryContext(r.Context(), `SELECT id,name,purpose,coordinator_agent_id,communication_policy_json,created_at,updated_at FROM teams ORDER BY name COLLATE NOCASE`)
	if err != nil { writeError(w,500,"internal_error","Could not list Teams.",true); return }
	type record struct{id,name,purpose,coordinator,communicationPolicy,created,updated string}
	records:=[]record{}
	for rows.Next(){var v record;if err:=rows.Scan(&v.id,&v.name,&v.purpose,&v.coordinator,&v.communicationPolicy,&v.created,&v.updated);err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Teams.",true);return};records=append(records,v)}
	if err:=rows.Err();err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Teams.",true);return}
	_=rows.Close()
	items:=make([]map[string]any,0,len(records))
	for _,v:=range records{
		members:=[]string{}
		memberRows,e:=s.db.DB.QueryContext(r.Context(),"SELECT agent_id FROM team_members WHERE team_id=? ORDER BY agent_id",v.id)
		if e==nil{for memberRows.Next(){var value string;if memberRows.Scan(&value)==nil{members=append(members,value)}};_=memberRows.Close()}
		workspaces:=[]string{}
		workspaceRows,e:=s.db.DB.QueryContext(r.Context(),"SELECT workspace_id FROM team_workspaces WHERE team_id=? ORDER BY workspace_id",v.id)
		if e==nil{for workspaceRows.Next(){var value string;if workspaceRows.Scan(&value)==nil{workspaces=append(workspaces,value)}};_=workspaceRows.Close()}
		policy,_:=parseTeamCommunicationPolicy(v.communicationPolicy)
		items=append(items,map[string]any{"id":v.id,"name":v.name,"purpose":v.purpose,"coordinator_agent_id":v.coordinator,"communication_policy":policy,"agent_ids":members,"workspace_ids":workspaces,"created_at":v.created,"updated_at":v.updated})
	}
	writeJSON(w,200,map[string]any{"teams":items})
}

func (s *Server) createTeam(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		Name string `json:"name"`
		Purpose string `json:"purpose"`
		CoordinatorAgentID string `json:"coordinator_agent_id"`
		AgentIDs []string `json:"agent_ids"`
		WorkspaceIDs []string `json:"workspace_ids"`
		CommunicationPolicy map[string]any `json:"communication_policy"`
	}
	if decodeJSON(r,&input,32*1024)!=nil || requireText(input.Name,96,"name")!=nil || len(input.Purpose)>2000 || len(input.AgentIDs)>128 || len(input.WorkspaceIDs)>128 {
		writeError(w,400,"invalid_team","Team name, purpose, membership and workspace references are invalid.",false);return
	}
	seen:=map[string]bool{}
	for _,id:=range input.AgentIDs { if !validIdentifier(id,128) || seen[id] { writeError(w,400,"invalid_team_member","Team member IDs must be unique valid Agent IDs.",false);return }; seen[id]=true }
	if input.CoordinatorAgentID!="" && !seen[input.CoordinatorAgentID] { writeError(w,400,"invalid_coordinator","Coordinator must be a member of the Team.",false);return }
	policyJSON:=jsonBytes(input.CommunicationPolicy)
	if _,err:=parseTeamCommunicationPolicy(policyJSON);err!=nil{
		writeError(w,400,"invalid_team_communication_policy",err.Error(),false);return
	}
	id,err:=randomID("tem");if err!=nil{writeError(w,500,"internal_error","Could not create Team.",true);return}
	now:=time.Now().UTC().Format(time.RFC3339Nano); user:=userFromContext(r)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not begin Team transaction.",true);return};defer tx.Rollback()
	if _,err=tx.ExecContext(r.Context(),"INSERT INTO teams(id,name,purpose,coordinator_agent_id,communication_policy_json,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",id,strings.TrimSpace(input.Name),strings.TrimSpace(input.Purpose),input.CoordinatorAgentID,policyJSON,user.ID,now,now);err!=nil{writeError(w,409,"team_conflict","A Team with that name may already exist.",false);return}
	for _,agentID:=range input.AgentIDs {
		var active int
		if err=tx.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agents WHERE id=? AND state='active'",agentID).Scan(&active);err!=nil||active!=1{writeError(w,400,"invalid_team_member","Every Team member must be an active Agent.",false);return}
		memberRole:="member";if agentID==input.CoordinatorAgentID{memberRole="coordinator"}
		if _,err=tx.ExecContext(r.Context(),"INSERT INTO team_members(team_id,agent_id,member_role,created_at) VALUES(?,?,?,?)",id,agentID,memberRole,now);err!=nil{writeError(w,409,"team_member_conflict","Could not add Team member.",false);return}
	}
	for _,workspaceID:=range input.WorkspaceIDs {
		if _,err=tx.ExecContext(r.Context(),"INSERT INTO team_workspaces(team_id,workspace_id,created_at) VALUES(?,?,?)",id,workspaceID,now);err!=nil{writeError(w,400,"invalid_team_workspace","A referenced Workspace does not exist or is duplicated.",false);return}
	}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Team.",true);return}
	_,_=s.bumpControlVersion();s.recordAudit("user",user.ID,"team.created",id,map[string]any{"member_count":len(input.AgentIDs),"workspace_count":len(input.WorkspaceIDs)})
	policy,_:=parseTeamCommunicationPolicy(policyJSON)
	writeJSON(w,201,map[string]any{"id":id,"name":strings.TrimSpace(input.Name),"purpose":strings.TrimSpace(input.Purpose),"coordinator_agent_id":input.CoordinatorAgentID,"communication_policy":policy,"agent_ids":input.AgentIDs,"workspace_ids":input.WorkspaceIDs,"created_at":now})
}

func (s *Server) updateTeamCommunicationPolicy(w http.ResponseWriter,r *http.Request){
	if !allowJSON(w,r){return}
	var input struct{Policy map[string]any `json:"communication_policy"`}
	if decodeJSON(r,&input,16*1024)!=nil{
		writeError(w,400,"invalid_team_communication_policy","Communication policy JSON is invalid.",false);return
	}
	raw:=jsonBytes(input.Policy)
	policy,err:=parseTeamCommunicationPolicy(raw)
	if err!=nil{writeError(w,400,"invalid_team_communication_policy",err.Error(),false);return}
	teamID:=r.PathValue("id")
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE teams SET communication_policy_json=?,updated_at=? WHERE id=?",raw,now,teamID)
	if err!=nil{writeError(w,500,"internal_error","Could not update Team communication policy.",true);return}
	changed,_:=result.RowsAffected()
	if changed!=1{writeError(w,404,"team_not_found","Team was not found.",false);return}
	user:=userFromContext(r)
	_,_=s.bumpControlVersion()
	s.recordAudit("user",user.ID,"team.communication_policy_updated",teamID,map[string]any{"communication_policy":policy})
	writeJSON(w,200,map[string]any{"team_id":teamID,"communication_policy":policy,"updated_at":now})
}

func (s *Server) updateTeamMember(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { AgentID string `json:"agent_id"`; Action string `json:"action"`; MemberRole string `json:"member_role"` }
	if decodeJSON(r,&input,8*1024)!=nil || !validIdentifier(input.AgentID,128) || (input.Action!="add"&&input.Action!="remove") {
		writeError(w,400,"invalid_team_member","Agent ID and action (add/remove) are required.",false);return
	}
	teamID:=r.PathValue("id");now:=time.Now().UTC().Format(time.RFC3339Nano)
	if input.Action=="add" {
		var active int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agents WHERE id=? AND state='active'",input.AgentID).Scan(&active);err!=nil||active!=1{writeError(w,404,"agent_not_found","Active Agent was not found.",false);return}
		role:=input.MemberRole;if role==""{role="member"};if role!="member"&&role!="coordinator" {writeError(w,400,"invalid_member_role","Member role must be member or coordinator.",false);return}
		tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not update Team membership.",true);return};defer tx.Rollback()
		if _,err=tx.ExecContext(r.Context(),"INSERT INTO team_members(team_id,agent_id,member_role,created_at) VALUES(?,?,?,?) ON CONFLICT(team_id,agent_id) DO UPDATE SET member_role=excluded.member_role",teamID,input.AgentID,role,now);err!=nil{writeError(w,404,"team_not_found","Team was not found.",false);return}
		if role=="coordinator"{if _,err=tx.ExecContext(r.Context(),"UPDATE teams SET coordinator_agent_id=?,updated_at=? WHERE id=?",input.AgentID,now,teamID);err!=nil{writeError(w,500,"internal_error","Could not update Team coordinator.",true);return}}
		if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Team membership.",true);return}
	} else {
		tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not remove Team member.",true);return};defer tx.Rollback()
		if _,err=tx.ExecContext(r.Context(),"DELETE FROM team_members WHERE team_id=? AND agent_id=?",teamID,input.AgentID);err!=nil{writeError(w,500,"internal_error","Could not remove Team member.",true);return}
		if _,err=tx.ExecContext(r.Context(),"UPDATE teams SET coordinator_agent_id='',updated_at=? WHERE id=? AND coordinator_agent_id=?",now,teamID,input.AgentID);err!=nil{writeError(w,500,"internal_error","Could not clear Team coordinator.",true);return}
		if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Team membership removal.",true);return}
	}
	_,_=s.bumpControlVersion();user:=userFromContext(r);s.recordAudit("user",user.ID,"team.member_"+input.Action,teamID,map[string]any{"agent_id":input.AgentID})
	writeJSON(w,200,map[string]any{"team_id":teamID,"agent_id":input.AgentID,"action":input.Action})
}

func (s *Server) listWorkspaces(w http.ResponseWriter, r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT id,name,description,created_at,updated_at FROM workspaces ORDER BY name COLLATE NOCASE")
	if err!=nil{writeError(w,500,"internal_error","Could not list Workspaces.",true);return}
	type record struct{id,name,description,created,updated string}
	records:=[]record{}
	for rows.Next(){var v record;if err:=rows.Scan(&v.id,&v.name,&v.description,&v.created,&v.updated);err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Workspaces.",true);return};records=append(records,v)}
	if err:=rows.Err();err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Workspaces.",true);return}
	_=rows.Close()
	items:=make([]map[string]any,0,len(records))
	for _,v:=range records{
		resources:=[]map[string]any{}
		rrows,e:=s.db.DB.QueryContext(r.Context(),"SELECT id,kind,name,source,revision,access_mode,materialization,provenance_json,available_node_ids_json FROM workspace_resources WHERE workspace_id=? ORDER BY name COLLATE NOCASE",v.id)
		if e==nil{for rrows.Next(){var rid,kind,rname,source,revision,access,materialization,provenance,nodes string;if rrows.Scan(&rid,&kind,&rname,&source,&revision,&access,&materialization,&provenance,&nodes)==nil{resources=append(resources,map[string]any{"id":rid,"kind":kind,"name":rname,"source":source,"revision":revision,"access_mode":access,"materialization":materialization,"provenance":decodeObject(provenance),"available_node_ids":decodeStringArray(nodes)})}};_=rrows.Close()}
		items=append(items,map[string]any{"id":v.id,"name":v.name,"description":v.description,"resources":resources,"created_at":v.created,"updated_at":v.updated})
	}
	writeJSON(w,200,map[string]any{"workspaces":items})
}

func (s *Server) createWorkspace(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{Name string `json:"name"`;Description string `json:"description"`;AgentIDs []string `json:"agent_ids"`;TeamIDs []string `json:"team_ids"`}
	if decodeJSON(r,&input,32*1024)!=nil||requireText(input.Name,128,"name")!=nil||len(input.Description)>4000||len(input.AgentIDs)>128||len(input.TeamIDs)>128{writeError(w,400,"invalid_workspace","Workspace name and bounded access bindings are required.",false);return}
	id,err:=randomID("wsp");if err!=nil{writeError(w,500,"internal_error","Could not create Workspace.",true);return}
	now:=time.Now().UTC().Format(time.RFC3339Nano);user:=userFromContext(r);tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not begin Workspace transaction.",true);return};defer tx.Rollback()
	if _,err=tx.ExecContext(r.Context(),"INSERT INTO workspaces(id,name,description,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)",id,strings.TrimSpace(input.Name),strings.TrimSpace(input.Description),user.ID,now,now);err!=nil{writeError(w,409,"workspace_conflict","Could not create Workspace with that name.",false);return}
	for _,agentID:=range input.AgentIDs{if _,err=tx.ExecContext(r.Context(),"INSERT INTO agent_workspaces(agent_id,workspace_id,access_mode,created_at) VALUES(?,?,'read_write',?)",agentID,id,now);err!=nil{writeError(w,400,"invalid_workspace_agent","An Agent access binding is invalid.",false);return}}
	for _,teamID:=range input.TeamIDs{if _,err=tx.ExecContext(r.Context(),"INSERT INTO team_workspaces(team_id,workspace_id,created_at) VALUES(?,?,?)",teamID,id,now);err!=nil{writeError(w,400,"invalid_workspace_team","A Team access binding is invalid.",false);return}}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Workspace.",true);return}
	_,_=s.bumpControlVersion();s.recordAudit("user",user.ID,"workspace.created",id,map[string]any{"agents":len(input.AgentIDs),"teams":len(input.TeamIDs)})
	writeJSON(w,201,map[string]any{"id":id,"name":strings.TrimSpace(input.Name),"description":strings.TrimSpace(input.Description),"resources":[]any{},"created_at":now})
}

func (s *Server) addWorkspaceResource(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{Kind string `json:"kind"`;Name string `json:"name"`;Source string `json:"source"`;Revision string `json:"revision"`;AccessMode string `json:"access_mode"`;Materialization string `json:"materialization"`;Provenance map[string]string `json:"provenance"`;AvailableNodeIDs []string `json:"available_node_ids"`}
	if decodeJSON(r,&input,32*1024)!=nil||requireText(input.Name,128,"name")!=nil||!safeWorkspaceSource(input.Kind,input.Source)||len(input.Revision)>256||
		(input.AccessMode!="read_only"&&input.AccessMode!="read_write")||
		(input.Materialization!="git_clone"&&input.Materialization!="sync"&&input.Materialization!="download"&&input.Materialization!="local_cache"&&input.Materialization!="artifact")||
		len(input.AvailableNodeIDs)>128||len(input.Provenance)>32 {
		writeError(w,400,"invalid_workspace_resource","Workspace resource has an unsupported kind, source, access mode, or materialization.",false);return
	}
	workspaceID:=r.PathValue("id")
	id,err:=randomID("res");if err!=nil{writeError(w,500,"internal_error","Could not create Workspace resource.",true);return}
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	_,err=s.db.DB.ExecContext(r.Context(),`INSERT INTO workspace_resources(id,workspace_id,kind,name,source,revision,access_mode,materialization,provenance_json,available_node_ids_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		id,workspaceID,input.Kind,strings.TrimSpace(input.Name),input.Source,input.Revision,input.AccessMode,input.Materialization,jsonBytes(input.Provenance),jsonBytes(input.AvailableNodeIDs),now,now)
	if err!=nil{writeError(w,404,"workspace_not_found","Workspace was not found.",false);return}
	_,_=s.bumpControlVersion();user:=userFromContext(r);s.recordAudit("user",user.ID,"workspace.resource_added",id,map[string]any{"workspace_id":workspaceID,"kind":input.Kind,"access_mode":input.AccessMode})
	writeJSON(w,201,map[string]any{"id":id,"workspace_id":workspaceID,"kind":input.Kind,"name":input.Name,"source":input.Source,"revision":input.Revision,"access_mode":input.AccessMode,"materialization":input.Materialization,"provenance":input.Provenance,"available_node_ids":input.AvailableNodeIDs,"created_at":now})
}

func (s *Server) grantWorkspaceAccess(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{TargetType string `json:"target_type"`;TargetID string `json:"target_id"`;AccessMode string `json:"access_mode"`}
	if decodeJSON(r,&input,8*1024)!=nil||(input.TargetType!="agent"&&input.TargetType!="team")||!validIdentifier(input.TargetID,128)||(input.AccessMode!="read_only"&&input.AccessMode!="read_write"){
		writeError(w,400,"invalid_workspace_access","Target type, target ID and access mode are required.",false);return}
	now:=time.Now().UTC().Format(time.RFC3339Nano);workspaceID:=r.PathValue("id")
	var err error
	if input.TargetType=="agent"{_,err=s.db.DB.ExecContext(r.Context(),"INSERT INTO agent_workspaces(agent_id,workspace_id,access_mode,created_at) VALUES(?,?,?,?) ON CONFLICT(agent_id,workspace_id) DO UPDATE SET access_mode=excluded.access_mode",input.TargetID,workspaceID,input.AccessMode,now)}else{_,err=s.db.DB.ExecContext(r.Context(),"INSERT INTO team_workspaces(team_id,workspace_id,created_at) VALUES(?,?,?) ON CONFLICT(team_id,workspace_id) DO NOTHING",input.TargetID,workspaceID,now)}
	if err!=nil{writeError(w,404,"workspace_access_target_not_found","Workspace or access target was not found.",false);return}
	_,_=s.bumpControlVersion();user:=userFromContext(r);s.recordAudit("user",user.ID,"workspace.access_granted",workspaceID,map[string]any{"target_type":input.TargetType,"target_id":input.TargetID,"access_mode":input.AccessMode})
	writeJSON(w,200,map[string]any{"workspace_id":workspaceID,"target_type":input.TargetType,"target_id":input.TargetID,"access_mode":input.AccessMode})
}

func validateAssignmentSoftPreferences(preferences map[string]any)error {
	if len(preferences)>1{return fmt.Errorf("select at most one soft placement preference")}
	for key,raw:=range preferences{
		value,ok:=raw.(string)
		if !ok||!validIdentifier(value,128){return fmt.Errorf("soft preference %q requires a valid identifier",key)}
		switch key{
		case "preferred_worker_id","preferred_node_id","prefer_model_profile_id":
		default:return fmt.Errorf("unsupported soft placement preference %q",key)
		}
	}
	return nil
}

func (s *Server) createWorkAssignment(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{
		Title string `json:"title"`;Instructions string `json:"instructions"`;WorkspaceID string `json:"workspace_id"`
		AgentID string `json:"agent_id"`;TeamID string `json:"team_id"`;PolicyTier string `json:"policy_tier"`
		MaxAttempts int `json:"max_attempts"`;IdempotencyKey string `json:"idempotency_key"`
		DeadlineAt string `json:"deadline_at"`;RequiredCapabilities []string `json:"required_capabilities"`
		ResourceRequirements map[string]int64 `json:"resource_requirements"`
		RequiredModelProfileID string `json:"required_model_profile_id"`
		RequiredModelProfileRevision string `json:"required_model_profile_revision"`
		SoftPreferences map[string]any `json:"soft_preferences"`
		SecretRefs []struct { EnvironmentName string `json:"environment_name"`; SecretRefID string `json:"secret_ref_id"`; Purpose string `json:"purpose"` } `json:"secret_refs"`
	}
	if decodeJSON(r,&input,64*1024)!=nil||requireText(input.Title,200,"title")!=nil||requireText(input.Instructions,16000,"instructions")!=nil||
		(input.AgentID=="")== (input.TeamID=="") || !validPolicyTier(input.PolicyTier) || input.MaxAttempts<1||input.MaxAttempts>10||
		!validIdentifier(input.IdempotencyKey,128)||len(input.RequiredCapabilities)>64||len(input.ResourceRequirements)>16||len(input.SecretRefs)>16 {
		writeError(w,400,"invalid_assignment","Title, instructions, exactly one target, policy tier, idempotency key, and bounded limits are required.",false);return
	}
	for _,capability:=range input.RequiredCapabilities{if !validIdentifier(capability,96){writeError(w,400,"invalid_capability_requirement","Capability names must be short identifiers.",false);return}}
	for key,value:=range input.ResourceRequirements{if !map[string]bool{"cpu_millicores":true,"memory_bytes":true,"disk_bytes":true,"vram_bytes":true,"pids":true,"timeout_ms":true}[key]||value<0||value>1<<60{writeError(w,400,"invalid_resource_requirements","Resource requirements contain an unsupported or invalid limit.",false);return}}
	if err:=validateAssignmentSoftPreferences(input.SoftPreferences);err!=nil{
		writeError(w,400,"invalid_soft_preferences",err.Error(),false);return
	}
	if input.AgentID!=""&&len(input.SoftPreferences)>0{
		writeError(w,400,"invalid_soft_preferences","Soft Worker placement preferences apply only to Team-target Assignments.",false);return
	}
	if input.SoftPreferences==nil{input.SoftPreferences=map[string]any{}}
	if input.RequiredModelProfileID==""&&input.RequiredModelProfileRevision!=""{
		writeError(w,400,"invalid_model_requirement","A model profile revision cannot be specified without its profile ID.",false);return
	}
	if input.RequiredModelProfileID!=""{
		if !validIdentifier(input.RequiredModelProfileID,128){
			writeError(w,400,"invalid_model_requirement","Required model profile ID is invalid.",false);return
		}
		var revision int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT revision FROM model_profiles WHERE id=?",input.RequiredModelProfileID).Scan(&revision);err!=nil{
			writeError(w,404,"model_profile_not_found","The required model profile does not exist.",false);return
		}
		currentRevision:=fmt.Sprint(revision)
		if input.RequiredModelProfileRevision==""{input.RequiredModelProfileRevision=currentRevision}
		if input.RequiredModelProfileRevision!=currentRevision{
			writeError(w,409,"model_profile_revision_unavailable","The requested model profile revision is not the current assignable revision.",false);return
		}
	}
	for key,raw:=range input.SoftPreferences{
		value:=raw.(string)
		switch key{
		case "preferred_worker_id":
			var exists int
			if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM workers WHERE id=?",value).Scan(&exists);err!=nil||exists!=1{
				writeError(w,404,"preferred_worker_not_found","The preferred Worker does not exist; soft preferences must name a registered Worker.",false);return
			}
		case "preferred_node_id":
			var exists int
			if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM nodes WHERE id=?",value).Scan(&exists);err!=nil||exists!=1{
				writeError(w,404,"preferred_node_not_found","The preferred Node does not exist; soft preferences must name a registered Node.",false);return
			}
		case "prefer_model_profile_id":
			var exists int
			if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM model_profiles WHERE id=?",value).Scan(&exists);err!=nil||exists!=1{
				writeError(w,404,"preferred_model_profile_not_found","The preferred model profile does not exist.",false);return
			}
			if input.RequiredModelProfileID!=""&&input.RequiredModelProfileID!=value{
				writeError(w,400,"conflicting_model_preferences","A preferred model cannot differ from a hard-required model profile.",false);return
			}
		}
	}
	seenSecretEnv:=map[string]bool{}
	for _,secret:=range input.SecretRefs {
		validEnv:=len(secret.EnvironmentName)>0&&len(secret.EnvironmentName)<=64
		for i,ch:=range secret.EnvironmentName { if !(ch>='A'&&ch<='Z'||i>0&&ch>='0'&&ch<='9'||i>0&&ch=='_') { validEnv=false;break } }
		if !validEnv||seenSecretEnv[secret.EnvironmentName]||!strings.HasPrefix(secret.SecretRefID,"sec_")||len(secret.SecretRefID)>128||secret.Purpose!="workload_env:"+secret.EnvironmentName {
			writeError(w,400,"invalid_assignment_secret","Assignment secret references require unique environment names, Secret IDs, and matching workload_env purposes.",false);return
		}
		seenSecretEnv[secret.EnvironmentName]=true
	}
	deadline:=""
	if input.DeadlineAt!=""{parsed,err:=time.Parse(time.RFC3339,input.DeadlineAt);if err!=nil||!parsed.After(time.Now()){writeError(w,400,"invalid_deadline","Deadline must be a future RFC3339 timestamp.",false);return};deadline=parsed.UTC().Format(time.RFC3339Nano)}
	user:=userFromContext(r)
	var existingID string;var existingState string
	err:=s.db.DB.QueryRowContext(r.Context(),"SELECT id,state FROM work_assignments WHERE created_by=? AND idempotency_key=?",user.ID,input.IdempotencyKey).Scan(&existingID,&existingState)
	if err==nil{writeJSON(w,200,map[string]any{"id":existingID,"state":existingState,"idempotent_replay":true});return}
	if err!=sql.ErrNoRows{writeError(w,500,"internal_error","Could not check assignment idempotency.",true);return}
	if input.AgentID!=""{
		var active int
		if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agents WHERE id=? AND state='active'",input.AgentID).Scan(&active);err!=nil||active!=1{writeError(w,404,"agent_not_found","An active target Agent was not found.",false);return}
		if input.WorkspaceID!=""{var allowed int;if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agent_workspaces WHERE agent_id=? AND workspace_id=?",input.AgentID,input.WorkspaceID).Scan(&allowed);err!=nil||allowed!=1{writeError(w,403,"workspace_access_denied","The Agent has no explicit access to this Workspace.",false);return}}
	}else{
		var members int;if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM team_members tm JOIN agents a ON a.id=tm.agent_id WHERE tm.team_id=? AND a.state='active'",input.TeamID).Scan(&members);err!=nil||members==0{writeError(w,404,"team_not_found","An active Team with at least one active Agent is required.",false);return}
		if input.WorkspaceID!=""{var allowed int;if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM team_workspaces WHERE team_id=? AND workspace_id=?",input.TeamID,input.WorkspaceID).Scan(&allowed);err!=nil||allowed!=1{writeError(w,403,"workspace_access_denied","The Team has no explicit access to this Workspace.",false);return}}
	}
	if input.WorkspaceID!=""{var exists int;if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM workspaces WHERE id=?",input.WorkspaceID).Scan(&exists);err!=nil||exists!=1{writeError(w,404,"workspace_not_found","Workspace was not found.",false);return}}
	id,err:=randomID("asgn");if err!=nil{writeError(w,500,"internal_error","Could not create Assignment.",true);return}
	state:="queued";if input.PolicyTier=="protected"{state="awaiting_approval"}
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	_,err=s.db.DB.ExecContext(r.Context(),`INSERT INTO work_assignments(
		id,title,instructions,workspace_id,agent_id,team_id,state,policy_tier,max_attempts,idempotency_key,created_by,
		required_capabilities_json,resource_requirements_json,secret_refs_json,required_model_profile_id,
		required_model_profile_revision,soft_preferences_json,deadline_at,created_at,updated_at
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id,strings.TrimSpace(input.Title),input.Instructions,input.WorkspaceID,input.AgentID,input.TeamID,state,input.PolicyTier,input.MaxAttempts,
		input.IdempotencyKey,user.ID,jsonBytes(input.RequiredCapabilities),jsonBytes(input.ResourceRequirements),jsonBytes(input.SecretRefs),
		input.RequiredModelProfileID,input.RequiredModelProfileRevision,jsonBytes(input.SoftPreferences),deadline,now,now)
	if err!=nil{writeError(w,409,"assignment_conflict","Could not create Assignment.",false);return}
	if err=insertAssignmentEvent(s.db.DB,r.Context(),id,"","created:"+id,"assignment.created","user",user.ID,map[string]any{
		"policy_tier":input.PolicyTier,"target_agent_id":input.AgentID,"target_team_id":input.TeamID,
		"required_model_profile_id":input.RequiredModelProfileID,"soft_preferences":input.SoftPreferences,
	});err!=nil{writeError(w,500,"internal_error","Could not record Assignment creation.",true);return}
	if state=="awaiting_approval"{
		agentID:=input.AgentID
		if agentID==""{_ = s.db.DB.QueryRowContext(r.Context(),`SELECT tm.agent_id FROM team_members tm JOIN teams t ON t.id=tm.team_id WHERE tm.team_id=? ORDER BY (tm.agent_id=t.coordinator_agent_id) DESC,tm.created_at,tm.agent_id LIMIT 1`,input.TeamID).Scan(&agentID)}
		var workerID string
		_ = s.db.DB.QueryRowContext(r.Context(),"SELECT home_worker_id FROM agents WHERE id=?",agentID).Scan(&workerID)
		approvalID,_:=randomID("apr")
		_,_=s.db.DB.ExecContext(r.Context(),`INSERT INTO approval_requests(id,assignment_id,requested_by_agent_id,worker_id,operation,details_json,risk_reason,status,requested_at) VALUES(?,?,?,?,?,?,?,'pending',?)`,
			approvalID,id,agentID,workerID,"assignment.start",jsonBytes(map[string]any{"title":input.Title,"workspace_id":input.WorkspaceID}),"Protected-tier Assignment requires explicit human approval.",now)
	}
	s.recordAudit("user",user.ID,"assignment.created",id,map[string]any{"state":state,"policy_tier":input.PolicyTier})
	writeJSON(w,201,map[string]any{
		"id":id,"title":input.Title,"state":state,"policy_tier":input.PolicyTier,"agent_id":input.AgentID,
		"team_id":input.TeamID,"workspace_id":input.WorkspaceID,"attempt":0,"max_attempts":input.MaxAttempts,
		"required_model_profile_id":input.RequiredModelProfileID,"required_model_profile_revision":input.RequiredModelProfileRevision,
		"soft_preferences":input.SoftPreferences,"created_at":now,
	})
}

func insertAssignmentEvent(db interface { ExecContext(context.Context,string,...any) (sql.Result,error) },ctx context.Context,assignmentID,runID,eventKey,eventType,actorType,actorID string,payload any) error {
	_,err:=db.ExecContext(ctx,"INSERT INTO assignment_events(assignment_id,run_id,event_key,event_type,actor_type,actor_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(assignment_id,event_key) DO NOTHING",
		assignmentID,runID,eventKey,eventType,actorType,actorID,jsonBytes(payload),time.Now().UTC().Format(time.RFC3339Nano))
	return err
}

func (s *Server) listWorkAssignments(w http.ResponseWriter,r *http.Request) {
	limit:=100
	if raw:=r.URL.Query().Get("limit");raw!=""{var n int;if _,err:=fmt.Sscanf(raw,"%d",&n);err!=nil||n<1||n>500{writeError(w,400,"invalid_limit","limit must be between 1 and 500.",false);return};limit=n}
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT id,title,workspace_id,agent_id,team_id,assigned_worker_id,computer_id,state,policy_tier,attempt,max_attempts,placement_reason,deadline_at,last_error_json,result_json,created_at,updated_at FROM work_assignments ORDER BY created_at DESC LIMIT ?`,limit)
	if err!=nil{writeError(w,500,"internal_error","Could not list Assignments.",true);return};defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next(){var id,title,workspace,agent,team,worker,computer,state,tier,placement,deadline,lastError,result,created,updated string;var attempt,maxAttempts int
		if err:=rows.Scan(&id,&title,&workspace,&agent,&team,&worker,&computer,&state,&tier,&attempt,&maxAttempts,&placement,&deadline,&lastError,&result,&created,&updated);err!=nil{writeError(w,500,"internal_error","Could not read Assignments.",true);return}
		items=append(items,map[string]any{"id":id,"title":title,"workspace_id":workspace,"agent_id":agent,"team_id":team,"assigned_worker_id":worker,"computer_id":computer,"state":state,"policy_tier":tier,"attempt":attempt,"max_attempts":maxAttempts,"placement_reason":placement,"deadline_at":deadline,"last_error":decodeObject(lastError),"result":decodeObject(result),"created_at":created,"updated_at":updated})
	}
	writeJSON(w,200,map[string]any{"assignments":items})
}

func insertRunAndClaim(ctx context.Context,tx *sql.Tx,assignmentID,workerID,agentID,computerID,leaseToken string,attempt int,placementReason string)(map[string]any,error){
	now:=time.Now().UTC();expires:=now.Add(assignmentLeaseTTL)
	var profileID,profileRev,dialect,modelID string
	err:=tx.QueryRowContext(ctx,"SELECT applied_model_profile_id,applied_model_profile_revision,applied_provider_dialect,applied_provider_model_id FROM workers WHERE id=? AND status='active'",workerID).Scan(&profileID,&profileRev,&dialect,&modelID)
	if err!=nil{return nil,err}
	runID,err:=randomID("run");if err!=nil{return nil,err}
	// The Worker has requested the next Assignment, so the scheduler offers
	// this candidate and the same transaction accepts it for that Worker. Both
	// transitions are durable events; if claim/run/reservation creation fails,
	// the transaction rolls the offer back and the Assignment remains queued.
	offered,err:=tx.ExecContext(ctx,`UPDATE work_assignments SET state='offered',assigned_worker_id=?,placement_reason=?,updated_at=?
		WHERE id=? AND state='queued'`,workerID,placementReason,now.Format(time.RFC3339Nano),assignmentID)
	if err!=nil{return nil,err}
	offeredCount,_:=offered.RowsAffected()
	if offeredCount!=1{return nil,sql.ErrNoRows}
	if err=insertAssignmentEvent(tx,ctx,assignmentID,runID,"offer:"+runID,"assignment.offered","system","server",
		map[string]any{"worker_id":workerID,"placement_reason":placementReason});err!=nil{return nil,err}
	result,err:=tx.ExecContext(ctx,`UPDATE work_assignments SET state='claimed',computer_id=?,attempt=attempt+1,lease_token_hash=?,lease_expires_at=?,updated_at=?
		WHERE id=? AND state='offered' AND assigned_worker_id=?`,
		computerID,hashSecret(leaseToken),expires.Format(time.RFC3339Nano),now.Format(time.RFC3339Nano),assignmentID,workerID)
	if err!=nil{return nil,err}
	changed,_:=result.RowsAffected()
	if changed!=1{return nil,sql.ErrNoRows}
	var attemptNo int
	if err=tx.QueryRowContext(ctx,"SELECT attempt FROM work_assignments WHERE id=?",assignmentID).Scan(&attemptNo);err!=nil{return nil,err}
	_,err=tx.ExecContext(ctx,`INSERT INTO work_runs(id,assignment_id,worker_id,agent_id,computer_id,state,attempt,model_profile_id,model_profile_revision,provider_dialect,provider_model_id,created_at,updated_at) VALUES(?,?,?,?,?,'claimed',?,?,?,?,?,?,?)`,
		runID,assignmentID,workerID,agentID,computerID,attemptNo,profileID,profileRev,dialect,modelID,now.Format(time.RFC3339Nano),now.Format(time.RFC3339Nano))
	if err!=nil{return nil,err}
	var requirementsJSON string
	_ = tx.QueryRowContext(ctx,"SELECT resource_requirements_json FROM work_assignments WHERE id=?",assignmentID).Scan(&requirementsJSON)
	resources:=decodeObject(requirementsJSON)
	cpu,memory,disk,vram,pids:=resourceNumber(resources,"cpu_millicores"),resourceNumber(resources,"memory_bytes"),resourceNumber(resources,"disk_bytes"),resourceNumber(resources,"vram_bytes"),resourceNumber(resources,"pids")
	reservationID,err:=randomID("rsv");if err!=nil{return nil,err}
	if _,err=tx.ExecContext(ctx,"INSERT INTO resource_reservations(id,assignment_id,worker_id,cpu_millicores,memory_bytes,disk_bytes,vram_bytes,pids,created_at) VALUES(?,?,?,?,?,?,?,?,?)",reservationID,assignmentID,workerID,cpu,memory,disk,vram,pids,now.Format(time.RFC3339Nano));err!=nil{return nil,err}
	if err=insertAssignmentEvent(tx,ctx,assignmentID,runID,"claim:"+runID,"claimed","worker",workerID,map[string]any{"agent_id":agentID,"worker_id":workerID,"lease_expires_at":expires.Format(time.RFC3339Nano),"reservation_id":reservationID});err!=nil{return nil,err}
	return map[string]any{"run_id":runID,"attempt":attemptNo,"lease_expires_at":expires.Format(time.RFC3339Nano),"model_profile_id":profileID,"model_profile_revision":profileRev,"provider_dialect":dialect,"provider_model_id":modelID},nil
}

func (s *Server) claimNextAssignment(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	workerID:=workerIDFromContext(r);now:=time.Now().UTC()
	tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not begin claim transaction.",true);return};defer tx.Rollback()
	if err=expireStaleAssignmentsTx(r.Context(),tx,now);err!=nil{writeError(w,500,"internal_error","Could not recover expired Assignment leases.",true);return}
	var workerStatus string;var lastSeen sql.NullString;var capabilitiesJSON string
	if err=tx.QueryRowContext(r.Context(),"SELECT status,last_seen_at,capabilities_json FROM workers WHERE id=?",workerID).Scan(&workerStatus,&lastSeen,&capabilitiesJSON);err!=nil||workerStatus!="active"{writeError(w,403,"worker_inactive","Worker is not active.",false);return}
	if lastSeen.Valid{
		last,parseErr:=time.Parse(time.RFC3339Nano,lastSeen.String)
		if parseErr!=nil||last.After(now.Add(30*time.Second))||time.Duration(s.cfg.WorkerOfflineSecs)<=0||now.Sub(last)>time.Duration(s.cfg.WorkerOfflineSecs)*time.Second{
			writeError(w,409,"worker_offline","Worker heartbeat is stale or invalid; it cannot claim work.",true);return
		}
	}
	rows,err:=tx.QueryContext(r.Context(),`SELECT a.id,a.title,a.instructions,a.workspace_id,a.agent_id,a.team_id,a.policy_tier,a.attempt,a.max_attempts,a.required_capabilities_json,a.resource_requirements_json,a.deadline_at,a.secret_refs_json,
		a.required_model_profile_id,a.required_model_profile_revision,a.soft_preferences_json
		FROM work_assignments a WHERE a.state='queued'
		AND (a.agent_id IN (SELECT id FROM agents WHERE home_worker_id=? AND state='active')
		OR a.team_id IN (SELECT tm.team_id FROM team_members tm JOIN agents ag ON ag.id=tm.agent_id WHERE ag.home_worker_id=? AND ag.state='active'))
		ORDER BY CASE WHEN a.agent_id<>'' THEN 0 ELSE 1 END,a.created_at,a.id LIMIT 100`,workerID,workerID)
	if err!=nil{writeError(w,500,"internal_error","Could not read queued Assignments.",true);return}
	type candidate struct{id,title,instructions,workspace,agent,team,tier,caps,resources,deadline,secretRefs,requiredModel,requiredModelRevision,softPreferences string;attempt,maxAttempts int}
	candidates:=[]candidate{}
	for rows.Next(){var v candidate;if err=rows.Scan(&v.id,&v.title,&v.instructions,&v.workspace,&v.agent,&v.team,&v.tier,&v.attempt,&v.maxAttempts,&v.caps,&v.resources,&v.deadline,&v.secretRefs,&v.requiredModel,&v.requiredModelRevision,&v.softPreferences);err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not decode queued Assignments.",true);return};candidates=append(candidates,v)}
	_=rows.Close()
	var selected map[string]any
	placementRejections:=[]map[string]any{}
	for _,candidate:=range candidates{
		if candidate.deadline!=""{deadline,e:=time.Parse(time.RFC3339Nano,candidate.deadline);if e==nil&&now.After(deadline){_,_=tx.ExecContext(r.Context(),"UPDATE work_assignments SET state='expired',updated_at=? WHERE id=? AND state='queued'",now.Format(time.RFC3339Nano),candidate.id);_=archiveTemporaryAgents(r.Context(),tx,candidate.id,now.Format(time.RFC3339Nano));_=insertAssignmentEvent(tx,r.Context(),candidate.id,"","deadline:"+candidate.id,"expired","system","server",map[string]any{"reason":"deadline_elapsed"});continue}}
		agentID:=candidate.agent
		if agentID==""{_ = tx.QueryRowContext(r.Context(),`SELECT a.id FROM team_members tm JOIN agents a ON a.id=tm.agent_id WHERE tm.team_id=? AND a.home_worker_id=? AND a.state='active' ORDER BY tm.member_role='coordinator' DESC,a.created_at,a.id LIMIT 1`,candidate.team,workerID).Scan(&agentID)}
		if agentID==""{continue}
		eligible,placementReason:=workerMeetsRequirements(r.Context(),tx,workerID,agentID,candidate.team,candidate.id,candidate.workspace,candidate.secretRefs,
			candidate.requiredModel,candidate.requiredModelRevision,candidate.softPreferences,capabilitiesJSON,candidate.caps,candidate.resources,
			time.Duration(s.cfg.WorkerOfflineSecs)*time.Second)
		if !eligible {
			placementRejections=append(placementRejections,map[string]any{"assignment_id":candidate.id,"worker_id":workerID,"eligible":false,"reason":placementReason})
			continue
		}
		var computerID string
		_ = tx.QueryRowContext(r.Context(),"SELECT computer_id FROM agents WHERE id=? AND home_worker_id=?",agentID,workerID).Scan(&computerID)
		leaseToken,e:=randomSecret();if e!=nil{writeError(w,500,"internal_error","Could not create Assignment lease.",true);return}
		run,e:=insertRunAndClaim(r.Context(),tx,candidate.id,workerID,agentID,computerID,leaseToken,candidate.attempt+1,placementReason)
		if e==sql.ErrNoRows{continue};if e!=nil{writeError(w,500,"internal_error","Could not claim Assignment.",true);return}
		workspace:=[]map[string]any{}
		if candidate.workspace!=""{rr,qe:=tx.QueryContext(r.Context(),"SELECT id,kind,name,source,revision,access_mode,materialization,provenance_json,available_node_ids_json FROM workspace_resources WHERE workspace_id=? ORDER BY name COLLATE NOCASE",candidate.workspace);if qe==nil{for rr.Next(){var id,kind,name,source,revision,access,materialization,provenance,nodes string;if rr.Scan(&id,&kind,&name,&source,&revision,&access,&materialization,&provenance,&nodes)==nil{workspace=append(workspace,map[string]any{"id":id,"kind":kind,"name":name,"source":source,"revision":revision,"access_mode":access,"materialization":materialization,"provenance":decodeObject(provenance),"available_node_ids":decodeStringArray(nodes)})}};_=rr.Close()}}
		var secretRefsJSON string
		_ = tx.QueryRowContext(r.Context(),"SELECT secret_refs_json FROM work_assignments WHERE id=?",candidate.id).Scan(&secretRefsJSON)
		var secretRefs []map[string]string
		_ = json.Unmarshal([]byte(secretRefsJSON),&secretRefs)
		if secretRefs==nil { secretRefs=[]map[string]string{} }
		selected=map[string]any{"id":candidate.id,"title":candidate.title,"instructions":candidate.instructions,"workspace_id":candidate.workspace,"agent_id":agentID,"agent_home_computer_id":computerID,"team_id":candidate.team,"policy_tier":candidate.tier,"state":"claimed","workspace_resources":workspace,"required_capabilities":decodeStringArray(candidate.caps),"resource_requirements":decodeObject(candidate.resources),"secret_refs":secretRefs,
			"required_model_profile_id":candidate.requiredModel,"required_model_profile_revision":candidate.requiredModelRevision,
			"soft_preferences":decodeObject(candidate.softPreferences),"placement_reason":placementReason,"lease_token":leaseToken,"run":run}
		break
	}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Worker claim.",true);return}
	writeJSON(w,200,map[string]any{"assignment":selected,"placement_rejections":placementRejections})
}

func workerMeetsRequirements(ctx context.Context,tx *sql.Tx,workerID,agentID,teamID,assignmentID,workspaceID,secretRefsJSON,requiredModelProfileID,requiredModelProfileRevision,softPreferencesJSON,capabilitiesJSON,requiredCapabilitiesJSON,requirementsJSON string,telemetryMaxAge time.Duration)(bool,string){
	if requiredModelProfileID!="" {
		var appliedID,appliedRevision string
		err:=tx.QueryRowContext(ctx,"SELECT applied_model_profile_id,applied_model_profile_revision FROM workers WHERE id=?",workerID).Scan(&appliedID,&appliedRevision)

		if err!=nil||appliedID!=requiredModelProfileID||appliedRevision!=requiredModelProfileRevision {
			return false,fmt.Sprintf("Worker model profile mismatch: required %s@%s, applied %s@%s",requiredModelProfileID,requiredModelProfileRevision,appliedID,appliedRevision)
		}
	}
	required:=[]string{}
	if err:=json.Unmarshal([]byte(requiredCapabilitiesJSON),&required);err!=nil{return false,"required capability document is invalid"}
	capabilities:=decodeObject(capabilitiesJSON)
	for _,name:=range required{
		if !containsStringRecursive(capabilities,name){return false,"Worker is missing required capability: "+name}
	}

	var nodeID string
	if err:=tx.QueryRowContext(ctx,"SELECT id FROM nodes WHERE worker_id=?",workerID).Scan(&nodeID);err!=nil{return false,"Worker has no enrolled Node identity"}

	if workspaceID!=""{
		var workspaceAccess int
		if err:=tx.QueryRowContext(ctx,`SELECT
			(SELECT COUNT(*) FROM agent_workspaces WHERE agent_id=? AND workspace_id=?) +
			(SELECT COUNT(*) FROM team_members tm JOIN team_workspaces tw ON tw.team_id=tm.team_id WHERE tm.agent_id=? AND tw.workspace_id=?)`,
			agentID,workspaceID,agentID,workspaceID).Scan(&workspaceAccess);err!=nil||workspaceAccess==0{
			return false,"selected Agent has no explicit access to the Assignment Workspace"
		}
		rows,err:=tx.QueryContext(ctx,"SELECT kind,source,available_node_ids_json FROM workspace_resources WHERE workspace_id=? ORDER BY id",workspaceID)
		if err!=nil{return false,"Workspace resource graph could not be inspected"}
		for rows.Next(){
			var kind,source,availableJSON string
			if err:=rows.Scan(&kind,&source,&availableJSON);err!=nil{_=rows.Close();return false,"Workspace resource graph is unreadable"}
			if kind=="local_folder"{
				prefix:="worker://"+workerID+"/"
				if !strings.HasPrefix(source,prefix){_=rows.Close();return false,"Worker-local folder is not materialized on this Worker"}
				var availableNodes []string
				if err:=json.Unmarshal([]byte(availableJSON),&availableNodes);err!=nil{_=rows.Close();return false,"local-folder availability metadata is invalid"}
				if len(availableNodes)>0{
					found:=false
					for _,availableNode:=range availableNodes{if availableNode==nodeID{found=true;break}}
					if !found{_=rows.Close();return false,"Workspace local folder is not declared available on this Node"}
				}
			}
			if kind=="artifact"{
				artifactID:=strings.TrimPrefix(source,"artifact://")
				var available int
				if !strings.HasPrefix(source,"artifact://") || !validIdentifier(artifactID,192) ||
					tx.QueryRowContext(ctx,`SELECT COUNT(*) FROM work_artifacts a JOIN work_artifact_blobs b ON b.artifact_id=a.id
						WHERE a.id=? AND a.workspace_id=? AND a.state='available'`,artifactID,workspaceID).Scan(&available)!=nil || available!=1{
					_=rows.Close();return false,"Workspace Artifact content is missing, unavailable, or outside this Workspace"
				}
			}
		}
		if err:=rows.Err();err!=nil{_=rows.Close();return false,"Workspace resource graph could not be read"}
		_=rows.Close()
	}

	var secretRefs []struct{SecretRefID string `json:"secret_ref_id"`;Purpose string `json:"purpose"`}
	if secretRefsJSON!=""{
		if err:=json.Unmarshal([]byte(secretRefsJSON),&secretRefs);err!=nil{return false,"Assignment Secret Reference metadata is invalid"}
	}
	for _,ref:=range secretRefs{
		var count int
		err:=tx.QueryRowContext(ctx,`SELECT COUNT(*) FROM secret_grants g JOIN secrets s ON s.id=g.secret_id
			WHERE g.secret_id=? AND g.scope_kind='assignment' AND g.scope_id=? AND g.purpose=?
			AND s.revoked_at='' AND g.revoked_at='' AND (g.expires_at='' OR g.expires_at>?)`,
			ref.SecretRefID,assignmentID,ref.Purpose,time.Now().UTC().Format(time.RFC3339Nano)).Scan(&count)
		if err!=nil||count==0{return false,"Assignment Secret grant is missing, revoked, expired, or has the wrong purpose"}
	}

	requirements:=decodeObject(requirementsJSON)
	supportedRequirements:=map[string]bool{"cpu_millicores":true,"memory_bytes":true,"disk_bytes":true,"vram_bytes":true,"pids":true,"timeout_ms":true}
	for key,raw:=range requirements{
		value,ok:=raw.(float64)
		if !ok || value<0{return false,"resource requirement "+key+" must be a non-negative number"}
		if !supportedRequirements[key] && value>0{return false,"Worker scheduler does not recognize hard resource requirement: "+key}
	}
	resourceKeys:=[]string{"cpu_millicores","memory_bytes","disk_bytes","vram_bytes","pids"}
	needsTelemetry:=false
	for _,key:=range resourceKeys{
		if value,ok:=requirements[key].(float64);ok&&value>0{needsTelemetry=true}
	}
	if !needsTelemetry{
		yield,matched,preferenceReason:=evaluateSoftPlacementPreference(ctx,tx,workerID,teamID,agentID,assignmentID,workspaceID,secretRefsJSON,
			requiredModelProfileID,requiredModelProfileRevision,softPreferencesJSON,requiredCapabilitiesJSON,requirementsJSON,telemetryMaxAge)
		if yield{return false,preferenceReason}
		reason:="eligible: required capabilities, hard model profile, Workspace locality and Assignment Secret grants verified; no live capacity constraint requested"
		if matched{reason+="; soft placement preference matched"}
		if preferenceReason!=""&&!matched{reason+="; soft preference fallback: "+preferenceReason}
		return true,reason
	}

	var telemetryJSON,sampledAt,receivedAt string
	err:=tx.QueryRowContext(ctx,"SELECT telemetry_json,sampled_at,received_at FROM node_telemetry WHERE worker_id=? ORDER BY id DESC LIMIT 1",workerID).Scan(&telemetryJSON,&sampledAt,&receivedAt)
	if err!=nil{return false,"live resource telemetry is unavailable; capacity-constrained work fails closed"}
	received,err1:=time.Parse(time.RFC3339Nano,receivedAt)
	sampled,err2:=time.Parse(time.RFC3339Nano,sampledAt)
	now:=time.Now().UTC()
	if err1!=nil||err2!=nil||received.After(now.Add(30*time.Second))||sampled.After(now.Add(30*time.Second))||
		telemetryMaxAge<=0||now.Sub(received)>telemetryMaxAge||now.Sub(sampled)>telemetryMaxAge{
		return false,"live resource telemetry is stale; capacity-constrained work fails closed"
	}
	telemetry:=decodeObject(telemetryJSON)
	inventoryJSON:=""
	if err:=tx.QueryRowContext(ctx,"SELECT inventory_json FROM node_inventory_snapshots WHERE worker_id=? ORDER BY id DESC LIMIT 1",workerID).Scan(&inventoryJSON);err!=nil{
		return false,"static hardware inventory is unavailable for the requested resource constraints"
	}
	inventory:=decodeObject(inventoryJSON)
	cpuInventory:=decodeJSONMap(jsonBytes(inventory["cpu"]))
	logicalCores,ok:=cpuInventory["logical_cores"].(float64)
	if value,needed:=requirements["cpu_millicores"].(float64);needed&&value>0{
		if !ok||logicalCores<=0{return false,"static logical CPU core count is unknown"}
		utilization,ok:=telemetry["cpu_utilization"].(float64)
		if !ok||utilization<0||utilization>100{return false,"live CPU utilization is unavailable"}
		var reserved int64
		if err:=tx.QueryRowContext(ctx,"SELECT COALESCE(SUM(cpu_millicores),0) FROM resource_reservations WHERE worker_id=? AND status='active'",workerID).Scan(&reserved);err!=nil{return false,"active CPU reservations could not be read"}
		if observed:=decodeJSONMap(jsonBytes(telemetry["reserved"]));observed["cpu_millicores"]!=nil{
			if v,ok:=observed["cpu_millicores"].(float64);ok&&int64(v)>reserved{reserved=int64(v)}
		}
		available:=logicalCores*1000*(1-utilization/100)-float64(reserved)
		if available<value{return false,fmt.Sprintf("insufficient CPU after active reservations: %.0f millicores available, %.0f required",available,value)}
	}
	if value,needed:=requirements["memory_bytes"].(float64);needed&&value>0{
		available,ok:=telemetry["memory_available_bytes"].(float64)
		if !ok{return false,"live available-memory telemetry is missing"}
		var reserved int64
		if err:=tx.QueryRowContext(ctx,"SELECT COALESCE(SUM(memory_bytes),0) FROM resource_reservations WHERE worker_id=? AND status='active'",workerID).Scan(&reserved);err!=nil{return false,"active memory reservations could not be read"}
		if observed:=decodeJSONMap(jsonBytes(telemetry["reserved"]));observed["memory_bytes"]!=nil{
			if v,ok:=observed["memory_bytes"].(float64);ok&&int64(v)>reserved{reserved=int64(v)}
		}
		available-=float64(reserved)
		if available<value{return false,fmt.Sprintf("insufficient memory after active reservations: %.0f bytes available, %.0f required",available,value)}
	}
	if value,needed:=requirements["disk_bytes"].(float64);needed&&value>0{
		available,ok:=telemetry["storage_available_bytes"].(float64)
		if !ok{return false,"live available-storage telemetry is missing"}
		var reserved int64
		if err:=tx.QueryRowContext(ctx,"SELECT COALESCE(SUM(disk_bytes),0) FROM resource_reservations WHERE worker_id=? AND status='active'",workerID).Scan(&reserved);err!=nil{return false,"active disk reservations could not be read"}
		if observed:=decodeJSONMap(jsonBytes(telemetry["reserved"]));observed["disk_bytes"]!=nil{
			if v,ok:=observed["disk_bytes"].(float64);ok&&int64(v)>reserved{reserved=int64(v)}
		}
		if available-float64(reserved)<value{return false,fmt.Sprintf("insufficient disk after active reservations: %.0f bytes available, %.0f required",available-float64(reserved),value)}
	}
	if value,needed:=requirements["vram_bytes"].(float64);needed&&value>0{
		gpus,ok:=telemetry["gpus"].([]any)
		if !ok{return false,"live GPU availability telemetry is missing"}
		available:=float64(0)
		for _,raw:=range gpus{gpu,ok:=raw.(map[string]any);if !ok{continue};if v,ok:=gpu["available_vram_bytes"].(float64);ok{available+=v}}
		var reserved int64
		if err:=tx.QueryRowContext(ctx,"SELECT COALESCE(SUM(vram_bytes),0) FROM resource_reservations WHERE worker_id=? AND status='active'",workerID).Scan(&reserved);err!=nil{return false,"active VRAM reservations could not be read"}
		if observed:=decodeJSONMap(jsonBytes(telemetry["reserved"]));observed["vram_bytes"]!=nil{
			if v,ok:=observed["vram_bytes"].(float64);ok&&int64(v)>reserved{reserved=int64(v)}
		}
		available-=float64(reserved)
		if available<value{return false,fmt.Sprintf("insufficient VRAM after active reservations: %.0f bytes available, %.0f required",available,value)}
	}
	if health,ok:=telemetry["worker_health"].(string);ok && health!="" && health!="healthy" && health!="unknown" {
		return false,"Worker health telemetry is not healthy: "+health
	}
	if value,needed:=requirements["pids"].(float64);needed&&value>0{
		var maxPIDs float64
		found:=false
		capabilityList,_:=inventory["capabilities"].([]any)
		for _,raw:=range capabilityList{
			capability,ok:=raw.(map[string]any);if !ok{continue}
			constraints,ok:=capability["constraints"].(map[string]any);if !ok{continue}
			if name,_:=capability["name"].(string);name=="computer.pids"{
				if max,ok:=constraints["max_pids"].(float64);ok{maxPIDs=max;found=true}
			}
		}
		if !found{return false,"Worker did not advertise a static PID capacity"}
		var reserved int64
		if err:=tx.QueryRowContext(ctx,"SELECT COALESCE(SUM(pids),0) FROM resource_reservations WHERE worker_id=? AND status='active'",workerID).Scan(&reserved);err!=nil{
			return false,"active PID reservations could not be read"
		}
		if observed:=decodeJSONMap(jsonBytes(telemetry["reserved"]));observed["pids"]!=nil{
			if value,ok:=observed["pids"].(float64);ok&&int64(value)>reserved{reserved=int64(value)}
		}
		available:=maxPIDs-float64(reserved)
		if available<value{return false,fmt.Sprintf("insufficient PID capacity after active reservations: %.0f slots available, %.0f required",available,value)}
	}
	yield,matched,preferenceReason:=evaluateSoftPlacementPreference(ctx,tx,workerID,teamID,agentID,assignmentID,workspaceID,secretRefsJSON,
		requiredModelProfileID,requiredModelProfileRevision,softPreferencesJSON,requiredCapabilitiesJSON,requirementsJSON,telemetryMaxAge)
	if yield{return false,preferenceReason}
	reason:="eligible: fresh telemetry confirms requested resources remain available after active reservations; hardware, Workspace, and Secret requirements satisfied"
	if matched{reason+="; soft placement preference matched"}
	if preferenceReason!=""&&!matched{reason+="; soft preference fallback: "+preferenceReason}
	return true,reason
}

func evaluateSoftPlacementPreference(ctx context.Context,tx *sql.Tx,currentWorkerID,teamID,currentAgentID,assignmentID,workspaceID,secretRefsJSON,
	requiredModelProfileID,requiredModelProfileRevision,softPreferencesJSON,requiredCapabilitiesJSON,requirementsJSON string,telemetryMaxAge time.Duration)(bool,bool,string){
	if teamID==""||strings.TrimSpace(softPreferencesJSON)==""||softPreferencesJSON=="{}"||softPreferencesJSON=="null" {
		return false,false,""
	}
	preferences:=decodeObject(softPreferencesJSON)
	if len(preferences)==0{return false,false,""}
	key,raw:="",any(nil)
	for preference,value:=range preferences{key,raw=preference,value}
	preferred,ok:=raw.(string)
	if !ok||preferred==""{return false,false,"stored soft preference is invalid"}
	preferredWorkers:=[]string{}
	switch key{
	case "preferred_worker_id":
		preferredWorkers=append(preferredWorkers,preferred)
	case "preferred_node_id":
		var preferredWorker string
		if err:=tx.QueryRowContext(ctx,"SELECT worker_id FROM nodes WHERE id=?",preferred).Scan(&preferredWorker);err==nil&&preferredWorker!="" {
			preferredWorkers=append(preferredWorkers,preferredWorker)
		}
	case "prefer_model_profile_id":
		rows,err:=tx.QueryContext(ctx,"SELECT id FROM workers WHERE status='active' AND applied_model_profile_id=? ORDER BY id",preferred)
		if err==nil{
			for rows.Next(){var workerID string;if rows.Scan(&workerID)==nil{preferredWorkers=append(preferredWorkers,workerID)}}
			_=rows.Close()
		}
	default:
		return false,false,"stored soft preference is unsupported"
	}
	if len(preferredWorkers)==0{return false,false,"preferred placement is not currently available"}
	seen:=map[string]bool{}
	for _,preferredWorker:=range preferredWorkers{
		if seen[preferredWorker]{continue}
		seen[preferredWorker]=true
		var status string
		var lastSeen sql.NullString
		var preferredCapabilities string
		if err:=tx.QueryRowContext(ctx,"SELECT status,last_seen_at,capabilities_json FROM workers WHERE id=?",preferredWorker).Scan(&status,&lastSeen,&preferredCapabilities);err!=nil||status!="active"||!lastSeen.Valid{
			continue
		}
		last,err:=time.Parse(time.RFC3339Nano,lastSeen.String)
		now:=time.Now().UTC()
		if err!=nil||last.After(now.Add(30*time.Second))||telemetryMaxAge<=0||now.Sub(last)>telemetryMaxAge{continue}
		var preferredAgent string
		err=tx.QueryRowContext(ctx,`SELECT a.id FROM team_members tm JOIN agents a ON a.id=tm.agent_id
			WHERE tm.team_id=? AND a.home_worker_id=? AND a.state='active'
			ORDER BY tm.member_role='coordinator' DESC,a.created_at,a.id LIMIT 1`,teamID,preferredWorker).Scan(&preferredAgent)
		if err!=nil||preferredAgent==""{continue}
		if preferredWorker==currentWorkerID{
			return false,true,""
		}
		eligible,reason:=workerMeetsRequirements(ctx,tx,preferredWorker,preferredAgent,teamID,assignmentID,workspaceID,secretRefsJSON,
			requiredModelProfileID,requiredModelProfileRevision,"{}",preferredCapabilities,requiredCapabilitiesJSON,requirementsJSON,telemetryMaxAge)
		if eligible{
			return true,false,fmt.Sprintf("yielding to preferred placement %s because it is online and satisfies hard requirements",preferredWorker)
		}
		_ = reason
	}
	switch key{
	case "preferred_worker_id": return false,false,"preferred Worker is offline, lacks a Team Agent, or fails hard eligibility"
	case "preferred_node_id": return false,false,"preferred Node's Worker is offline, lacks a Team Agent, or fails hard eligibility"
	case "prefer_model_profile_id": return false,false,"no online Team Worker with the preferred applied model profile satisfies hard eligibility"
	}
	return false,false,"preferred placement is unavailable"
}

func containsStringRecursive(value any,needle string)bool{
	switch v:=value.(type){
	case string:return v==needle
	case []any:for _,item:=range v{if containsStringRecursive(item,needle){return true}}
	case map[string]any:for key,item:=range v{if key==needle{if b,ok:=item.(bool);ok&&b{return true}};if containsStringRecursive(item,needle){return true}}
	}
	return false
}

func archiveTemporaryAgents(ctx context.Context,store interface{ ExecContext(context.Context,string,...any)(sql.Result,error) },assignmentID,now string)error {
	_,err:=store.ExecContext(ctx,"UPDATE agents SET state='archived',updated_at=? WHERE kind='temporary' AND parent_assignment_id=? AND state<>'archived'",now,assignmentID)
	return err
}

func expireStaleAssignmentsTx(ctx context.Context,tx *sql.Tx,now time.Time)error{
	rows,err:=tx.QueryContext(ctx,"SELECT id,attempt,max_attempts,deadline_at FROM work_assignments WHERE state IN ('claimed','running') AND lease_expires_at<>'' AND lease_expires_at<=?",now.Format(time.RFC3339Nano))
	if err!=nil{return err};type stale struct{id,deadline string;attempt,max int};items:=[]stale{}
	for rows.Next(){var v stale;if err:=rows.Scan(&v.id,&v.attempt,&v.max,&v.deadline);err!=nil{_=rows.Close();return err};items=append(items,v)};_=rows.Close()
	for _,item:=range items{
		state:="queued";if item.attempt>=item.max{state="failed"}
		if item.deadline!=""{deadline,e:=time.Parse(time.RFC3339Nano,item.deadline);if e==nil&&!deadline.After(now){state="expired"}}
		_,err=tx.ExecContext(ctx,"UPDATE work_assignments SET state=?,assigned_worker_id='',lease_token_hash='',lease_expires_at='',last_error_json=?,updated_at=? WHERE id=? AND state IN ('claimed','running')",
			state,jsonBytes(map[string]any{"code":"lease_expired","message":"Worker lease expired before the Assignment reached a terminal state."}),now.Format(time.RFC3339Nano),item.id);if err!=nil{return err}
		_,err=tx.ExecContext(ctx,"UPDATE work_runs SET state='interrupted',finished_at=?,updated_at=? WHERE assignment_id=? AND state IN ('claimed','running')",now.Format(time.RFC3339Nano),now.Format(time.RFC3339Nano),item.id);if err!=nil{return err}
		_,err=tx.ExecContext(ctx,"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now.Format(time.RFC3339Nano),item.id);if err!=nil{return err}
		if state=="failed" || state=="expired" {
			if err=archiveTemporaryAgents(ctx,tx,item.id,now.Format(time.RFC3339Nano));err!=nil{return err}
		}
		if err=insertAssignmentEvent(tx,ctx,item.id,"","lease-expired:"+item.id+":"+now.Format("20060102150405"),"lease.expired","system","server",map[string]any{"next_state":state});err!=nil{return err}
	}
	return nil
}

func (s *Server) validateAssignmentLease(ctx context.Context,workerID,assignmentID,token string)(string,error){
	if token==""||len(token)>256{return "",fmt.Errorf("invalid lease token")}
	var runID string;var tokenHash,expires,state string
	err:=s.db.DB.QueryRowContext(ctx,`SELECT a.lease_token_hash,a.lease_expires_at,a.state,r.id FROM work_assignments a JOIN work_runs r ON r.assignment_id=a.id AND r.attempt=a.attempt
		WHERE a.id=? AND a.assigned_worker_id=? ORDER BY r.created_at DESC LIMIT 1`,assignmentID,workerID).Scan(&tokenHash,&expires,&state,&runID)
	if err!=nil{return "",err}
	if state!="claimed"&&state!="running"{return "",fmt.Errorf("assignment is not leased")}
	if tokenHash!=hashSecret(token){return "",fmt.Errorf("lease token mismatch")}
	deadline,err:=time.Parse(time.RFC3339Nano,expires);if err!=nil||time.Now().After(deadline){return "",fmt.Errorf("assignment lease expired")}
	return runID,nil
}

func (s *Server) renewAssignmentLease(w http.ResponseWriter,r *http.Request){
	if !allowJSON(w,r){return}
	var input struct{LeaseToken string `json:"lease_token"`;ExtendSeconds int `json:"extend_seconds"`}
	if decodeJSON(r,&input,8*1024)!=nil||input.ExtendSeconds<15||input.ExtendSeconds>int(maxAssignmentLease.Seconds()){writeError(w,400,"invalid_lease","Lease token and extension (15–300 seconds) are required.",false);return}
	workerID:=workerIDFromContext(r);assignmentID:=r.PathValue("id")
	if _,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken);err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}
	expires:=time.Now().UTC().Add(time.Duration(input.ExtendSeconds)*time.Second).Format(time.RFC3339Nano)
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE work_assignments SET lease_expires_at=?,updated_at=? WHERE id=? AND assigned_worker_id=? AND lease_token_hash=? AND lease_expires_at>? AND state IN ('claimed','running')",expires,now,assignmentID,workerID,hashSecret(input.LeaseToken),now)
	if err!=nil{writeError(w,500,"internal_error","Could not renew Assignment lease.",true);return}
	changed,_:=result.RowsAffected()
	if changed!=1{writeError(w,409,"lease_invalid","Assignment lease is no longer active.",false);return}
	writeJSON(w,200,map[string]any{"assignment_id":assignmentID,"lease_expires_at":expires})
}

func (s *Server) startAssignmentRun(w http.ResponseWriter,r *http.Request){
	if !allowJSON(w,r){return}
	var input struct{LeaseToken string `json:"lease_token"`;LocalRunID string `json:"local_run_id"`;ComputerID string `json:"computer_id"`}
	if decodeJSON(r,&input,8*1024)!=nil||len(input.LocalRunID)>128||len(input.ComputerID)>128{
		writeError(w,400,"invalid_run_start","A valid lease token and bounded local run/Computer IDs are required.",false);return
	}
	workerID:=workerIDFromContext(r);assignmentID:=r.PathValue("id")
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken)
	if err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}
	if input.ComputerID==""{writeError(w,400,"computer_required","An Assignment must start inside an explicitly registered managed Computer.",false);return}
	var agentID string
	if err=s.db.DB.QueryRowContext(r.Context(),"SELECT agent_id FROM work_runs WHERE id=? AND worker_id=?",runID,workerID).Scan(&agentID);err!=nil{
		writeError(w,404,"run_not_found","Active Assignment run was not found.",false);return
	}
	var count int
	if err=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM managed_computers WHERE id=? AND worker_id=? AND state='running' AND kind='ephemeral' AND assignment_id=? AND agent_id=?",input.ComputerID,workerID,assignmentID,agentID).Scan(&count);err!=nil||count!=1{
		writeError(w,403,"computer_not_authorized","The ephemeral Computer is not registered for this Assignment, Agent, and Worker.",false);return
	}
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil{writeError(w,500,"internal_error","Could not begin Assignment start transaction.",true);return}
	defer tx.Rollback()
	updated,err:=tx.ExecContext(r.Context(),`UPDATE work_assignments SET state='running',
		computer_id=?,updated_at=?
		WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running')
		AND lease_token_hash=? AND lease_expires_at>?`,
		input.ComputerID,now,assignmentID,workerID,hashSecret(input.LeaseToken),now)
	if err!=nil{writeError(w,500,"internal_error","Could not start Assignment.",true);return}
	changed,_:=updated.RowsAffected()
	if changed!=1{writeError(w,409,"lease_invalid","Assignment lease is no longer active or was already transitioned.",false);return}
	runUpdate,err:=tx.ExecContext(r.Context(),`UPDATE work_runs SET state='running',local_run_id=?,computer_id=?,started_at=CASE WHEN started_at='' THEN ? ELSE started_at END,updated_at=?
		WHERE id=? AND worker_id=? AND state IN ('claimed','running')`,input.LocalRunID,input.ComputerID,now,now,runID,workerID)
	if err!=nil{writeError(w,500,"internal_error","Could not start Assignment Run.",true);return}
	runChanged,_:=runUpdate.RowsAffected()
	if runChanged!=1{writeError(w,409,"run_not_active","Assignment Run is no longer startable.",false);return}
	if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"run-start:"+runID,"run.started","worker",workerID,map[string]any{"computer_id":input.ComputerID});err!=nil{
		writeError(w,500,"internal_error","Could not persist Assignment start event.",true);return
	}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Assignment start.",true);return}
	writeJSON(w,200,map[string]any{"assignment_id":assignmentID,"run_id":runID,"state":"running"})
}

func (s *Server) appendAssignmentEvents(w http.ResponseWriter,r *http.Request){
	if !allowJSON(w,r){return}
	var input struct{
		LeaseToken string `json:"lease_token"`
		Events []struct{EventID string `json:"event_id"`;Type string `json:"type"`;Payload map[string]any `json:"payload"`} `json:"events"`
	}
	if decodeJSON(r,&input,64*1024)!=nil||len(input.Events)==0||len(input.Events)>100{
		writeError(w,400,"invalid_events","Between one and 100 bounded events are required.",false);return
	}
	workerID:=workerIDFromContext(r);assignmentID:=r.PathValue("id")
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken)
	if err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}
	allowed:=map[string]bool{"message.delta":true,"tool.started":true,"tool.completed":true,"run.progress":true,"run.blocked":true,"artifact.created":true,"approval.requested":true,"agent.message":true}
	for _,event:=range input.Events{
		if !validIdentifier(event.EventID,128)||!allowed[event.Type]||len(event.Payload)>32{
			writeError(w,400,"invalid_event","Event ID, type or payload is invalid.",false);return
		}
	}
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil{writeError(w,500,"internal_error","Could not begin event transaction.",true);return}
	defer tx.Rollback()
	var active int
	err=tx.QueryRowContext(r.Context(),`SELECT COUNT(*) FROM work_assignments
		WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running')
		AND lease_token_hash=? AND lease_expires_at>?`,assignmentID,workerID,hashSecret(input.LeaseToken),now).Scan(&active)
	if err!=nil{writeError(w,500,"internal_error","Could not revalidate event lease.",true);return}
	if active!=1{writeError(w,409,"lease_invalid","Assignment lease expired or transitioned before event persistence.",false);return}
	for _,event:=range input.Events{
		if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,event.EventID,event.Type,"worker",workerID,event.Payload);err!=nil{
			writeError(w,500,"internal_error","Could not persist Assignment event.",true);return
		}
	}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Assignment events.",true);return}
	writeJSON(w,202,map[string]any{"accepted":len(input.Events),"run_id":runID})
}

func (s *Server) completeAssignment(w http.ResponseWriter,r *http.Request){
	if !allowJSON(w,r){return}
	var input struct{LeaseToken string `json:"lease_token"`;Result map[string]any `json:"result"`;Artifacts []struct{Name string `json:"name"`;MediaType string `json:"media_type"`;RelativePath string `json:"relative_path"`;Checksum string `json:"checksum_sha256"`;Size int64 `json:"size_bytes"`} `json:"artifacts"`}
	if decodeJSON(r,&input,64*1024)!=nil||len(input.Result)>64||len(input.Artifacts)>100{writeError(w,400,"invalid_completion","A bounded result and artifact list are required.",false);return}
	workerID:=workerIDFromContext(r);assignmentID:=r.PathValue("id")
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken);if err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}
	for _,artifact:=range input.Artifacts{
		if requireText(artifact.Name,200,"artifact.name")!=nil||strings.ContainsAny(artifact.Name,"/\\\\\r\n\x00")||!validWorkArtifactPath(artifact.RelativePath)||artifact.MediaType==""||len(artifact.MediaType)>128||artifact.Size<0||artifact.Size>maxWorkArtifactBytes||len(artifact.Checksum)!=64{
			writeError(w,400,"invalid_artifact","Artifact metadata must match a verified AI_out upload.",false);return
		}
	}
	now:=time.Now().UTC().Format(time.RFC3339Nano);tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not begin completion transaction.",true);return};defer tx.Rollback()
	// Older clients may include artifact metadata in the completion request. Treat
	// it as a consistency assertion only: the bytes must already exist in the
	// artifact blob table and the metadata must belong to this exact Run/Worker.
	// Artifact creation is exclusively performed by the checksum-verified upload API.
	for _,artifact:=range input.Artifacts{
		var uploaded int
		err=tx.QueryRowContext(r.Context(),
			"SELECT COUNT(*) FROM work_artifacts a "+
			"JOIN work_artifact_blobs b ON b.artifact_id=a.id "+
			"WHERE a.assignment_id=? AND a.run_id=? AND a.worker_id=? AND a.name=? "+
			"AND a.media_type=? AND a.relative_path=? AND a.checksum_sha256=? "+
			"AND a.size_bytes=? AND a.state='available'",
			assignmentID,runID,workerID,artifact.Name,artifact.MediaType,artifact.RelativePath,strings.ToLower(artifact.Checksum),artifact.Size).Scan(&uploaded)
		if err!=nil{writeError(w,500,"internal_error","Could not verify uploaded artifact metadata.",true);return}
		if uploaded==0{writeError(w,409,"artifact_not_uploaded","Completion referenced an artifact that was not uploaded and verified for this Run.",false);return}
	}
	result,updateErr:=tx.ExecContext(r.Context(),"UPDATE work_assignments SET state='succeeded',lease_token_hash='',lease_expires_at='',result_json=?,updated_at=? WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running') AND lease_token_hash=? AND lease_expires_at>?",jsonBytes(input.Result),now,assignmentID,workerID,hashSecret(input.LeaseToken),now)
	if updateErr!=nil{writeError(w,500,"internal_error","Could not complete Assignment.",true);return}
	changed,_:=result.RowsAffected()
	if changed!=1{writeError(w,409,"lease_invalid","Assignment has already transitioned or its lease is no longer active.",false);return}
	if _,err=tx.ExecContext(r.Context(),"UPDATE work_runs SET state='completed',result_json=?,finished_at=?,updated_at=? WHERE id=?",jsonBytes(input.Result),now,now,runID);err!=nil{writeError(w,500,"internal_error","Could not complete run history.",true);return}
	var artifactCount int
	if err=tx.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM work_artifacts WHERE assignment_id=?",assignmentID).Scan(&artifactCount);err!=nil{writeError(w,500,"internal_error","Could not count Assignment artifacts.",true);return}
	_,_=tx.ExecContext(r.Context(),"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now,assignmentID)
	if err=archiveTemporaryAgents(r.Context(),tx,assignmentID,now);err!=nil{writeError(w,500,"internal_error","Could not archive temporary Agents owned by the completed Assignment.",true);return}
	_=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"run-complete:"+runID,"assignment.succeeded","worker",workerID,map[string]any{"artifact_count":artifactCount})
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Assignment completion.",true);return}
	s.recordAudit("worker",workerID,"assignment.succeeded",assignmentID,map[string]any{"run_id":runID,"artifact_count":artifactCount})
	writeJSON(w,200,map[string]any{"assignment_id":assignmentID,"run_id":runID,"state":"succeeded","artifacts":artifactCount})
}

func (s *Server) failAssignment(w http.ResponseWriter,r *http.Request){
	if !allowJSON(w,r){return}
	var input struct{
		LeaseToken string `json:"lease_token"`
		Code string `json:"code"`
		Message string `json:"message"`
		Retryable bool `json:"retryable"`
	}
	if decodeJSON(r,&input,16*1024)!=nil||!validIdentifier(input.Code,96)||len(input.Message)>1000{
		writeError(w,400,"invalid_failure","Stable error code and bounded message are required.",false);return
	}
	workerID:=workerIDFromContext(r);assignmentID:=r.PathValue("id")
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken)
	if err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}

	nowTime:=time.Now().UTC()
	now:=nowTime.Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil{writeError(w,500,"internal_error","Could not begin Assignment failure transaction.",true);return}
	defer tx.Rollback()

	var attempt,max int
	var deadline string
	if err=tx.QueryRowContext(r.Context(),"SELECT attempt,max_attempts,deadline_at FROM work_assignments WHERE id=? AND assigned_worker_id=?",assignmentID,workerID).Scan(&attempt,&max,&deadline);err!=nil{
		writeError(w,409,"assignment_not_active","Assignment is no longer owned by this Worker.",false);return
	}
	next:="failed"
	if input.Retryable&&attempt<max{next="queued"}
	if deadline!=""{
		if parsed,e:=time.Parse(time.RFC3339Nano,deadline);e==nil&&!parsed.After(nowTime){next="expired"}
	}
	result,err:=tx.ExecContext(r.Context(),`UPDATE work_assignments SET state=?,
		assigned_worker_id=CASE WHEN ?='queued' THEN '' ELSE assigned_worker_id END,
		lease_token_hash='',lease_expires_at='',last_error_json=?,updated_at=?
		WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running')
		AND lease_token_hash=? AND lease_expires_at>?`,
		next,next,jsonBytes(map[string]any{"code":input.Code,"message":input.Message,"retryable":input.Retryable}),
		now,assignmentID,workerID,hashSecret(input.LeaseToken),now)
	if err!=nil{writeError(w,500,"internal_error","Could not record Assignment failure.",true);return}
	changed,_:=result.RowsAffected()
	if changed!=1{writeError(w,409,"lease_invalid","Assignment lease is no longer active or was already transitioned.",false);return}

	if _,err=tx.ExecContext(r.Context(),"UPDATE work_runs SET state='failed',error_json=?,finished_at=?,updated_at=? WHERE id=? AND worker_id=? AND state IN ('claimed','running')",
		jsonBytes(map[string]any{"code":input.Code,"message":input.Message}),now,now,runID,workerID);err!=nil{
		writeError(w,500,"internal_error","Could not update Assignment Run history.",true);return
	}
	if _,err=tx.ExecContext(r.Context(),"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now,assignmentID);err!=nil{
		writeError(w,500,"internal_error","Could not release Assignment reservations.",true);return
	}
	if next=="failed"||next=="expired"{
		if err=archiveTemporaryAgents(r.Context(),tx,assignmentID,now);err!=nil{
			writeError(w,500,"internal_error","Could not archive temporary Agents after terminal failure.",true);return
		}
	}
	if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"run-failed:"+runID,"assignment."+next,"worker",workerID,map[string]any{"code":input.Code,"retryable":input.Retryable});err!=nil{
		writeError(w,500,"internal_error","Could not append Assignment failure event.",true);return
	}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit Assignment failure.",true);return}
	s.recordAudit("worker",workerID,"assignment."+next,assignmentID,map[string]any{"run_id":runID,"error_code":input.Code})
	writeJSON(w,200,map[string]any{"assignment_id":assignmentID,"run_id":runID,"state":next})
}

func (s *Server) cancelWorkAssignment(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id");user:=userFromContext(r);now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil { writeError(w,500,"internal_error","Could not begin Assignment cancellation.",true); return };defer tx.Rollback()
	var state,runID string
	if err=tx.QueryRowContext(r.Context(),"SELECT state,(SELECT id FROM work_runs WHERE assignment_id=work_assignments.id AND state IN ('claimed','running') ORDER BY attempt DESC LIMIT 1) FROM work_assignments WHERE id=?",id).Scan(&state,&runID);err!=nil { writeError(w,404,"assignment_not_found","Assignment was not found.",false); return }
	switch state { case "succeeded","failed","cancelled","expired": writeError(w,409,"assignment_terminal","Terminal Assignments cannot be cancelled.",false);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE work_assignments SET state='cancelled',lease_token_hash='',lease_expires_at='',updated_at=? WHERE id=?",now,id);err!=nil { writeError(w,500,"internal_error","Could not cancel Assignment.",true);return }
	if runID!="" { if _,err=tx.ExecContext(r.Context(),"UPDATE work_runs SET state='cancelled',finished_at=?,updated_at=? WHERE id=?",now,now,runID);err!=nil { writeError(w,500,"internal_error","Could not cancel active Run.",true);return } }
	if _,err=tx.ExecContext(r.Context(),"UPDATE approval_requests SET status='cancelled',decided_by=?,decided_at=?,decision_reason='Assignment cancelled' WHERE assignment_id=? AND status='pending'",user.ID,now,id);err!=nil { writeError(w,500,"internal_error","Could not cancel pending approvals.",true);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now,id);err!=nil { writeError(w,500,"internal_error","Could not release Assignment reservations.",true);return }
	if err=archiveTemporaryAgents(r.Context(),tx,id,now);err!=nil { writeError(w,500,"internal_error","Could not archive temporary Agents after cancellation.",true);return }
	if err=insertAssignmentEvent(tx,r.Context(),id,runID,"cancel:"+id,"assignment.cancelled","user",user.ID,map[string]any{"previous_state":state});err!=nil { writeError(w,500,"internal_error","Could not record Assignment cancellation.",true);return }
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit Assignment cancellation.",true);return }
	_,_=s.bumpControlVersion();s.recordAudit("user",user.ID,"assignment.cancelled",id,map[string]any{"previous_state":state})
	writeJSON(w,200,map[string]any{"assignment_id":id,"state":"cancelled"})
}

func (s *Server) resumeBlockedAssignment(w http.ResponseWriter,r *http.Request) {
	id:=r.PathValue("id");user:=userFromContext(r);now:=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.db.DB.ExecContext(r.Context(),"UPDATE work_assignments SET state='queued',assigned_worker_id='',computer_id='',lease_token_hash='',lease_expires_at='',updated_at=? WHERE id=? AND state='blocked'",now,id)
	if err!=nil { writeError(w,500,"internal_error","Could not resume blocked Assignment.",true);return }
	changed,_:=result.RowsAffected();if changed!=1 { writeError(w,409,"assignment_not_blocked","Assignment was not found in blocked state.",false);return }
	_=insertAssignmentEvent(s.db.DB,r.Context(),id,"","resume:"+id,"assignment.resumed","user",user.ID,map[string]any{})
	_,_=s.bumpControlVersion();s.recordAudit("user",user.ID,"assignment.resumed",id,map[string]any{})
	writeJSON(w,200,map[string]any{"assignment_id":id,"state":"queued"})
}

func (s *Server) blockAssignment(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct { LeaseToken string `json:"lease_token"`; Reason string `json:"reason"` }
	if decodeJSON(r,&input,8*1024)!=nil || requireText(input.Reason,1000,"reason")!=nil { writeError(w,400,"invalid_blocker","A bounded blocking reason is required.",false);return }
	workerID:=workerIDFromContext(r);assignmentID:=r.PathValue("id")
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken)
	if err!=nil { writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return }
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil { writeError(w,500,"internal_error","Could not begin Assignment block.",true);return };defer tx.Rollback()
	result,err:=tx.ExecContext(r.Context(),"UPDATE work_assignments SET state='blocked',lease_token_hash='',lease_expires_at='',updated_at=? WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running') AND lease_token_hash=? AND lease_expires_at>?",now,assignmentID,workerID,hashSecret(input.LeaseToken),now)
	if err!=nil { writeError(w,500,"internal_error","Could not block Assignment.",true);return };changed,_:=result.RowsAffected();if changed!=1 { writeError(w,409,"lease_invalid","Assignment lease is no longer active or was already transitioned.",false);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE work_runs SET state='interrupted',error_json=?,finished_at=?,updated_at=? WHERE id=? AND state IN ('claimed','running')",jsonBytes(map[string]any{"code":"BLOCKED","reason":input.Reason}),now,now,runID);err!=nil { writeError(w,500,"internal_error","Could not interrupt blocked Run.",true);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now,assignmentID);err!=nil { writeError(w,500,"internal_error","Could not release blocked Assignment reservation.",true);return }
	if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"block:"+runID,"assignment.blocked","worker",workerID,map[string]any{"reason":input.Reason});err!=nil { writeError(w,500,"internal_error","Could not record blocked Assignment.",true);return }
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit blocked Assignment.",true);return }
	s.recordAudit("worker",workerID,"assignment.blocked",assignmentID,map[string]any{"run_id":runID})
	writeJSON(w,200,map[string]any{"assignment_id":assignmentID,"run_id":runID,"state":"blocked"})
}

func (s *Server) agentHasWorkspaceAccess(ctx context.Context,agentID,workspaceID string)bool{
	var count int
	err:=s.db.DB.QueryRowContext(ctx,`SELECT COUNT(*) FROM (
		SELECT workspace_id FROM agent_workspaces WHERE agent_id=?
		UNION
		SELECT tw.workspace_id FROM team_members tm JOIN team_workspaces tw ON tw.team_id=tm.team_id WHERE tm.agent_id=?
	) access WHERE workspace_id=?`,agentID,agentID,workspaceID).Scan(&count)
	return err==nil&&count>0
}

func (s *Server) sendAgentMessage(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct {
		FromAgentID string `json:"from_agent_id"`
		ToAgentID string `json:"to_agent_id"`
		Kind string `json:"kind"`
		Body string `json:"body"`
		AssignmentID string `json:"assignment_id"`
		RunID string `json:"run_id"`
		WorkspaceID string `json:"workspace_id"`
		ArtifactIDs []string `json:"artifact_ids"`
		IdempotencyKey string `json:"idempotency_key"`
	}
	if decodeJSON(r,&input,32*1024)!=nil||!validIdentifier(input.FromAgentID,128)||!validIdentifier(input.ToAgentID,128)||!workforceMessageKinds[input.Kind]||requireText(input.Body,8000,"body")!=nil||!validIdentifier(input.IdempotencyKey,128)||len(input.ArtifactIDs)>32{
		writeError(w,400,"invalid_agent_message","Target Agent, supported kind, bounded body and idempotency key are required.",false);return
	}
	workerID:=workerIDFromContext(r)
	fromAgentID:=input.FromAgentID
	var senderState,senderWorker string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT state,home_worker_id FROM agents WHERE id=?",fromAgentID).Scan(&senderState,&senderWorker);err!=nil||senderState!="active"||senderWorker!=workerID{
		writeError(w,403,"sender_agent_invalid","Sender Agent must be active and assigned to the authenticated Worker.",false);return
	}
	var recipientState string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT state FROM agents WHERE id=?",input.ToAgentID).Scan(&recipientState);err!=nil||recipientState!="active"{
		writeError(w,403,"recipient_agent_invalid","Recipient Agent must exist and be active.",false);return
	}
	if input.WorkspaceID!=""{
		if !s.agentHasWorkspaceAccess(r.Context(),fromAgentID,input.WorkspaceID)||!s.agentHasWorkspaceAccess(r.Context(),input.ToAgentID,input.WorkspaceID){
			writeError(w,403,"workspace_access_denied","Both sender and recipient must have explicit access to the referenced Workspace.",false);return
		}
	}
	var sharedWorkspaceCount int
	err:=s.db.DB.QueryRowContext(r.Context(),`SELECT COUNT(*) FROM agent_workspaces a JOIN agent_workspaces b ON b.workspace_id=a.workspace_id
		WHERE a.agent_id=? AND b.agent_id=?`,fromAgentID,input.ToAgentID).Scan(&sharedWorkspaceCount)
	if err!=nil{writeError(w,500,"internal_error","Could not validate shared Workspace access.",true);return}

	type oversight struct{teamID,coordinatorID string}
	type teamCandidate struct{teamID,policyJSON,coordinatorID string;workspaceCount int}
	oversightTargets:=[]oversight{}
	teamReachable:=false
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT t.id,t.communication_policy_json,t.coordinator_agent_id,
		(SELECT COUNT(*) FROM team_workspaces tw WHERE tw.team_id=t.id)
		FROM teams t
		JOIN team_members sender ON sender.team_id=t.id AND sender.agent_id=?
		JOIN team_members recipient ON recipient.team_id=t.id AND recipient.agent_id=?
		ORDER BY t.id`,fromAgentID,input.ToAgentID)
	if err!=nil{writeError(w,500,"internal_error","Could not inspect Team communication policy.",true);return}
	teamCandidates:=[]teamCandidate{}
	for rows.Next(){
		var candidate teamCandidate
		if err=rows.Scan(&candidate.teamID,&candidate.policyJSON,&candidate.coordinatorID,&candidate.workspaceCount);err!=nil{
			_=rows.Close();writeError(w,500,"internal_error","Could not read Team communication policy.",true);return
		}
		teamCandidates=append(teamCandidates,candidate)
	}
	if err=rows.Err();err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Team communication policies.",true);return}
	if err=rows.Close();err!=nil{writeError(w,500,"internal_error","Could not close Team communication policy query.",true);return}
	// Do follow-up policy/Agent queries only after closing the result set. SQLite
	// test/embedded configurations may use one connection; nested queries while
	// rows remain open otherwise deadlock the request indefinitely.
	for _,candidate:=range teamCandidates{
		policy,e:=parseTeamCommunicationPolicy(candidate.policyJSON)
		if e!=nil{writeError(w,500,"team_communication_policy_invalid","Stored Team communication policy is invalid; messages are denied.",false);return}
		if !teamPolicyAllows(policy,input.Kind){continue}
		teamReachable=true
		if candidate.workspaceCount>0&&input.WorkspaceID!=""&&policy.AllowSharedWorkspace!=nil&&!*policy.AllowSharedWorkspace{
			// Direct Agent Workspace grants remain valid; the Team's own Workspace
			// binding is not treated as an independent permission.
			var direct int
			if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agent_workspaces a JOIN agent_workspaces b ON b.workspace_id=a.workspace_id WHERE a.agent_id=? AND b.agent_id=? AND a.workspace_id=?",fromAgentID,input.ToAgentID,input.WorkspaceID).Scan(&direct);err!=nil{
				writeError(w,500,"internal_error","Could not validate direct Workspace grants.",true);return
			}
			if direct==0{teamReachable=false}
		}
		if teamPolicyWantsOversight(policy,input.Kind)&&candidate.coordinatorID!=""&&candidate.coordinatorID!=fromAgentID&&candidate.coordinatorID!=input.ToAgentID{
			var active int
			if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agents WHERE id=? AND state='active'",candidate.coordinatorID).Scan(&active);err!=nil{
				writeError(w,500,"internal_error","Could not validate Team coordinator identity.",true);return
			}
			if active==1{oversightTargets=append(oversightTargets,oversight{teamID:candidate.teamID,coordinatorID:candidate.coordinatorID})}
		}
	}

	// Direct Agent-to-Agent Workspace grants are separate from Team membership.
	// Team-scoped Workspace bindings are governed by each Team's allow_shared_workspace rule.
	workspaceReachable:=sharedWorkspaceCount>0
	if input.WorkspaceID!=""{
		var direct int
		_=s.db.DB.QueryRowContext(r.Context(),"SELECT COUNT(*) FROM agent_workspaces a JOIN agent_workspaces b ON b.workspace_id=a.workspace_id WHERE a.agent_id=? AND b.agent_id=? AND a.workspace_id=?",fromAgentID,input.ToAgentID,input.WorkspaceID).Scan(&direct)
		workspaceReachable=direct>0
		if !workspaceReachable{
			for _,target:=range oversightTargets{_ = target}
			var allowed int
			_=s.db.DB.QueryRowContext(r.Context(),`SELECT COUNT(*) FROM team_workspaces tw
				JOIN team_members a ON a.team_id=tw.team_id AND a.agent_id=?
				JOIN team_members b ON b.team_id=tw.team_id AND b.agent_id=?
				JOIN teams t ON t.id=tw.team_id
				WHERE tw.workspace_id=? AND json_extract(t.communication_policy_json,'$.allow_shared_workspace') IS NOT 0`,
				fromAgentID,input.ToAgentID,input.WorkspaceID).Scan(&allowed)
			workspaceReachable=allowed>0
		}
	}
	if !teamReachable&&!workspaceReachable{
		writeError(w,403,"agent_message_scope_denied","Message is not permitted by a shared Team communication policy or explicit shared Workspace access.",false);return
	}
	if input.AssignmentID!=""{
		var scoped int
		_=s.db.DB.QueryRowContext(r.Context(),`SELECT COUNT(*) FROM work_assignments a WHERE a.id=? AND
			(a.agent_id=? OR (a.team_id<>'' AND a.team_id IN (SELECT team_id FROM team_members WHERE agent_id IN (?,?))))`,
			input.AssignmentID,fromAgentID,fromAgentID,input.ToAgentID).Scan(&scoped)
		if scoped!=1{writeError(w,403,"assignment_message_scope_denied","Message is not within a shared Assignment scope.",false);return}
	}

	now:=time.Now().UTC().Format(time.RFC3339Nano)
	id,err:=randomID("msg")
	if err!=nil{writeError(w,500,"internal_error","Could not create Agent message.",true);return}
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil{writeError(w,500,"internal_error","Could not begin durable message transaction.",true);return}
	defer tx.Rollback()
	_,err=tx.ExecContext(r.Context(),`INSERT INTO agent_messages(id,from_agent_id,to_agent_id,kind,body,assignment_id,run_id,workspace_id,artifact_ids_json,idempotency_key,created_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?)`,id,fromAgentID,input.ToAgentID,input.Kind,input.Body,input.AssignmentID,input.RunID,input.WorkspaceID,jsonBytes(input.ArtifactIDs),input.IdempotencyKey,now)
	if err!=nil{
		var existingID string
		if tx.QueryRowContext(r.Context(),"SELECT id FROM agent_messages WHERE from_agent_id=? AND idempotency_key=?",fromAgentID,input.IdempotencyKey).Scan(&existingID)==nil{
			writeJSON(w,200,map[string]any{"id":existingID,"idempotent_replay":true});return
		}
		writeError(w,409,"message_conflict","Could not create Agent message.",false);return
	}
	oversightCopies:=0
	seenCoordinators:=map[string]bool{}
	for _,target:=range oversightTargets{
		if seenCoordinators[target.coordinatorID]{continue}
		seenCoordinators[target.coordinatorID]=true
		copyID,e:=randomID("msg")
		if e!=nil{writeError(w,500,"internal_error","Could not create coordinator oversight message.",true);return}
		oversightKey:=input.IdempotencyKey+":oversight:"+target.teamID
		oversightBody:="Coordinator oversight copy for Team "+target.teamID+":\n\n"+input.Body
		_,e=tx.ExecContext(r.Context(),`INSERT INTO agent_messages(id,from_agent_id,to_agent_id,kind,body,assignment_id,run_id,workspace_id,artifact_ids_json,idempotency_key,created_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(from_agent_id,idempotency_key) DO NOTHING`,
			copyID,fromAgentID,target.coordinatorID,input.Kind,oversightBody,input.AssignmentID,input.RunID,input.WorkspaceID,jsonBytes(input.ArtifactIDs),oversightKey,now)
		if e!=nil{writeError(w,500,"internal_error","Could not persist coordinator oversight message.",true);return}
		oversightCopies++
	}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit durable Agent message.",true);return}
	_=insertAssignmentEvent(s.db.DB,r.Context(),input.AssignmentID,input.RunID,"message:"+id,"agent.message","worker",workerID,map[string]any{"message_id":id,"to_agent_id":input.ToAgentID,"kind":input.Kind,"coordinator_oversight_copies":oversightCopies})
	s.recordAudit("worker",workerID,"agent.message_sent",id,map[string]any{"from_agent_id":fromAgentID,"to_agent_id":input.ToAgentID,"kind":input.Kind,"coordinator_oversight_copies":oversightCopies})
	writeJSON(w,201,map[string]any{"id":id,"from_agent_id":fromAgentID,"to_agent_id":input.ToAgentID,"kind":input.Kind,"coordinator_oversight_copies":oversightCopies,"created_at":now})
}

func (s *Server) listAgentMessages(w http.ResponseWriter,r *http.Request) {
	workerID:=workerIDFromContext(r)
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT m.id,m.from_agent_id,fa.name,fa.role,m.to_agent_id,ta.name,ta.role,m.kind,m.body,m.assignment_id,m.run_id,m.workspace_id,m.artifact_ids_json,m.created_at,m.delivered_at,m.read_at
		FROM agent_messages m JOIN agents fa ON fa.id=m.from_agent_id JOIN agents ta ON ta.id=m.to_agent_id
		WHERE ta.home_worker_id=? AND ta.state='active' AND m.read_at='' ORDER BY m.created_at,m.id LIMIT 200`,workerID)
	if err!=nil{writeError(w,500,"internal_error","Could not list Agent inbox.",true);return}
	type message struct{id,from,fromName,fromRole,to,toName,toRole,kind,body,assignment,run,workspace,artifacts,created,delivered,read string}
	messages:=[]message{}
	for rows.Next(){var v message;if err:=rows.Scan(&v.id,&v.from,&v.fromName,&v.fromRole,&v.to,&v.toName,&v.toRole,&v.kind,&v.body,&v.assignment,&v.run,&v.workspace,&v.artifacts,&v.created,&v.delivered,&v.read);err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Agent inbox.",true);return};messages=append(messages,v)}
	if err:=rows.Err();err!=nil{_=rows.Close();writeError(w,500,"internal_error","Could not read Agent inbox.",true);return};_=rows.Close()
	items:=make([]map[string]any,0,len(messages));now:=time.Now().UTC().Format(time.RFC3339Nano)
	for _,v:=range messages{if v.delivered==""{_,_=s.db.DB.ExecContext(r.Context(),"UPDATE agent_messages SET delivered_at=? WHERE id=? AND delivered_at=''",now,v.id);v.delivered=now}
		items=append(items,map[string]any{"id":v.id,"from_agent_id":v.from,"from_agent_name":v.fromName,"from_agent_role":v.fromRole,"to_agent_id":v.to,"to_agent_name":v.toName,"to_agent_role":v.toRole,"kind":v.kind,"body":v.body,"assignment_id":v.assignment,"run_id":v.run,"workspace_id":v.workspace,"artifact_ids":decodeStringArray(v.artifacts),"created_at":v.created,"delivered_at":v.delivered,"read_at":v.read})
	}
	writeJSON(w,200,map[string]any{"messages":items})
}

func (s *Server) acknowledgeAgentMessage(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{AgentID string `json:"agent_id"`}
	if decodeJSON(r,&input,8*1024)!=nil||!validIdentifier(input.AgentID,128){writeError(w,400,"invalid_message_ack","A valid recipient Agent ID is required.",false);return}
	workerID:=workerIDFromContext(r);messageID:=r.PathValue("id");now:=time.Now().UTC().Format(time.RFC3339Nano)
	result,err:=s.db.DB.ExecContext(r.Context(),`UPDATE agent_messages SET read_at=? WHERE id=? AND to_agent_id=? AND to_agent_id IN (SELECT id FROM agents WHERE home_worker_id=?) AND read_at=''`,
		now,messageID,input.AgentID,workerID)
	if err!=nil{writeError(w,500,"internal_error","Could not acknowledge Agent message.",true);return}
	changed,_:=result.RowsAffected();if changed!=1{writeError(w,404,"message_not_found","Unread message was not found for this Worker.",false);return}
	writeJSON(w,200,map[string]any{"id":messageID,"read_at":now})
}

func (s *Server) listAdminMessages(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT m.id,m.from_agent_id,fa.name,m.to_agent_id,ta.name,m.kind,m.body,m.assignment_id,m.run_id,m.workspace_id,m.created_at,m.delivered_at,m.read_at
		FROM agent_messages m JOIN agents fa ON fa.id=m.from_agent_id JOIN agents ta ON ta.id=m.to_agent_id ORDER BY m.created_at DESC,m.id DESC LIMIT 300`)
	if err!=nil{writeError(w,500,"internal_error","Could not list Agent messages.",true);return};defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next(){var id,from,fromName,to,toName,kind,body,assignment,run,workspace,created,delivered,read string;if rows.Scan(&id,&from,&fromName,&to,&toName,&kind,&body,&assignment,&run,&workspace,&created,&delivered,&read)==nil{items=append(items,map[string]any{"id":id,"from_agent_id":from,"from_agent_name":fromName,"to_agent_id":to,"to_agent_name":toName,"kind":kind,"body":body,"assignment_id":assignment,"run_id":run,"workspace_id":workspace,"created_at":created,"delivered_at":delivered,"read_at":read})}}
	writeJSON(w,200,map[string]any{"messages":items})
}

func (s *Server) requestApproval(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{
		AssignmentID string `json:"assignment_id"`
		LeaseToken string `json:"lease_token"`
		Operation string `json:"operation"`
		Details map[string]any `json:"details"`
		RiskReason string `json:"risk_reason"`
	}
	if decodeJSON(r,&input,24*1024)!=nil||!validIdentifier(input.AssignmentID,128)||requireText(input.Operation,128,"operation")!=nil||requireText(input.RiskReason,1000,"risk_reason")!=nil||len(input.Details)>32{
		writeError(w,400,"invalid_approval_request","Assignment ID, operation, risk reason and bounded details are required.",false);return
	}
	workerID:=workerIDFromContext(r);assignmentID:=input.AssignmentID
	runID,err:=s.validateAssignmentLease(r.Context(),workerID,assignmentID,input.LeaseToken)
	if err!=nil{writeError(w,409,"lease_invalid","Assignment lease is invalid or expired.",false);return}
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil{writeError(w,500,"internal_error","Could not begin approval transaction.",true);return}
	defer tx.Rollback()
	var agentID string
	if err=tx.QueryRowContext(r.Context(),"SELECT agent_id FROM work_runs WHERE id=? AND worker_id=?",runID,workerID).Scan(&agentID);err!=nil{
		writeError(w,404,"run_not_found","Active run was not found.",false);return
	}
	var active int
	if err=tx.QueryRowContext(r.Context(),`SELECT COUNT(*) FROM work_assignments
		WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running')
		AND lease_token_hash=? AND lease_expires_at>?`,assignmentID,workerID,hashSecret(input.LeaseToken),now).Scan(&active);err!=nil{
		writeError(w,500,"internal_error","Could not revalidate approval lease.",true);return
	}
	if active!=1{writeError(w,409,"lease_invalid","Assignment lease is no longer active.",false);return}
	var existingID string
	err=tx.QueryRowContext(r.Context(),`SELECT id FROM approval_requests
		WHERE assignment_id=? AND run_id=? AND operation=? AND status='pending'
		ORDER BY requested_at LIMIT 1`,assignmentID,runID,input.Operation).Scan(&existingID)
	if err==nil{
		if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit approval lookup.",true);return}
		writeJSON(w,200,map[string]any{"id":existingID,"assignment_id":assignmentID,"run_id":runID,"operation":input.Operation,"status":"pending","idempotent_replay":true})
		return
	}
	if err!=sql.ErrNoRows{writeError(w,500,"internal_error","Could not inspect pending approvals.",true);return}
	id,err:=randomID("apr")
	if err!=nil{writeError(w,500,"internal_error","Could not create approval request.",true);return}
	_,err=tx.ExecContext(r.Context(),`INSERT INTO approval_requests(id,assignment_id,run_id,requested_by_agent_id,worker_id,operation,details_json,risk_reason,status,requested_at)
		VALUES(?,?,?,?,?,?,?,?,'pending',?)`,id,assignmentID,runID,agentID,workerID,input.Operation,jsonBytes(input.Details),input.RiskReason,now)
	if err!=nil{writeError(w,500,"internal_error","Could not persist approval request.",true);return}
	updated,err:=tx.ExecContext(r.Context(),`UPDATE work_assignments SET state='awaiting_approval',updated_at=?
		WHERE id=? AND assigned_worker_id=? AND state IN ('claimed','running') AND lease_token_hash=? AND lease_expires_at>?`,
		now,assignmentID,workerID,hashSecret(input.LeaseToken),now)
	if err!=nil{writeError(w,500,"internal_error","Could not pause Assignment for approval.",true);return}
	changed,_:=updated.RowsAffected()
	if changed!=1{writeError(w,409,"lease_invalid","Assignment was transitioned before the approval could be recorded.",false);return}
	// The Worker has stopped the in-flight operation and will tear down its
	// disposable Computer. Close the Run and release capacity in the same
	// transaction that moves the Assignment to awaiting_approval.
	if _,err=tx.ExecContext(r.Context(),`UPDATE work_runs SET state='interrupted',error_json=?,finished_at=?,updated_at=?
		WHERE id=? AND worker_id=? AND state IN ('claimed','running')`,
		jsonBytes(map[string]any{"code":"APPROVAL_REQUIRED","operation":input.Operation}),now,now,runID,workerID);err!=nil{
		writeError(w,500,"internal_error","Could not pause the active Run for approval.",true);return
	}
	if _,err=tx.ExecContext(r.Context(),"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now,assignmentID);err!=nil{
		writeError(w,500,"internal_error","Could not release resources while awaiting approval.",true);return
	}
	if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"approval:"+id,"approval.requested","worker",workerID,map[string]any{
		"approval_id":id,"operation":input.Operation,"risk_reason":input.RiskReason,
	});err!=nil{writeError(w,500,"internal_error","Could not record approval event.",true);return}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit approval request.",true);return}
	s.recordAudit("worker",workerID,"approval.requested",id,map[string]any{"assignment_id":assignmentID,"operation":input.Operation})
	writeJSON(w,201,map[string]any{"id":id,"assignment_id":assignmentID,"run_id":runID,"operation":input.Operation,"details":input.Details,"risk_reason":input.RiskReason,"status":"pending","requested_at":now})
}

func (s *Server) listApprovals(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT p.id,p.assignment_id,p.run_id,p.requested_by_agent_id,a.name,p.worker_id,p.operation,p.details_json,p.risk_reason,p.status,p.requested_at,p.decided_by,p.decided_at,p.decision_reason
		FROM approval_requests p JOIN agents a ON a.id=p.requested_by_agent_id ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END,p.requested_at DESC LIMIT 300`)
	if err!=nil{writeError(w,500,"internal_error","Could not list approvals.",true);return};defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next(){var id,assignment,run,agent,name,worker,operation,details,reason,status,requested,decidedBy,decidedAt,decisionReason string
		if rows.Scan(&id,&assignment,&run,&agent,&name,&worker,&operation,&details,&reason,&status,&requested,&decidedBy,&decidedAt,&decisionReason)==nil{items=append(items,map[string]any{"id":id,"assignment_id":assignment,"run_id":run,"requested_by_agent_id":agent,"agent_name":name,"worker_id":worker,"operation":operation,"details":decodeObject(details),"risk_reason":reason,"status":status,"requested_at":requested,"decided_by":decidedBy,"decided_at":decidedAt,"decision_reason":decisionReason})}}
	writeJSON(w,200,map[string]any{"approvals":items})
}

func (s *Server) decideApproval(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r){return}
	var input struct{Decision string `json:"decision"`;Reason string `json:"reason"`}
	if decodeJSON(r,&input,8*1024)!=nil||(input.Decision!="approve"&&input.Decision!="deny")||len(input.Reason)>1000{writeError(w,400,"invalid_approval_decision","Decision must be approve or deny; reason is bounded.",false);return}
	id:=r.PathValue("id");user:=userFromContext(r);now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil);if err!=nil{writeError(w,500,"internal_error","Could not begin approval decision.",true);return};defer tx.Rollback()
	var assignmentID,runID,status string
	if err=tx.QueryRowContext(r.Context(),"SELECT assignment_id,run_id,status FROM approval_requests WHERE id=?",id).Scan(&assignmentID,&runID,&status);err!=nil{writeError(w,404,"approval_not_found","Approval request was not found.",false);return}
	if status!="pending"{writeError(w,409,"approval_already_decided","Approval request is no longer pending.",false);return}
	nextAssignment:="queued";if input.Decision=="deny"{nextAssignment="cancelled"}
	if _,err=tx.ExecContext(r.Context(),"UPDATE approval_requests SET status=?,decided_by=?,decided_at=?,decision_reason=? WHERE id=? AND status='pending'",map[bool]string{true:"approved",false:"denied"}[input.Decision=="approve"],user.ID,now,strings.TrimSpace(input.Reason),id);err!=nil{writeError(w,500,"internal_error","Could not persist approval decision.",true);return}
	if _,err=tx.ExecContext(r.Context(),"UPDATE work_assignments SET state=?,assigned_worker_id='',lease_token_hash='',lease_expires_at='',updated_at=? WHERE id=?",nextAssignment,now,assignmentID);err!=nil{writeError(w,500,"internal_error","Could not resume or cancel Assignment.",true);return}
	if runID!=""{_,_=tx.ExecContext(r.Context(),"UPDATE work_runs SET state='interrupted',finished_at=?,updated_at=? WHERE id=? AND state IN ('claimed','running')",now,now,runID)}
	if _,err=tx.ExecContext(r.Context(),"UPDATE resource_reservations SET status='released',released_at=? WHERE assignment_id=? AND status='active'",now,assignmentID);err!=nil{writeError(w,500,"internal_error","Could not release approval reservations.",true);return}
	if nextAssignment=="cancelled" {
		if err=archiveTemporaryAgents(r.Context(),tx,assignmentID,now);err!=nil{writeError(w,500,"internal_error","Could not archive temporary Agents after approval denial.",true);return}
	}
	if err=insertAssignmentEvent(tx,r.Context(),assignmentID,runID,"approval-decision:"+id,"approval."+input.Decision,"user",user.ID,map[string]any{"approval_id":id,"reason":input.Reason,"next_assignment_state":nextAssignment});err!=nil{writeError(w,500,"internal_error","Could not record approval decision.",true);return}
	if err=tx.Commit();err!=nil{writeError(w,500,"internal_error","Could not commit approval decision.",true);return}
	_,_=s.bumpControlVersion();s.recordAudit("user",user.ID,"approval."+input.Decision,id,map[string]any{"assignment_id":assignmentID,"reason":input.Reason})
	writeJSON(w,200,map[string]any{"id":id,"status":map[bool]string{true:"approved",false:"denied"}[input.Decision=="approve"],"assignment_id":assignmentID,"assignment_state":nextAssignment})
}

func (s *Server) listAssignmentActivity(w http.ResponseWriter,r *http.Request) {
	assignmentID:=r.URL.Query().Get("assignment_id")
	if assignmentID==""{writeError(w,400,"assignment_id_required","assignment_id query parameter is required.",false);return}
	rows,err:=s.db.DB.QueryContext(r.Context(),"SELECT sequence,run_id,event_key,event_type,actor_type,actor_id,payload_json,created_at FROM assignment_events WHERE assignment_id=? ORDER BY sequence LIMIT 1000",assignmentID)
	if err!=nil{writeError(w,500,"internal_error","Could not load Assignment activity.",true);return};defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next(){var seq int64;var run,key,kind,actorType,actorID,payload,created string;if rows.Scan(&seq,&run,&key,&kind,&actorType,&actorID,&payload,&created)==nil{items=append(items,map[string]any{"sequence":seq,"run_id":run,"event_key":key,"type":kind,"actor_type":actorType,"actor_id":actorID,"payload":decodeObject(payload),"created_at":created})}}
	writeJSON(w,200,map[string]any{"events":items})
}
