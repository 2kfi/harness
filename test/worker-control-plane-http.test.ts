import test from "node:test";
import assert from "node:assert/strict";
import {
  ControlPlaneRequestError,
  HttpWorkerControlPlaneTransport,
} from "../src/worker/control-plane-http.js";
import type { WorkerActualState, WorkerEnrollmentRequest, WorkerIdentity } from "../src/worker/control-plane.js";

test("control-plane transport requires HTTPS for remote hosts",()=>{
  assert.throws(()=>new HttpWorkerControlPlaneTransport("http://server.example"),/must use HTTPS/);
  assert.doesNotThrow(()=>new HttpWorkerControlPlaneTransport("http://127.0.0.1:8080"));
  assert.doesNotThrow(()=>new HttpWorkerControlPlaneTransport("http://localhost:8080"));
  assert.doesNotThrow(()=>new HttpWorkerControlPlaneTransport("https://server.example"));
});

test("HTTP transport enrolls, authenticates Worker requests, and preserves revision strings",async()=>{
  const requests:Array<{url:string;init:RequestInit|undefined}>=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=input instanceof URL ? input.toString() : String(input);
    requests.push({url,init});
    if(url.endsWith("/v1/workers/enroll")) {
      return new Response(JSON.stringify({
        worker_id:"wrk_test",node_id:"node_test",credential:"worker-secret",credential_expires_at:null,
      }),{status:201,headers:{"content-type":"application/json"}});
    }
    if(url.includes("/v1/worker/desired-state")) {
      return new Response(JSON.stringify({revision:"9007199254740993",unchanged:true}),{
        status:200,headers:{"content-type":"application/json"},
      });
    }
    return new Response(JSON.stringify({ok:true}),{status:200,headers:{"content-type":"application/json"}});
  };
  const transport=new HttpWorkerControlPlaneTransport("https://control.example",fetcher);
  const enrollment:WorkerEnrollmentRequest={
    enrollment_token:"one-time-token",display_name:"Debnet",
    inventory:{worker_version:"0.3.0",capabilities:[],mcp_servers:[],skills:[]},
  };
  const identity=await transport.enroll(enrollment);
  assert.deepEqual(identity,{
    worker_id:"wrk_test",node_id:"node_test",credential:"worker-secret",credential_expires_at:null,
  });
  const actual:WorkerActualState={
    observed_at:"2026-12-14T00:00:00.000Z",applied_revision:"9007199254740992",
    inventory:enrollment.inventory,
  };
  await transport.heartbeat(identity,actual);
  const desired=await transport.getDesiredState(identity,"9007199254740992");
  await transport.reportActualState(identity,actual);

  assert.equal(desired.revision,"9007199254740993");
  assert.equal(requests.length,4);
  assert.equal(requests[0]?.url,"https://control.example/v1/workers/enroll");
  assert.equal(requests[1]?.init?.headers && (requests[1]!.init!.headers as Record<string,string>).authorization,"Bearer worker-secret");
  assert.equal(requests[2]?.url,"https://control.example/v1/worker/desired-state?current_revision=9007199254740992");
  assert.equal(requests[3]?.init?.headers && (requests[3]!.init!.headers as Record<string,string>).authorization,"Bearer worker-secret");
  assert.equal(requests[1]?.init?.redirect,"error");
});

test("HTTP transport maps Server error envelopes to stable typed failures",async()=>{
  const fetcher:typeof fetch=async()=>new Response(JSON.stringify({
    error:{code:"worker_revoked",message:"Worker is no longer active.",retryable:false,request_id:"req-1"},
  }),{status:401,headers:{"content-type":"application/json"}});
  const transport=new HttpWorkerControlPlaneTransport("https://control.example",fetcher);
  const identity:WorkerIdentity={
    worker_id:"wrk_test",credential:"fake-credential",credential_expires_at:null,
  };
  await assert.rejects(
    ()=>transport.heartbeat(identity,{
      observed_at:"2026-12-14T00:00:00.000Z",applied_revision:null,
      inventory:{worker_version:"0.3.0",capabilities:[],mcp_servers:[],skills:[]},
    }),
    (error:unknown)=>error instanceof ControlPlaneRequestError &&
      error.status===401 && error.code==="worker_revoked" &&
      error.message==="Worker is no longer active.",
  );
});

test("HTTP transport does not follow redirects",async()=>{
  let redirectMode:RequestRedirect|undefined;
  const fetcher:typeof fetch=async(_input,init)=>{
    redirectMode=init?.redirect;
    return new Response("",{status:307,headers:{location:"https://other.example/collect"}});
  };
  const transport=new HttpWorkerControlPlaneTransport("https://control.example",fetcher);
  await assert.rejects(()=>transport.heartbeat({
    worker_id:"wrk_test",credential:"fake",credential_expires_at:null,
  },{
    observed_at:"2026-12-14T00:00:00.000Z",applied_revision:null,
    inventory:{worker_version:"0.3.0",capabilities:[],mcp_servers:[],skills:[]},
  }));
  assert.equal(redirectMode,"error");
});
