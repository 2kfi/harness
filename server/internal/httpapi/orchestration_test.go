package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type orchestrationWorker struct {
	id string
	nodeID string
	credential string
}

func enrollOrchestrationWorker(t *testing.T,serverURL string,client *http.Client,admin testSession,name string) orchestrationWorker {
	t.Helper()
	response,payload:=requestJSON(t,client,serverURL+"/v1/admin/enrollment-tokens",http.MethodPost,map[string]any{},admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create enrollment token: status=%d body=%v",response.StatusCode,payload) }
	token,_:=payload["token"].(string)
	response,payload=requestJSON(t,client,serverURL+"/v1/workers/enroll",http.MethodPost,map[string]any{
		"enrollment_token":token,"display_name":name,
		"inventory":map[string]any{"worker_version":"0.3.0","capabilities":[]string{"sessions","runs","worker-api-v1","node-inventory"},"mcp_servers":[]any{},"skills":[]any{}},
	},nil,"","")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("enroll %s: status=%d body=%v",name,response.StatusCode,payload) }
	worker,_:=payload["worker_id"].(string);node,_:=payload["node_id"].(string);credential,_:=payload["credential"].(string)
	if worker==""||node==""||credential=="" { t.Fatalf("enrollment response incomplete: %v",payload) }
	return orchestrationWorker{id:worker,nodeID:node,credential:credential}
}

