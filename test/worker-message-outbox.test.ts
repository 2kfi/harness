import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkerMessageOutbox,type OutboundAgentMessage } from "../src/worker/message-outbox.js";

function message():OutboundAgentMessage {
  return {
    from_agent_id:"agt_james",to_agent_id:"agt_specialist",kind:"help_request",
    body:"Please review the auth boundary.",assignment_id:"asgn_security",run_id:"run_security",
    idempotency_key:"run_security:message:stable-key",
  };
}

test("Worker outbox durably queues offline messages and reconciles idempotently after reconnect",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-message-outbox-"));
  const file=path.join(root,"outbox.json");
  const outbox=new WorkerMessageOutbox(file);
  try{
    const queued=await outbox.enqueue(message());
    assert.deepEqual(queued,{queued:true,pending:1});
    const stat=await fs.stat(file);
    assert.equal(stat.mode&0o777,0o600,"outbox must be private to the Worker account");
    const restarted=new WorkerMessageOutbox(file);
    let attempts=0;
    const offline=await restarted.flush(async()=>{
      attempts++;
      const error=Object.assign(new Error("offline"),{status:0,code:"CONTROL_PLANE_UNREACHABLE"});
      throw error;
    });
    assert.deepEqual(offline,{sent:0,failed:0,pending:1});
    assert.equal(attempts,1);
    const stillQueued=await restarted.snapshot();
    assert.deepEqual(stillQueued,{pending:1,failed:0});
    const replayed:Array<string>=[];
    const sent=await restarted.flush(async item=>{
      replayed.push(item.idempotency_key);
      return {id:"msg_server_01"};
    });
    assert.deepEqual(sent,{sent:1,failed:0,pending:0});
    assert.deepEqual(replayed,["run_security:message:stable-key"]);
    assert.equal((await restarted.snapshot()).pending,0);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("Worker outbox retains permanent policy denials for operator review rather than silently dropping them",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-message-outbox-denied-"));
  const outbox=new WorkerMessageOutbox(path.join(root,"outbox.json"));
  try{
    await outbox.enqueue(message());
    const result=await outbox.flush(async()=>{
      throw Object.assign(new Error("Team message policy denied this message."),{
        status:403,code:"agent_message_scope_denied",
      });
    });
    assert.deepEqual(result,{sent:0,failed:1,pending:0});
    assert.deepEqual(await outbox.snapshot(),{pending:0,failed:1});
    let retryCount=0;
    await outbox.flush(async()=>{retryCount++;});
    assert.equal(retryCount,0,"permanently rejected messages are retained for review and not resent automatically");
  }finally{await fs.rm(root,{recursive:true,force:true});}
});


test("concurrent outbox enqueues are serialized and do not overwrite one another",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-message-outbox-race-"));
  const file=path.join(root,"outbox.json");
  const outbox=new WorkerMessageOutbox(file);
  try{
    const entries=Array.from({length:20},(_,index)=>({
      ...message(),to_agent_id:"agt_recipient_"+index,idempotency_key:"concurrent-message-"+index,
      body:"Review item "+index,
    }));
    const queued=await Promise.all(entries.map(entry=>outbox.enqueue(entry)));
    assert.equal(queued.filter(result=>result.queued).length,20);
    assert.deepEqual(await outbox.snapshot(),{pending:20,failed:0});
    const delivered:string[]=[];
    const result=await new WorkerMessageOutbox(file).flush(async entry=>{delivered.push(entry.idempotency_key);});
    assert.deepEqual(result,{sent:20,failed:0,pending:0});
    assert.equal(new Set(delivered).size,20);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
