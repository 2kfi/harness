import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import type {
  ComputerCommand,ComputerCommandExecutor,ComputerManager,ComputerManagerOptions,
  ComputerRecord,ContainerRuntime,ContainerRuntimeInfo,CreateComputerInput,ComputerCommandResult,
  ComputerWorkloadExecutor,ComputerWorkloadOperationInput,ComputerWorkloadOperationResult,
} from "./types.js";
import { ComputerRuntimeError } from "./types.js";

const execFileAsync=promisify(execFile);
const MiB=1024*1024;
const GiB=1024*MiB;

export class DockerCLIRuntime implements ContainerRuntime {
  constructor(private readonly dockerPath="docker") {}

  private async run(args:string[],options:{timeoutMs?:number;maxBuffer?:number;input?:string;signal?:AbortSignal}={}):Promise<string> {
    try {
      const result=await execFileAsync(this.dockerPath,args,{
        timeout:options.timeoutMs ?? 15000,
        maxBuffer:options.maxBuffer ?? 1024*1024,
        windowsHide:true,
        ...(options.signal?{signal:options.signal}:{}),
        ...(options.input!==undefined?{input:options.input}:{}),
      });
      return String(result.stdout ?? "").trim();
    } catch(error) {
      const candidate=error as NodeJS.ErrnoException & {stderr?:string;code?:string|number};
      if(candidate.code==="ENOENT") throw new ComputerRuntimeError("CONTAINER_RUNTIME_UNAVAILABLE","Docker CLI is not installed or is not on PATH.");
      if(candidate.code==="ETIMEDOUT") throw new ComputerRuntimeError("CONTAINER_RUNTIME_TIMEOUT","Container runtime operation timed out.");
      const rawStderr=String(candidate.stderr ?? "");
      if(/no such (container|object)|container .* not found/i.test(rawStderr)) {
        throw new ComputerRuntimeError("COMPUTER_CONTAINER_NOT_FOUND","Managed Computer container does not exist.");
      }
      const stderr=rawStderr.slice(0,600);
      throw new ComputerRuntimeError("CONTAINER_RUNTIME_FAILED",stderr || "Container runtime operation failed.");
    }
  }

  async info():Promise<ContainerRuntimeInfo> {
    let version="";
    let security="";
    try {
      [version,security]=await Promise.all([
        this.run(["version","--format","{{.Server.Version}}"],{timeoutMs:4000}),
        this.run(["info","--format","{{json .SecurityOptions}}"],{timeoutMs:4000}),
      ]);
    } catch(error) {
      if(error instanceof ComputerRuntimeError && error.code==="CONTAINER_RUNTIME_UNAVAILABLE") return {available:false,rootless:false};
      throw error;
    }
    let rootless=false;
    try {
      const options=JSON.parse(security) as unknown;
      rootless=Array.isArray(options) && options.some(value=>String(value).toLowerCase().includes("rootless"));
    } catch { /* Never treat unparseable runtime security options as rootless. */ }
    return {available:Boolean(version),rootless,...(version?{version}:{})};
  }

