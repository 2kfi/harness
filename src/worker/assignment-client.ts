import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import type { WorkerIdentity } from "./control-plane.js";

export interface ServerWorkspaceResource {
  id:string;
  kind:"git_repository"|"local_folder"|"documentation"|"dataset"|"artifact"|"environment_profile";
  name:string;
  source:string;
  revision:string;
  access_mode:"read_only"|"read_write";
  materialization:"git_clone"|"sync"|"download"|"local_cache"|"artifact";
  provenance:Record<string,unknown>;
  available_node_ids:string[];
}

export interface ServerAssignmentSecretRef {
  environment_name:string;
  secret_ref_id:string;
  purpose:string;
}

export interface ServerAssignment {
  id:string;
  title:string;
  instructions:string;
  workspace_id:string;
  agent_id:string;
  team_id:string;
  agent_home_computer_id?:string;
  policy_tier:"routine"|"restricted"|"protected";
  workspace_resources:ServerWorkspaceResource[];
  required_capabilities?:string[];
  resource_requirements?:Record<string,number>;
  secret_refs?:ServerAssignmentSecretRef[];
  required_model_profile_id?:string;
  required_model_profile_revision?:string;
  soft_preferences?:Record<string,string>;
  placement_reason?:string;
  lease_token:string;
  run:{
    run_id:string;
    attempt:number;
    lease_expires_at:string;
    model_profile_id:string;
    model_profile_revision:string;
    provider_dialect:string;
    provider_model_id:string;
  };
}

export interface ServerAgentMessage {
  id:string;
  from_agent_id:string;
  from_agent_name:string;
  from_agent_role:string;
  to_agent_id:string;
  to_agent_name:string;
  to_agent_role:string;
  kind:string;
  body:string;
  assignment_id:string;
  run_id:string;
  workspace_id:string;
  artifact_ids:string[];
  created_at:string;
}

export interface ServerComputerRegistration {
  id:string;
  name:string;
  kind:"persistent"|"ephemeral";
  image:string;
  state:"created"|"running"|"stopped"|"failed"|"removed";
  limits:Record<string,number>;
  network_policy:Record<string,unknown>;
  assignment_id?:string;
  agent_id?:string;
}

export class WorkerAssignmentRequestError extends Error {
  constructor(readonly status:number,readonly code:string,message:string) {
    super(message);
    this.name="WorkerAssignmentRequestError";
  }
}

export class HttpWorkerAssignmentClient {
  private readonly baseUrl:URL;
  private identity:WorkerIdentity|undefined;

  constructor(serverUrl:string,private readonly identityPath:string,private readonly fetcher:typeof fetch=fetch) {
    const parsed=new URL(serverUrl);
    const local=parsed.hostname==="localhost"||parsed.hostname.endsWith(".localhost")||parsed.hostname==="127.0.0.1"||parsed.hostname==="::1";
    if(parsed.protocol!=="https:"&&!(parsed.protocol==="http:"&&local)) throw new Error("Remote control-plane URLs must use HTTPS.");
    this.baseUrl=new URL(parsed.toString().replace(/\/$/,"")+"/");
  }

  async loadIdentity():Promise<WorkerIdentity> {
    if(this.identity) return this.identity;
    const parsed:unknown=JSON.parse(await fs.readFile(this.identityPath,"utf8"));
    if(!parsed||typeof parsed!=="object") throw new Error("Worker control-plane identity is missing.");
    const record=parsed as Record<string,unknown>;
    if(typeof record["worker_id"]!=="string"||typeof record["credential"]!=="string"||!record["credential"]) throw new Error("Worker control-plane identity is invalid.");
    this.identity={
      worker_id:record["worker_id"],
      ...(typeof record["node_id"]==="string"?{node_id:record["node_id"]}:{}),
      credential:record["credential"],
      credential_expires_at:typeof record["credential_expires_at"]==="string"?record["credential_expires_at"]:null,
    };
    return this.identity;
  }

  async claimNext():Promise<ServerAssignment|null> {
    const response=await this.request<{assignment:ServerAssignment|null}>("POST","/v1/worker/assignments/next",{});
    return response.assignment??null;
  }

  async registerComputer(computer:ServerComputerRegistration):Promise<void> {
    await this.request("POST","/v1/worker/computers",computer);
  }

