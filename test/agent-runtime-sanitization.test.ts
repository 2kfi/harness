import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HarnessDB } from "../src/db.js";
import { AgentRuntime,type AgentRunOptions } from "../src/agent/runtime.js";
import { MCPClientHub } from "../src/mcp/client.js";
import type { HarnessConfig } from "../src/config.js";
import type { ChatResponse,ToolCall } from "../src/types.js";

const credential="runtime-history-fake-secret";

function configFor(root:string):HarnessConfig {
  return {
    model:{baseUrl:"http://127.0.0.1:11434/v1",name:"fake",apiKey:"",temperature:0,maxOutputTokens:128},
    embeddings:{baseUrl:"",model:"",apiKey:""},
    context:{maxTokens:2048,reserveOutputTokens:256,retrievalTokens:256,recentMessages:6,compactAtRatio:0.8},
    agent:{maxToolRounds:2,maxToolOutputChars:2000,allowShell:false,toolMode:"auto"},
    paths:{raw:path.join(root,"RAW"),wiki:path.join(root,"wiki"),aiOut:path.join(root,"AI_out"),
      state:path.join(root,"state"),workspace:root},
    mcp:{servers:{}},
    worker:{httpHost:"127.0.0.1",httpPort:4070,socketPath:path.join(root,"state","worker.sock"),
      allowRemote:false,tlsCertFile:"",tlsKeyFile:""},
    controlPlane:{enabled:false,serverUrl:"",displayName:"",syncIntervalMs:30000},
    computers:{enabled:false,rootDirectory:path.join(root,"computers"),requireRootless:true,
      defaultImage:"python:3.12-slim",allowedImages:["python:3.12-slim"],maxCpuCores:2,
      maxMemoryBytes:1024*1024*1024,maxPids:128},
  };
}

test("AgentRuntime persists sanitized tool-call arguments while executing the original scoped call",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-agent-runtime-redaction-"));
  const config=configFor(root);
  const db=new HarnessDB(config.paths.state);
  const originalArgs={to_agent_id:"agt_specialist",kind:"help_request",body:"KAGGLE_TOKEN="+credential};
  const calls:ToolCall[]=[{
    id:"call_send_message",type:"function",
    function:{name:"agent_send_message",arguments:JSON.stringify(originalArgs)},
  }];
  let providerCalls=0;
  const provider={
    model:"fake",
    async chat():Promise<ChatResponse>{
      providerCalls++;
      return providerCalls===1
        ?{content:null,toolCalls:calls,finishReason:"tool_calls"}
        :{content:"The specialist was contacted.",toolCalls:[],finishReason:"stop"};
    },
  };
  let executedArgs:Record<string,unknown>|undefined;
  const runtime=new AgentRuntime(config,db,provider as never,new MCPClientHub());
  const messageTool={
    definition:{type:"function" as const,function:{
      name:"agent_send_message",description:"Send a scoped Agent message.",
      parameters:{type:"object",properties:{to_agent_id:{type:"string"},kind:{type:"string"},body:{type:"string"}},required:["to_agent_id","kind","body"]},
    }},
    execute:async(args:Record<string,unknown>)=>{
      executedArgs={...args};
      return JSON.stringify({status:"delivered",message_id:"msg_01"});
    },
  };
  const options:AgentRunOptions={
    additionalTools:[messageTool],
    authorizeOperation:async(operation)=>{
      assert.equal(operation,"agent_send_message");
    },
    sanitizeToolArguments:(_operation,args)=>({
      ...args,body:String(args["body"]).split(credential).join("[REDACTED]"),
    }),
  };
  try{
    await Promise.all([config.paths.raw,config.paths.wiki,config.paths.aiOut].map(directory=>fs.mkdir(directory,{recursive:true})));
    await runtime.run("Ask the application-security specialist to review the authentication boundary.","run_redaction_01",options);
    assert.equal(providerCalls,2);
    assert.equal(executedArgs?.["body"],"KAGGLE_TOKEN="+credential,
      "the tool execution boundary receives the original input and must redact its network payload");
    const messages=db.getMessages("run_redaction_01").map(item=>item.message);
    const assistant=messages.find(message=>message.role==="assistant"&&message.tool_calls?.length);
    assert.ok(assistant,"assistant tool invocation should be retained for replay");
    const persistedArgs=JSON.parse(assistant.tool_calls![0]!.function.arguments) as Record<string,unknown>;
    assert.equal(persistedArgs["body"],"KAGGLE_TOKEN=[REDACTED]");
    assert.ok(!JSON.stringify(messages).includes(credential),"no raw tool argument credential may remain in session history");
  }finally{
    db.close();
    await fs.rm(root,{recursive:true,force:true});
  }
});