  async create(args:string[]):Promise<string> {
    return this.run(["create",...args],{timeoutMs:60000});
  }
  async start(containerId:string):Promise<void> { await this.run(["start",containerId],{timeoutMs:30000}); }
  async listManaged():Promise<string[]> {
    const raw=await this.run(["ps","--all","--filter","label=com.2kfi.harness.managed=true","--format","{{.Names}}"],{timeoutMs:15000});
    return raw.split("\n").map(value=>value.trim()).filter(Boolean);
  }
  async stop(containerId:string,timeoutSeconds:number):Promise<void> {
    await this.run(["stop","--time",String(timeoutSeconds),containerId],{timeoutMs:(timeoutSeconds+10)*1000});
  }
  async remove(containerId:string,force=false):Promise<void> {
    await this.run(["rm",...(force?["--force"]:[]),containerId],{timeoutMs:30000});
  }
  async inspect(containerId:string):Promise<{id:string;running:boolean;image:string}> {
    const raw=await this.run(["inspect","--format","{{json .State}}|{{.Config.Image}}|{{.Id}}",containerId],{timeoutMs:10000});
    const [stateRaw,image,id]=raw.split("|");
    let running=false;
    try { running=(JSON.parse(stateRaw ?? "{}") as Record<string,unknown>)["Running"]===true; } catch {}
    return {id:id || containerId,running,image:image ?? ""};
  }
  async exec(containerId:string,args:string[],options:{cwd:string;timeoutMs:number;signal?:AbortSignal}):Promise<ComputerCommandResult> {
    try {
      const result=await execFileAsync(this.dockerPath,[
        "exec","--user","0:0","--workdir",options.cwd,containerId,...args,
      ],{
        timeout:options.timeoutMs,
        maxBuffer:1024*1024,
        windowsHide:true,
        ...(options.signal?{signal:options.signal}:{}),
      });
      return {stdout:String(result.stdout ?? "").slice(0,256*1024),stderr:String(result.stderr ?? "").slice(0,64*1024),exitCode:0,truncated:false};
    } catch(error) {
      const candidate=error as NodeJS.ErrnoException & {stdout?:string;stderr?:string;code?:string|number};
      const stdout=String(candidate.stdout ?? "");
      const stderr=String(candidate.stderr ?? "");
      const numericCode=typeof candidate.code==="number"?candidate.code:1;
      if(candidate.code==="ETIMEDOUT") throw new ComputerRuntimeError("COMPUTER_COMMAND_TIMEOUT","Computer command exceeded its time limit.");
      if(candidate.code==="ABORT_ERR") throw new ComputerRuntimeError("COMPUTER_COMMAND_CANCELLED","Computer command was cancelled.");
      return {stdout:stdout.slice(0,256*1024),stderr:stderr.slice(0,64*1024),exitCode:numericCode,truncated:stdout.length>256*1024||stderr.length>64*1024};
    }
  }
}

function isMissingContainer(error:unknown):boolean {
  return error instanceof ComputerRuntimeError && error.code==="COMPUTER_CONTAINER_NOT_FOUND";
}

function validateResourceLimits(input:Partial<ComputerRecord["resources"]>|undefined,options:ComputerManagerOptions):ComputerRecord["resources"] {
  const result={
    cpuCores:input?.cpuCores ?? 1,
    memoryBytes:input?.memoryBytes ?? 1024*MiB,
    pidsLimit:input?.pidsLimit ?? 128,
    timeoutMs:input?.timeoutMs ?? 60*60*1000,
  };
  const maxCPU=options.maxCpuCores ?? 4;
  const maxMemory=options.maxMemoryBytes ?? 8*GiB;
  const maxPids=options.maxPids ?? 256;
  if(!Number.isFinite(result.cpuCores)||result.cpuCores<0.1||result.cpuCores>maxCPU||
    !Number.isSafeInteger(result.memoryBytes)||result.memoryBytes<128*MiB||result.memoryBytes>maxMemory||
    !Number.isInteger(result.pidsLimit)||result.pidsLimit<16||result.pidsLimit>maxPids||
    !Number.isInteger(result.timeoutMs)||result.timeoutMs<1000||result.timeoutMs>24*60*60*1000) {
    throw new ComputerRuntimeError("COMPUTER_LIMIT_INVALID","Computer resource limits exceed configured bounds.");
  }
  return result;
}

const BLOCKED_SECRET_ENVIRONMENT_KEYS = new Set([
  "PATH","HOME","PWD","IFS","SHELL","LD_PRELOAD","LD_LIBRARY_PATH","NODE_OPTIONS",
  "PYTHONPATH","PYTHONHOME","BASH_ENV","ENV","DOCKER_HOST","HARNESS_HOME",
  "HARNESS_SERVER_ENROLLMENT_TOKEN","HARNESS_CONTROL_PLANE_TOKEN",
]);

