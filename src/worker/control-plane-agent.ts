import fs from "node:fs/promises";
import path from "node:path";
import type { HarnessConfig } from "../config.js";
import { VERSION } from "../version.js";
import { collectNodeTelemetry, collectStaticNodeInventory, type NodeInventory } from "./inventory.js";
import {
  WorkerControlPlaneSynchronizer,
  getWorkerControlPlaneIdentityPath,
  type WorkerActualState,
  type WorkerDesiredState,
  type WorkerInventory,
} from "./control-plane.js";
import { HttpWorkerControlPlaneTransport } from "./control-plane-http.js";

interface LocalSyncState { applied_revision: string | null }

export interface WorkerControlPlaneAgent {
  close(): Promise<void>;
}

function supportsDesiredState(desired: WorkerDesiredState): { ok: true } | { ok: false; code: string; message: string } {
  if (desired.unchanged) return {ok:true};
  const hasResources=(desired.mcp_assignments?.length ?? 0)>0 ||
    (desired.skill_assignments?.length ?? 0)>0 ||
    (desired.shared_knowledge_assignments?.length ?? 0)>0;
  const hasConfiguration=Boolean(desired.configuration && Object.keys(desired.configuration).length);
  if (hasResources || hasConfiguration) {
    return {
      ok:false,
      code:"UNSUPPORTED_DESIRED_STATE",
      message:"This Worker build can report fleet state but cannot yet apply the requested resource or configuration assignment.",
    };
  }
  return {ok:true};
}

async function readSyncState(file:string):Promise<LocalSyncState> {
  try {
    const parsed:unknown=JSON.parse(await fs.readFile(file,"utf8"));
    if(parsed && typeof parsed==="object" && typeof (parsed as Record<string,unknown>)["applied_revision"]==="string") {
      return {applied_revision:(parsed as Record<string,string>)["applied_revision"]!};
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
    const desired=await transport.getDesiredState(identity,state.applied_revision);
    const validation=supportsDesiredState(desired);
    // Telemetry was already persisted with the heartbeat; do not write the same
    // sample a second time when reporting the applied revision.
    const report:WorkerActualState={
      observed_at:actual.observed_at,
      applied_revision:actual.applied_revision,
      inventory:createWorkerInventory(),
    };
    if(validation.ok) {
      if(!desired.unchanged) {
        state={applied_revision:desired.revision};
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
