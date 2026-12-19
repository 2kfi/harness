import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectAIOutArtifacts } from "../src/worker/artifact-collector.js";
import type { HarnessConfig } from "../src/config.js";
import { sanitizeToolCallsForHistory,type AgentRunResult } from "../src/agent/runtime.js";
import type { ComputerRecord } from "../src/worker/computers/types.js";
import { redactAssignmentFailureMessage,startWorkerAssignmentAgent } from "../src/worker/assignment-agent.js";
import type { ServerAssignment } from "../src/worker/assignment-client.js";

const fakeCredential="fake-kaggle-token-never-log";

test("Assignment failure messages redact resolved workload credentials before persistence",()=>{
  const message=redactAssignmentFailureMessage(
    new Error("Container initialization failed with credential "+fakeCredential),
    [fakeCredential],
  );
  assert.equal(message,"Container initialization failed with credential [REDACTED]");
  assert.ok(!message.includes(fakeCredential));
});

function assignment():ServerAssignment {
  return {
    id:"asgn_kaggle_test",title:"Prepare Kaggle dataset",instructions:"Prepare the assigned dataset and report its status.",
    workspace_id:"ws_test",agent_id:"agt_james",team_id:"",policy_tier:"routine",
    workspace_resources:[{
      id:"res_env",kind:"environment_profile",name:"Kaggle Python",source:"env://python-kaggle",revision:"1",
      access_mode:"read_write",materialization:"download",provenance:{},available_node_ids:["node_debnet"],
    }],
    secret_refs:[{environment_name:"KAGGLE_TOKEN",secret_ref_id:"sec_fake_kaggle",purpose:"workload_env:KAGGLE_TOKEN"}],
    lease_token:"lease_fake_assignment",run:{
      run_id:"run_kaggle_test",attempt:1,lease_expires_at:"2026-12-15T20:00:00Z",
      model_profile_id:"",model_profile_revision:"",provider_dialect:"",provider_model_id:"",
    },
  };
}

function config(workspace:string):HarnessConfig {
  return {
    controlPlane:{enabled:true,serverUrl:"https://control.example",displayName:"test",syncIntervalMs:30000},
    computers:{
      enabled:true,rootDirectory:path.join(workspace,"computers"),requireRootless:true,
      defaultImage:"python:3.12-slim",allowedImages:["python:3.12-slim"],
      maxCpuCores:2,maxMemoryBytes:2*1024*1024*1024,maxPids:128,
    },
    paths:{raw:path.join(workspace,"RAW"),wiki:path.join(workspace,"wiki"),aiOut:path.join(workspace,"AI_out"),
      state:path.join(workspace,"state"),workspace},
  } as HarnessConfig;
}

function fakeComputerManager(root:string) {
  let record:ComputerRecord|undefined;
  let injected:Record<string,string>|undefined;
  const preparedCommands:string[]=[];
  let workloadCalls=0;
  let removed=false;
  const manager={
    async create(input:{name:string;kind:"ephemeral_task";image:string;resources?:Partial<ComputerRecord["resources"]>;agentHomeComputerID?:string}):Promise<ComputerRecord>{
      const workspacePath=path.join(root,"computer-workspace");
      await fs.mkdir(workspacePath,{recursive:true});
      record={
        id:"cmp_01234567-89ab-cdef-0123-456789abcdef",name:input.name,kind:"ephemeral_task",state:"running",
        image:input.image,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),workspacePath,
        resources:{cpuCores:1,memoryBytes:512*1024*1024,pidsLimit:64,timeoutMs:60000},
        networkPolicy:"none",rootless:true,
      };
      return record;
    },
    async list():Promise<ComputerRecord[]>{return [];},
    async start(_id:string):Promise<ComputerRecord>{assert.ok(record);return record;},
    async rebuild(_id:string,secrets:Record<string,string>={}):Promise<ComputerRecord>{
      assert.ok(record);
      injected={...secrets};
      record={...record,requiredSecretEnvironmentKeys:Object.keys(secrets).sort()};
      return record;
    },
    async inspect(_id:string):Promise<ComputerRecord>{assert.ok(record);return record;},
    async runCommandIn(_id:string,input:{command:string}):Promise<{stdout:string;stderr:string;exitCode:number;truncated:boolean}>{
      preparedCommands.push(input.command);
      return {stdout:"",stderr:"",exitCode:0,truncated:false};
    },
    async runWorkloadOperationIn(_id:string,input:{operation:"kaggle_dataset_download"|"kaggle_competition_download";resourceId:string;destination?:string}){
      workloadCalls++;
      assert.equal(input.operation,"kaggle_dataset_download");
      assert.equal(input.resourceId,"2kfi/security-fixtures");
      return {operation:input.operation,destination:input.destination??"/workspace/datasets/security-fixtures",exitCode:0,status:"completed" as const};
    },
    async stop(_id:string):Promise<ComputerRecord>{assert.ok(record);record={...record,state:"stopped"};return record;},
    async remove(_id:string):Promise<void>{removed=true;},
  };
  return {manager,injected:()=>injected,preparedCommands,workloadCalls:()=>workloadCalls,wasRemoved:()=>removed};
}

