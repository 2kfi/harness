import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  HttpWorkerAssignmentClient,
  WorkerAssignmentRequestError,
  type ServerAssignment,
} from "../src/worker/assignment-client.js";

test("assignment client enforces remote HTTPS and local-only HTTP",()=>{
  assert.throws(()=>new HttpWorkerAssignmentClient("http://control.example","/missing"),/must use HTTPS/);
  assert.doesNotThrow(()=>new HttpWorkerAssignmentClient("http://127.0.0.1:8080","/missing"));
  assert.doesNotThrow(()=>new HttpWorkerAssignmentClient("http://localhost:8080","/missing"));
  assert.doesNotThrow(()=>new HttpWorkerAssignmentClient("https://control.example","/missing"));
});

test("assignment client authenticates and exposes the durable Worker protocol",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-client-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"worker_test_01",node_id:"node_test_01",credential:"worker-secret",credential_expires_at:null,
  }),{mode:0o600});
  const requests:Array<{url:string;method:string;headers:Record<string,string>;body:Record<string,unknown>|undefined}>=[];
  const assignment:ServerAssignment={
    id:"asgn_test_01",title:"test",instructions:"do task",workspace_id:"",agent_id:"agt_test_01",team_id:"",
    policy_tier:"routine",workspace_resources:[],required_capabilities:["worker-api-v1"],resource_requirements:{memory_bytes:1024},
    lease_token:"lease-secret",run:{
      run_id:"run_test_01",attempt:1,lease_expires_at:"2026-12-15T10:00:00Z",
      model_profile_id:"",model_profile_revision:"",provider_dialect:"",provider_model_id:"",
    },
  };
  const fetcher:typeof fetch=async(input,init)=>{
    const url=String(input);
    const headers=(init?.headers??{}) as Record<string,string>;
    const body=typeof init?.body==="string"?JSON.parse(init.body) as Record<string,unknown>:undefined;
    requests.push({url,method:init?.method??"GET",headers,body});
    const payload=url.endsWith("/assignments/next")?{assignment}:
      url.endsWith("/messages")&&init?.method==="GET"?{messages:[]}:
      {id:"ok"};
    return new Response(JSON.stringify(payload),{status:200,headers:{"content-type":"application/json"}});
  };
  try{
    const client=new HttpWorkerAssignmentClient("https://control.example/",identityPath,fetcher);
    assert.equal((await client.claimNext())?.id,assignment.id);
    await client.registerComputer({
      id:"cmp_test_01",name:"task",kind:"ephemeral",image:"python:3.12-slim",state:"running",
      limits:{cpu_millicores:1000},network_policy:{mode:"none"},assignment_id:assignment.id,agent_id:assignment.agent_id,
    });
    await client.renewLease(assignment.id,assignment.lease_token);
    await client.start(assignment,"cmp_test_01",assignment.run.run_id);
    await client.appendEvents(assignment.id,assignment.lease_token,[{
      event_id:"run_event_1",type:"run.progress",payload:{step:1},
    }]);
    await client.complete(assignment.id,assignment.lease_token,{text:"done"});
    await client.fail(assignment.id,assignment.lease_token,"TASK_FAILED","retry",true);
    assert.deepEqual(await client.listMessages(),[]);
    await client.acknowledgeMessage("msg_test_01",assignment.agent_id);
    await client.sendMessage({
      from_agent_id:assignment.agent_id,to_agent_id:"agt_other_01",kind:"help_request",body:"Review this.",
      idempotency_key:"msg-1",
    });
    await client.requestApproval(assignment.id,assignment.lease_token,"external.side_effect",{target:"remote"},"Needs approval.");
    assert.ok(requests.every(request=>request.headers.authorization==="Bearer worker-secret"));
    assert.ok(requests.every(request=>request.headers.accept==="application/json"));
    assert.ok(requests.some(request=>request.url.endsWith("/v1/worker/computers")));
    assert.ok(requests.some(request=>request.url.endsWith("/v1/worker/assignments/asgn_test_01/start")&&request.body?.["computer_id"]==="cmp_test_01"));
    assert.ok(requests.some(request=>request.url.endsWith("/v1/worker/assignments/asgn_test_01/complete")));
    assert.ok(requests.some(request=>request.url.endsWith("/v1/worker/approvals")&&request.body?.["assignment_id"]===assignment.id));
    assert.ok(requests.every(request=>!JSON.stringify(request.body??{}).includes("worker-secret")));
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("assignment client converts Server errors to stable typed request failures",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-error-"));
  const identityPath=path.join(root,"identity.json");
  await fs.writeFile(identityPath,JSON.stringify({worker_id:"worker_test_01",credential:"worker-secret"}));
  try{
    const client=new HttpWorkerAssignmentClient("https://control.example",identityPath,async()=>new Response(JSON.stringify({
      error:{code:"lease_invalid",message:"Assignment lease expired.",retryable:false},
    }),{status:409,headers:{"content-type":"application/json"}}));
    await assert.rejects(()=>client.claimNext(),(error:unknown)=>
      error instanceof WorkerAssignmentRequestError&&error.status===409&&error.code==="lease_invalid");
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("assignment client rejects redirects and unreadable identity data",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-assignment-auth-"));
  const identityPath=path.join(root,"identity.json");
  await fs.writeFile(identityPath,"{}");
  try{
    const client=new HttpWorkerAssignmentClient("https://control.example",identityPath);
    await assert.rejects(()=>client.claimNext(),/identity is invalid/);
    await fs.writeFile(identityPath,JSON.stringify({worker_id:"worker_test_01",credential:"secret"}));
    const redirected=new HttpWorkerAssignmentClient("https://control.example",identityPath,async(_input,init)=>{
      assert.equal(init?.redirect,"error");
      return new Response("",{status:307,headers:{location:"https://attacker.example/collect"}});
    });
    await assert.rejects(()=>redirected.claimNext());
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
