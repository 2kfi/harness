import test from "node:test";
import assert from "node:assert/strict";
import {
  AnthropicMessagesAdapter,
  OpenAIChatCompletionsAdapter,
  OpenAIResponsesAdapter,
  createAssignedModelProvider,
} from "../src/providers/adapters.js";
import type { ProviderChatRequest, WorkerModelAssignment } from "../src/providers/types.js";

const request:ProviderChatRequest={
  messages:[
    {role:"system",content:"Be precise."},
    {role:"user",content:"Say hello."},
  ],
  max_tokens:900,
  temperature:0.2,
};

function withFetch<T>(fake:(input:RequestInfo|URL,init?:RequestInit)=>Promise<Response>,run:()=>Promise<T>):Promise<T> {
  const original=globalThis.fetch;
  globalThis.fetch=fake as typeof fetch;
  return run().finally(()=>{globalThis.fetch=original;});
}

test("OpenAI Chat Completions adapter normalizes text, tool calls, usage, and uses bearer auth",async()=>{
  let captured:{url:string;init:RequestInit|undefined}|undefined;
  const result=await withFetch(async(input,init)=>{
    captured={url:String(input),init};
    return new Response(JSON.stringify({
      choices:[{message:{
        content:"Checking the result.",
        tool_calls:[{id:"call_1",type:"function",function:{name:"lookup",arguments:'{"q":"hello"}'}}],
      },finish_reason:"tool_calls"}],
      usage:{prompt_tokens:14,completion_tokens:7,total_tokens:21},
    }),{status:200,headers:{"content-type":"application/json"}});
  },async()=>{
    const adapter=new OpenAIChatCompletionsAdapter("gpt-test","https://provider.example/v1","test-secret");
    return adapter.chat({...request,tools:[{type:"function",function:{name:"lookup",description:"Look up data",parameters:{type:"object"}}}]});
  });
  assert.equal(captured?.url,"https://provider.example/v1/chat/completions");
  assert.equal((captured?.init?.headers as Record<string,string>)["authorization"],"Bearer test-secret");
  const sent=JSON.parse(String(captured?.init?.body)) as Record<string,unknown>;
  assert.equal(sent["stream"],false);
  assert.equal(result.content,"Checking the result.");
  assert.equal(result.toolCalls[0]?.function.name,"lookup");
  assert.equal(result.usage?.promptTokens,14);
  assert.equal(result.usage?.totalTokens,21);
});

test("OpenAI Responses adapter serializes tool results and parses function calls",async()=>{
  let body:Record<string,unknown>={};
  const result=await withFetch(async(_input,init)=>{
    body=JSON.parse(String(init?.body)) as Record<string,unknown>;
    return new Response(JSON.stringify({
      status:"completed",
      output:[
        {type:"message",content:[{type:"output_text",text:"I found it."}]},
        {type:"function_call",id:"fc_1",call_id:"call_1",name:"lookup",arguments:'{"q":"docs"}'},
      ],
      usage:{input_tokens:17,output_tokens:9},
    }),{status:200,headers:{"content-type":"application/json"}});
  },async()=>{
    const adapter=new OpenAIResponsesAdapter("responses-model","https://openai.example/v1","key");
    return adapter.chat({
      messages:[
        {role:"user",content:"Find docs."},
        {role:"assistant",content:null,tool_calls:[{id:"call_0",type:"function",function:{name:"lookup",arguments:'{"q":"docs"}'}}]},
        {role:"tool",tool_call_id:"call_0",name:"lookup",content:"Found two documents."},
      ],
      tools:[{type:"function",function:{name:"lookup",description:"Search",parameters:{type:"object"}}}],
    });
  });
  assert.equal(String(body["input"] && (body["input"] as Array<Record<string,unknown>>)[2]?.["type"]),"function_call_output");
  assert.equal(result.content,"I found it.");
  assert.equal(result.toolCalls[0]?.id,"call_1");
  assert.equal(result.usage?.promptTokens,17);
});