func createOrchestrationAgent(t *testing.T,serverURL string,client *http.Client,admin testSession,worker orchestrationWorker,name,role string) string {
	t.Helper()
	response,payload:=requestJSON(t,client,serverURL+"/v1/admin/agents",http.MethodPost,map[string]any{
		"name":name,"role":role,"description":"Created by the orchestration integration test.",
		"kind":"permanent","home_node_id":worker.nodeID,"home_worker_id":worker.id,"policy_tier":"routine",
	},admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Agent %s: status=%d body=%v",name,response.StatusCode,payload) }
	id,_:=payload["id"].(string);if id==""{t.Fatalf("Agent ID missing: %v",payload)}
	return id
}

func orchestrationAdminRequest(t *testing.T,client *http.Client,serverURL string,admin testSession,route,method string,body any)(*http.Response,map[string]any){
	t.Helper()
	return requestJSON(t,client,serverURL+route,method,body,admin.cookie,admin.csrf,"")
}

func TestWorkAssignmentClaimLeaseEventAndArtifactLifecycle(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	agentID:=createOrchestrationAgent(t,server.URL,client,admin,worker,"James","Security Engineer")

	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/workspaces",http.MethodPost,map[string]any{
		"name":"llm-pico security audit","description":"Security review workspace","agent_ids":[]string{agentID},
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Workspace: status=%d body=%v",response.StatusCode,payload) }
	workspaceID,_:=payload["id"].(string)
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/workspaces/"+workspaceID+"/resources",http.MethodPost,map[string]any{
		"kind":"git_repository","name":"llm-pico","source":"https://github.com/2kfi/llm-pico.git",
		"revision":"main","access_mode":"read_write","materialization":"git_clone",
		"provenance":map[string]string{"repository":"2kfi/llm-pico"},
		"available_node_ids":[]string{worker.nodeID},
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("add Git resource: status=%d body=%v",response.StatusCode,payload) }

	assignmentInput:=map[string]any{
		"title":"Security audit of llm-pico","instructions":"Review the repository and report concrete security findings.",
		"workspace_id":workspaceID,"agent_id":agentID,"policy_tier":"routine","max_attempts":2,
		"idempotency_key":"llm-pico-audit-001",
		"required_capabilities":[]string{"worker-api-v1"},
		"resource_requirements":map[string]int64{},
	}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,assignmentInput)
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Assignment: status=%d body=%v",response.StatusCode,payload) }
	assignmentID,_:=payload["id"].(string)
	response,replay:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,assignmentInput)
	if response.StatusCode!=http.StatusOK||replay["id"]!=assignmentID||replay["idempotent_replay"]!=true {
		t.Fatalf("idempotent Assignment retry: status=%d body=%v",response.StatusCode,replay)
	}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("claim next Assignment: status=%d body=%v",response.StatusCode,payload) }
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok { t.Fatalf("Worker did not receive a queued Assignment: %v",payload) }
	if claimed["id"]!=assignmentID||claimed["agent_id"]!=agentID||claimed["policy_tier"]!="routine" { t.Fatalf("claim target/provenance mismatch: %v",claimed) }
	leaseToken,_:=claimed["lease_token"].(string)
	run,ok:=claimed["run"].(map[string]any);if !ok||leaseToken=="" { t.Fatalf("claim omitted Run or lease: %v",claimed) }
	runID,_:=run["run_id"].(string);if runID=="" { t.Fatalf("claim omitted Run ID: %v",run) }
	workspaceResources,ok:=claimed["workspace_resources"].([]any)
	if !ok||len(workspaceResources)!=1 { t.Fatalf("claim omitted Workspace resource graph: %v",claimed) }

	computerID:="cmp_test_assignment_0001"
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":computerID,"name":"assignment-test","kind":"ephemeral","image":"python:3.12-slim","state":"running",
		"limits":map[string]int64{"cpu_millicores":1000,"memory_bytes":1073741824},
		"network_policy":map[string]any{"mode":"none"},"assignment_id":assignmentID,"agent_id":agentID,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("register assignment Computer: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/start",http.MethodPost,map[string]any{
		"lease_token":leaseToken,"local_run_id":"local-run-1","computer_id":computerID,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("start Assignment: status=%d body=%v",response.StatusCode,payload) }

	event:=map[string]any{"event_id":"tool-start-1","type":"tool.started","payload":map[string]any{"tool":"repository_scan","step":1}}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/events",http.MethodPost,map[string]any{
		"lease_token":leaseToken,"events":[]any{event,event},
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusAccepted { t.Fatalf("append idempotent events: status=%d body=%v",response.StatusCode,payload) }
	var eventCount int
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM assignment_events WHERE assignment_id=? AND event_key='tool-start-1'",assignmentID).Scan(&eventCount);err!=nil||eventCount!=1 {
		t.Fatalf("duplicate Worker event was not idempotent: count=%d err=%v",eventCount,err)
	}

	// Completion metadata is not an upload mechanism. A Worker cannot create a
	// durable artifact record without uploading bytes through the verified endpoint.
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/complete",http.MethodPost,map[string]any{
		"lease_token":leaseToken,
		"result":map[string]any{"summary":"No critical issues found in the test fixture.","findings":0},
		"artifacts":[]any{map[string]any{"name":"audit-report.md","media_type":"text/markdown","relative_path":"AI_out/audit-report.md","checksum_sha256":strings.Repeat("0",64),"size_bytes":512}},
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusConflict { t.Fatalf("phantom artifact metadata must be rejected: status=%d body=%v",response.StatusCode,payload) }
	var phantomArtifacts int
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM work_artifacts WHERE assignment_id=?",assignmentID).Scan(&phantomArtifacts);err!=nil||phantomArtifacts!=0 {
		t.Fatalf("completion metadata must not create phantom artifact records: count=%d err=%v",phantomArtifacts,err)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/complete",http.MethodPost,map[string]any{
		"lease_token":leaseToken,
		"result":map[string]any{"summary":"No critical issues found in the test fixture.","findings":0},
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["state"]!="succeeded" { t.Fatalf("complete Assignment after rejecting unverified metadata: status=%d body=%v",response.StatusCode,payload) }

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK { t.Fatalf("list Assignments: status=%d body=%v",response.StatusCode,payload) }
	items,ok:=payload["assignments"].([]any);if !ok||len(items)!=1 { t.Fatalf("Assignment history missing: %v",payload) }
	item:=items[0].(map[string]any)
	if item["id"]!=assignmentID||item["state"]!="succeeded"||item["attempt"]!=float64(1) { t.Fatalf("terminal Assignment state incorrect: %v",item) }
	var reservations int
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM resource_reservations WHERE assignment_id=? AND status='active'",assignmentID).Scan(&reservations);err!=nil||reservations!=0 {
		t.Fatalf("terminal Assignment leaked resource reservation: active=%d err=%v",reservations,err)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/admin/activity?assignment_id="+assignmentID,http.MethodGet,map[string]any{},admin.cookie,"","")
	if response.StatusCode!=http.StatusOK { t.Fatalf("read Assignment activity: status=%d body=%v",response.StatusCode,payload) }
	events,ok:=payload["events"].([]any);if !ok||len(events)<4 { t.Fatalf("durable Assignment events missing: %v",payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil { t.Fatalf("completed Assignment was redelivered: %v",payload) }
}

func TestTeamMessagingProtectedApprovalAndLeaseRecovery(t *testing.T) {
	server,db,admin:=newTestServer(t);client:=server.Client()
	debnet:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	deb3:=enrollOrchestrationWorker(t,server.URL,client,admin,"Deb3")
	james:=createOrchestrationAgent(t,server.URL,client,admin,debnet,"James","Security Engineer")
	specialist:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Reviewer","Application Security Specialist")
	unrelated:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Isolated","Documentation Specialist")

	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams",http.MethodPost,map[string]any{
		"name":"Security Review","purpose":"Collaborative security review","coordinator_agent_id":james,
		"agent_ids":[]string{james,specialist},
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create cross-node Team: status=%d body=%v",response.StatusCode,payload) }
	teamID,_:=payload["id"].(string)
	if teamID==""{t.Fatalf("Team ID missing: %v",payload)}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
		"from_agent_id":james,"to_agent_id":specialist,"kind":"help_request","body":"Please review the authentication boundary.",
		"idempotency_key":"help-req-01",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusCreated { t.Fatalf("send cross-Worker help request: status=%d body=%v",response.StatusCode,payload) }
	messageID,_:=payload["id"].(string)
	response,replay:=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
		"from_agent_id":james,"to_agent_id":specialist,"kind":"help_request","body":"Please review the authentication boundary.",
		"idempotency_key":"help-req-01",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK||replay["id"]!=messageID { t.Fatalf("message idempotent replay: status=%d body=%v",response.StatusCode,replay) }

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
		"from_agent_id":james,"to_agent_id":unrelated,"kind":"message","body":"This must be rejected across project boundaries.",
		"idempotency_key":"cross-scope-01",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusForbidden { t.Fatalf("unrelated cross-project message: status=%d body=%v",response.StatusCode,payload) }

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodGet,map[string]any{},nil,"",deb3.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("specialist inbox: status=%d body=%v",response.StatusCode,payload) }
	messages,ok:=payload["messages"].([]any);if !ok||len(messages)!=1 { t.Fatalf("specialist did not receive durable message: %v",payload) }
	msg:=messages[0].(map[string]any)
	if msg["id"]!=messageID||msg["from_agent_name"]!="James"||msg["kind"]!="help_request" { t.Fatalf("message identity/type incorrect: %v",msg) }

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages/"+messageID+"/ack",http.MethodPost,map[string]any{"agent_id":specialist},nil,"",deb3.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("ack message: status=%d body=%v",response.StatusCode,payload) }

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Protected maintenance operation","instructions":"Do not execute until the operator approves it.",
		"team_id":teamID,"policy_tier":"protected","max_attempts":2,"idempotency_key":"protected-approval-1",
	})
	if response.StatusCode!=http.StatusCreated||payload["state"]!="awaiting_approval" { t.Fatalf("protected Assignment should await approval: status=%d body=%v",response.StatusCode,payload) }
	assignmentID,_:=payload["id"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil { t.Fatalf("protected Assignment escaped approval gate: %v",payload) }

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/approvals",http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK { t.Fatalf("list approvals: status=%d body=%v",response.StatusCode,payload) }
	approvals,ok:=payload["approvals"].([]any);if !ok||len(approvals)!=1 { t.Fatalf("pending approval missing: %v",payload) }
	approvalID,_:=approvals[0].(map[string]any)["id"].(string)
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/approvals/"+approvalID+"/decision",http.MethodPost,map[string]any{"decision":"approve","reason":"Reviewed and explicitly approved by operator."})
	if response.StatusCode!=http.StatusOK||payload["assignment_state"]!="queued" { t.Fatalf("approve protected Assignment: status=%d body=%v",response.StatusCode,payload) }

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("claim approved protected Assignment: status=%d body=%v",response.StatusCode,payload) }
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok { t.Fatalf("approved protected Team Assignment was not claimable: response=%v",payload) }
	if claimed["id"]!=assignmentID||claimed["policy_tier"]!="protected" { t.Fatalf("approved protected Assignment claim mismatch: %v",claimed) }
	lease1,_:=claimed["lease_token"].(string)
	if lease1=="" { t.Fatalf("claim did not return lease token: %v",claimed) }
	// Simulate a disconnected Worker whose lease expires before it reports.
	if _,err:=db.DB.Exec("UPDATE work_assignments SET lease_expires_at=? WHERE id=?",time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano),assignmentID);err!=nil{t.Fatal(err)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",deb3.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("recover expired lease and claim from Deb3: status=%d body=%v",response.StatusCode,payload) }
	reclaimed:=payload["assignment"].(map[string]any)
	if reclaimed["id"]!=assignmentID||reclaimed["agent_id"]!=specialist { t.Fatalf("team task not moved to eligible Deb3 specialist: %v",reclaimed) }
	lease2,_:=reclaimed["lease_token"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/lease",http.MethodPost,map[string]any{"lease_token":lease1,"extend_seconds":60},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusConflict { t.Fatalf("expired lease holder renewed stale lease: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/lease",http.MethodPost,map[string]any{"lease_token":lease2,"extend_seconds":60},nil,"",deb3.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("new Worker could not renew lease: status=%d body=%v",response.StatusCode,payload) }
	var attempts int
	if err:=db.DB.QueryRow("SELECT attempt FROM work_assignments WHERE id=?",assignmentID).Scan(&attempts);err!=nil||attempts!=2 { t.Fatalf("lease recovery attempt count=%d err=%v, want 2",attempts,err) }
}

// Keep the JSON decoder used by assertions honest when the handler changes
// response shape; this helper is intentionally only for test fixtures.
func decodeOrchestrationJSON(value any) map[string]any {
	raw,_:=json.Marshal(value)
	var out map[string]any
	_=json.Unmarshal(raw,&out)
	return out
}


func TestAgentProfileAssignmentBlockResumeAndCancel(t *testing.T) {
	server,db,admin:=newTestServer(t);client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	agentID:=createOrchestrationAgent(t,server.URL,client,admin,worker,"James","Security Engineer")
	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/agents/"+agentID,http.MethodPatch,map[string]any{
		"name":"James Updated","role":"Principal Security Engineer","description":"Owns security reviews.",
	})
	if response.StatusCode!=http.StatusOK||payload["name"]!="James Updated"||payload["role"]!="Principal Security Engineer" { t.Fatalf("update Agent identity: status=%d body=%v",response.StatusCode,payload) }
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Blockable review","instructions":"Inspect the project.","agent_id":agentID,"policy_tier":"routine","max_attempts":2,"idempotency_key":"block-resume-cancel-1",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create Assignment: status=%d body=%v",response.StatusCode,payload) }
	assignmentID,_:=payload["id"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("claim Assignment: status=%d body=%v",response.StatusCode,payload) }
	claimed:=payload["assignment"].(map[string]any);lease,_:=claimed["lease_token"].(string)
	computerID:="cmp_block_resume_0001"
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":computerID,"name":"task","kind":"ephemeral","image":"python:3.12-slim","state":"running",
		"limits":map[string]int64{},"network_policy":map[string]any{"mode":"none"},"assignment_id":assignmentID,"agent_id":agentID,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("register Computer: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/start",http.MethodPost,map[string]any{"lease_token":lease,"computer_id":computerID,"local_run_id":"local-blocked-run"},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("start Assignment: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/block",http.MethodPost,map[string]any{"lease_token":lease,"reason":"Waiting for an operator-provided test fixture."},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["state"]!="blocked" { t.Fatalf("block Assignment: status=%d body=%v",response.StatusCode,payload) }
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments/"+assignmentID+"/resume",http.MethodPost,map[string]any{})
	if response.StatusCode!=http.StatusOK||payload["state"]!="queued" { t.Fatalf("resume Assignment: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]==nil { t.Fatalf("reclaim resumed Assignment: status=%d body=%v",response.StatusCode,payload) }
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments/"+assignmentID+"/cancel",http.MethodPost,map[string]any{})
	if response.StatusCode!=http.StatusOK||payload["state"]!="cancelled" { t.Fatalf("cancel Assignment: status=%d body=%v",response.StatusCode,payload) }
	var state string
	if err:=db.DB.QueryRow("SELECT state FROM work_assignments WHERE id=?",assignmentID).Scan(&state);err!=nil||state!="cancelled" { t.Fatalf("cancelled state=%q err=%v",state,err) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil { t.Fatalf("cancelled Assignment was redelivered: %v",payload) }
}


func TestWorkerPersistentComputerRegistrationIsVisibleToAdmin(t *testing.T) {
	server,_,admin:=newTestServer(t);client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	response,payload:=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":"cmp_persistent_agent_home_01","name":"James home","kind":"persistent","image":"python:3.12-slim","state":"running",
		"limits":map[string]int64{"cpu_millicores":1000,"memory_bytes":536870912},
		"network_policy":map[string]any{"mode":"none","rootless":true},
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("register persistent Computer: status=%d body=%v",response.StatusCode,payload) }
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/computers",http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK { t.Fatalf("list Computers: status=%d body=%v",response.StatusCode,payload) }
	computers,ok:=payload["computers"].([]any);if !ok||len(computers)!=1 { t.Fatalf("persistent Computer missing from inventory: %v",payload) }
	record:=computers[0].(map[string]any)
	if record["id"]!="cmp_persistent_agent_home_01"||record["kind"]!="persistent"||record["worker_id"]!=worker.id { t.Fatalf("Computer inventory identity mismatch: %v",record) }
}


func TestTemporaryAgentOwnershipAndTerminalCleanupPreservePermanentIdentity(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	persistentComputerID:="cmp_persistent_james_01"
	response,payload:=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":persistentComputerID,"name":"James home","kind":"persistent","image":"python:3.12-slim","state":"running",
		"limits":map[string]int64{"cpu_millicores":1000,"memory_bytes":536870912},
		"network_policy":map[string]any{"mode":"none"},
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("register persistent Agent Computer: status=%d body=%v",response.StatusCode,payload) }

	response,payload=requestJSON(t,client,server.URL+"/v1/admin/agents",http.MethodPost,map[string]any{
		"name":"James","role":"Security Engineer","kind":"permanent","home_node_id":worker.nodeID,
		"home_worker_id":worker.id,"computer_id":persistentComputerID,"policy_tier":"routine",
	},admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create permanent Agent: status=%d body=%v",response.StatusCode,payload) }
	james,_:=payload["id"].(string)

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Parent task","instructions":"Run the parent task.","agent_id":james,"policy_tier":"routine",
		"max_attempts":1,"idempotency_key":"temporary-agent-parent-01",
	})
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create parent Assignment: status=%d body=%v",response.StatusCode,payload) }
	parentID,_:=payload["id"].(string)

	temporaryInput:=map[string]any{
		"name":"One-shot reviewer","role":"Temporary Security Reviewer","kind":"temporary",
		"home_node_id":worker.nodeID,"home_worker_id":worker.id,"policy_tier":"routine",
		"parent_assignment_id":parentID,
	}
	missingParent:=map[string]any{}
	for key,value:=range temporaryInput { missingParent[key]=value }
	missingParent["parent_assignment_id"]="asgn_does_not_exist"
	response,payload=requestJSON(t,client,server.URL+"/v1/admin/agents",http.MethodPost,missingParent,admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusBadRequest { t.Fatalf("temporary Agent without a real parent must be rejected: status=%d body=%v",response.StatusCode,payload) }

	withPersistentHome:=map[string]any{}
	for key,value:=range temporaryInput { withPersistentHome[key]=value }
	withPersistentHome["computer_id"]=persistentComputerID
	response,payload=requestJSON(t,client,server.URL+"/v1/admin/agents",http.MethodPost,withPersistentHome,admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusBadRequest { t.Fatalf("temporary Agent cannot claim a persistent Computer: status=%d body=%v",response.StatusCode,payload) }

	response,payload=requestJSON(t,client,server.URL+"/v1/admin/agents",http.MethodPost,temporaryInput,admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusCreated { t.Fatalf("create owned temporary Agent: status=%d body=%v",response.StatusCode,payload) }
	temporaryID,_:=payload["id"].(string)
	var temporaryState string
	if err:=db.DB.QueryRow("SELECT state FROM agents WHERE id=?",temporaryID).Scan(&temporaryState);err!=nil||temporaryState!="active" {
		t.Fatalf("temporary Agent should start active: state=%q err=%v",temporaryState,err)
	}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("claim parent Assignment: status=%d body=%v",response.StatusCode,payload) }
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=parentID { t.Fatalf("parent Assignment was not claimed: %v",payload) }
	lease,_:=claimed["lease_token"].(string)
	computerID:="cmp_ephemeral_task_test1"
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":computerID,"name":"parent task","kind":"ephemeral","image":"python:3.12-slim","state":"running",
		"limits":map[string]int64{"cpu_millicores":1000,"memory_bytes":536870912},
		"network_policy":map[string]any{"mode":"none"},"assignment_id":parentID,"agent_id":james,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("register task Computer: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+parentID+"/start",http.MethodPost,map[string]any{
		"lease_token":lease,"local_run_id":"parent-local-run","computer_id":computerID,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("start parent Assignment: status=%d body=%v",response.StatusCode,payload) }
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+parentID+"/complete",http.MethodPost,map[string]any{
		"lease_token":lease,"result":map[string]any{"summary":"done"},
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK { t.Fatalf("complete parent Assignment: status=%d body=%v",response.StatusCode,payload) }

	var kind,parent,state,computer string
	if err:=db.DB.QueryRow("SELECT kind,parent_assignment_id,state,computer_id FROM agents WHERE id=?",temporaryID).Scan(&kind,&parent,&state,&computer);err!=nil {
		t.Fatal(err)
	}
	if kind!="temporary"||parent!=parentID||state!="archived"||computer!="" {
		t.Fatalf("terminal parent should archive only its temporary child identity: kind=%q parent=%q state=%q computer=%q",kind,parent,state,computer)
	}
	if err:=db.DB.QueryRow("SELECT kind,state,computer_id FROM agents WHERE id=?",james).Scan(&kind,&state,&computer);err!=nil {
		t.Fatal(err)
	}
	if kind!="permanent"||state!="active"||computer!=persistentComputerID {
		t.Fatalf("temporary cleanup modified permanent Agent identity: kind=%q state=%q computer=%q",kind,state,computer)
	}
	var persistentState string
	if err:=db.DB.QueryRow("SELECT state FROM managed_computers WHERE id=?",persistentComputerID).Scan(&persistentState);err!=nil||persistentState!="running" {
		t.Fatalf("temporary cleanup modified persistent Computer: state=%q err=%v",persistentState,err)
	}

	response,payload=requestJSON(t,client,server.URL+"/v1/admin/agents/"+temporaryID+"/state",http.MethodPatch,map[string]any{"state":"active"},admin.cookie,admin.csrf,"")
	if response.StatusCode!=http.StatusConflict { t.Fatalf("archived temporary Agent must not reactivate after its parent ends: status=%d body=%v",response.StatusCode,payload) }
}


func TestSchedulerAccountsForActiveReservationsAndStaleTelemetry(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Capacity Node")
	agentID:=createOrchestrationAgent(t,server.URL,client,admin,worker,"Capacity Agent","Build Engineer")
	now:=time.Now().UTC()
	inventory:=`{"cpu":{"logical_cores":4,"physical_cores":2},"memory":{"total_bytes":8589934592},"capabilities":[]}`
	if _,err:=db.DB.Exec("INSERT INTO node_inventory_snapshots(worker_id,collected_at,inventory_json,inventory_hash) VALUES(?,?,?,?)",
		worker.id,now.Format(time.RFC3339Nano),inventory,"scheduler-inventory-fixture");err!=nil{t.Fatal(err)}
	insertTelemetry:=func(sampled,received time.Time,availableMemory int64){
		t.Helper()
		payload:=map[string]any{
			"cpu_utilization":0.0,"memory_available_bytes":availableMemory,"storage_available_bytes":8*1024*1024*1024,
			"gpus":[]any{},"reserved":map[string]any{"cpu_millicores":0,"memory_bytes":0,"disk_bytes":0,"vram_bytes":0},
			"worker_health":"healthy",
		}
		raw,_:=json.Marshal(payload)
		if _,err:=db.DB.Exec("INSERT INTO node_telemetry(worker_id,sampled_at,received_at,telemetry_json) VALUES(?,?,?,?)",
			worker.id,sampled.Format(time.RFC3339Nano),received.Format(time.RFC3339Nano),string(raw));err!=nil{t.Fatal(err)}
	}
	insertTelemetry(now,now,2*1024*1024*1024)

	createAssignment:=func(key string)string{
		t.Helper()
		response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
			"title":"Memory-constrained task","instructions":"Run only when capacity is reserved.",
			"agent_id":agentID,"policy_tier":"routine","max_attempts":1,"idempotency_key":key,
			"resource_requirements":map[string]any{"memory_bytes":float64(1500*1024*1024)},
		})
		if response.StatusCode!=http.StatusCreated{t.Fatalf("create constrained Assignment: status=%d body=%v",response.StatusCode,payload)}
		id,_:=payload["id"].(string);return id
	}
	first:=createAssignment("capacity-reservation-01")
	second:=createAssignment("capacity-reservation-02")

	response,payload:=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim first constrained task: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=first{t.Fatalf("first task was not scheduled: %v",payload)}
	if reason,_:=claimed["placement_reason"].(string);!strings.Contains(reason,"active reservations"){
		t.Fatalf("placement decision did not explain reserved-capacity accounting: %q",reason)
	}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil{t.Fatalf("scheduler overcommitted the Worker: status=%d body=%v",response.StatusCode,payload)}
	rejections,ok:=payload["placement_rejections"].([]any)
	if !ok||len(rejections)==0{t.Fatalf("scheduler did not explain why the second task was rejected: %v",payload)}
	rejection:=rejections[0].(map[string]any)
	if rejection["assignment_id"]!=second||!strings.Contains(rejection["reason"].(string),"insufficient memory"){
		t.Fatalf("capacity rejection reason is not actionable: %v",rejection)
	}

	stale:=now.Add(-2*time.Hour)
	insertTelemetry(stale,stale,8*1024*1024*1024)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil{t.Fatalf("stale telemetry must not authorize resource-constrained placement: %v",payload)}
	rejections,ok=payload["placement_rejections"].([]any)
	if !ok||len(rejections)==0||!strings.Contains(rejections[0].(map[string]any)["reason"].(string),"stale"){
		t.Fatalf("stale telemetry rejection was not explained: %v",payload)
	}

	fresh:=time.Now().UTC()
	insertTelemetry(fresh,fresh,4*1024*1024*1024)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim after fresh telemetry: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=second{t.Fatalf("scheduler did not resume after fresh capacity became available: %v",payload)}
	var activeReservations int
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM resource_reservations WHERE worker_id=? AND status='active'",worker.id).Scan(&activeReservations);err!=nil||activeReservations!=2{
		t.Fatalf("expected two distinct committed reservations, got %d (err=%v)",activeReservations,err)
	}
}


func TestTeamCommunicationPolicyAndCoordinatorOversightAreEnforced(t *testing.T) {
	server,_,admin:=newTestServer(t)
	client:=server.Client()
	debnet:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	deb3:=enrollOrchestrationWorker(t,server.URL,client,admin,"Deb3")
	james:=createOrchestrationAgent(t,server.URL,client,admin,debnet,"James","Security Engineer")
	specialist:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Specialist","Application Security Specialist")
	coordinator:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Atlas","Fleet Coordinator")

	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams",http.MethodPost,map[string]any{
		"name":"Policy-bound Security Team","purpose":"Test configurable communication permissions.",
		"coordinator_agent_id":coordinator,"agent_ids":[]string{james,specialist,coordinator},
		"communication_policy":map[string]any{
			"allow_agent_to_agent":true,
			"allow_shared_workspace":true,
			"allowed_message_types":[]string{"help_request","blocker"},
			"coordinator_oversight":false,
			"escalate_kinds":[]string{"help_request"},
		},
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create policy-bound Team: status=%d body=%v",response.StatusCode,payload)}
	teamID,_:=payload["id"].(string)

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
		"from_agent_id":james,"to_agent_id":specialist,"kind":"message","body":"This type is not allowed by the Team policy.",
		"idempotency_key":"policy-denied-message-01",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusForbidden{t.Fatalf("disallowed Team message type must be rejected: status=%d body=%v",response.StatusCode,payload)}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
		"from_agent_id":james,"to_agent_id":specialist,"kind":"help_request","body":"Please review the authorization boundary.",
		"idempotency_key":"policy-help-request-01",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusCreated||payload["coordinator_oversight_copies"]!=float64(1){
		t.Fatalf("allowed escalated message should be delivered with coordinator oversight: status=%d body=%v",response.StatusCode,payload)
	}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodGet,map[string]any{},nil,"",deb3.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("read Deb3 inbox: status=%d body=%v",response.StatusCode,payload)}
	messages,ok:=payload["messages"].([]any)
	if !ok||len(messages)!=2{t.Fatalf("specialist and coordinator should each receive one durable message: %v",payload)}
	seenSpecialist,seenCoordinator:=false,false
	for _,raw:=range messages{
		message:=raw.(map[string]any)
		switch message["to_agent_id"]{
		case specialist:
			seenSpecialist=true
			if message["body"]!="Please review the authorization boundary."{t.Fatalf("recipient message was altered: %v",message)}
		case coordinator:
			seenCoordinator=true
			if !strings.Contains(message["body"].(string),"Coordinator oversight copy for Team "+teamID){
				t.Fatalf("coordinator did not receive a marked oversight copy: %v",message)
			}
		}
	}
	if !seenSpecialist||!seenCoordinator{t.Fatalf("message recipients incomplete: %v",messages)}

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams/"+teamID+"/communication-policy","PATCH",map[string]any{
		"communication_policy":map[string]any{
			"allow_agent_to_agent":false,
			"allow_shared_workspace":true,
			"allowed_message_types":[]string{"help_request"},
		},
	})
	if response.StatusCode!=http.StatusOK{t.Fatalf("update Team communication policy: status=%d body=%v",response.StatusCode,payload)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
		"from_agent_id":james,"to_agent_id":specialist,"kind":"help_request","body":"Direct Agent communication is now disabled.",
		"idempotency_key":"policy-disabled-direct-02",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusForbidden{t.Fatalf("Team policy must block direct messages after update: status=%d body=%v",response.StatusCode,payload)}

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams/"+teamID+"/communication-policy","PATCH",map[string]any{
		"communication_policy":map[string]any{"allowed_message_types":[]string{}},
	})
	if response.StatusCode!=http.StatusOK{t.Fatalf("set explicit empty message allowlist: status=%d body=%v",response.StatusCode,payload)}
}