function validateSecretEnvironment(secrets:Record<string,string>|undefined,kind:ComputerRecord["kind"]):Record<string,string> {
  const values=secrets ?? {};
  const entries=Object.entries(values);
  if(entries.length && kind!=="ephemeral_task") {
    throw new ComputerRuntimeError("COMPUTER_SECRET_SCOPE_INVALID","Workload secrets may only be injected into disposable task Computers.");
  }
  let totalBytes=0;
  for(const [key,value] of entries) {
    if(!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || BLOCKED_SECRET_ENVIRONMENT_KEYS.has(key) ||
      typeof value!=="string" || !value || /[\r\n\0]/.test(value) || Buffer.byteLength(value,"utf8")>64*1024) {
      throw new ComputerRuntimeError("COMPUTER_SECRET_ENV_INVALID","A workload secret has an invalid environment name or value.");
    }
    totalBytes+=Buffer.byteLength(key,"utf8")+Buffer.byteLength(value,"utf8")+2;
  }
  if(totalBytes>256*1024) throw new ComputerRuntimeError("COMPUTER_SECRET_ENV_TOO_LARGE","Workload secret environment exceeds the configured limit.");
  return Object.fromEntries(entries);
}

function redactComputerOutput(result:ComputerCommandResult,secrets:string[]):ComputerCommandResult {
  const redact=(input:string)=>secrets.reduce((value,secret)=>secret?value.split(secret).join("[REDACTED]"):value,input);
  return {...result,stdout:redact(result.stdout),stderr:redact(result.stderr)};
}