test("Anthropic Messages adapter separates system, maps tool calls, and uses native headers",async()=>{
  let captured:{url:string;headers:Record<string,string>;body:Record<string,unknown>}|undefined;
  const result=await withFetch(async(input,init)=>{
    captured={
      url:String(input),
      headers:init?.headers as Record<string,string>,
      body:JSON.parse(String(init?.body)) as Record<string,unknown>,
    };
    return new Response(JSON.stringify({
      stop_reason:"tool_use",
      content:[
        {type:"text",text:"I will search."},
        {type:"tool_use",id:"toolu_1",name:"lookup",input:{q:"reference"}},
      ],
      usage:{input_tokens:22,output_tokens:5},
    }),{status:200,headers:{"content-type":"application/json"}});
  },async()=>{
    const adapter=new AnthropicMessagesAdapter("claude-test","https://api.anthropic.com/v1","anthropic-secret");
    return adapter.chat({
      messages:[
        {role:"system",content:"Be precise."},
        {role:"user",content:"Find a reference."},
      ],
      tools:[{type:"function",function:{name:"lookup",description:"Search",parameters:{type:"object"}}}],
    });
  });
  assert.equal(captured?.url,"https://api.anthropic.com/v1/messages");
  assert.equal(captured?.headers["x-api-key"],"anthropic-secret");
  assert.equal(captured?.headers["anthropic-version"],"2023-06-01");
  assert.equal(captured?.body["system"],"Be precise.");
  assert.equal(result.content,"I will search.");
  assert.equal(result.toolCalls[0]?.function.arguments,'{"q":"reference"}');
  assert.equal(result.usage?.completionTokens,5);
});

test("all three API dialect adapters stream text and preserve tool-call data",async()=>{
  const chunks:string[]=[];
  await withFetch(async()=>{
    const body=[
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"world."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_s","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    return new Response(body,{status:200,headers:{"content-type":"text/event-stream"}});
  },async()=>{
    const adapter=new OpenAIChatCompletionsAdapter("m","https://provider.example/v1","");
    const response=await adapter.streamChat(request,delta=>chunks.push(delta));
    assert.equal(response.content,"Hello world.");
    assert.equal(response.toolCalls[0]?.function.name,"lookup");
  });
  assert.deepEqual(chunks,["Hello ","world."]);

  const responseChunks:string[]=[];
  await withFetch(async()=>{
    return new Response([
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Response "}' ,
      "",
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"stream"}',
      "",
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":3}}}',
      "",
    ].join("\n"),{status:200,headers:{"content-type":"text/event-stream"}});
  },async()=>{
    const adapter=new OpenAIResponsesAdapter("m","https://provider.example/v1","");
    const response=await adapter.streamChat(request,delta=>responseChunks.push(delta));
    assert.equal(response.content,"Response stream");
    assert.equal(response.usage?.completionTokens,3);
  });
  assert.deepEqual(responseChunks,["Response ","stream"]);

  const anthropicChunks:string[]=[];
  await withFetch(async()=>{
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":4}}}',
      "",
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude stream"}}',
      "",
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
      "",
      'event: message_stop\ndata: {"type":"message_stop"}',
      "",
    ].join("\n"),{status:200,headers:{"content-type":"text/event-stream"}});
  },async()=>{
    const adapter=new AnthropicMessagesAdapter("m","https://api.anthropic.com/v1","key");
    const response=await adapter.streamChat(request,delta=>anthropicChunks.push(delta));
    assert.equal(response.content,"Claude stream");
    assert.equal(response.finishReason,"end_turn");
    assert.equal(response.usage?.promptTokens,4);
  });
  assert.deepEqual(anthropicChunks,["Claude stream"]);
});

const localAssignment:WorkerModelAssignment={
  worker_id:"wrk_test",
  profile_id:"mdl_local",
  profile_revision:"3",
  profile_name:"Local Test",
  provider_connection_id:"prv_local",
  provider_family:"openai_compatible",
  provider_dialect:"openai_compatible",
  provider_model_id:"qwen-local",
  base_url:"http://127.0.0.1:11434/v1",
  context_window_tokens:8192,
  output_limit_tokens:512,
  capabilities:{streaming:false,tool_calling:"native",structured_output:true,max_context_tokens:8192,max_output_tokens:512},
  timeout_seconds:90,
  retry_limit:1,
  generation_defaults:{temperature:0.1},
};