func TestArtifactUploadDownloadIntegrityAndWorkspaceAccess(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	debnet:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	deb3:=enrollOrchestrationWorker(t,server.URL,client,admin,"Deb3")
	stranger:=enrollOrchestrationWorker(t,server.URL,client,admin,"Unrelated Worker")
	james:=createOrchestrationAgent(t,server.URL,client,admin,debnet,"James","Security Engineer")
	specialist:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Deb3 Specialist","Application Security Specialist")

	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/workspaces",http.MethodPost,map[string]any{
		"name":"Artifact Transfer Workspace","description":"Cross-Worker artifact portability test.",
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create Workspace: status=%d body=%v",response.StatusCode,payload)}
	workspaceID,_:=payload["id"].(string)
	for _,agentID:=range []string{james,specialist}{
		response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/workspaces/"+workspaceID+"/access",http.MethodPost,map[string]any{
			"target_type":"agent","target_id":agentID,"access_mode":"read_only",
		})
		if response.StatusCode!=http.StatusOK{t.Fatalf("grant Workspace access: status=%d body=%v",response.StatusCode,payload)}
	}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Publish security report","instructions":"Write a report under AI_out and publish it.",
		"workspace_id":workspaceID,"agent_id":james,"policy_tier":"routine","max_attempts":1,
		"idempotency_key":"artifact-transfer-parent-01",
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create artifact Assignment: status=%d body=%v",response.StatusCode,payload)}
	assignmentID,_:=payload["id"].(string)

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim artifact Assignment: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=assignmentID{t.Fatalf("Assignment was not claimed on Debnet: %v",payload)}
	lease,_:=claimed["lease_token"].(string)
	computerID:="cmp_0123456789abcdef0123456789abcdef"
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":computerID,"name":"James artifact task","kind":"ephemeral","image":"python:3.12-slim","state":"running",
		"limits":map[string]any{"cpu_millicores":1000,"memory_bytes":536870912},
		"network_policy":map[string]any{"mode":"none"},"assignment_id":assignmentID,"agent_id":james,
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("register task Computer: status=%d body=%v",response.StatusCode,payload)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/start",http.MethodPost,map[string]any{
		"lease_token":lease,"computer_id":computerID,"local_run_id":"artifact-transfer-run",
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("start artifact Assignment: status=%d body=%v",response.StatusCode,payload)}

	contentBytes:=[]byte("# Security report\nThe Workspace artifact crossed Workers.\n")
	sum:=sha256.Sum256(contentBytes)
	checksum:=hex.EncodeToString(sum[:])
	upload:=func(relativePath,declaredHash string)(*http.Response,map[string]any){
		t.Helper()
		req,err:=http.NewRequest(http.MethodPost,server.URL+"/v1/worker/assignments/"+assignmentID+"/artifacts",bytes.NewReader(contentBytes))
		if err!=nil{t.Fatal(err)}
		req.Header.Set("Authorization","Bearer "+debnet.credential)
		req.Header.Set("Content-Type","text/markdown")
		req.Header.Set("X-Harness-Assignment-Lease",lease)
		req.Header.Set("X-Harness-Artifact-Name","security-report.md")
		req.Header.Set("X-Harness-Artifact-Media-Type","text/markdown")
		req.Header.Set("X-Harness-Artifact-Path",relativePath)
		req.Header.Set("X-Harness-Artifact-SHA256",declaredHash)
		req.Header.Set("X-Harness-Artifact-Size",stringInt(len(contentBytes)))
		resp,err:=client.Do(req)
		if err!=nil{t.Fatal(err)}
		defer resp.Body.Close()
		var body map[string]any
		_=json.NewDecoder(resp.Body).Decode(&body)
		return resp,body
	}
	response,payload2:=upload("AI_out/security-report.md",strings.Repeat("0",64))
	if response.StatusCode!=http.StatusBadRequest||payload2["error"]==nil{t.Fatalf("checksum mismatch must be rejected before persistence: status=%d body=%v",response.StatusCode,payload2)}
	response,payload2=upload("../outside.txt",checksum)
	if response.StatusCode!=http.StatusBadRequest{t.Fatalf("artifact path traversal must be rejected: status=%d body=%v",response.StatusCode,payload2)}
	response,payload2=upload("AI_out/security-report.md",checksum)
	if response.StatusCode!=http.StatusCreated{t.Fatalf("upload artifact: status=%d body=%v",response.StatusCode,payload2)}
	artifactID,_:=payload2["id"].(string)
	if payload2["version"]!=float64(1)||payload2["checksum_sha256"]!=checksum||payload2["workspace_id"]!=workspaceID{
		t.Fatalf("artifact provenance or version metadata mismatch: %v",payload2)
	}
	var stored []byte
	if err:=db.DB.QueryRow("SELECT content FROM work_artifact_blobs WHERE artifact_id=?",artifactID).Scan(&stored);err!=nil||!bytes.Equal(stored,contentBytes){
		t.Fatalf("artifact bytes were not durably stored: err=%v content=%q",err,stored)
	}

	download:=func(workerCredential string)(*http.Response,[]byte){
		t.Helper()
		req,err:=http.NewRequest(http.MethodGet,server.URL+"/v1/worker/artifacts/"+artifactID,nil)
		if err!=nil{t.Fatal(err)}
		req.Header.Set("Authorization","Bearer "+workerCredential)
		resp,err:=client.Do(req)
		if err!=nil{t.Fatal(err)}
		body,_:=io.ReadAll(resp.Body);_=resp.Body.Close()
		return resp,body
	}
	response,downloaded:=download(deb3.credential)
	if response.StatusCode!=http.StatusOK||!bytes.Equal(downloaded,contentBytes)||
		response.Header.Get("X-Harness-Artifact-SHA256")!=checksum||response.Header.Get("X-Harness-Artifact-Version")!="1"{
		t.Fatalf("authorized Deb3 download failed integrity or metadata checks: status=%d headers=%v body=%q",response.StatusCode,response.Header,downloaded)
	}
	response,_=download(stranger.credential)
	if response.StatusCode!=http.StatusForbidden{t.Fatalf("unrelated Worker must not download the artifact: status=%d",response.StatusCode)}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/complete",http.MethodPost,map[string]any{
		"lease_token":lease,"result":map[string]any{"summary":"Report uploaded."},
	},nil,"",debnet.credential)
	if response.StatusCode!=http.StatusOK||payload["artifacts"]!=float64(1){t.Fatalf("complete Assignment should report uploaded artifact count: status=%d body=%v",response.StatusCode,payload)}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/artifacts?assignment_id="+assignmentID,http.MethodGet,map[string]any{})
	if response.StatusCode!=http.StatusOK{t.Fatalf("list artifact metadata: status=%d body=%v",response.StatusCode,payload)}
	artifactList,ok:=payload["artifacts"].([]any)
	if !ok||len(artifactList)!=1{t.Fatalf("artifact metadata missing from admin inventory: %v",payload)}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/artifacts/"+artifactID,http.MethodDelete,map[string]any{})
	if response.StatusCode!=http.StatusOK{t.Fatalf("delete artifact: status=%d body=%v",response.StatusCode,payload)}
	response,_=download(deb3.credential)
	if response.StatusCode!=http.StatusNotFound{t.Fatalf("deleted artifact should no longer be downloadable: status=%d",response.StatusCode)}
}

