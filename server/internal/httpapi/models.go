package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type providerDialect string

const (
	dialectOpenAIChat providerDialect = "openai_chat_completions"
	dialectOpenAIResponses providerDialect = "openai_responses"
	dialectAnthropic providerDialect = "anthropic_messages"
	dialectOpenAICompatible providerDialect = "openai_compatible"
)

func validProviderDialect(value string) bool {
	switch providerDialect(value) {
	case dialectOpenAIChat,dialectOpenAIResponses,dialectAnthropic,dialectOpenAICompatible:
		return true
	default:
		return false
	}
}

func validateProviderURL(raw string) (*url.URL,error) {
	parsed,err:=url.Parse(strings.TrimSpace(raw))
	if err!=nil || parsed.Hostname()=="" || parsed.User!=nil || parsed.RawQuery!="" || parsed.Fragment!="" {
		return nil,fmt.Errorf("base_url must be an absolute HTTP(S) URL without credentials, query, or fragment")
	}
	if parsed.Scheme!="https" && parsed.Scheme!="http" {
		return nil,fmt.Errorf("base_url must use HTTP or HTTPS")
	}
	if parsed.Scheme=="http" {
		host:=strings.ToLower(parsed.Hostname())
		ip:=net.ParseIP(host)
		loopback:=host=="localhost" || strings.HasSuffix(host,".localhost") || ip!=nil&&ip.IsLoopback()
		if !loopback {
			return nil,fmt.Errorf("remote provider connections must use HTTPS")
		}
	}
	parsed.Path=strings.TrimRight(parsed.Path,"/")
	return parsed,nil
}

func validSecretReference(value string) bool {
	return value=="" || strings.HasPrefix(value,"sec_") && len(value)<=128 && len(value)>4 && !strings.ContainsAny(value,"\r\n\t ")
}

func (s *Server) createProviderConnection(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct {
		Name string `json:"name"`
		ProviderFamily string `json:"provider_family"`
		Dialect string `json:"dialect"`
		BaseURL string `json:"base_url"`
		APIVersion string `json:"api_version"`
		SecretRefID string `json:"secret_ref_id"`
	}
	if decodeJSON(r,&input,32*1024)!=nil ||
		requireText(input.Name,96,"name")!=nil ||
		!validProviderDialect(input.Dialect) ||
		(input.ProviderFamily!="openai" && input.ProviderFamily!="anthropic" && input.ProviderFamily!="openai_compatible") ||
		!validSecretReference(input.SecretRefID) || len(input.APIVersion)>128 {
		writeError(w,400,"invalid_provider_connection","A name, supported provider family/dialect, base URL, and opaque secret reference are required.",false)
		return
	}
	if input.Dialect==string(dialectAnthropic) && input.ProviderFamily!="anthropic" ||
		input.Dialect!=string(dialectAnthropic) && input.ProviderFamily=="anthropic" {
		writeError(w,400,"provider_dialect_mismatch","Provider family and API dialect do not match.",false)
		return
	}
	baseURL,err:=validateProviderURL(input.BaseURL)
	if err!=nil {
		writeError(w,400,"invalid_provider_url",err.Error(),false)
		return
	}
	host:=strings.ToLower(baseURL.Hostname())
	ip:=net.ParseIP(host)
	local:=host=="localhost" || strings.HasSuffix(host,".localhost") || ip!=nil&&ip.IsLoopback()
	if !local && input.SecretRefID=="" {
		writeError(w,400,"provider_secret_required","Remote provider connections must reference a Secret Service entry; plaintext credentials are not accepted.",false)
		return
	}
	id,err:=randomID("prv")
	if err!=nil { writeError(w,500,"internal_error","Could not create provider connection.",true); return }
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin provider connection transaction.",true);return }
	defer tx.Rollback()
	_,err=tx.ExecContext(r.Context(),
		"INSERT INTO provider_connections(id,name,provider_family,dialect,base_url,api_version,secret_ref_id,health_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'unknown',?,?)",
		id,strings.TrimSpace(input.Name),input.ProviderFamily,input.Dialect,baseURL.String(),strings.TrimSpace(input.APIVersion),input.SecretRefID,now,now)
	if err!=nil { writeError(w,409,"provider_connection_conflict","A provider connection with that name may already exist.",false); return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1");err!=nil {
		writeError(w,500,"internal_error","Could not publish provider connection revision.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit provider connection.",true);return }
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"provider_connection.created",id,map[string]any{
		"provider_family":input.ProviderFamily,"dialect":input.Dialect,"credential_configured":input.SecretRefID!="",
	})
	writeJSON(w,201,map[string]any{
		"id":id,"name":strings.TrimSpace(input.Name),"provider_family":input.ProviderFamily,
		"dialect":input.Dialect,"base_url":baseURL.String(),"api_version":input.APIVersion,
		"credential_configured":input.SecretRefID!="","health_status":"unknown",
	})
}