test("Worker resolves Assignment-scoped python-kaggle Secret and injects it only into the disposable Computer",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-secret-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"worker_debnet",node_id:"node_debnet",credential:"fake-worker-credential",
  }),{mode:0o600});

  const target=assignment();
  const computer=fakeComputerManager(root);
  const requests:Array<{path:string;body?:Record<string,unknown>;authorization?:string;headers:Record<string,string>}>=[];
  const artifactBodies:Buffer[]=[];
  let claimCount=0;
  let inboxFetchCount=0;
  let completed!:()=>void;
  const completion=new Promise<void>(resolve=>{completed=resolve;});
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const body=typeof init?.body==="string"?JSON.parse(init.body) as Record<string,unknown>:undefined;
    const headers=(init?.headers??{}) as Record<string,string>;
    requests.push({path:url.pathname,body,authorization:headers.authorization,headers});
    if(url.pathname==="/v1/worker/assignments/next"){
      claimCount++;
      return new Response(JSON.stringify({assignment:claimCount===1?target:null}),{status:200});
    }
    if(url.pathname.endsWith("/artifacts")){
      artifactBodies.push(Buffer.from(init?.body as Uint8Array));
      return new Response(JSON.stringify({id:"art_fake_report"}),{status:201,headers:{"content-type":"application/json"}});
    }
    if(url.pathname==="/v1/worker/messages"&&init?.method==="GET"){
      inboxFetchCount++;
      const messages=inboxFetchCount===1?[]:[{
        id:"msg_from_specialist",from_agent_id:"agt_specialist",from_agent_name:"Specialist",
        from_agent_role:"Application Security Specialist",to_agent_id:target.agent_id,
        to_agent_name:"James",to_agent_role:"Security Engineer",kind:"help_request",
        body:"Please check whether the auth middleware validates Worker ownership.",
        assignment_id:target.id,run_id:"",workspace_id:"ws_test",artifact_ids:[],created_at:"2026-12-15T15:00:00Z",
      }];
      return new Response(JSON.stringify({messages}),{status:200,headers:{"content-type":"application/json"}});
    }
    if(url.pathname==="/v1/worker/messages"&&init?.method==="POST"){
      return new Response(JSON.stringify({id:"msg_reply_01"}),{status:201,headers:{"content-type":"application/json"}});
    }
    if(url.pathname==="/v1/worker/secrets/resolve"){
      assert.equal(headers.authorization,"Bearer fake-worker-credential");
      assert.equal(body?.["secret_ref_id"],"sec_fake_kaggle");
      assert.equal(body?.["assignment_id"],target.id);
      assert.equal(body?.["lease_token"],target.lease_token);
      assert.equal(body?.["purpose"],"workload_env:KAGGLE_TOKEN");
      return new Response(JSON.stringify(body?.["validate_only"]===true
        ?{authorized:true,version:"1"}
        :{value:fakeCredential,version:"1"}),{status:200,headers:{"content-type":"application/json"}});
    }
    if(url.pathname.endsWith("/complete")) completed();
    return new Response(JSON.stringify({id:"ok"}),{status:200,headers:{"content-type":"application/json"}});
  };

  try{
    const agent=await startWorkerAssignmentAgent({
      config:config(root),computerManager:computer.manager,
      identityPath,fetcher,pollIntervalMs:60_000,
      runtimeFactory:(_signal,_executor,workspaceRoot)=>{
        // Runtime receives constrained operations and scoped Agent messaging, never the credential value.
        assert.ok(!JSON.stringify(_executor).includes(fakeCredential));
        return {run:async(task:string,_session:string,runOptions?:import("../src/agent/runtime.js").AgentRunOptions):Promise<AgentRunResult>=>{
          assert.ok(!task.includes(fakeCredential),"credential must not enter Agent context");
          assert.ok(_executor.runWorkloadOperation,"authorized Kaggle operation must be available to AgentRuntime");
          const download=await _executor.runWorkloadOperation({
            operation:"kaggle_dataset_download",resourceId:"2kfi/security-fixtures",
          });
          assert.deepEqual(download,{operation:"kaggle_dataset_download",destination:"/workspace/datasets/security-fixtures",exitCode:0,status:"completed"});
          const runtimeTools=runOptions?.additionalTools??[];
          const getInbox=runtimeTools.find(tool=>tool.definition.function.name==="agent_get_messages");
          const sendMessage=runtimeTools.find(tool=>tool.definition.function.name==="agent_send_message");
          assert.ok(getInbox&&sendMessage,"Worker should expose durable Agent inbox and send tools");
          await runOptions?.authorizeOperation?.("agent_get_messages",{});
          const inbox=JSON.parse(await getInbox.execute({})) as Array<{id:string;body:string}>;
          assert.equal(inbox.length,1);
          assert.ok(inbox[0]!.body.includes("auth middleware validates Worker ownership"));
          await runOptions?.authorizeOperation?.("agent_send_message",{to_agent_id:"agt_specialist",kind:"help_request",body:"KAGGLE_TOKEN="+fakeCredential});
          const sent=JSON.parse(await sendMessage.execute({
            to_agent_id:"agt_specialist",kind:"help_request",body:"KAGGLE_TOKEN="+fakeCredential,
          })) as {status:string};
          assert.equal(sent.status,"delivered");
          await fs.mkdir(path.join(workspaceRoot,"AI_out"),{recursive:true});
          await fs.writeFile(path.join(workspaceRoot,"AI_out","kaggle-report.md"),"KAGGLE_TOKEN="+fakeCredential+"\nEnvironment prepared.");
          return {sessionId:"run_kaggle_test",text:"Environment prepared.",toolCalls:2};
        }};
      },
    });
    await Promise.race([
      completion,
      new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error("Worker assignment did not complete")),5000)),
    ]);
    await agent.close();

    assert.deepEqual(computer.preparedCommands.length,4,"python-kaggle Environment Profile is prepared before secret injection");
    assert.deepEqual(computer.injected(),{KAGGLE_TOKEN:fakeCredential});
    assert.ok(computer.wasRemoved(),"the disposable secret-bearing Computer is removed after the Assignment");
    const secretRequests=requests.filter(request=>request.path==="/v1/worker/secrets/resolve");
    assert.equal(secretRequests.length,3,"the Worker authorizes, resolves, and revalidates the grant before use");
    assert.equal(secretRequests[0]!.body?.["validate_only"],true);
    assert.equal(secretRequests[1]!.body?.["validate_only"],false);
    assert.equal(secretRequests[2]!.body?.["validate_only"],true);
    assert.ok(requests.some(request=>request.path.endsWith("/start")));
    assert.ok(requests.some(request=>request.path.endsWith("/artifacts")));
    assert.ok(requests.some(request=>request.path.endsWith("/complete")));
    const outbound=requests.find(request=>request.path==="/v1/worker/messages"&&request.body?.["to_agent_id"]==="agt_specialist");
    assert.ok(outbound,"AgentRuntime should send the cross-Worker help reply through the Server API");
    assert.ok(String(outbound.body?.["body"]).includes("[REDACTED]"),"outbound messages must redact workload secrets");
    assert.ok(!String(outbound.body?.["body"]).includes(fakeCredential));
    assert.ok(requests.some(request=>request.path==="/v1/worker/messages/msg_from_specialist/ack"),"inbox items are acknowledged only after durable completion");
    assert.equal(artifactBodies.length,1);
    assert.ok(artifactBodies[0]!.toString("utf8").includes("[REDACTED]"));
    assert.ok(!artifactBodies[0]!.toString("utf8").includes(fakeCredential));
    assert.equal(requests.find(request=>request.path.endsWith("/artifacts"))?.headers["x-harness-artifact-path"],"AI_out/kaggle-report.md");
    assert.ok(requests.every(request=>!JSON.stringify(request.body??{}).includes(fakeCredential)));
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("Worker fails closed when Assignment Secret authorization is revoked or unavailable",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-secret-deny-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({worker_id:"worker_debnet",credential:"fake-worker-credential"}),{mode:0o600});
  const computer=fakeComputerManager(root);
  const target=assignment();
  let claimed=false;
  let failureBody:Record<string,unknown>|undefined;
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const body=typeof init?.body==="string"?JSON.parse(init.body) as Record<string,unknown>:undefined;
    if(url.pathname.endsWith("/assignments/next")){
      if(claimed) return new Response(JSON.stringify({assignment:null}),{status:200});
      claimed=true;return new Response(JSON.stringify({assignment:target}),{status:200});
    }
    if(url.pathname==="/v1/worker/secrets/resolve"){
      return new Response(JSON.stringify({error:{code:"secret_grant_missing",message:"denied"}}),{
        status:403,headers:{"content-type":"application/json"},
      });
    }
    if(url.pathname.endsWith("/fail")) failureBody=body;
    return new Response(JSON.stringify({id:"ok"}),{status:200});
  };
  try{
    const agent=await startWorkerAssignmentAgent({
      config:config(root),computerManager:computer.manager,identityPath,fetcher,pollIntervalMs:60_000,
      runtimeFactory:()=>({run:async():Promise<AgentRunResult>=>({sessionId:"x",text:"must not run",toolCalls:0})}),
    });
    const deadline=Date.now()+5000;
    while(!failureBody && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    await agent.close();
    assert.ok(failureBody,"authorization failure is reported against the claimed Assignment lease");
    assert.equal(failureBody["code"],"secret_grant_missing");
    assert.equal(computer.injected(),undefined,"no credential is injected after a grant denial");
    assert.ok(computer.wasRemoved(),"provisioned Computer is cleaned up after denial");
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("AI_out artifact collector redacts secrets and rejects symbolic links",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-ai-out-redaction-"));
  try{
    await fs.mkdir(path.join(root,"AI_out"),{recursive:true});
    await fs.writeFile(path.join(root,"AI_out","report.md"),"token=fake-kaggle-token-never-log");
    const artifacts=await collectAIOutArtifacts(root,[fakeCredential]);
    assert.equal(artifacts.length,1);
    assert.ok(artifacts[0]!.content.toString("utf8").includes("[REDACTED]"));
    await fs.symlink(path.join(root,"AI_out","report.md"),path.join(root,"AI_out","linked-report.md"));
    await assert.rejects(()=>collectAIOutArtifacts(root,[fakeCredential]),/symbolic link/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});


test("restricted Worker policy pauses an Assignment for approval before a write operation",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-policy-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"worker_debnet",node_id:"node_debnet",credential:"fake-worker-credential",
  }),{mode:0o600});
  const computer=fakeComputerManager(root);
  const target={...assignment(),policy_tier:"restricted" as const,workspace_resources:[],secret_refs:[]};
  let claimed=false;
  let approvalBody:Record<string,unknown>|undefined;
  const requests:string[]=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const body=typeof init?.body==="string"?JSON.parse(init.body) as Record<string,unknown>:undefined;
    requests.push(url.pathname);
    if(url.pathname.endsWith("/assignments/next")){
      if(claimed)return new Response(JSON.stringify({assignment:null}),{status:200});
      claimed=true;return new Response(JSON.stringify({assignment:target}),{status:200});
    }
    if(url.pathname==="/v1/worker/approvals")approvalBody=body;
    return new Response(JSON.stringify({id:"approval_test_01",status:"pending"}),{
      status:201,headers:{"content-type":"application/json"},
    });
  };
  try{
    const agent=await startWorkerAssignmentAgent({
      config:config(root),computerManager:computer.manager,identityPath,fetcher,pollIntervalMs:60_000,
      runtimeFactory:()=>({
        run:async(_task:string,_session:string,options?:import("../src/agent/runtime.js").AgentRunOptions):Promise<AgentRunResult>=>{
          await options?.authorizeOperation?.("run_command",{command:"touch private.txt"});
          throw new Error("operation should have paused before runtime continuation");
        },
      }),
    });
    const deadline=Date.now()+5000;
    while(!approvalBody&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    await agent.close();
    assert.ok(approvalBody,"Worker requests approval before executing a restricted write");
    assert.equal(approvalBody["assignment_id"],target.id);
    assert.equal(approvalBody["operation"],"run_command");
    assert.deepEqual(approvalBody["details"],{
      tool_name:"run_command",argument_names:["command"],policy_tier:"restricted",
    });
    assert.ok(!JSON.stringify(approvalBody).includes("touch private.txt"),"approval records contain argument names, not values");
    assert.ok(requests.some(route=>route.endsWith("/approvals")));
    assert.ok(!requests.some(route=>route.endsWith("/fail")),"an approval pause must not be reported as a failed task");
    assert.ok(!requests.some(route=>route.endsWith("/complete")),"the task cannot complete before approval");
    assert.ok(computer.wasRemoved(),"the task Computer is removed while awaiting the approval decision");
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("AgentRuntime sanitizes tool-call arguments before durable conversation history",()=>{
  const calls=[{
    id:"call_message_01",type:"function" as const,
    function:{name:"agent_send_message",arguments:JSON.stringify({
      to_agent_id:"agt_specialist",body:"KAGGLE_TOKEN="+fakeCredential,
    })},
  }];
  const history=sanitizeToolCallsForHistory(calls,(_operation,args)=>({
    ...args,body:String(args["body"]).split(fakeCredential).join("[REDACTED]"),
  }));
  assert.equal(JSON.parse(history[0]!.function.arguments).body,"KAGGLE_TOKEN=[REDACTED]");
  assert.equal(JSON.parse(calls[0]!.function.arguments).body,"KAGGLE_TOKEN="+fakeCredential,
    "execution arguments remain unchanged so the Worker tool can apply its own redaction boundary");

  const malformed=sanitizeToolCallsForHistory([{
    id:"call_malformed",type:"function" as const,function:{name:"agent_send_message",arguments:"not-json KAGGLE_TOKEN="+fakeCredential},
  }],(_operation,args)=>args);
  assert.equal(malformed[0]!.function.arguments,"{}","malformed tool payload text must never be copied verbatim to session history");
});


test("routine Worker policy recognizes the actual built-in knowledge and memory tool names",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-routine-policy-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"worker_debnet",node_id:"node_debnet",credential:"fake-worker-credential",
  }),{mode:0o600});
  const computer=fakeComputerManager(root);
  const target={...assignment(),workspace_resources:[],secret_refs:[]};
  let claimed=false;
  const requests:string[]=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    requests.push(url.pathname);
    if(url.pathname.endsWith("/assignments/next")){
      if(claimed)return new Response(JSON.stringify({assignment:null}),{status:200});
      claimed=true;return new Response(JSON.stringify({assignment:target}),{status:200});
    }
    return new Response(JSON.stringify({id:"ok"}),{status:200,headers:{"content-type":"application/json"}});
  };
  try{
    const agent=await startWorkerAssignmentAgent({
      config:config(root),computerManager:computer.manager,identityPath,fetcher,pollIntervalMs:60_000,
      runtimeFactory:()=>({
        run:async(_task:string,_session:string,options?:import("../src/agent/runtime.js").AgentRunOptions):Promise<AgentRunResult>=>{
          await options?.authorizeOperation?.("knowledge_search",{query:"OAuth middleware"});
          await options?.authorizeOperation?.("knowledge_propose",{title:"Reviewed boundary",content:"Unverified finding"});
          await options?.authorizeOperation?.("memory_recall",{query:"security audit preferences"});
          return {sessionId:"run_kaggle_test",text:"Knowledge and memory operations completed.",toolCalls:3};
        },
      }),
    });
    const deadline=Date.now()+5000;
    while(!requests.some(route=>route.endsWith("/complete"))&&Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    await agent.close();
    assert.ok(requests.some(route=>route.endsWith("/complete")),"routine policy should permit the built-in knowledge and memory operations");
    assert.ok(!requests.some(route=>route.endsWith("/approvals")),"correctly recognized routine built-ins must not trigger approval");
    assert.ok(!requests.some(route=>route.endsWith("/fail")),"routine built-in operations must not fail due to policy-name mismatch");
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});