  async renewLease(assignmentID:string,leaseToken:string,extendSeconds=60):Promise<void> {
    await this.request("POST",`/v1/worker/assignments/${encodeURIComponent(assignmentID)}/lease`,{
      lease_token:leaseToken,extend_seconds:extendSeconds,
    });
  }

  async start(assignment:ServerAssignment,computerID:string,localRunID:string):Promise<void> {
    await this.request("POST",`/v1/worker/assignments/${encodeURIComponent(assignment.id)}/start`,{
      lease_token:assignment.lease_token,computer_id:computerID,local_run_id:localRunID,
    });
  }

  async appendEvents(assignmentID:string,leaseToken:string,events:Array<{event_id:string;type:string;payload:Record<string,unknown>}>):Promise<void> {
    if(!events.length) return;
    await this.request("POST",`/v1/worker/assignments/${encodeURIComponent(assignmentID)}/events`,{
      lease_token:leaseToken,events,
    });
  }

  async complete(assignmentID:string,leaseToken:string,result:Record<string,unknown>,artifacts:Array<{
    name:string;media_type:string;relative_path:string;checksum_sha256:string;size_bytes:number;
  }> = []):Promise<void> {
    await this.request("POST",`/v1/worker/assignments/${encodeURIComponent(assignmentID)}/complete`,{
      lease_token:leaseToken,result,artifacts,
    });
  }

  async uploadArtifact(assignmentID:string,leaseToken:string,artifact:{
    name:string;media_type:string;relative_path:string;checksum_sha256:string;size_bytes:number;content:Uint8Array;
  }):Promise<Record<string,unknown>> {
    const identity=await this.loadIdentity();
    if(!leaseToken||artifact.content.byteLength!==artifact.size_bytes||artifact.content.byteLength>32*1024*1024){
      throw new WorkerAssignmentRequestError(400,"ARTIFACT_METADATA_INVALID","Artifact size or Assignment lease is invalid.");
    }
    let response:Response;
    try{
      response=await this.fetcher(new URL(`/v1/worker/assignments/${encodeURIComponent(assignmentID)}/artifacts`,this.baseUrl),{
        method:"POST",
        headers:{
          accept:"application/json",
          authorization:"Bearer "+identity.credential,
          "content-type":artifact.media_type,
          "x-harness-assignment-lease":leaseToken,
          "x-harness-artifact-name":artifact.name,
          "x-harness-artifact-media-type":artifact.media_type,
          "x-harness-artifact-path":artifact.relative_path,
          "x-harness-artifact-sha256":artifact.checksum_sha256,
          "x-harness-artifact-size":String(artifact.size_bytes),
        },
        body:Buffer.from(artifact.content),
        signal:AbortSignal.timeout(60_000),
        redirect:"error",
      });
    }catch{
      throw new WorkerAssignmentRequestError(0,"CONTROL_PLANE_UNREACHABLE","Control plane could not accept the artifact upload.");
    }
    let payload:unknown;
    try{payload=await response.json();}catch{payload={};}
    if(!response.ok){
      const envelope=payload&&typeof payload==="object"?(payload as Record<string,unknown>)["error"]:undefined;
      const details=envelope&&typeof envelope==="object"?envelope as Record<string,unknown>:{};
      throw new WorkerAssignmentRequestError(
        response.status,
        typeof details["code"]==="string"?details["code"]:"ARTIFACT_UPLOAD_FAILED",
        typeof details["message"]==="string"?details["message"]:"Artifact upload was rejected.",
      );
    }
    return payload as Record<string,unknown>;
  }

