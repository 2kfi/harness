import fs from "node:fs/promises";
import path from "node:path";
import type { HarnessConfig } from "../config.js";
import { VERSION } from "../version.js";
import { collectNodeTelemetry, collectStaticNodeInventory, type NodeInventory } from "./inventory.js";
import {
  WorkerControlPlaneSynchronizer,
  getWorkerControlPlaneIdentityPath,
  getWorkerModelAssignmentPath,
  type WorkerActualState,
  type WorkerDesiredState,
  type WorkerInventory,
} from "./control-plane.js";
import { HttpWorkerControlPlaneTransport } from "./control-plane-http.js";
import type { WorkerModelAssignment } from "../providers/types.js";

interface LocalSyncState {
  applied_revision: string | null;
  model_profile_id?: string | null;
  model_profile_revision?: string | null;
}

export interface WorkerControlPlaneAgent {
  close(): Promise<void>;
}

function validateModelAssignment(assignment:WorkerModelAssignment,workerId:string,secretResolverAvailable:boolean):{ok:true}|{ok:false;code:string;message:string} {
  if(assignment.worker_id!==workerId) return {ok:false,code:"MODEL_ASSIGNMENT_WORKER_MISMATCH",message:"Model assignment is addressed to a different Worker."};
  if(!["openai_chat_completions","openai_responses","anthropic_messages","openai_compatible"].includes(assignment.provider_dialect)) {
    return {ok:false,code:"UNSUPPORTED_PROVIDER_DIALECT",message:"The assigned provider dialect is not supported by this Worker."};
  }
  let url:URL;
  try { url=new URL(assignment.base_url); } catch {
    return {ok:false,code:"INVALID_PROVIDER_ENDPOINT",message:"The assigned provider endpoint is invalid."};
  }
  const local=url.hostname==="localhost" || url.hostname.endsWith(".localhost") ||
    url.hostname==="127.0.0.1" || url.hostname==="::1";
  if(url.protocol!=="https:" && !(url.protocol==="http:" && local)) {
    return {ok:false,code:"INSECURE_PROVIDER_ENDPOINT",message:"Remote provider endpoints must use HTTPS."};
  }
  if(assignment.secret_ref_id && !secretResolverAvailable) {
    return {ok:false,code:"SECRET_RESOLVER_UNAVAILABLE",message:"This Worker has no protected Secret Service resolver; the assigned model credential was not delivered."};
  }
  if(!assignment.profile_id || !assignment.profile_revision || !assignment.provider_model_id ||
     !Number.isFinite(assignment.context_window_tokens) || assignment.context_window_tokens<1 ||
     !Number.isFinite(assignment.output_limit_tokens) || assignment.output_limit_tokens<1 ||
     assignment.output_limit_tokens>assignment.context_window_tokens) {
    return {ok:false,code:"INVALID_MODEL_ASSIGNMENT",message:"The assigned model profile is incomplete or outside the supported limits."};
  }
  return {ok:true};
}

function supportsDesiredState(desired: WorkerDesiredState,workerId:string,secretResolverAvailable:boolean): {ok:true}|{ok:false;code:string;message:string} {
  if(desired.unchanged) return {ok:true};
  const hasResources=(desired.mcp_assignments?.length ?? 0)>0 ||
    (desired.skill_assignments?.length ?? 0)>0 ||
    (desired.shared_knowledge_assignments?.length ?? 0)>0;
  const hasConfiguration=Boolean(desired.configuration && Object.keys(desired.configuration).length);
  if(hasResources || hasConfiguration) {
    return {ok:false,code:"UNSUPPORTED_DESIRED_STATE",message:"This Worker build cannot safely apply the requested resource or configuration assignment."};
  }
  if(desired.model_assignment) return validateModelAssignment(desired.model_assignment,workerId,secretResolverAvailable);
  return {ok:true};
}

