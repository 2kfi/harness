import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ManagedComputerManager,
} from "../src/worker/computers/manager.js";
import {
  ComputerRuntimeError,
  type ContainerRuntime,
  type ComputerCommandResult,
  type ContainerRuntimeInfo,
} from "../src/worker/computers/types.js";

class FakeRuntime implements ContainerRuntime {
  readonly calls:Array<{method:string;args:unknown[]}>=[];
  readonly containers=new Map<string,{running:boolean;image:string}>();
  readonly environmentFiles:Array<{path:string;contents:string;mode:number}>=[];
  execStdout="executed";
  rootless=true;
  async info():Promise<ContainerRuntimeInfo> { return {available:true,rootless:this.rootless,version:"fake"}; }
  async create(args:string[]):Promise<string> {
    this.calls.push({method:"create",args});
    const envIndex=args.indexOf("--env-file");
    if(envIndex>=0) {
      const file=args[envIndex+1]!;
      const stat=await fs.stat(file);
      this.environmentFiles.push({path:file,contents:await fs.readFile(file,"utf8"),mode:stat.mode & 0o777});
    }
    const nameIndex=args.indexOf("--name");
    const name=args[nameIndex+1]!;
    const image=args.find(value=>value.includes(":") && !value.startsWith("--")) ?? "python:3.12-slim";
    this.containers.set(name,{running:false,image});
    return name;
  }
  async start(id:string):Promise<void> {
    this.calls.push({method:"start",args:[id]});
    const value=this.containers.get(id);
    if(!value) throw new Error("not found");
    if(value.running) throw new Error("already running");
    value.running=true;
  }
  async stop(id:string):Promise<void> {
    this.calls.push({method:"stop",args:[id]});
    const value=this.containers.get(id);
    if(value) value.running=false;
  }
  async remove(id:string):Promise<void> {
    this.calls.push({method:"remove",args:[id]});
    this.containers.delete(id);
  }
  async inspect(id:string) {
    const value=this.containers.get(id);
    if(!value) throw new ComputerRuntimeError("COMPUTER_CONTAINER_NOT_FOUND","not found");
    return {id,running:value.running,image:value.image};
  }
  async listManaged():Promise<string[]> { return [...this.containers.keys()]; }
  async exec(id:string,args:string[],options:{cwd:string;timeoutMs:number;signal?:AbortSignal}):Promise<ComputerCommandResult> {
    this.calls.push({method:"exec",args:[id,...args,options.cwd,options.timeoutMs]});
    return {stdout:this.execStdout,stderr:"",exitCode:0,truncated:false};
  }
}