  async downloadArtifact(artifactID:string,signal?:AbortSignal):Promise<{
    name:string;media_type:string;relative_path:string;version:number;checksum_sha256:string;content:Buffer;
  }> {
    const identity=await this.loadIdentity();
    let response:Response;
    try{
      response=await this.fetcher(new URL(`/v1/worker/artifacts/${encodeURIComponent(artifactID)}`,this.baseUrl),{
        method:"GET",
        headers:{accept:"application/octet-stream",authorization:"Bearer "+identity.credential},
        signal:signal?AbortSignal.any([signal,AbortSignal.timeout(60_000)]):AbortSignal.timeout(60_000),
        redirect:"error",
      });
    }catch{
      throw new WorkerAssignmentRequestError(0,"CONTROL_PLANE_UNREACHABLE","Control plane could not provide the artifact.");
    }
    if(!response.ok){
      let payload:unknown;
      try{payload=await response.json();}catch{payload={};}
      const envelope=payload&&typeof payload==="object"?(payload as Record<string,unknown>)["error"]:undefined;
      const details=envelope&&typeof envelope==="object"?envelope as Record<string,unknown>:{};
      throw new WorkerAssignmentRequestError(
        response.status,
        typeof details["code"]==="string"?details["code"]:"ARTIFACT_DOWNLOAD_FAILED",
        typeof details["message"]==="string"?details["message"]:"Artifact download was rejected.",
      );
    }
    const checksum=response.headers.get("x-harness-artifact-sha256")??"";
    const content=Buffer.from(await response.arrayBuffer());
    if(!/^[a-f0-9]{64}$/.test(checksum)||createHash("sha256").update(content).digest("hex")!==checksum){
      throw new WorkerAssignmentRequestError(502,"ARTIFACT_INTEGRITY_FAILED","Downloaded artifact failed SHA-256 verification.");
    }
    const version=Number(response.headers.get("x-harness-artifact-version")??"0");
    const name=response.headers.get("x-harness-artifact-name")??"artifact";
    const mediaType=response.headers.get("x-harness-artifact-media-type")??"application/octet-stream";
    const relativePath=response.headers.get("x-harness-artifact-path")??"";
    if(!Number.isSafeInteger(version)||version<1||!relativePath.startsWith("AI_out/")){
      throw new WorkerAssignmentRequestError(502,"ARTIFACT_METADATA_INVALID","Downloaded artifact metadata is invalid.");
    }
    return {name,media_type:mediaType,relative_path:relativePath,version,checksum_sha256:checksum,content};
  }

  async fail(assignmentID:string,leaseToken:string,code:string,message:string,retryable:boolean):Promise<void> {
    await this.request("POST",`/v1/worker/assignments/${encodeURIComponent(assignmentID)}/fail`,{
      lease_token:leaseToken,code,message:message.slice(0,1000),retryable,
    });
  }

  async listMessages():Promise<ServerAgentMessage[]> {
    const response=await this.request<{messages:ServerAgentMessage[]}>("GET","/v1/worker/messages");
    return response.messages??[];
  }

  async acknowledgeMessage(messageID:string,agentID:string):Promise<void> {
    await this.request("POST",`/v1/worker/messages/${encodeURIComponent(messageID)}/ack`,{agent_id:agentID});
  }

  async sendMessage(input:{
    from_agent_id:string;to_agent_id:string;kind:string;body:string;
    assignment_id?:string;run_id?:string;workspace_id?:string;
    artifact_ids?:string[];idempotency_key:string;
  }):Promise<{id:string}> {
    return this.request("POST","/v1/worker/messages",input);
  }

  async requestApproval(assignmentID:string,leaseToken:string,operation:string,details:Record<string,unknown>,riskReason:string):Promise<void> {
    await this.request("POST","/v1/worker/approvals",{
      assignment_id:assignmentID,lease_token:leaseToken,operation,details,risk_reason:riskReason,
    });
  }

  private async request<T=Record<string,unknown>>(method:"GET"|"POST",route:string,body?:unknown):Promise<T> {
    const identity=await this.loadIdentity();
    let response:Response;
    try {
      response=await this.fetcher(new URL(route.replace(/^\//,""),this.baseUrl),{
        method,
        headers:{
          accept:"application/json",
          authorization:"Bearer "+identity.credential,
          ...(body!==undefined?{"content-type":"application/json"}:{}),
        },
        ...(body!==undefined?{body:JSON.stringify(body)}:{}),
        signal:AbortSignal.timeout(15000),
        redirect:"error",
      });
    } catch {
      throw new WorkerAssignmentRequestError(0,"CONTROL_PLANE_UNREACHABLE","Control plane could not be reached.");
    }
    let payload:unknown;
    try{payload=await response.json();}catch{payload={};}
    if(!response.ok){
      const envelope=payload&&typeof payload==="object"?(payload as Record<string,unknown>)["error"]:undefined;
      const details=envelope&&typeof envelope==="object"?envelope as Record<string,unknown>:{};
      throw new WorkerAssignmentRequestError(
        response.status,
        typeof details["code"]==="string"?details["code"]:"CONTROL_PLANE_REQUEST_FAILED",
        typeof details["message"]==="string"?details["message"]:"Control plane rejected the request.",
      );
    }
    return payload as T;
  }
}