func (s *Server) listProviderConnections(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),
		"SELECT id,name,provider_family,dialect,base_url,api_version,secret_ref_id,health_status,created_at,updated_at FROM provider_connections ORDER BY name COLLATE NOCASE")
	if err!=nil { writeError(w,500,"internal_error","Could not list provider connections.",true); return }
	defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next() {
		var id,name,family,dialect,baseURL,apiVersion,secretRef,health,created,updated string
		if err:=rows.Scan(&id,&name,&family,&dialect,&baseURL,&apiVersion,&secretRef,&health,&created,&updated);err!=nil {
			writeError(w,500,"internal_error","Could not read provider connections.",true); return
		}
		items=append(items,map[string]any{
			"id":id,"name":name,"provider_family":family,"dialect":dialect,"base_url":baseURL,
			"api_version":apiVersion,"credential_configured":secretRef!="","health_status":health,
			"created_at":created,"updated_at":updated,
		})
	}
	if err:=rows.Err();err!=nil { writeError(w,500,"internal_error","Could not read provider connections.",true); return }
	writeJSON(w,200,map[string]any{"provider_connections":items})
}

type modelProfileInput struct {
	Name string `json:"name"`
	ProviderConnectionID string `json:"provider_connection_id"`
	ProviderModelID string `json:"provider_model_id"`
	Dialect string `json:"dialect"`
	ContextWindowTokens int64 `json:"context_window_tokens"`
	OutputLimitTokens int64 `json:"output_limit_tokens"`
	ToolCalling string `json:"tool_calling"`
	StructuredOutput bool `json:"structured_output"`
	Streaming bool `json:"streaming"`
	TimeoutSeconds int64 `json:"timeout_seconds"`
	RetryLimit int64 `json:"retry_limit"`
	GenerationDefaults map[string]float64 `json:"generation_defaults"`
}

func validateModelProfileInput(input modelProfileInput) error {
	if requireText(input.Name,96,"name")!=nil { return fmt.Errorf("name is required and must be at most 96 characters") }
	if requireText(input.ProviderConnectionID,128,"provider_connection_id")!=nil { return fmt.Errorf("provider_connection_id is required") }
	if requireText(input.ProviderModelID,256,"provider_model_id")!=nil { return fmt.Errorf("provider_model_id is required and must be at most 256 characters") }
	if !validProviderDialect(input.Dialect) { return fmt.Errorf("a supported provider dialect is required") }
	if input.ContextWindowTokens<1 || input.ContextWindowTokens>20_000_000 ||
		input.OutputLimitTokens<1 || input.OutputLimitTokens>input.ContextWindowTokens {
		return fmt.Errorf("model token limits are outside the supported range")
	}
	if input.ToolCalling!="native" && input.ToolCalling!="none" { return fmt.Errorf("tool_calling must be native or none") }
	if input.TimeoutSeconds<1 || input.TimeoutSeconds>600 { return fmt.Errorf("timeout_seconds must be between 1 and 600") }
	if input.RetryLimit<0 || input.RetryLimit>10 { return fmt.Errorf("retry_limit must be between 0 and 10") }
	if len(input.GenerationDefaults)>32 { return fmt.Errorf("too many generation defaults") }
	for key,value:=range input.GenerationDefaults {
		if math.IsNaN(value) || math.IsInf(value,0) {
			return fmt.Errorf("generation_defaults contains a non-finite value")
		}
		switch key {
		case "temperature":
			if value<0 || value>2 { return fmt.Errorf("temperature must be between 0 and 2") }
		default:
			return fmt.Errorf("generation default %q is not supported by this runtime",key)
		}
	}
	return nil
}