async function writeModelAssignment(file:string,assignment:WorkerModelAssignment):Promise<void> {
  const directory=path.dirname(file);
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const temporary=file+".tmp";
  await fs.writeFile(temporary,JSON.stringify(assignment,null,2)+"\n",{mode:0o600});
  try { await fs.chmod(temporary,0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
  await fs.rename(temporary,file);
  try { await fs.chmod(file,0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
}

async function readSyncState(file:string):Promise<LocalSyncState> {
  try {
    const parsed:unknown=JSON.parse(await fs.readFile(file,"utf8"));
    if(parsed && typeof parsed==="object" && typeof (parsed as Record<string,unknown>)["applied_revision"]==="string") {
      const record=parsed as Record<string,unknown>;
      return {
        applied_revision:record["applied_revision"] as string,
        ...(record["model_profile_id"]===null || typeof record["model_profile_id"]==="string" ? {model_profile_id:record["model_profile_id"] as string|null} : {}),
        ...(typeof record["model_profile_revision"]==="string" ? {model_profile_revision:record["model_profile_revision"]} : {}),
      };
    }
  } catch { /* First enrollment or a missing/corrupt state file starts unsynced. */ }
  return {applied_revision:null};
}

async function writeSyncState(file:string,state:LocalSyncState):Promise<void> {
  const directory=path.dirname(file);
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const temporary=file+".tmp";
  await fs.writeFile(temporary,JSON.stringify(state)+"\n",{mode:0o600});
  try { await fs.chmod(temporary,0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
  await fs.rename(temporary,file);
  try { await fs.chmod(file,0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
}

function createWorkerInventory(node?:NodeInventory):WorkerInventory {
  return {
    worker_version:VERSION,
    capabilities:["worker-api-v1","sessions","runs","node-inventory","node-telemetry"],
    mcp_servers:[],
    skills:[],
    ...(node ? {node} : {}),
  };
}

/**
 * Worker-initiated, best-effort fleet reporting. Network failure never stops
 * local Worker execution; the last locally persisted applied revision survives.
 */
export async function startWorkerControlPlaneAgent(
  config:HarnessConfig,
  getActiveRuns:()=>number,
  secretResolverAvailable=false,
  validateSecretAssignment?:(assignment:WorkerModelAssignment)=>Promise<void>,
):Promise<WorkerControlPlaneAgent> {
  const settings=config.controlPlane;
  // Never allow an enrollment token to survive into Worker child processes,
  // even when fleet reporting is disabled or the configured URL is invalid.
  let enrollmentToken=process.env["HARNESS_SERVER_ENROLLMENT_TOKEN"]?.trim() ?? "";
  delete process.env["HARNESS_SERVER_ENROLLMENT_TOKEN"];
  if(!settings?.enabled) return {close:async()=>undefined};
  const transport=new HttpWorkerControlPlaneTransport(settings.serverUrl);
  const identityPath=getWorkerControlPlaneIdentityPath();
  const statePath=identityPath+".state.json";
  const modelAssignmentPath=getWorkerModelAssignmentPath();
  const synchronizer=new WorkerControlPlaneSynchronizer(transport,config.paths.workspace,identityPath);
  let identity=synchronizer.loadIdentity();
  let state=await readSyncState(statePath);
  let inventory:NodeInventory|undefined;
  let lastInventoryRefresh=0;
  let closed=false;
  let running:Promise<void>|undefined;

  const syncOnce=async():Promise<void>=>{
    if(closed) return;
    if(!identity) {
      if(!enrollmentToken || !settings.displayName.trim()) return;
      inventory=await collectStaticNodeInventory(config.paths.workspace);
      identity=await synchronizer.enroll(enrollmentToken,settings.displayName,createWorkerInventory(inventory));
      enrollmentToken="";
    }
    const now=Date.now();
    if(!inventory || now-lastInventoryRefresh>60*60*1000) {
      inventory=await collectStaticNodeInventory(config.paths.workspace);
      lastInventoryRefresh=now;
    }
    const telemetry=await collectNodeTelemetry(config.paths.workspace,{sampleIntervalMs:settings.syncIntervalMs,activeRuns:getActiveRuns()});
    const actual:WorkerActualState={
      observed_at:new Date().toISOString(),
      applied_revision:state.applied_revision,
      inventory:createWorkerInventory(inventory),
      telemetry,
    };
    await transport.heartbeat(identity,actual);
    let currentRevision=state.applied_revision;
    try {
      const raw=JSON.parse(await fs.readFile(modelAssignmentPath,"utf8")) as Record<string,unknown>;
      if(!state.model_profile_id ||
         raw["profile_id"]!==state.model_profile_id ||
         raw["profile_revision"]!==state.model_profile_revision) currentRevision=null;
    } catch(error) {
      const code=(error as NodeJS.ErrnoException).code;
      if(code==="ENOENT") {
        if(state.model_profile_id) currentRevision=null;
      } else {
        throw new Error("Stored model assignment could not be verified; refusing to claim the desired revision is applied.");
      }
    }
    const desired=await transport.getDesiredState(identity,currentRevision);
    let validation=supportsDesiredState(desired,identity.worker_id,secretResolverAvailable);
    if(validation.ok && desired.model_assignment?.secret_ref_id) {
      try {
        if(!validateSecretAssignment) throw new Error("Secret grant validation is unavailable.");
        await validateSecretAssignment(desired.model_assignment);
      } catch {
        validation={ok:false,code:"SECRET_GRANT_NOT_AUTHORIZED",message:"This Worker is not currently authorized to resolve the assigned provider credential."};
      }
    }
    // Telemetry was already persisted with the heartbeat; do not write the same
    // sample a second time when reporting the applied revision.
    const report:WorkerActualState={
      observed_at:actual.observed_at,
      applied_revision:actual.applied_revision,
      inventory:createWorkerInventory(),
    };
    if(validation.ok) {
      if(!desired.unchanged) {
        if(desired.model_assignment) {
          await writeModelAssignment(modelAssignmentPath,desired.model_assignment);
          report.model_assignment_applied={
            profile_id:desired.model_assignment.profile_id,
            profile_revision:desired.model_assignment.profile_revision,
            provider_dialect:desired.model_assignment.provider_dialect,
            provider_model_id:desired.model_assignment.provider_model_id,
          };
          state={
            applied_revision:desired.revision,
            model_profile_id:desired.model_assignment.profile_id,
            model_profile_revision:desired.model_assignment.profile_revision,
          };
        } else {
          await fs.rm(modelAssignmentPath,{force:true});
          report.model_assignment_applied={cleared:true};
          state={applied_revision:desired.revision,model_profile_id:null,model_profile_revision:null};
        }
        await writeSyncState(statePath,state);
      }
      report.applied_revision=state.applied_revision;
    } else {
      report.sync_error={code:validation.code,message:validation.message};
    }
    await transport.reportActualState(identity,report);
  };

  const run=async()=>{
    if(running) return running;
    running=syncOnce().catch(()=>{
      // Never print server response bodies, authorization data, or environment values.
      if(!closed) console.warn("[harness-worker] Control-plane sync failed; keeping the last valid local state and retrying.");
    }).finally(()=>{running=undefined;});
    return running;
  };
  void run();
  const interval=setInterval(()=>{void run();},Math.max(5000,settings.syncIntervalMs));
  interval.unref?.();

  return {
    async close() {
      if(closed) return;
      closed=true;
      clearInterval(interval);
      if(running) await running;
    },
  };
}