function safeName(name:string):string {
  const value=name.trim().toLowerCase().replace(/[^a-z0-9-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,48);
  return value || "computer";
}

export class ManagedComputerManager implements ComputerManager,ComputerCommandExecutor,ComputerWorkloadExecutor {
  private readonly metadataDirectory:string;
  private readonly homesDirectory:string;
  private readonly cacheDirectory:string;
  private readonly allowedImages:Set<string>;
  private readonly activeSecretValues=new Map<string,string[]>();

  constructor(
    private readonly runtime:ContainerRuntime,
    private readonly options:ComputerManagerOptions,
  ) {
    this.metadataDirectory=path.join(options.rootDirectory,"metadata");
    this.homesDirectory=path.join(options.rootDirectory,"homes");
    this.cacheDirectory=path.join(options.rootDirectory,"cache");
    this.allowedImages=new Set(options.allowedImages ?? [
      "python:3.12-slim","node:22-bookworm-slim","golang:1.24-bookworm",
    ]);
  }

  async initialize():Promise<void> {
    await fs.mkdir(this.metadataDirectory,{recursive:true,mode:0o700});
    await fs.mkdir(this.homesDirectory,{recursive:true,mode:0o700});
    await fs.mkdir(this.cacheDirectory,{recursive:true,mode:0o700});
    const info=await this.runtime.info();
    if(!info.available) throw new ComputerRuntimeError("CONTAINER_RUNTIME_UNAVAILABLE","No usable container runtime is available.");
    if((this.options.requireRootless ?? true) && !info.rootless) {
      throw new ComputerRuntimeError("ROOTLESS_RUNTIME_REQUIRED","Managed computers require a rootless Docker daemon; no workload container will be started on a rootful daemon.");
    }

    // A Worker process may have died while a task Computer still held workload
    // credentials. Never resume an old task container after a process restart:
    // tear it down and delete its task workspace before accepting new work.
    // Persistent Agent Computers are identity storage and are reconciled, not purged.
    const knownPersistentContainers=new Set<string>();
    const files=await fs.readdir(this.metadataDirectory);
    for(const file of files){
      if(!file.endsWith(".json"))continue;
      const id=file.slice(0,-5);
      const record=await this.readRecord(id);
      const containerName="harness-"+record.id;
      if(record.kind==="persistent_agent")knownPersistentContainers.add(containerName);
      if(record.kind==="ephemeral_task"){
        try{await this.runtime.stop(containerName,5);}
        catch(error){if(!isMissingContainer(error))throw new ComputerRuntimeError("COMPUTER_ORPHAN_CLEANUP_FAILED","Could not stop an orphaned disposable Computer; Worker startup is blocked.");}
        try{await this.runtime.remove(containerName,true);}
        catch(error){if(!isMissingContainer(error))throw new ComputerRuntimeError("COMPUTER_ORPHAN_CLEANUP_FAILED","Could not remove an orphaned disposable Computer; Worker startup is blocked.");}
        this.activeSecretValues.delete(record.id);
        try{
          await fs.rm(this.metadataPath(record.id),{force:true});
          await fs.rm(record.workspacePath,{recursive:true,force:true});
        }catch{
          throw new ComputerRuntimeError("COMPUTER_ORPHAN_CLEANUP_FAILED","Could not remove orphaned task metadata or workspace; Worker startup is blocked.");
        }
        continue;
      }

      try{
        const runtimeState=await this.runtime.inspect(containerName);
        record.state=runtimeState.running?"running":"stopped";
      }catch(error){
        if(!isMissingContainer(error))throw new ComputerRuntimeError("COMPUTER_RECONCILIATION_FAILED","Could not reconcile a persistent Agent Computer; Worker startup is blocked.");
        record.state="stopped";
      }
      record.updatedAt=new Date().toISOString();
      await this.writeRecord(record);
    }

    // Also remove labeled containers whose metadata record was never committed
    // (for example, a process crash between docker create and writing metadata).
    // Such containers cannot represent a durable Agent Computer and must not be
    // left running outside the verified Computer registry.
    if(this.runtime.listManaged){
      let managedNames:string[];
      try{managedNames=await this.runtime.listManaged();}
      catch{throw new ComputerRuntimeError("COMPUTER_RECONCILIATION_FAILED","Could not inventory managed containers; Worker startup is blocked.");}
      for(const name of managedNames){
        if(!/^harness-cmp_[a-f0-9-]{16,40}$/.test(name)||knownPersistentContainers.has(name))continue;
        try{await this.runtime.stop(name,5);}catch(error){if(!isMissingContainer(error))throw new ComputerRuntimeError("COMPUTER_ORPHAN_CLEANUP_FAILED","Could not stop an unregistered managed container; Worker startup is blocked.");}
        try{await this.runtime.remove(name,true);}catch(error){if(!isMissingContainer(error))throw new ComputerRuntimeError("COMPUTER_ORPHAN_CLEANUP_FAILED","Could not remove an unregistered managed container; Worker startup is blocked.");}
      }
    }
  }

  private metadataPath(id:string):string {
    if(!/^cmp_[a-f0-9-]{16,40}$/.test(id)) throw new ComputerRuntimeError("COMPUTER_ID_INVALID","Computer ID is invalid.");
    return path.join(this.metadataDirectory,id+".json");
  }

  private homePath(id:string):string { return path.join(this.homesDirectory,id); }
  private cachePath(name:string):string { return path.join(this.cacheDirectory,name); }

  private async readRecord(id:string):Promise<ComputerRecord> {
    try {
      const parsed=JSON.parse(await fs.readFile(this.metadataPath(id),"utf8")) as ComputerRecord;
      if(parsed.id!==id || parsed.workspacePath!==this.homePath(id)) throw new Error("metadata identity mismatch");
      return parsed;
    } catch(error) {
      if((error as NodeJS.ErrnoException).code==="ENOENT") throw new ComputerRuntimeError("COMPUTER_NOT_FOUND","Managed Computer was not found.");
      throw new ComputerRuntimeError("COMPUTER_METADATA_INVALID","Computer metadata is invalid; refusing to use an unverified path.");
    }
  }

  private async writeRecord(record:ComputerRecord):Promise<void> {
    const destination=this.metadataPath(record.id);
    const temporary=destination+".tmp";
    await fs.writeFile(temporary,JSON.stringify(record,null,2)+"\n",{mode:0o600});
    try { await fs.chmod(temporary,0o600); } catch {}
    await fs.rename(temporary,destination);
  }

  private async createContainer(record:ComputerRecord,secrets:Record<string,string>={}):Promise<string> {
    const info=await this.runtime.info();
    if(!info.available || (this.options.requireRootless ?? true)&&!info.rootless) {
      throw new ComputerRuntimeError("ROOTLESS_RUNTIME_REQUIRED","A rootless Docker runtime is required for managed computers.");
    }
    let envFile:string|undefined;
    // Assignment policy and Computer metadata use the stable KAGGLE_TOKEN
    // grant name. The official Kaggle CLI reads KAGGLE_API_TOKEN, so provide
    // that compatibility alias only inside the protected env-file boundary.
    const kaggleToken=secrets["KAGGLE_TOKEN"];
    const runtimeSecrets=kaggleToken
      ?{...secrets,KAGGLE_API_TOKEN:kaggleToken}
      :secrets;
    const secretEntries=Object.entries(runtimeSecrets).sort(([a],[b])=>a.localeCompare(b));
    if(secretEntries.length) {
      envFile=path.join(this.metadataDirectory,record.id+"-"+randomUUID()+".env");
      const contents=secretEntries.map(([key,value])=>key+"="+value).join("\n")+"\n";
      try {
        await fs.writeFile(envFile,contents,{mode:0o600,flag:"wx"});
        try { await fs.chmod(envFile,0o600); } catch { /* Directory ACLs supersede POSIX mode bits. */ }
      } catch(error) {
        throw new ComputerRuntimeError("COMPUTER_SECRET_FILE_FAILED","Could not prepare protected workload environment.");
      }
    }
    const args=[
      "--name","harness-"+record.id,
      "--label","com.2kfi.harness.managed=true",
      "--label","com.2kfi.harness.computer-id="+record.id,
      // UID 0 is mapped to the unprivileged Worker account by the required rootless daemon.
      // The container has no capabilities, cannot gain privileges, and has no host-root namespace.
      "--user","0:0",
      "--network","none",
      "--read-only",
      "--cap-drop","ALL",
      "--security-opt","no-new-privileges",
      "--pids-limit",String(record.resources.pidsLimit),
      "--memory",String(record.resources.memoryBytes),
      "--cpus",String(record.resources.cpuCores),
      "--tmpfs","/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
      "--mount","type=bind,src="+record.workspacePath+",dst=/workspace",
      ...(record.agentHomeComputerID?[await this.persistentHomeMount(record.agentHomeComputerID)]:[]),
      "--mount","type=bind,src="+this.cachePath("pip")+",dst=/cache/pip",
      "--mount","type=bind,src="+this.cachePath("npm")+",dst=/cache/npm",
      "--mount","type=bind,src="+this.cachePath("go")+",dst=/cache/go",
      ...(envFile?["--env-file",envFile]:[]),
      "--workdir","/workspace",
      record.image,
      "sleep","infinity",
    ];
    try {
      return await this.runtime.create(args);
    } finally {
      if(envFile) await fs.rm(envFile,{force:true}).catch(()=>undefined);
    }
  }

  private async persistentHomeMount(id:string):Promise<string> {
    const home=await this.readRecord(id);
    if(home.kind!=="persistent_agent"||home.state==="removed"||home.workspacePath!==this.homePath(id)) {
      throw new ComputerRuntimeError("AGENT_HOME_INVALID","Task Computer persistent home must reference an existing persistent Agent Computer.");
    }
    return "type=bind,src="+home.workspacePath+",dst=/agent-home";
  }

  async create(input:CreateComputerInput):Promise<ComputerRecord> {
    if(input.agentHomeComputerID && input.kind!=="ephemeral_task") throw new ComputerRuntimeError("AGENT_HOME_SCOPE_INVALID","Only disposable task Computers may mount a persistent Agent home.");
    if(input.agentHomeComputerID) await this.persistentHomeMount(input.agentHomeComputerID);
    if(!this.allowedImages.has(input.image)) throw new ComputerRuntimeError("COMPUTER_IMAGE_DENIED","Computer image is not in the operator-configured allowlist.");
    const info=await this.runtime.info();
    if(!info.available || (this.options.requireRootless ?? true)&&!info.rootless) throw new ComputerRuntimeError("ROOTLESS_RUNTIME_REQUIRED","A rootless Docker runtime is required for managed computers.");
    const id="cmp_"+randomUUID();
    const workspacePath=this.homePath(id);
    const secrets=validateSecretEnvironment(input.secrets,input.kind);
    const resources=validateResourceLimits(input.resources,this.options);
    await fs.mkdir(workspacePath,{recursive:false,mode:0o700});
    for(const name of ["pip","npm","go"]) await fs.mkdir(this.cachePath(name),{recursive:true,mode:0o700});
    const now=new Date().toISOString();
    const record:ComputerRecord={
      id,name:safeName(input.name),kind:input.kind,state:"created",image:input.image,
      createdAt:now,updatedAt:now,workspacePath,resources,networkPolicy:"none",rootless:true,
      ...(Object.keys(secrets).length?{requiredSecretEnvironmentKeys:Object.keys(secrets).sort()}:{}),
      ...(input.agentHomeComputerID?{agentHomeComputerID:input.agentHomeComputerID}:{})
    };
    // Persist identity and the canonical home path before creating the runtime
    // object. A process crash between container creation and startup completion
    // can then reconcile the same persistent Agent identity on next launch.
    await this.writeRecord(record);
    try {
      const containerId=await this.createContainer(record,secrets);
      await this.runtime.start(containerId);
      record.state="running";
      record.updatedAt=new Date().toISOString();
      await this.writeRecord(record);
      this.activeSecretValues.set(id,Object.values(secrets));
      return record;
    } catch(error) {
      this.activeSecretValues.delete(id);
      let cleanupFailed=false;
      try{await this.runtime.stop("harness-"+id,5);}catch(cleanupError){if(!isMissingContainer(cleanupError))cleanupFailed=true;}
      try{await this.runtime.remove("harness-"+id,true);}catch(cleanupError){if(!isMissingContainer(cleanupError))cleanupFailed=true;}
      if(input.kind==="persistent_agent"||cleanupFailed){
        record.state="failed";
        record.updatedAt=new Date().toISOString();
        await this.writeRecord(record).catch(()=>undefined);
      }else{
        await fs.rm(this.metadataPath(id),{force:true});
        await fs.rm(workspacePath,{recursive:true,force:true});
      }
      throw error;
    }
  }

  async inspect(id:string):Promise<ComputerRecord> {
    const record=await this.readRecord(id);
    if(record.state==="removed") return record;
    const runtime=await this.runtime.inspect("harness-"+id);
    record.state=runtime.running?"running":"stopped";
    record.updatedAt=new Date().toISOString();
    await this.writeRecord(record);
    return record;
  }

  async start(id:string,secrets:Record<string,string>={}):Promise<ComputerRecord> {
    const record=await this.readRecord(id);
    const resolved=validateSecretEnvironment(secrets,record.kind);
    const required=record.requiredSecretEnvironmentKeys ?? [];
    const suppliedNames=Object.keys(resolved).sort();
    if(required.length && (required.some(key=>!(key in resolved))||
      suppliedNames.length!==required.length||suppliedNames.some((key,index)=>key!==[...required].sort()[index]))) {
      throw new ComputerRuntimeError("COMPUTER_SECRET_REFRESH_REQUIRED","This Computer requires its exact scoped workload secrets to be re-resolved before it can start.");
    }
    if(!required.length&&suppliedNames.length) {
      throw new ComputerRuntimeError("COMPUTER_SECRET_SCOPE_INVALID","A Computer without an established Secret grant cannot receive credentials during start.");
    }
    if(required.length) {
      // Recreate secret-bearing task containers so rotated/revoked credentials
      // are never silently reused from an earlier container configuration.
      try { await this.runtime.stop("harness-"+id,5); } catch(error) { if(!isMissingContainer(error)) throw error; }
      try { await this.runtime.remove("harness-"+id,true); } catch(error) { if(!isMissingContainer(error)) throw error; }
      const replacement=await this.createContainer(record,resolved);
      await this.runtime.start(replacement);
      this.activeSecretValues.set(id,Object.values(resolved));
    } else {
      let runtimeState:{id:string;running:boolean;image:string}|undefined;
      try{runtimeState=await this.runtime.inspect("harness-"+id);}
      catch(error){if(!isMissingContainer(error))throw error;}
      if(!runtimeState?.running){
        if(runtimeState){
          await this.runtime.start("harness-"+id);
        }else{
          const replacement=await this.createContainer(record);
          await this.runtime.start(replacement);
        }
      }
      this.activeSecretValues.delete(id);
    }
    record.state="running";record.updatedAt=new Date().toISOString();
    await this.writeRecord(record);
    return record;
  }

  async stop(id:string):Promise<ComputerRecord> {
    const record=await this.readRecord(id);
    try { await this.runtime.stop("harness-"+id,10); } catch {}
    record.state="stopped";record.updatedAt=new Date().toISOString();
    await this.writeRecord(record);
    return record;
  }

  async reset(id:string,secrets:Record<string,string>={}):Promise<ComputerRecord> { return this.rebuild(id,secrets); }

  async rebuild(id:string,secrets:Record<string,string>={}):Promise<ComputerRecord> {
    const record=await this.readRecord(id);
    const resolved=validateSecretEnvironment(secrets,record.kind);
    const required=record.requiredSecretEnvironmentKeys ?? [];
    if(required.length && required.some(key=>!(key in resolved))) {
      throw new ComputerRuntimeError("COMPUTER_SECRET_REFRESH_REQUIRED","This Computer requires its scoped workload secrets to be re-resolved before it can be rebuilt.");
    }
    try { await this.runtime.stop("harness-"+id,5); } catch(error) {
      if(!isMissingContainer(error)) { /* force removal below remains authoritative */ }
    }
    try { await this.runtime.remove("harness-"+id,true); }
    catch(error) { if(!isMissingContainer(error)) throw error; }
    record.requiredSecretEnvironmentKeys=Object.keys(resolved).sort();
    const newID=await this.createContainer(record,resolved);
    await this.runtime.start(newID);
    this.activeSecretValues.set(id,Object.values(resolved));
    record.state="running";record.updatedAt=new Date().toISOString();
    await this.writeRecord(record);
    return record;
  }

  async remove(id:string,options:{purgePersistentState?:boolean}={}):Promise<void> {
    const record=await this.readRecord(id);
    try { await this.runtime.stop("harness-"+id,5); } catch(error) {
      if(!isMissingContainer(error)) {
        // Force-remove below may still succeed after a stopped/failed container.
      }
    }
    try { await this.runtime.remove("harness-"+id,true); }
    catch(error) { if(!isMissingContainer(error)) throw error; }
    this.activeSecretValues.delete(id);
    if(record.kind==="persistent_agent" && options.purgePersistentState!==true) {
      // Keep the identity/home record recoverable. A later start/rebuild recreates
      // only the container while preserving the separately managed home.
      record.state="removed";
      record.updatedAt=new Date().toISOString();
      await this.writeRecord(record);
      return;
    }
    await fs.rm(this.metadataPath(id),{force:true});
    await fs.rm(record.workspacePath,{recursive:true,force:true});
  }

  async list():Promise<ComputerRecord[]> {
    const files=await fs.readdir(this.metadataDirectory);
    const records:ComputerRecord[]=[];
    for(const file of files) {
      if(!file.endsWith(".json")) continue;
      try { records.push(await this.readRecord(file.slice(0,-5))); } catch {}
    }
    return records.sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  }

  async runCommand(input:ComputerCommand):Promise<ComputerCommandResult> {
    const records=(await this.list()).filter(record=>record.state==="running");
    if(records.length!==1) throw new ComputerRuntimeError("COMPUTER_SELECTION_REQUIRED","A run must be bound to exactly one managed Computer before command execution.");
    return this.runCommandIn(records[0]!.id,input);
  }


  async runWorkloadOperationIn(id:string,input:ComputerWorkloadOperationInput):Promise<ComputerWorkloadOperationResult> {
    const record=await this.readRecord(id);
    if(record.state!=="running") throw new ComputerRuntimeError("COMPUTER_NOT_RUNNING","Managed Computer is not running.");
    const required=record.requiredSecretEnvironmentKeys ?? [];
    if(!required.includes("KAGGLE_TOKEN") || required.some(key=>key!=="KAGGLE_TOKEN") || !this.activeSecretValues.has(id)) {
      throw new ComputerRuntimeError("COMPUTER_WORKLOAD_SECRET_UNAVAILABLE","This Computer is not an active Kaggle workload with an authorized token.");
    }
    if(input.operation!=="kaggle_dataset_download" && input.operation!=="kaggle_competition_download") {
      throw new ComputerRuntimeError("COMPUTER_WORKLOAD_OPERATION_DENIED","The requested non-shell workload operation is not supported.");
    }
    const validID=input.operation==="kaggle_dataset_download"
      ? /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(input.resourceId)
      : /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(input.resourceId);
    if(!validID) throw new ComputerRuntimeError("COMPUTER_WORKLOAD_ARGUMENT_INVALID","The Kaggle resource identifier is invalid.");
    const destination=input.destination ?? "/workspace/datasets/"+input.resourceId.split("/").pop();
    const normalized=path.posix.normalize(destination);
    if(!destination.startsWith("/workspace/") || normalized!==destination || destination.includes("\0") ||
      destination.split("/").some(part=>part==="." || part==="..")) {
      throw new ComputerRuntimeError("COMPUTER_PATH_DENIED","Workload destination must remain inside /workspace.");
    }
    const relative=path.relative("/workspace",destination);
    const hostDestination=path.resolve(record.workspacePath,relative);
    if(hostDestination!==record.workspacePath && !hostDestination.startsWith(record.workspacePath+path.sep)) {
      throw new ComputerRuntimeError("COMPUTER_PATH_DENIED","Workload destination escaped the assigned workspace.");
    }
    const args=input.operation==="kaggle_dataset_download"
      ? ["/workspace/.venv/bin/kaggle","datasets","download","-d",input.resourceId,"-p",destination,"--force"]
      : ["/workspace/.venv/bin/kaggle","competitions","download","-c",input.resourceId,"-p",destination,"--force"];
    const result=await this.runtime.exec("harness-"+record.id,args,{
      cwd:"/workspace",timeoutMs:Math.min(record.resources.timeoutMs,60*60*1000),
    });
    // Never forward workload stdout/stderr: a credential-bearing CLI must not
    // be able to echo its environment, headers, or request diagnostics to the model.
    return {
      operation:input.operation,
      destination,
      exitCode:result.exitCode,
      status:result.exitCode===0?"completed":"failed",
    };
  }

  async runCommandIn(id:string,input:ComputerCommand):Promise<ComputerCommandResult> {
    const record=await this.readRecord(id);
    if(record.state!=="running") throw new ComputerRuntimeError("COMPUTER_NOT_RUNNING","Managed Computer is not running.");
    const cwd=input.cwd ?? "/workspace";
    const normalized=path.posix.normalize(cwd);
    if((normalized!=="/workspace" && !normalized.startsWith("/workspace/")) ||
      normalized!==cwd || cwd.includes("\0")) {
      throw new ComputerRuntimeError("COMPUTER_PATH_DENIED","Computer command working directory must remain inside /workspace.");
    }
    if((record.requiredSecretEnvironmentKeys?.length ?? 0)>0) {
      throw new ComputerRuntimeError("COMPUTER_SECRET_EXECUTION_DENIED","Secret-bearing workload Computers do not expose an interactive shell. Use an explicitly supported non-shell workload operation.");
    }
    const result=await this.runtime.exec("harness-"+record.id,["sh","-lc",input.command],{
      cwd,timeoutMs:Math.max(1000,Math.min(input.timeoutMs ?? record.resources.timeoutMs,record.resources.timeoutMs)),
      ...(input.signal?{signal:input.signal}:{}),
    });
    return redactComputerOutput(result,this.activeSecretValues.get(id) ?? []);
  }
}