func stringInt(value int)string {
	return fmt.Sprintf("%d",value)
}


func TestTeamCommunicationPolicyAndCoordinatorOversight(t *testing.T) {
	server,_,admin:=newTestServer(t)
	client:=server.Client()
	debnet:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet")
	deb3:=enrollOrchestrationWorker(t,server.URL,client,admin,"Deb3")
	james:=createOrchestrationAgent(t,server.URL,client,admin,debnet,"James","Security Engineer")
	specialist:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Specialist","Application Security Specialist")
	coordinator:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Coordinator","Security Coordinator")

	policy:=map[string]any{
		"allow_agent_to_agent":true,
		"allow_shared_workspace":false,
		"allowed_message_types":[]string{"help_request","blocker"},
		"coordinator_oversight":false,
		"escalate_kinds":[]string{"help_request"},
	}
	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams",http.MethodPost,map[string]any{
		"name":"Scoped Security Team","purpose":"Controlled cross-Worker security reviews",
		"coordinator_agent_id":coordinator,"agent_ids":[]string{james,specialist,coordinator},
		"communication_policy":policy,
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create policy Team: status=%d body=%v",response.StatusCode,payload)}
	teamID,_:=payload["id"].(string)

	send:=func(kind,key string)(*http.Response,map[string]any){
		t.Helper()
		return requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodPost,map[string]any{
			"from_agent_id":james,"to_agent_id":specialist,"kind":kind,"body":"Review the requested boundary.",
			"idempotency_key":key,
		},nil,"",debnet.credential)
	}
	response,payload=send("message","policy-disallowed-message")
	if response.StatusCode!=http.StatusForbidden{t.Fatalf("message kind outside Team allowlist should be forbidden: status=%d body=%v",response.StatusCode,payload)}
	response,payload=send("help_request","policy-help-request-01")
	if response.StatusCode!=http.StatusCreated{t.Fatalf("allowed help request should be delivered: status=%d body=%v",response.StatusCode,payload)}
	if payload["coordinator_oversight_copies"]!=float64(1){t.Fatalf("escalated help request should create coordinator oversight: %v",payload)}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/messages",http.MethodGet,map[string]any{},nil,"",deb3.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("read specialist and coordinator inboxes: status=%d body=%v",response.StatusCode,payload)}
	messages,ok:=payload["messages"].([]any)
	if !ok||len(messages)!=2{t.Fatalf("expected original message plus durable coordinator copy: %v",payload)}
	seenSpecialist,seenCoordinator:=false,false
	for _,raw:=range messages{
		message:=raw.(map[string]any)
		switch message["to_agent_id"]{
		case specialist:seenSpecialist=true
		case coordinator:
			seenCoordinator=true
			if !strings.Contains(message["body"].(string),"Coordinator oversight copy"){t.Fatalf("coordinator inbox copy is missing its audit context: %v",message)}
		}
	}
	if !seenSpecialist||!seenCoordinator{t.Fatalf("oversight recipients were not both delivered: %v",messages)}

	disabled:=map[string]any{"communication_policy":map[string]any{
		"allow_agent_to_agent":false,
		"allow_shared_workspace":false,
		"allowed_message_types":[]string{"help_request"},
	}}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams/"+teamID+"/communication-policy",http.MethodPatch,disabled)
	if response.StatusCode!=http.StatusOK{t.Fatalf("update Team communication policy: status=%d body=%v",response.StatusCode,payload)}
	response,payload=send("help_request","policy-direct-disabled")
	if response.StatusCode!=http.StatusForbidden{t.Fatalf("Team policy must deny direct Agent messages independently of prompts: status=%d body=%v",response.StatusCode,payload)}

	invalid:=map[string]any{"communication_policy":map[string]any{"allowed_message_types":[]string{"shell_exec"}}}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams/"+teamID+"/communication-policy",http.MethodPatch,invalid)
	if response.StatusCode!=http.StatusBadRequest{t.Fatalf("invalid message policy must be rejected: status=%d body=%v",response.StatusCode,payload)}
}