test("managed persistent Computer runs under rootless, capability-dropped isolation",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computers-"));
  const runtime=new FakeRuntime();
  try {
    const manager=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
      maxCpuCores:2,maxMemoryBytes:2*1024*1024*1024,maxPids:128,
    });
    await manager.initialize();
    const computer=await manager.create({
      name:"James persistent home",kind:"persistent_agent",image:"python:3.12-slim",
      resources:{cpuCores:1,memoryBytes:512*1024*1024,pidsLimit:64,timeoutMs:60000},
    });
    assert.equal(computer.state,"running");
    assert.equal(computer.kind,"persistent_agent");
    const args=runtime.calls.find(call=>call.method==="create")!.args as string[];
    for(const required of ["--network","none","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges","--pids-limit","64","--cpus","1"]) {
      assert.ok(args.includes(required),`missing isolation argument ${required}`);
    }
    assert.ok(!args.some(value=>value.includes("docker.sock")));
    assert.ok(args.includes("--user") && args.includes("0:0"));
    assert.ok(args.includes("--mount"));
    const persistentFile=path.join(computer.workspacePath,"identity.json");
    await fs.writeFile(persistentFile,"persistent identity");
    await manager.rebuild(computer.id);
    assert.equal(await fs.readFile(persistentFile,"utf8"),"persistent identity");
    const result=await manager.runCommandIn(computer.id,{command:"printf safe",cwd:"/workspace",timeoutMs:5000});
    assert.equal(result.exitCode,0);
    assert.ok(runtime.calls.some(call=>call.method==="exec"));
    await manager.stop(computer.id);
    await manager.start(computer.id);
    assert.equal((await manager.inspect(computer.id)).state,"running");
    await manager.remove(computer.id);
    assert.equal((await manager.inspect(computer.id)).state,"removed");
    assert.equal(await fs.readFile(persistentFile,"utf8"),"persistent identity");
    await manager.start(computer.id);
    assert.equal(await fs.readFile(persistentFile,"utf8"),"persistent identity");
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("ephemeral task Computer cleanup removes task data while persistent state remains separate",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-cleanup-"));
  const runtime=new FakeRuntime();
  try {
    const manager=new ManagedComputerManager(runtime,{rootDirectory:root,allowedImages:["python:3.12-slim"]});
    await manager.initialize();
    const task=await manager.create({name:"temporary task",kind:"ephemeral_task",image:"python:3.12-slim"});
    const workspace=task.workspacePath;
    await fs.writeFile(path.join(workspace,"task.txt"),"temporary");
    await manager.remove(task.id);
    await assert.rejects(()=>fs.stat(workspace),{code:"ENOENT"});
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("managed Computer manager fails closed without rootless runtime or for unapproved images",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-policy-"));
  try {
    const rootful=new FakeRuntime();rootful.rootless=false;
    const manager=new ManagedComputerManager(rootful,{rootDirectory:root,requireRootless:true});
    await assert.rejects(()=>manager.initialize(),(error:unknown)=>error instanceof ComputerRuntimeError && error.code==="ROOTLESS_RUNTIME_REQUIRED");
    const rootless=new FakeRuntime();
    const allowed=new ManagedComputerManager(rootless,{rootDirectory:root,allowedImages:["python:3.12-slim"]});
    await allowed.initialize();
    await assert.rejects(()=>allowed.create({name:"bad",kind:"ephemeral_task",image:"ubuntu:latest"}),(error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_IMAGE_DENIED");
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("managed Computer command paths cannot escape the assigned workspace",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-path-"));
  const runtime=new FakeRuntime();
  try {
    const manager=new ManagedComputerManager(runtime,{rootDirectory:root,allowedImages:["python:3.12-slim"]});
    await manager.initialize();
    const computer=await manager.create({name:"safe",kind:"persistent_agent",image:"python:3.12-slim"});
    await assert.rejects(()=>manager.runCommandIn(computer.id,{command:"id",cwd:"/etc"}),(error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_PATH_DENIED");
    await assert.rejects(()=>manager.runCommandIn(computer.id,{command:"id",cwd:"/workspace/../../host"}),(error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_PATH_DENIED");
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("task Computer receives scoped secrets only through a fixed non-shell workload operation",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-secrets-"));
  const runtime=new FakeRuntime();
  try {
    const manager=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
    });
    await manager.initialize();
    const task=await manager.create({
      name:"Kaggle task",kind:"ephemeral_task",image:"python:3.12-slim",
      secrets:{KAGGLE_TOKEN:"kaggle-secret-value"},
    });
    const create=runtime.calls.find(call=>call.method==="create")!.args as string[];
    const envIndex=create.indexOf("--env-file");
    assert.ok(envIndex>=0,"Docker create must receive a private env-file path");
    assert.ok(!create.some(value=>value.includes("kaggle-secret-value")),"secret value must not appear in Docker CLI arguments");
    assert.equal(runtime.environmentFiles.length,1);
    assert.equal(runtime.environmentFiles[0]!.contents,"KAGGLE_API_TOKEN=kaggle-secret-value\nKAGGLE_TOKEN=kaggle-secret-value\n");
    assert.equal(runtime.environmentFiles[0]!.mode,0o600);
    await assert.rejects(()=>fs.stat(runtime.environmentFiles[0]!.path),{code:"ENOENT"});
    const metadata=await fs.readFile(path.join(root,"metadata",task.id+".json"),"utf8");
    assert.ok(!metadata.includes("kaggle-secret-value"),"Computer metadata must not contain secret values");
    assert.deepEqual(task.requiredSecretEnvironmentKeys,["KAGGLE_TOKEN"]);

    runtime.execStdout="this output is deliberately never returned to the model";
    await assert.rejects(
      ()=>manager.runCommandIn(task.id,{command:"env",cwd:"/workspace"}),
      (error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_SECRET_EXECUTION_DENIED",
    );
    const result=await manager.runWorkloadOperationIn(task.id,{
      operation:"kaggle_dataset_download",resourceId:"2kfi/test-dataset",
    });
    assert.deepEqual(result,{
      operation:"kaggle_dataset_download",destination:"/workspace/datasets/test-dataset",exitCode:0,status:"completed",
    });
    const workloadCall=runtime.calls.filter(call=>call.method==="exec").at(-1)!.args as string[];
    assert.ok(workloadCall.includes("/workspace/.venv/bin/kaggle"));
    assert.ok(!workloadCall.includes("sh"),"secret workload execution must not invoke a shell");
    assert.ok(!workloadCall.some(value=>String(value).includes("kaggle-secret-value")));
    await assert.rejects(
      ()=>manager.runWorkloadOperationIn(task.id,{operation:"kaggle_dataset_download",resourceId:"../../etc/passwd"}),
      (error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_WORKLOAD_ARGUMENT_INVALID",
    );

    await manager.stop(task.id);
    await assert.rejects(
      ()=>manager.start(task.id),
      (error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_SECRET_REFRESH_REQUIRED",
    );
    await manager.start(task.id,{KAGGLE_TOKEN:"rotated-kaggle-secret"});
    assert.equal(runtime.environmentFiles.length,2);
    assert.equal(runtime.environmentFiles[1]!.contents,"KAGGLE_API_TOKEN=rotated-kaggle-secret\nKAGGLE_TOKEN=rotated-kaggle-secret\n");
    const refreshed=await manager.runWorkloadOperationIn(task.id,{
      operation:"kaggle_competition_download",resourceId:"playground-series-example",
    });
    assert.equal(refreshed.status,"completed");
    assert.ok(!runtime.calls.filter(call=>call.method==="exec").at(-1)!.args.some(value=>String(value).includes("rotated-kaggle-secret")));
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("workload secrets are rejected for persistent Computers and unsafe environment names",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-secret-policy-"));
  const runtime=new FakeRuntime();
  try {
    const manager=new ManagedComputerManager(runtime,{
      rootDirectory:root,allowedImages:["python:3.12-slim"],
    });
    await manager.initialize();
    await assert.rejects(
      ()=>manager.create({name:"persistent",kind:"persistent_agent",image:"python:3.12-slim",secrets:{KAGGLE_TOKEN:"not-allowed"}}),
      (error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_SECRET_SCOPE_INVALID",
    );
    await assert.rejects(
      ()=>manager.create({name:"task",kind:"ephemeral_task",image:"python:3.12-slim",secrets:{PATH:"override"}}),
      (error:unknown)=>error instanceof ComputerRuntimeError && error.code==="COMPUTER_SECRET_ENV_INVALID",
    );
    assert.equal(runtime.calls.filter(call=>call.method==="create").length,0);
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("disposable task Computer mounts only the selected persistent Agent home",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-agent-home-"));
  const runtime=new FakeRuntime();
  try{
    const manager=new ManagedComputerManager(runtime,{rootDirectory:root,allowedImages:["python:3.12-slim"]});
    await manager.initialize();
    const home=await manager.create({name:"James home",kind:"persistent_agent",image:"python:3.12-slim"});
    const identity=path.join(home.workspacePath,"identity.json");
    await fs.writeFile(identity,"james-stable-identity");
    const task=await manager.create({
      name:"James task",kind:"ephemeral_task",image:"python:3.12-slim",agentHomeComputerID:home.id,
    });
    const args=runtime.calls.filter(call=>call.method==="create").at(-1)!.args as string[];
    assert.ok(args.includes("type=bind,src="+home.workspacePath+",dst=/agent-home"));
    assert.equal(task.agentHomeComputerID,home.id);
    await manager.remove(task.id);
    assert.equal(await fs.readFile(identity,"utf8"),"james-stable-identity");
    await assert.rejects(
      ()=>manager.create({name:"invalid",kind:"persistent_agent",image:"python:3.12-slim",agentHomeComputerID:home.id}),
      (error:unknown)=>error instanceof ComputerRuntimeError&&error.code==="AGENT_HOME_SCOPE_INVALID",
    );
  }finally{await fs.rm(root,{recursive:true,force:true});}
});


test("Worker restart removes orphaned secret-bearing task Computers but preserves persistent Agent identity and data",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-restart-reconcile-"));
  const runtime=new FakeRuntime();
  try{
    const first=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
    });
    await first.initialize();
    const persistent=await first.create({
      name:"James persistent home",kind:"persistent_agent",image:"python:3.12-slim",
    });
    const identityFile=path.join(persistent.workspacePath,"identity.json");
    await fs.writeFile(identityFile,"James durable identity");
    const task=await first.create({
      name:"crashed Kaggle task",kind:"ephemeral_task",image:"python:3.12-slim",
      secrets:{KAGGLE_TOKEN:"fake-restart-kaggle-token"},
    });
    const taskWorkspace=task.workspacePath;
    await fs.writeFile(path.join(taskWorkspace,"partial-output.txt"),"untrusted partial task output");
    assert.equal(runtime.containers.get("harness-"+task.id)?.running,true);

    // Constructing a new manager models a Worker process restart: its in-memory
    // activeSecretValues map is empty, but Docker and on-disk Computer records remain.
    const restarted=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
    });
    await restarted.initialize();

    assert.equal(runtime.containers.has("harness-"+task.id),false,
      "orphaned secret-bearing container must be removed before the Worker accepts new Assignments");
    await assert.rejects(()=>fs.stat(taskWorkspace),{code:"ENOENT"});
    await assert.rejects(()=>fs.stat(path.join(root,"metadata",task.id+".json")),{code:"ENOENT"});
    const recovered=await restarted.list();
    const recoveredPersistent=recovered.find(record=>record.id===persistent.id);
    assert.ok(recoveredPersistent,"permanent Agent Computer record must survive task cleanup");
    assert.equal(recoveredPersistent!.kind,"persistent_agent");
    assert.equal(recoveredPersistent!.state,"running");
    assert.equal(await fs.readFile(identityFile,"utf8"),"James durable identity");
    assert.equal(runtime.containers.get("harness-"+persistent.id)?.running,true);
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("persistent Agent Computer metadata is durable before runtime start and recovers after a crash",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-persistent-crash-"));
  const runtime=new FakeRuntime();
  try{
    const first=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
    });
    await first.initialize();
    const originalStart=runtime.start.bind(runtime);
    let failOnce=true;
    runtime.start=async(id:string)=>{
      if(failOnce){failOnce=false;throw new Error("simulated Worker crash during initial Computer start");}
      return originalStart(id);
    };
    let failedID="";
    await assert.rejects(async()=>{
      try{
        await first.create({name:"James home",kind:"persistent_agent",image:"python:3.12-slim"});
      }catch(error){
        const files=await fs.readdir(path.join(root,"metadata"));
        failedID=files.find(file=>file.endsWith(".json"))?.slice(0,-5)??"";
        throw error;
      }
    });
    assert.match(failedID,/^cmp_[a-f0-9-]{16,40}$/);
    const metadata=JSON.parse(await fs.readFile(path.join(root,"metadata",failedID+".json"),"utf8")) as {kind:string;state:string};
    assert.equal(metadata.kind,"persistent_agent");
    assert.equal(metadata.state,"failed");

    const home=path.join(root,"homes",failedID);
    const identityFile=path.join(home,"identity.json");
    await fs.writeFile(identityFile,"permanent Agent identity");
    const restarted=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
    });
    await restarted.initialize();
    const record=(await restarted.list()).find(item=>item.id===failedID);
    assert.ok(record,"persistent Computer identity must survive a failed runtime start");
    assert.equal(record!.state,"stopped");
    await restarted.start(failedID);
    assert.equal((await restarted.inspect(failedID)).state,"running");
    assert.equal(await fs.readFile(identityFile,"utf8"),"permanent Agent identity");
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("starting an already-running disposable Computer is idempotent and never duplicates its container",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-computer-start-idempotent-"));
  const runtime=new FakeRuntime();
  try{
    const manager=new ManagedComputerManager(runtime,{
      rootDirectory:root,requireRootless:true,allowedImages:["python:3.12-slim"],
    });
    await manager.initialize();
    const task=await manager.create({name:"single task",kind:"ephemeral_task",image:"python:3.12-slim"});
    const createsBefore=runtime.calls.filter(call=>call.method==="create").length;
    const startsBefore=runtime.calls.filter(call=>call.method==="start").length;
    const started=await manager.start(task.id);
    assert.equal(started.state,"running");
    assert.equal(runtime.calls.filter(call=>call.method==="create").length,createsBefore,
      "a running Computer must not be recreated under its existing Docker name");
    assert.equal(runtime.calls.filter(call=>call.method==="start").length,startsBefore,
      "a running Computer must not receive a duplicate start operation");
    assert.equal((await manager.inspect(task.id)).state,"running");
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});