func (s *Server) createModelProfile(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input modelProfileInput
	if decodeJSON(r,&input,64*1024)!=nil {
		writeError(w,400,"invalid_model_profile","Model profile JSON is invalid.",false); return
	}
	if err:=validateModelProfileInput(input);err!=nil {
		writeError(w,400,"invalid_model_profile",err.Error(),false);return
	}
	var connectionDialect string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT dialect FROM provider_connections WHERE id=?",input.ProviderConnectionID).Scan(&connectionDialect);err!=nil {
		writeError(w,404,"provider_connection_not_found","Provider connection was not found.",false);return
	}
	if connectionDialect!=input.Dialect {
		writeError(w,400,"provider_dialect_mismatch","Model profile dialect must match its provider connection.",false);return
	}
	id,err:=randomID("mdl")
	if err!=nil { writeError(w,500,"internal_error","Could not create model profile.",true);return }
	defaults,_:=json.Marshal(input.GenerationDefaults)
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin model profile transaction.",true);return }
	defer tx.Rollback()
	_,err=tx.ExecContext(r.Context(),`INSERT INTO model_profiles(
		id,name,provider_connection_id,provider_model_id,dialect,context_window_tokens,output_limit_tokens,
		tool_calling,structured_output,streaming,timeout_seconds,retry_limit,generation_defaults_json,revision,created_at,updated_at
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
		id,strings.TrimSpace(input.Name),input.ProviderConnectionID,strings.TrimSpace(input.ProviderModelID),input.Dialect,
		input.ContextWindowTokens,input.OutputLimitTokens,input.ToolCalling,boolInt(input.StructuredOutput),boolInt(input.Streaming),
		input.TimeoutSeconds,input.RetryLimit,string(defaults),now,now)
	if err!=nil { writeError(w,409,"model_profile_conflict","A model profile with that name may already exist.",false);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1");err!=nil {
		writeError(w,500,"internal_error","Could not publish model profile revision.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit model profile.",true);return }
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"model_profile.created",id,map[string]any{
		"provider_connection_id":input.ProviderConnectionID,"dialect":input.Dialect,"provider_model_id":input.ProviderModelID,
	})
	writeJSON(w,201,map[string]any{"id":id,"name":input.Name,"revision":"1","provider_model_id":input.ProviderModelID})
}

func (s *Server) listModelProfiles(w http.ResponseWriter,r *http.Request) {
	rows,err:=s.db.DB.QueryContext(r.Context(),`SELECT m.id,m.name,m.provider_connection_id,p.name,m.provider_model_id,m.dialect,
		m.context_window_tokens,m.output_limit_tokens,m.tool_calling,m.structured_output,m.streaming,m.timeout_seconds,
		m.retry_limit,m.generation_defaults_json,m.revision,m.created_at,m.updated_at
		FROM model_profiles m JOIN provider_connections p ON p.id=m.provider_connection_id ORDER BY m.name COLLATE NOCASE`)
	if err!=nil { writeError(w,500,"internal_error","Could not list model profiles.",true);return }
	defer rows.Close()
	items:=[]map[string]any{}
	for rows.Next() {
		var id,name,connectionID,connectionName,modelID,dialect,toolCalling,defaults,created,updated string
		var contextTokens,outputTokens,timeout,retries,revision int64
		var structured,streaming int
		if err:=rows.Scan(&id,&name,&connectionID,&connectionName,&modelID,&dialect,&contextTokens,&outputTokens,
			&toolCalling,&structured,&streaming,&timeout,&retries,&defaults,&revision,&created,&updated);err!=nil {
			writeError(w,500,"internal_error","Could not read model profiles.",true);return
		}
		items=append(items,map[string]any{
			"id":id,"name":name,"provider_connection_id":connectionID,"provider_connection_name":connectionName,
			"provider_model_id":modelID,"dialect":dialect,"context_window_tokens":contextTokens,"output_limit_tokens":outputTokens,
			"tool_calling":toolCalling,"structured_output":structured==1,"streaming":streaming==1,
			"timeout_seconds":timeout,"retry_limit":retries,"generation_defaults":decodeObject(defaults),
			"revision":strconv.FormatInt(revision,10),"created_at":created,"updated_at":updated,
		})
	}
	if err:=rows.Err();err!=nil { writeError(w,500,"internal_error","Could not read model profiles.",true);return }
	writeJSON(w,200,map[string]any{"model_profiles":items})
}

func (s *Server) updateModelProfile(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input modelProfileInput
	if decodeJSON(r,&input,64*1024)!=nil {
		writeError(w,400,"invalid_model_profile","Model profile JSON is invalid.",false);return
	}
	if err:=validateModelProfileInput(input);err!=nil {
		writeError(w,400,"invalid_model_profile",err.Error(),false);return
	}
	var connectionDialect string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT dialect FROM provider_connections WHERE id=?",input.ProviderConnectionID).Scan(&connectionDialect);err!=nil {
		writeError(w,404,"provider_connection_not_found","Provider connection was not found.",false);return
	}
	if connectionDialect!=input.Dialect { writeError(w,400,"provider_dialect_mismatch","Model profile dialect must match its provider connection.",false);return }
	defaults,_:=json.Marshal(input.GenerationDefaults)
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	id:=r.PathValue("id")
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin model profile update.",true);return }
	defer tx.Rollback()
	result,err:=tx.ExecContext(r.Context(),`UPDATE model_profiles SET
		name=?,provider_connection_id=?,provider_model_id=?,dialect=?,context_window_tokens=?,output_limit_tokens=?,
		tool_calling=?,structured_output=?,streaming=?,timeout_seconds=?,retry_limit=?,generation_defaults_json=?,
		revision=revision+1,updated_at=? WHERE id=?`,
		strings.TrimSpace(input.Name),input.ProviderConnectionID,strings.TrimSpace(input.ProviderModelID),input.Dialect,
		input.ContextWindowTokens,input.OutputLimitTokens,input.ToolCalling,boolInt(input.StructuredOutput),boolInt(input.Streaming),
		input.TimeoutSeconds,input.RetryLimit,string(defaults),now,id)
	if err!=nil { writeError(w,409,"model_profile_conflict","Could not update model profile.",false);return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,404,"model_profile_not_found","Model profile was not found.",false);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1");err!=nil {
		writeError(w,500,"internal_error","Could not publish model profile revision.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit model profile update.",true);return }
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"model_profile.updated",id,map[string]any{"provider_connection_id":input.ProviderConnectionID,"dialect":input.Dialect})
	writeJSON(w,200,map[string]any{"ok":true,"revision":s.modelProfileRevision(id)})
}

func (s *Server) modelProfileRevision(id string) string {
	var revision int64
	if s.db.DB.QueryRow("SELECT revision FROM model_profiles WHERE id=?",id).Scan(&revision)!=nil { return "" }
	return strconv.FormatInt(revision,10)
}

func (s *Server) assignWorkerModel(w http.ResponseWriter,r *http.Request) {
	if !allowJSON(w,r) { return }
	var input struct { ModelProfileID string `json:"model_profile_id"` }
	if decodeJSON(r,&input,16*1024)!=nil || requireText(input.ModelProfileID,128,"model_profile_id")!=nil {
		writeError(w,400,"invalid_model_assignment","model_profile_id is required.",false);return
	}
	workerID:=r.PathValue("id")
	var workerStatus string
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT status FROM workers WHERE id=?",workerID).Scan(&workerStatus);err!=nil {
		writeError(w,404,"worker_not_found","Worker was not found.",false);return
	}
	if workerStatus!="active" { writeError(w,409,"worker_not_active","Model profile cannot be assigned to an inactive Worker.",false);return }
	var profileExists int
	if err:=s.db.DB.QueryRowContext(r.Context(),"SELECT 1 FROM model_profiles WHERE id=?",input.ModelProfileID).Scan(&profileExists);err!=nil {
		writeError(w,404,"model_profile_not_found","Model profile was not found.",false);return
	}
	user:=userFromContext(r)
	now:=time.Now().UTC().Format(time.RFC3339Nano)
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin model assignment transaction.",true);return }
	defer tx.Rollback()
	_,err=tx.ExecContext(r.Context(),`INSERT INTO worker_model_assignments(worker_id,model_profile_id,assigned_by,created_at,updated_at)
		VALUES(?,?,?,?,?) ON CONFLICT(worker_id) DO UPDATE SET model_profile_id=excluded.model_profile_id,assigned_by=excluded.assigned_by,updated_at=excluded.updated_at`,
		workerID,input.ModelProfileID,user.ID,now,now)
	if err!=nil { writeError(w,500,"internal_error","Could not assign model profile.",true);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1");err!=nil {
		writeError(w,500,"internal_error","Could not publish model assignment revision.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit model assignment.",true);return }
	s.recordAudit("user",user.ID,"worker.model_profile_assigned",workerID,map[string]any{"model_profile_id":input.ModelProfileID})
	revision:=s.modelProfileRevision(input.ModelProfileID)
	writeJSON(w,200,map[string]any{"ok":true,"worker_id":workerID,"model_profile_id":input.ModelProfileID,"profile_revision":revision})
}

func (s *Server) getWorkerModelAssignment(w http.ResponseWriter,r *http.Request) {
	item,err:=s.loadWorkerModelAssignment(r.Context(),r.PathValue("id"))
	if err==sql.ErrNoRows { writeError(w,404,"model_assignment_not_found","Worker has no model profile assigned.",false);return }
	if err!=nil { writeError(w,500,"internal_error","Could not read Worker model assignment.",true);return }
	// Administrative responses show whether a protected reference exists, never
	// the reference token itself or a secret value.
	delete(item,"secret_ref_id")
	item["credential_configured"]=item["credential_configured"]==true
	var appliedID,appliedRevision,appliedDialect,appliedModel string
	if err:=s.db.DB.QueryRowContext(r.Context(),`SELECT applied_model_profile_id,applied_model_profile_revision,
		applied_provider_dialect,applied_provider_model_id FROM workers WHERE id=?`,r.PathValue("id")).
		Scan(&appliedID,&appliedRevision,&appliedDialect,&appliedModel);err!=nil {
		writeError(w,500,"internal_error","Could not read applied model profile state.",true);return
	}
	item["applied"] = map[string]any{
		"profile_id":appliedID,"profile_revision":appliedRevision,
		"provider_dialect":appliedDialect,"provider_model_id":appliedModel,
		"matches_desired":appliedID==item["profile_id"] && appliedRevision==item["profile_revision"],
	}
	writeJSON(w,200,item)
}

func (s *Server) removeWorkerModelAssignment(w http.ResponseWriter,r *http.Request) {
	workerID:=r.PathValue("id")
	tx,err:=s.db.DB.BeginTx(r.Context(),nil)
	if err!=nil { writeError(w,500,"internal_error","Could not begin model assignment removal.",true);return }
	defer tx.Rollback()
	result,err:=tx.ExecContext(r.Context(),"DELETE FROM worker_model_assignments WHERE worker_id=?",workerID)
	if err!=nil { writeError(w,500,"internal_error","Could not remove Worker model assignment.",true);return }
	changed,_:=result.RowsAffected()
	if changed!=1 { writeError(w,404,"model_assignment_not_found","Worker model assignment was not found.",false);return }
	if _,err=tx.ExecContext(r.Context(),"UPDATE control_state SET version=version+1 WHERE id=1");err!=nil {
		writeError(w,500,"internal_error","Could not publish model assignment removal.",true);return
	}
	if err=tx.Commit();err!=nil { writeError(w,500,"internal_error","Could not commit model assignment removal.",true);return }
	user:=userFromContext(r)
	s.recordAudit("user",user.ID,"worker.model_profile_unassigned",workerID,nil)
	writeJSON(w,200,map[string]any{"ok":true,"removed":true})
}

func (s *Server) loadWorkerModelAssignment(ctx context.Context,workerID string)(map[string]any,error) {
	var profileID,profileName,connectionID,family,providerDialect,modelDialect,modelID,baseURL,apiVersion,secretRef,toolCalling,defaults string
	var contextTokens,outputTokens,timeout,retries,revision int64
	var streaming,structured int
	err:=s.db.DB.QueryRowContext(ctx,`SELECT m.id,m.name,p.id,p.provider_family,p.dialect,p.base_url,p.api_version,p.secret_ref_id,
		m.provider_model_id,m.dialect,m.context_window_tokens,m.output_limit_tokens,m.tool_calling,m.structured_output,
		m.streaming,m.timeout_seconds,m.retry_limit,m.generation_defaults_json,m.revision
		FROM worker_model_assignments a JOIN model_profiles m ON m.id=a.model_profile_id
		JOIN provider_connections p ON p.id=m.provider_connection_id WHERE a.worker_id=?`,workerID).
		Scan(&profileID,&profileName,&connectionID,&family,&providerDialect,&baseURL,&apiVersion,&secretRef,&modelID,&modelDialect,
			&contextTokens,&outputTokens,&toolCalling,&structured,&streaming,&timeout,&retries,&defaults,&revision)
	if err!=nil { return nil,err }
	generation:=decodeObject(defaults)
	return map[string]any{
		"worker_id":workerID,"profile_id":profileID,"profile_revision":strconv.FormatInt(revision,10),
		"profile_name":profileName,"provider_connection_id":connectionID,"provider_family":family,
		"provider_dialect":modelDialect,"provider_model_id":modelID,"base_url":baseURL,
		"api_version":apiVersion,"secret_ref_id":secretRef,
		"credential_configured":secretRef!="","context_window_tokens":contextTokens,"output_limit_tokens":outputTokens,
		"capabilities":map[string]any{
			"streaming":streaming==1,"tool_calling":toolCalling,"structured_output":structured==1,
			"max_context_tokens":contextTokens,"max_output_tokens":outputTokens,
		},
		"timeout_seconds":timeout,"retry_limit":retries,"generation_defaults":generation,
	},nil
}

type workerModelAppliedState struct {
	Cleared bool `json:"cleared,omitempty"`
	ProfileID string `json:"profile_id,omitempty"`
	ProfileRevision string `json:"profile_revision,omitempty"`
	ProviderDialect string `json:"provider_dialect,omitempty"`
	ProviderModelID string `json:"provider_model_id,omitempty"`
}

func (s *Server) validateAppliedModelAssignment(ctx context.Context,workerID string,reported *workerModelAppliedState) error {
	desired,err:=s.loadWorkerModelAssignment(ctx,workerID)
	if reported==nil {
		if err==sql.ErrNoRows { return nil }
		if err!=nil { return err }
		return fmt.Errorf("Worker must report the assigned model profile before advancing applied state")
	}
	if reported.Cleared {
		if err==sql.ErrNoRows { return nil }
		if err!=nil { return err }
		return fmt.Errorf("Worker cannot clear a model profile while a profile remains assigned")
	}
	if err==sql.ErrNoRows { return fmt.Errorf("Worker reported a model profile but the Server has no assignment") }
	if err!=nil { return err }
	for key,value:=range map[string]string{
		"profile_id":reported.ProfileID,
		"profile_revision":reported.ProfileRevision,
		"provider_dialect":reported.ProviderDialect,
		"provider_model_id":reported.ProviderModelID,
	} {
		if desired[key]!=value { return fmt.Errorf("Worker model assignment report does not match current Server desired state") }
	}
	return nil
}

func (s *Server) persistAppliedModelAssignment(ctx context.Context,workerID string,reported *workerModelAppliedState) error {
	if reported==nil { return nil }
	profileID,revision,dialect,modelID:="","","",""
	if !reported.Cleared {
		profileID=reported.ProfileID
		revision=reported.ProfileRevision
		dialect=reported.ProviderDialect
		modelID=reported.ProviderModelID
	}
	_,err:=s.db.DB.ExecContext(ctx,`UPDATE workers SET
		applied_model_profile_id=?,applied_model_profile_revision=?,applied_provider_dialect=?,applied_provider_model_id=?
		WHERE id=?`,profileID,revision,dialect,modelID,workerID)
	return err
}