test("Worker fails closed when a Kaggle grant is revoked after injection but before workload use",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-secret-revoked-midrun-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"worker_debnet",node_id:"node_debnet",credential:"fake-worker-credential",
  }),{mode:0o600});
  const target=assignment();
  const computer=fakeComputerManager(root);
  let claimed=false;
  let validations=0;
  let failureBody:Record<string,unknown>|undefined;
  let completed=false;
  const requests:Array<{path:string;body?:Record<string,unknown>}>=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const body=typeof init?.body==="string"?JSON.parse(init.body) as Record<string,unknown>:undefined;
    requests.push({path:url.pathname,body});
    if(url.pathname.endsWith("/assignments/next")){
      if(claimed)return new Response(JSON.stringify({assignment:null}),{status:200});
      claimed=true;return new Response(JSON.stringify({assignment:target}),{status:200});
    }
    if(url.pathname==="/v1/worker/secrets/resolve"){
      assert.equal(((init?.headers??{}) as Record<string,string>).authorization,"Bearer fake-worker-credential");
      assert.equal(body?.["secret_ref_id"],"sec_fake_kaggle");
      assert.equal(body?.["assignment_id"],target.id);
      assert.equal(body?.["lease_token"],target.lease_token);
      assert.equal(body?.["purpose"],"workload_env:KAGGLE_TOKEN");
      if(body?.["validate_only"]===true){
        validations++;
        if(validations===1)return new Response(JSON.stringify({authorized:true,version:"1"}),{status:200});
        return new Response(JSON.stringify({error:{code:"secret_grant_revoked",message:"grant revoked"}}),{
          status:403,headers:{"content-type":"application/json"},
        });
      }
      return new Response(JSON.stringify({value:fakeCredential,version:"1"}),{status:200,headers:{"content-type":"application/json"}});
    }
    if(url.pathname.endsWith("/fail"))failureBody=body;
    if(url.pathname.endsWith("/complete"))completed=true;
    return new Response(JSON.stringify({id:"ok"}),{status:200,headers:{"content-type":"application/json"}});
  };
  try{
    const agent=await startWorkerAssignmentAgent({
      config:config(root),computerManager:computer.manager,identityPath,fetcher,pollIntervalMs:60_000,
      runtimeFactory:(_signal,executor)=>({
        run:async():Promise<AgentRunResult>=>{
          assert.ok(executor.runWorkloadOperation,"the fixed Kaggle operation should be available after Secret injection");
          await executor.runWorkloadOperation({
            operation:"kaggle_dataset_download",resourceId:"2kfi/security-fixtures",
          });
          throw new Error("revoked grant must block the workload before it executes");
        },
      }),
    });
    const deadline=Date.now()+5000;
    while(!failureBody&&!completed&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    await agent.close();
    assert.equal(validations,2,"Worker validates before resolution and again immediately before using the injected credential");
    assert.deepEqual(computer.injected(),{KAGGLE_TOKEN:fakeCredential},"fake credential is injected only after the initial authorized grant");
    assert.equal(computer.workloadCalls(),0,"revocation prevents the non-shell Kaggle operation from running");
    assert.ok(failureBody,"the revoked lease/grant must be reported as a failed execution");
    assert.equal(failureBody["code"],"secret_grant_revoked");
    assert.ok(!JSON.stringify(failureBody).includes(fakeCredential),"failure reports must not contain the resolved credential");
    assert.equal(completed,false,"the Assignment cannot complete after the grant is revoked");
    assert.ok(computer.wasRemoved(),"the secret-bearing disposable Computer is removed after authorization failure");
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});