test("assigned provider pins model ID and enforces declared output limits",async()=>{
  let body:Record<string,unknown>={};
  const provider=await createAssignedModelProvider(localAssignment);
  await withFetch(async(_input,init)=>{
    body=JSON.parse(String(init?.body)) as Record<string,unknown>;
    return new Response(JSON.stringify({choices:[{message:{content:"ok"},finish_reason:"stop"}]}),{
      status:200,headers:{"content-type":"application/json"},
    });
  },async()=>{
    await provider.chat({...request,model:"caller-selected-model",max_tokens:900});
  });
  assert.equal(body["model"],"qwen-local");
  assert.equal(body["max_tokens"],512);
  assert.equal(body["temperature"],0.2);
  assert.equal(provider.provenance?.model_profile_revision,"3");
  assert.equal(provider.streamChat,undefined);
});

test("secret-backed assignment fails closed without a scoped resolver and never accepts plaintext",async()=>{
  const assignment={...localAssignment,secret_ref_id:"sec_provider_ref"};
  await assert.rejects(()=>createAssignedModelProvider(assignment),/protected secret resolver/);
  let scope:unknown;
  const provider=await createAssignedModelProvider(assignment,{
    async resolve(ref,requestScope) {
      assert.equal(ref,"sec_provider_ref");
      scope=requestScope;
      return "credential-only-in-memory";
    },
  });
  assert.deepEqual(scope,{workerId:"wrk_test",modelProfileId:"mdl_local",purpose:"model_provider"});
  await withFetch(async(_input,init)=>{
    const headers=init?.headers as Record<string,string>;
    assert.equal(headers["authorization"],"Bearer credential-only-in-memory");
    return new Response(JSON.stringify({choices:[{message:{content:"authenticated"},finish_reason:"stop"}]}),{
      status:200,headers:{"content-type":"application/json"},
    });
  },async()=>{await provider.chat(request);});
});

test("OpenAI Responses streaming assembles multiple independent function calls",async()=>{
  await withFetch(async()=>{
    return new Response([
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_a","call_id":"call_a","name":"lookup"}}',
      "",
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_b","call_id":"call_b","name":"read_file"}}',
      "",
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"q\\":\\"one\\"}"}',
      "",
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"path\\":\\"README.md\\"}"}',
      "",
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}',
    ].join("\\n"),{status:200,headers:{"content-type":"text/event-stream"}});
  },async()=>{
    const adapter=new OpenAIResponsesAdapter("m","https://provider.example/v1","");
    const response=await adapter.streamChat(request,()=>undefined);
    assert.equal(response.toolCalls.length,2);
    assert.deepEqual(response.toolCalls.map(call=>call.function.name),["lookup","read_file"]);
    assert.deepEqual(response.toolCalls.map(call=>JSON.parse(call.function.arguments)),[
      {q:"one"},{path:"README.md"},
    ]);
  });
});

test("provider retries transient responses only up to the profile limit",async()=>{
  let attempts=0;
  const provider=await createAssignedModelProvider({...localAssignment,retry_limit:2});
  await withFetch(async()=>{
    attempts++;
    if(attempts<3) return new Response("temporary",{status:503});
    return new Response(JSON.stringify({choices:[{message:{content:"recovered"},finish_reason:"stop"}]}),{
      status:200,headers:{"content-type":"application/json"},
    });
  },async()=>{
    const result=await provider.chat(request);
    assert.equal(result.content,"recovered");
  });
  assert.equal(attempts,3);

  attempts=0;
  const noRetry=await createAssignedModelProvider({...localAssignment,retry_limit:0});
  await withFetch(async()=>{
    attempts++;
    return new Response("unavailable",{status:503});
  },async()=>{
    await assert.rejects(()=>noRetry.chat(request),/HTTP 503/);
  });
  assert.equal(attempts,1);
});

test("profiles without native tool calling reject tools rather than pretending support",async()=>{
  const provider=await createAssignedModelProvider({
    ...localAssignment,
    capabilities:{...localAssignment.capabilities,tool_calling:"none"},
  });
  await assert.rejects(()=>provider.chat({
    ...request,
    tools:[{type:"function",function:{name:"lookup",description:"Search",parameters:{type:"object"}}}],
  }),/does not support native tool calling/);
});