func TestWorkerApprovalPauseReleasesRunAndReservationsBeforeDecision(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Approval Node")
	agentID:=createOrchestrationAgent(t,server.URL,client,admin,worker,"Approval Agent","Security Engineer")

	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Restricted change","instructions":"Inspect and propose a change; request approval before execution.",
		"agent_id":agentID,"policy_tier":"routine","max_attempts":2,"idempotency_key":"worker-approval-pause-01",
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create Approval Assignment: status=%d body=%v",response.StatusCode,payload)}
	assignmentID,_:=payload["id"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim Approval Assignment: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=assignmentID{t.Fatalf("Assignment not claimed: %v",payload)}
	lease,_:=claimed["lease_token"].(string)
	run:=claimed["run"].(map[string]any)
	runID,_:=run["run_id"].(string)

	computerID:="cmp_approval_run_0001"
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/computers",http.MethodPost,map[string]any{
		"id":computerID,"name":"approval task","kind":"ephemeral","image":"python:3.12-slim","state":"running",
		"limits":map[string]any{"cpu_millicores":1000,"memory_bytes":536870912},
		"network_policy":map[string]any{"mode":"none"},"assignment_id":assignmentID,"agent_id":agentID,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("register ephemeral Computer: status=%d body=%v",response.StatusCode,payload)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/start",http.MethodPost,map[string]any{
		"lease_token":lease,"computer_id":computerID,"local_run_id":"approval-local-run",
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("start Assignment Run: status=%d body=%v",response.StatusCode,payload)}

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/approvals",http.MethodPost,map[string]any{
		"assignment_id":assignmentID,"lease_token":lease,"operation":"run_command",
		"details":map[string]any{"tool_name":"run_command","argument_names":[]string{"command"},"policy_tier":"restricted"},
		"risk_reason":"Worker restricted-tier policy requires an operator decision.",
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusCreated||payload["status"]!="pending"{
		t.Fatalf("request operation approval: status=%d body=%v",response.StatusCode,payload)
	}
	approvalID,_:=payload["id"].(string)

	var assignmentState,runState string
	if err:=db.DB.QueryRow("SELECT state FROM work_assignments WHERE id=?",assignmentID).Scan(&assignmentState);err!=nil{t.Fatal(err)}
	if err:=db.DB.QueryRow("SELECT state FROM work_runs WHERE id=?",runID).Scan(&runState);err!=nil{t.Fatal(err)}
	if assignmentState!="awaiting_approval"||runState!="interrupted"{
		t.Fatalf("approval pause must close the active Run: Assignment=%q Run=%q",assignmentState,runState)
	}
	var activeReservations int
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM resource_reservations WHERE assignment_id=? AND status='active'",assignmentID).Scan(&activeReservations);err!=nil||activeReservations!=0{
		t.Fatalf("approval pause leaked resource reservations: active=%d err=%v",activeReservations,err)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/"+assignmentID+"/lease",http.MethodPost,map[string]any{
		"lease_token":lease,"extend_seconds":60,
	},nil,"",worker.credential)
	if response.StatusCode!=http.StatusConflict{t.Fatalf("old Worker lease must not renew while awaiting approval: status=%d body=%v",response.StatusCode,payload)}

	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/approvals/"+approvalID+"/decision",http.MethodPost,map[string]any{
		"decision":"approve","reason":"Reviewed by the operator.",
	})
	if response.StatusCode!=http.StatusOK||payload["assignment_state"]!="queued"{
		t.Fatalf("approve operation and requeue Assignment: status=%d body=%v",response.StatusCode,payload)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim approved retry: status=%d body=%v",response.StatusCode,payload)}
	reclaimed,ok:=payload["assignment"].(map[string]any)
	if !ok||reclaimed["id"]!=assignmentID{t.Fatalf("approved Assignment was not requeued: %v",payload)}
	nextRun:=reclaimed["run"].(map[string]any)
	if nextRun["attempt"]!=float64(2){t.Fatalf("approval resume should create the next bounded Run attempt: %v",nextRun)}
	if reclaimed["lease_token"]==lease{t.Fatal("approval retry reused the previous lease token")}
}


