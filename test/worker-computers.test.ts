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
  rootless=true;
  async info():Promise<ContainerRuntimeInfo> { return {available:true,rootless:this.rootless,version:"fake"}; }
  async create(args:string[]):Promise<string> {
    this.calls.push({method:"create",args});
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
    if(!value) throw new Error("not found");
    return {id,running:value.running,image:value.image};
  }
  async exec(id:string,args:string[],options:{cwd:string;timeoutMs:number;signal?:AbortSignal}):Promise<ComputerCommandResult> {
    this.calls.push({method:"exec",args:[id,...args,options.cwd,options.timeoutMs]});
    return {stdout:"executed",stderr:"",exitCode:0,truncated:false};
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