func TestSchedulerHardModelRequirementAndSoftTeamPreference(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	preferred:=enrollOrchestrationWorker(t,server.URL,client,admin,"Preferred Node")
	fallback:=enrollOrchestrationWorker(t,server.URL,client,admin,"Fallback Node")
	preferredAgent:=createOrchestrationAgent(t,server.URL,client,admin,preferred,"Preferred Specialist","Application Security Specialist")
	fallbackAgent:=createOrchestrationAgent(t,server.URL,client,admin,fallback,"Fallback Specialist","Application Security Specialist")
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	for _,worker:=range []orchestrationWorker{preferred,fallback}{
		if _,err:=db.DB.Exec("UPDATE workers SET last_seen_at=? WHERE id=?",now,worker.id);err!=nil{t.Fatal(err)}
	}
	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams",http.MethodPost,map[string]any{
		"name":"Placement Team","purpose":"Validate soft Worker preference behavior",
		"coordinator_agent_id":preferredAgent,"agent_ids":[]string{preferredAgent,fallbackAgent},
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create placement Team: status=%d body=%v",response.StatusCode,payload)}
	teamID,_:=payload["id"].(string)

	createTeamAssignment:=func(key string)string{
		t.Helper()
		response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
			"title":"Preferred placement test","instructions":"Run on a preferred Worker when it is online and eligible.",
			"team_id":teamID,"policy_tier":"routine","max_attempts":2,"idempotency_key":key,
			"soft_preferences":map[string]any{"preferred_worker_id":preferred.id},
		})
		if response.StatusCode!=http.StatusCreated{t.Fatalf("create preferred Team Assignment: status=%d body=%v",response.StatusCode,payload)}
		id,_:=payload["id"].(string);return id
	}
	first:=createTeamAssignment("soft-preference-online-01")
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",fallback.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil{
		t.Fatalf("fallback Worker should yield to an eligible preferred Worker: status=%d body=%v",response.StatusCode,payload)
	}
	rejections,ok:=payload["placement_rejections"].([]any)
	if !ok||len(rejections)==0||!strings.Contains(rejections[0].(map[string]any)["reason"].(string),"yielding to preferred placement"){
		t.Fatalf("scheduler did not explain soft preference yield: %v",payload)
	}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",preferred.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("preferred Worker claim: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=first||claimed["agent_id"]!=preferredAgent{
		t.Fatalf("preferred Worker did not receive its preferred Team Assignment: %v",payload)
	}
	if !strings.Contains(claimed["placement_reason"].(string),"soft placement preference matched"){
		t.Fatalf("successful preferred placement was not explained: %v",claimed)
	}

	second:=createTeamAssignment("soft-preference-fallback-02")
	stale:=time.Now().UTC().Add(-2*time.Hour).Format(time.RFC3339Nano)
	if _,err:=db.DB.Exec("UPDATE workers SET last_seen_at=? WHERE id=?",stale,preferred.id);err!=nil{t.Fatal(err)}
	if _,err:=db.DB.Exec("UPDATE workers SET last_seen_at=? WHERE id=?",time.Now().UTC().Format(time.RFC3339Nano),fallback.id);err!=nil{t.Fatal(err)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",fallback.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("fallback claim when preferred Worker is offline: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=second||claimed["agent_id"]!=fallbackAgent{
		t.Fatalf("scheduler did not fall back from an offline preferred Worker: %v",payload)
	}
	if !strings.Contains(claimed["placement_reason"].(string),"soft preference fallback"){
		t.Fatalf("scheduler did not explain preferred Worker fallback: %v",claimed)
	}

	providerID:="pc_scheduler_model"
	profileID:="model_scheduler_required"
	if _,err:=db.DB.Exec(`INSERT INTO provider_connections(id,name,provider_family,dialect,base_url,health_status,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?)`,providerID,"Scheduler Provider","openai","openai_compatible","https://provider.example/v1","healthy",now,now);err!=nil{t.Fatal(err)}
	if _,err:=db.DB.Exec(`INSERT INTO model_profiles(id,name,provider_connection_id,provider_model_id,dialect,context_window_tokens,output_limit_tokens,tool_calling,revision,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?)`,profileID,"Scheduler Required Model",providerID,"security-model","openai_compatible",8192,1024,"native",1,now,now);err!=nil{t.Fatal(err)}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Unavailable model revision","instructions":"The scheduler must reject a stale or unavailable required model revision.",
		"agent_id":fallbackAgent,"policy_tier":"routine","max_attempts":1,"idempotency_key":"hard-model-stale-revision-01",
		"required_model_profile_id":profileID,"required_model_profile_revision":"2",
	})
	if response.StatusCode!=http.StatusConflict{
		t.Fatalf("stale required model revision must be rejected: status=%d body=%v",response.StatusCode,payload)
	}
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Hard model compatibility","instructions":"Run only with the required centrally assigned model.",
		"agent_id":fallbackAgent,"policy_tier":"routine","max_attempts":1,"idempotency_key":"hard-model-required-01",
		"required_model_profile_id":profileID,"required_model_profile_revision":"1",
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create hard-model Assignment: status=%d body=%v",response.StatusCode,payload)}
	modelAssignmentID,_:=payload["id"].(string)

	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",fallback.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil{
		t.Fatalf("Worker without required model profile must be rejected: status=%d body=%v",response.StatusCode,payload)
	}
	rejections,ok=payload["placement_rejections"].([]any)
	if !ok||len(rejections)==0||!strings.Contains(rejections[0].(map[string]any)["reason"].(string),"model profile mismatch"){
		t.Fatalf("hard model rejection was not explained: %v",payload)
	}
	if _,err:=db.DB.Exec(`UPDATE workers SET applied_model_profile_id=?,applied_model_profile_revision='1',
		applied_provider_dialect='openai_compatible',applied_provider_model_id='security-model' WHERE id=?`,profileID,fallback.id);err!=nil{t.Fatal(err)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",fallback.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim after applying required model: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=modelAssignmentID||claimed["run"].(map[string]any)["model_profile_id"]!=profileID{
		t.Fatalf("compatible Worker did not receive hard-model Assignment with pinned provenance: %v",payload)
	}

	// Exercise the two remaining soft preference forms through the same claim
	// path. The preferred Worker must be online, belong to the Team, and pass
	// hard eligibility before another Worker is asked to yield.
	fresh:=time.Now().UTC().Format(time.RFC3339Nano)
	for _,worker:=range []orchestrationWorker{preferred,fallback}{
		if _,err:=db.DB.Exec("UPDATE workers SET last_seen_at=? WHERE id=?",fresh,worker.id);err!=nil{t.Fatal(err)}
	}
	var fallbackNodeID string
	if err:=db.DB.QueryRow("SELECT id FROM nodes WHERE worker_id=?",fallback.id).Scan(&fallbackNodeID);err!=nil{t.Fatal(err)}
	createPreferredAssignment:=func(key string,preferences map[string]any)string{
		t.Helper()
		response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
			"title":"Soft preference path","instructions":"Exercise an explicit placement preference.",
			"team_id":teamID,"policy_tier":"routine","max_attempts":1,"idempotency_key":key,
			"soft_preferences":preferences,
		})
		if response.StatusCode!=http.StatusCreated{t.Fatalf("create soft-preference Assignment %q: status=%d body=%v",key,response.StatusCode,payload)}
		id,_:=payload["id"].(string)
		return id
	}
	assertYieldThenClaim:=func(id,label string){
		t.Helper()
		response,payload:=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",preferred.credential)
		if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil{
			t.Fatalf("non-preferred Worker should yield for %s: status=%d body=%v",label,response.StatusCode,payload)
		}
		rejections,ok:=payload["placement_rejections"].([]any)
		if !ok||len(rejections)==0||!strings.Contains(rejections[0].(map[string]any)["reason"].(string),"yielding to preferred placement"){
			t.Fatalf("scheduler did not explain %s preference yield: %v",label,payload)
		}
		response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",fallback.credential)
		if response.StatusCode!=http.StatusOK{t.Fatalf("preferred %s Worker claim: status=%d body=%v",label,response.StatusCode,payload)}
		claimed,ok:=payload["assignment"].(map[string]any)
		if !ok||claimed["id"]!=id||claimed["agent_id"]!=fallbackAgent||!strings.Contains(claimed["placement_reason"].(string),"soft placement preference matched"){
			t.Fatalf("preferred %s placement did not claim with an explanatory reason: %v",label,payload)
		}
	}

	nodeAssignment:=createPreferredAssignment("soft-preference-node-01",map[string]any{"preferred_node_id":fallbackNodeID})
	assertYieldThenClaim(nodeAssignment,"Node")
	modelPreferenceAssignment:=createPreferredAssignment("soft-preference-model-01",map[string]any{"prefer_model_profile_id":profileID})
	assertYieldThenClaim(modelPreferenceAssignment,"model profile")
}


func TestConcurrentWorkerClaimsCreateExactlyOneRunAndReservation(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	debnet:=enrollOrchestrationWorker(t,server.URL,client,admin,"Debnet Claim Race")
	deb3:=enrollOrchestrationWorker(t,server.URL,client,admin,"Deb3 Claim Race")
	james:=createOrchestrationAgent(t,server.URL,client,admin,debnet,"James Claim Race","Security Engineer")
	specialist:=createOrchestrationAgent(t,server.URL,client,admin,deb3,"Specialist Claim Race","Application Security Specialist")

	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams",http.MethodPost,map[string]any{
		"name":"Concurrent Claim Team","purpose":"Ensure one durable Assignment claim under contention",
		"agent_ids":[]string{james,specialist},
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create concurrent claim Team: status=%d body=%v",response.StatusCode,payload)}
	teamID,_:=payload["id"].(string)
	response,payload=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Single claim under race","instructions":"Only one Worker may own this Assignment attempt.",
		"team_id":teamID,"policy_tier":"routine","max_attempts":2,"idempotency_key":"concurrent-claim-exactly-once-01",
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create concurrent Assignment: status=%d body=%v",response.StatusCode,payload)}
	assignmentID,_:=payload["id"].(string)

	type claimResult struct{
		workerID string
		status int
		payload map[string]any
		err error
	}
	start:=make(chan struct{})
	results:=make(chan claimResult,2)
	for _,worker:=range []orchestrationWorker{debnet,deb3}{
		worker:=worker
		go func(){
			<-start
			request,err:=http.NewRequest(http.MethodPost,server.URL+"/v1/worker/assignments/next",bytes.NewReader([]byte("{}")))
			if err!=nil{results<-claimResult{workerID:worker.id,err:err};return}
			request.Header.Set("Authorization","Bearer "+worker.credential)
			request.Header.Set("Content-Type","application/json")
			response,err:=client.Do(request)
			if err!=nil{results<-claimResult{workerID:worker.id,err:err};return}
			defer response.Body.Close()
			raw,err:=io.ReadAll(response.Body)
			if err!=nil{results<-claimResult{workerID:worker.id,status:response.StatusCode,err:err};return}
			payload:=map[string]any{}
			if err=json.Unmarshal(raw,&payload);err!=nil{results<-claimResult{workerID:worker.id,status:response.StatusCode,err:err};return}
			results<-claimResult{workerID:worker.id,status:response.StatusCode,payload:payload}
		}()
	}
	close(start)
	first,second:=<-results,<-results
	claimed:=[]claimResult{}
	for _,result:=range []claimResult{first,second}{
		if result.err!=nil{t.Fatalf("concurrent claim request failed for Worker %s: %v",result.workerID,result.err)}
		if result.status!=http.StatusOK{t.Fatalf("concurrent claim returned non-success for Worker %s: status=%d body=%v",result.workerID,result.status,result.payload)}
		if raw:=result.payload["assignment"];raw!=nil{
			assignment,ok:=raw.(map[string]any)
			if !ok||assignment["id"]!=assignmentID{t.Fatalf("Worker received an unexpected Assignment: %v",result.payload)}
			claimed=append(claimed,result)
		}
	}
	if len(claimed)!=1{t.Fatalf("exactly one Worker must claim the queued Assignment; claims=%d first=%v second=%v",len(claimed),first.payload,second.payload)}
	winningWorker:=claimed[0].workerID
	var state,assignedWorker string
	var attempt,runs,reservations int
	if err:=db.DB.QueryRow("SELECT state,assigned_worker_id,attempt FROM work_assignments WHERE id=?",assignmentID).Scan(&state,&assignedWorker,&attempt);err!=nil{t.Fatal(err)}
	if state!="claimed"||assignedWorker!=winningWorker||attempt!=1{
		t.Fatalf("Assignment claim state is inconsistent: state=%q worker=%q winner=%q attempt=%d",state,assignedWorker,winningWorker,attempt)
	}
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM work_runs WHERE assignment_id=?",assignmentID).Scan(&runs);err!=nil{t.Fatal(err)}
	if err:=db.DB.QueryRow("SELECT COUNT(*) FROM resource_reservations WHERE assignment_id=? AND status='active'",assignmentID).Scan(&reservations);err!=nil{t.Fatal(err)}
	if runs!=1||reservations!=1{
		t.Fatalf("concurrent claim must create exactly one Run and one active reservation: runs=%d reservations=%d",runs,reservations)
	}
}


func TestSchedulerAccountsForActivePIDReservations(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"PID Reservation Node")
	firstAgent:=createOrchestrationAgent(t,server.URL,client,admin,worker,"PID Agent One","Build Engineer")
	secondAgent:=createOrchestrationAgent(t,server.URL,client,admin,worker,"PID Agent Two","Test Engineer")
	now:=time.Now().UTC()
	inventory:=`{"cpu":{"logical_cores":4},"memory":{"total_bytes":8589934592},"capabilities":[{"name":"computer.pids","constraints":{"max_pids":4}}]}`
	if _,err:=db.DB.Exec("INSERT INTO node_inventory_snapshots(worker_id,collected_at,inventory_json,inventory_hash) VALUES(?,?,?,?)",
		worker.id,now.Format(time.RFC3339Nano),inventory,"pid-reservation-inventory");err!=nil{t.Fatal(err)}
	telemetry,_:=json.Marshal(map[string]any{
		"worker_health":"healthy","reserved":map[string]any{"pids":0},
	})
	if _,err:=db.DB.Exec("INSERT INTO node_telemetry(worker_id,sampled_at,received_at,telemetry_json) VALUES(?,?,?,?)",
		worker.id,now.Format(time.RFC3339Nano),now.Format(time.RFC3339Nano),string(telemetry));err!=nil{t.Fatal(err)}
	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/teams",http.MethodPost,map[string]any{
		"name":"PID Capacity Team","purpose":"Ensure PID reservations are atomic and capacity aware",
		"agent_ids":[]string{firstAgent,secondAgent},
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create PID Team: status=%d body=%v",response.StatusCode,payload)}
	teamID,_:=payload["id"].(string)
	create:=func(key string)string{
		t.Helper()
		response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
			"title":"PID constrained task","instructions":"Use three PID slots.",
			"team_id":teamID,"policy_tier":"routine","max_attempts":1,"idempotency_key":key,
			"resource_requirements":map[string]any{"pids":3,"timeout_ms":120000},
		})
		if response.StatusCode!=http.StatusCreated{t.Fatalf("create PID Assignment: status=%d body=%v",response.StatusCode,payload)}
		id,_:=payload["id"].(string);return id
	}
	first:=create("pid-reservation-first")
	second:=create("pid-reservation-second")
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim PID Assignment: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=first{t.Fatalf("first PID Assignment not claimed: %v",payload)}
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK||payload["assignment"]!=nil{t.Fatalf("scheduler overcommitted PID capacity: status=%d body=%v",response.StatusCode,payload)}
	rejections,ok:=payload["placement_rejections"].([]any)
	if !ok||len(rejections)==0||rejections[0].(map[string]any)["assignment_id"]!=second||
		!strings.Contains(rejections[0].(map[string]any)["reason"].(string),"insufficient PID capacity"){
		t.Fatalf("scheduler did not explain PID reservation rejection: %v",payload)
	}
	var activePIDs int
	if err:=db.DB.QueryRow("SELECT COALESCE(SUM(pids),0) FROM resource_reservations WHERE worker_id=? AND status='active'",worker.id).Scan(&activePIDs);err!=nil||activePIDs!=3{
		t.Fatalf("expected exactly three reserved PID slots, got %d err=%v",activePIDs,err)
	}
}


func TestAssignmentClaimPersistsOrderedOfferAndClaimTransitions(t *testing.T) {
	server,db,admin:=newTestServer(t)
	client:=server.Client()
	worker:=enrollOrchestrationWorker(t,server.URL,client,admin,"Offer Transition Node")
	agentID:=createOrchestrationAgent(t,server.URL,client,admin,worker,"Offer Transition Agent","Platform Engineer")
	response,payload:=orchestrationAdminRequest(t,client,server.URL,admin,"/v1/admin/work-assignments",http.MethodPost,map[string]any{
		"title":"Offer then claim","instructions":"The scheduler must record both transitions.",
		"agent_id":agentID,"policy_tier":"routine","max_attempts":1,"idempotency_key":"offer-claim-event-order-01",
	})
	if response.StatusCode!=http.StatusCreated{t.Fatalf("create offer transition Assignment: status=%d body=%v",response.StatusCode,payload)}
	assignmentID,_:=payload["id"].(string)
	response,payload=requestJSON(t,client,server.URL+"/v1/worker/assignments/next",http.MethodPost,map[string]any{},nil,"",worker.credential)
	if response.StatusCode!=http.StatusOK{t.Fatalf("claim offered Assignment: status=%d body=%v",response.StatusCode,payload)}
	claimed,ok:=payload["assignment"].(map[string]any)
	if !ok||claimed["id"]!=assignmentID||claimed["state"]!="claimed"{t.Fatalf("Assignment was not claimed after offer: %v",payload)}
	rows,err:=db.DB.Query("SELECT event_type,event_key FROM assignment_events WHERE assignment_id=? ORDER BY rowid",assignmentID)
	if err!=nil{t.Fatal(err)}
	defer rows.Close()
	events:=[]string{}
	for rows.Next(){var eventType,eventKey string;if err:=rows.Scan(&eventType,&eventKey);err!=nil{t.Fatal(err)};events=append(events,eventType+":"+eventKey)}
	if err:=rows.Err();err!=nil{t.Fatal(err)}
	offerIndex,claimIndex:=-1,-1
	for index,event:=range events{
		if strings.HasPrefix(event,"assignment.offered:offer:"){offerIndex=index}
		if strings.HasPrefix(event,"claimed:claim:"){claimIndex=index}
	}
	if offerIndex<0||claimIndex<=offerIndex{
		t.Fatalf("Assignment history must contain ordered queued->offered->claimed transitions; events=%v",events)
	}
}
