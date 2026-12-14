import { randomUUID } from "node:crypto";
import type { ChatMessage, ChatResponse, ToolCall, ToolDefinition } from "../types.js";
import type {
  ModelProvider, ProviderChatRequest, ProviderDialect, ModelRunProvenance,
  WorkerModelAssignment, ProviderSecretResolver,
} from "./types.js";

type JsonRecord = Record<string,unknown>;

function abortSignal(input:ProviderChatRequest,timeoutMs:number):AbortSignal {
  const timeout=AbortSignal.timeout(timeoutMs);
  return input.signal ? AbortSignal.any([input.signal,timeout]) : timeout;
}

function messageText(value:unknown):string {
  if(typeof value==="string") return value;
  if(value===null || value===undefined) return "";
  if(Array.isArray(value)) {
    return value.map(item=>{
      if(!item || typeof item!=="object") return "";
      const record=item as JsonRecord;
      return typeof record["text"]==="string" ? record["text"] : "";
    }).join("");
  }
  return "";
}

function parseToolArguments(value:unknown):string {
  if(typeof value==="string") return value || "{}";
  try { return JSON.stringify(value ?? {}); } catch { return "{}"; }
}

function openAIMessages(messages:ChatMessage[]):JsonRecord[] {
  return messages.map(message=>({
    role:message.role,
    content:message.content,
    ...(message.name ? {name:message.name} : {}),
    ...(message.tool_call_id ? {tool_call_id:message.tool_call_id} : {}),
    ...(message.tool_calls?.length ? {tool_calls:message.tool_calls} : {}),
  }));
}

function openAITools(tools:ToolDefinition[]|undefined):JsonRecord[]|undefined {
  if(!tools?.length) return undefined;
  return tools.map(tool=>({
    type:"function",
    function:{
      name:tool.function.name,
      description:tool.function.description,
      parameters:tool.function.parameters,
    },
  }));
}

function normalizeOpenAIResponse(data:JsonRecord):ChatResponse {
  const choices=Array.isArray(data["choices"]) ? data["choices"] as JsonRecord[] : [];
  const choice=choices[0] ?? {};
  const message=(choice["message"] && typeof choice["message"]==="object") ? choice["message"] as JsonRecord : {};
  const rawCalls=Array.isArray(message["tool_calls"]) ? message["tool_calls"] as JsonRecord[] : [];
  const toolCalls:ToolCall[]=rawCalls.flatMap(raw=>{
    const fn=(raw["function"] && typeof raw["function"]==="object") ? raw["function"] as JsonRecord : {};
    if(typeof fn["name"]!=="string") return [];
    return [{
      id:typeof raw["id"]==="string" ? raw["id"] : "call_"+randomUUID(),
      type:"function" as const,
      function:{name:fn["name"],arguments:parseToolArguments(fn["arguments"])},
    }];
  });
  const usage=(data["usage"] && typeof data["usage"]==="object") ? data["usage"] as JsonRecord : {};
  return {
    content:typeof message["content"]==="string" ? message["content"] : null,
    toolCalls,
    finishReason:typeof choice["finish_reason"]==="string" ? choice["finish_reason"] : null,
    ...(Object.keys(usage).length ? {usage:{
      ...(typeof usage["prompt_tokens"]==="number" ? {promptTokens:usage["prompt_tokens"]} : {}),
      ...(typeof usage["completion_tokens"]==="number" ? {completionTokens:usage["completion_tokens"]} : {}),
      ...(typeof usage["total_tokens"]==="number" ? {totalTokens:usage["total_tokens"]} : {}),
    }} : {}),
  };
}

function parseResponseOutput(data:JsonRecord):ChatResponse {
  const output=Array.isArray(data["output"]) ? data["output"] as JsonRecord[] : [];
  const textParts:string[]=[];
  const toolCalls:ToolCall[]=[];
  for(const item of output) {
    if(item["type"]==="message" && Array.isArray(item["content"])) {
      for(const block of item["content"] as JsonRecord[]) {
        if(block["type"]==="output_text" && typeof block["text"]==="string") textParts.push(block["text"]);
      }
    }
    if(item["type"]==="function_call" && typeof item["name"]==="string") {
      toolCalls.push({
        id:typeof item["call_id"]==="string" ? item["call_id"] : typeof item["id"]==="string" ? item["id"] : "call_unknown",
        type:"function",
        function:{name:item["name"],arguments:parseToolArguments(item["arguments"])},
      });
    }
  }
  const usage=(data["usage"] && typeof data["usage"]==="object") ? data["usage"] as JsonRecord : {};
  return {
    content:typeof data["output_text"]==="string" ? data["output_text"] : textParts.join("") || null,
    toolCalls,
    finishReason:typeof data["status"]==="string" ? data["status"] : null,
    ...(Object.keys(usage).length ? {usage:{
      ...(typeof usage["input_tokens"]==="number" ? {promptTokens:usage["input_tokens"]} : {}),
      ...(typeof usage["output_tokens"]==="number" ? {completionTokens:usage["output_tokens"]} : {}),
      ...(typeof usage["total_tokens"]==="number" ? {totalTokens:usage["total_tokens"]} : {}),
    }} : {}),
  };
}

function anthropicMessages(messages:ChatMessage[]):{system:string;messages:JsonRecord[]} {
  const system:string[]=[];
  const result:JsonRecord[]=[];
  for(const message of messages) {
    if(message.role==="system") {
      if(message.content) system.push(message.content);
      continue;
    }
    if(message.role==="tool") {
      result.push({
        role:"user",
        content:[{type:"tool_result",tool_use_id:message.tool_call_id ?? "",content:message.content ?? ""}],
      });
      continue;
    }
    if(message.role==="assistant" && message.tool_calls?.length) {
      const blocks:JsonRecord[]=[];
      if(message.content) blocks.push({type:"text",text:message.content});
      for(const call of message.tool_calls) {
        let input:unknown={};
        try { input=JSON.parse(call.function.arguments); } catch { input={}; }
        blocks.push({type:"tool_use",id:call.id,name:call.function.name,input});
      }
      result.push({role:"assistant",content:blocks});
      continue;
    }
    result.push({role:message.role==="assistant"?"assistant":"user",content:message.content ?? ""});
  }
  return {system:system.join("\n\n"),messages:result};
}

function anthropicTools(tools:ToolDefinition[]|undefined):JsonRecord[]|undefined {
  if(!tools?.length) return undefined;
  return tools.map(tool=>({
    name:tool.function.name,
    description:tool.function.description,
    input_schema:tool.function.parameters,
  }));
}

function normalizeAnthropicResponse(data:JsonRecord):ChatResponse {
  const blocks=Array.isArray(data["content"]) ? data["content"] as JsonRecord[] : [];
  const text=blocks.filter(block=>block["type"]==="text").map(block=>typeof block["text"]==="string"?block["text"]:"").join("");
  const toolCalls:ToolCall[]=blocks.flatMap(block=>{
    if(block["type"]!=="tool_use" || typeof block["name"]!=="string") return [];
    return [{
      id:typeof block["id"]==="string"?block["id"]:"call_unknown",
      type:"function" as const,
      function:{name:block["name"],arguments:parseToolArguments(block["input"])},
    }];
  });
  const usage=(data["usage"] && typeof data["usage"]==="object") ? data["usage"] as JsonRecord : {};
  return {
    content:text || null,
    toolCalls,
    finishReason:typeof data["stop_reason"]==="string"?data["stop_reason"]:null,
    ...(Object.keys(usage).length ? {usage:{
      ...(typeof usage["input_tokens"]==="number"?{promptTokens:usage["input_tokens"]}:{}),
      ...(typeof usage["output_tokens"]==="number"?{completionTokens:usage["output_tokens"]}:{}),
    }} : {}),
  };
}

async function readSSE(response:Response,onEvent:(event:string,data:string)=>void):Promise<void> {
  if(!response.body) throw new Error("Provider streaming response had no body.");
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let buffer="";
  while(true) {
    const part=await reader.read();
    buffer+=decoder.decode(part.value,{stream:!part.done});
    let boundary=buffer.indexOf("\n\n");
    while(boundary>=0) {
      const packet=buffer.slice(0,boundary).replace(/\r/g,"");
      buffer=buffer.slice(boundary+2);
      let event="message";
      const data:string[]=[];
      for(const line of packet.split("\n")) {
        if(line.startsWith("event:")) event=line.slice(6).trim();
        if(line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if(data.length) onEvent(event,data.join("\n"));
      boundary=buffer.indexOf("\n\n");
    }
    if(part.done) {
      if(buffer.trim()) {
        const packet=buffer.replace(/\r/g,"");
        let event="message";
        const data:string[]=[];
        for(const line of packet.split("\n")) {
          if(line.startsWith("event:")) event=line.slice(6).trim();
          if(line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if(data.length) onEvent(event,data.join("\n"));
      }
      break;
    }
  }
}

abstract class BaseProvider implements ModelProvider {
  constructor(
    readonly model:string,
    readonly dialect:ProviderDialect,
    protected readonly baseUrl:string,
    protected readonly apiKey:string,
    readonly provenance?:ModelRunProvenance,
    protected readonly timeoutMs=180000,
  protected readonly retryLimit=2,
  ) {}

  protected abstract requestBody(input:ProviderChatRequest,stream:boolean):JsonRecord;
  protected abstract headers():Record<string,string>;
  protected abstract endpoint():string;
  protected abstract normalize(data:JsonRecord):ChatResponse;
  protected abstract stream(input:ProviderChatRequest,onTextDelta:(delta:string)=>void):Promise<ChatResponse>;

  protected async fetchResponse(input:ProviderChatRequest,stream:boolean):Promise<Response> {
    const signal=abortSignal(input,this.timeoutMs);
    let lastError:unknown;
    for(let attempt=0;attempt<=this.retryLimit;attempt++) {
      if(signal.aborted) throw signal.reason ?? new Error("Model provider request was cancelled.");
      try {
        const response=await fetch(this.endpoint(),{
          method:"POST",headers:this.headers(),
          body:JSON.stringify(this.requestBody(input,stream)),
          signal,redirect:"error",
        });
        if(response.ok || (response.status<500 && response.status!==429) || attempt===this.retryLimit) return response;
        await response.body?.cancel().catch(()=>undefined);
        lastError=new Error("Transient provider HTTP status "+response.status+".");
      } catch(error) {
        if(signal.aborted) throw signal.reason ?? error;
        lastError=error;
        if(attempt===this.retryLimit) break;
      }
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>{signal.removeEventListener("abort",onAbort);resolve();},Math.min(2000,250*(2**attempt)));
        const onAbort=()=>{clearTimeout(timer);signal.removeEventListener("abort",onAbort);reject(signal.reason ?? new Error("Provider request cancelled."));};
        signal.addEventListener("abort",onAbort,{once:true});
      });
    }
    throw new Error("Model provider request failed after bounded retries: "+(lastError instanceof Error?lastError.message:"network error"));
  }

  async chat(input:ProviderChatRequest):Promise<ChatResponse> {
    const response=await this.fetchResponse(input,false);
    if(!response.ok) {
      await response.body?.cancel().catch(()=>undefined);
      throw new Error("Model provider request failed with HTTP "+response.status+".");
    }
    const payload:unknown=await response.json();
    if(!payload || typeof payload!=="object") throw new Error("Model provider returned an invalid response.");
    return this.normalize(payload as JsonRecord);
  }

  streamChat(input:ProviderChatRequest,onTextDelta:(delta:string)=>void):Promise<ChatResponse> {
    return this.stream(input,onTextDelta);
  }
}

export class OpenAIChatCompletionsAdapter extends BaseProvider {
  constructor(model:string,baseUrl:string,apiKey:string,provenance?:ModelRunProvenance,timeoutMs=180000,retryLimit=2) {
    super(model,"openai_chat_completions",baseUrl,apiKey,provenance,timeoutMs,retryLimit);
  }
  protected endpoint():string { return this.baseUrl.replace(/\/$/,"")+"/chat/completions"; }
  protected headers():Record<string,string> {
    return {"content-type":"application/json",...(this.apiKey?{authorization:"Bearer "+this.apiKey}:{})};
  }
  protected requestBody(input:ProviderChatRequest,stream:boolean):JsonRecord {
    return {
      model:input.model ?? this.model,messages:openAIMessages(input.messages),
      ...(openAITools(input.tools)?{tools:openAITools(input.tools),tool_choice:input.tool_choice ?? "auto"}:{}),
      ...(input.temperature!==undefined?{temperature:input.temperature}:{}),
      ...(input.max_tokens!==undefined?{max_tokens:input.max_tokens}:{}),
      stream,
    };
  }
  protected normalize(data:JsonRecord):ChatResponse { return normalizeOpenAIResponse(data); }
  protected async stream(input:ProviderChatRequest,onTextDelta:(delta:string)=>void):Promise<ChatResponse> {
    const response=await this.fetchResponse(input,true);
    if(!response.ok) { await response.body?.cancel().catch(()=>undefined);throw new Error("Model stream failed with HTTP "+response.status+"."); }
    let content="",finishReason:string|null=null;
    const calls=new Map<number,{id:string;name:string;arguments:string}>();
    let usage:JsonRecord|undefined;
    await readSSE(response,(event,data)=>{
      if(data==="[DONE]") return;
      let chunk:JsonRecord;
      try { chunk=JSON.parse(data) as JsonRecord; } catch { return; }
      const choices=Array.isArray(chunk["choices"])?chunk["choices"] as JsonRecord[]:[];
      const choice=choices[0]??{};
      const delta=(choice["delta"] && typeof choice["delta"]==="object")?choice["delta"] as JsonRecord:{};
      if(typeof delta["content"]==="string") { content+=delta["content"];onTextDelta(delta["content"]); }
      if(Array.isArray(delta["tool_calls"])) for(const raw of delta["tool_calls"] as JsonRecord[]) {
        const index=typeof raw["index"]==="number"?raw["index"]:0;
        const call=calls.get(index)??{id:"",name:"",arguments:""};
        if(typeof raw["id"]==="string") call.id=raw["id"];
        const fn=raw["function"]&&typeof raw["function"]==="object"?raw["function"] as JsonRecord:{};
        if(typeof fn["name"]==="string") call.name+=fn["name"];
        if(typeof fn["arguments"]==="string") call.arguments+=fn["arguments"];
        calls.set(index,call);
      }
      if(typeof choice["finish_reason"]==="string") finishReason=choice["finish_reason"];
      if(chunk["usage"]&&typeof chunk["usage"]==="object") usage=chunk["usage"] as JsonRecord;
    });
    const toolCalls:ToolCall[]=[...calls.values()].filter(call=>call.name).map(call=>({
      id:call.id||"call_stream",type:"function",function:{name:call.name,arguments:call.arguments||"{}"},
    }));
    return normalizeOpenAIResponse({
      choices:[{message:{content:content||null,tool_calls:toolCalls.map(call=>({id:call.id,function:call.function}))},finish_reason:finishReason}],
      ...(usage?{usage}:{}),
    });
  }
}

export class OpenAIResponsesAdapter extends BaseProvider {
  constructor(model:string,baseUrl:string,apiKey:string,provenance?:ModelRunProvenance,timeoutMs=180000,retryLimit=2) {
    super(model,"openai_responses",baseUrl,apiKey,provenance,timeoutMs,retryLimit);
  }
  protected endpoint():string { return this.baseUrl.replace(/\/$/,"")+"/responses"; }
  protected headers():Record<string,string> { return {"content-type":"application/json",...(this.apiKey?{authorization:"Bearer "+this.apiKey}:{})}; }
  protected requestBody(input:ProviderChatRequest,stream:boolean):JsonRecord {
    const tools=input.tools?.map(tool=>({type:"function",name:tool.function.name,description:tool.function.description,parameters:tool.function.parameters})) ?? [];
    const items:JsonRecord[]=[];
    for(const message of input.messages) {
      if(message.role==="assistant" && message.tool_calls?.length) {
        for(const call of message.tool_calls) items.push({type:"function_call",call_id:call.id,name:call.function.name,arguments:call.function.arguments});
      } else if(message.role==="tool") {
        items.push({type:"function_call_output",call_id:message.tool_call_id ?? "",output:message.content ?? ""});
      } else {
        items.push({
          role:message.role,
          content:message.content ?? "",
        });
      }
    }
    return {
      model:input.model ?? this.model,input:items,
      ...(tools.length?{tools,tool_choice:input.tool_choice ?? "auto"}:{}),
      ...(input.temperature!==undefined?{temperature:input.temperature}:{}),
      ...(input.max_tokens!==undefined?{max_output_tokens:input.max_tokens}:{}),
      stream,
    };
  }
  protected normalize(data:JsonRecord):ChatResponse { return parseResponseOutput(data); }
  protected async stream(input:ProviderChatRequest,onTextDelta:(delta:string)=>void):Promise<ChatResponse> {
    const response=await this.fetchResponse(input,true);
    if(!response.ok) { await response.body?.cancel().catch(()=>undefined);throw new Error("Model stream failed with HTTP "+response.status+"."); }
    let content="",status:string|null=null;
    const calls=new Map<number,{callId:string;name:string;arguments:string}>();
    let usage:JsonRecord|undefined;
    await readSSE(response,(_event,data)=>{
      let item:JsonRecord;
      try { item=JSON.parse(data) as JsonRecord; } catch { return; }
      const type=String(item["type"]??"");
      if(type==="response.output_text.delta" && typeof item["delta"]==="string") { content+=item["delta"];onTextDelta(item["delta"]); }
      if(type==="response.output_item.added" && item["item"]&&typeof item["item"]==="object") {
        const output=item["item"] as JsonRecord;
        if(output["type"]==="function_call") {
          const index=typeof item["output_index"]==="number"?item["output_index"]:calls.size;
          calls.set(index,{
            callId:String(output["call_id"]??output["id"]??""),
            name:String(output["name"]??""),
            arguments:typeof output["arguments"]==="string"?output["arguments"]:"",
          });
        }
      }
      if(type==="response.function_call_arguments.delta" && typeof item["delta"]==="string") {
        const index=typeof item["output_index"]==="number"?item["output_index"]:0;
        const call=calls.get(index);
        if(call) call.arguments+=item["delta"];
      }
      if(type==="response.function_call_arguments.done" && typeof item["arguments"]==="string") {
        const index=typeof item["output_index"]==="number"?item["output_index"]:0;
        const call=calls.get(index);
        if(call) call.arguments=item["arguments"];
      }
      if(type==="response.completed" && item["response"]&&typeof item["response"]==="object") {
        const result=item["response"] as JsonRecord;
        status=typeof result["status"]==="string"?result["status"]:null;
        if(result["usage"]&&typeof result["usage"]==="object") usage=result["usage"] as JsonRecord;
      }
    });
    const toolCalls:ToolCall[]=[...calls.values()].filter(call=>call.name).map(call=>({
      id:call.callId||"call_response",type:"function",function:{name:call.name,arguments:call.arguments||"{}"},
    }));
    return parseResponseOutput({
      output:[
        {type:"message",content:[{type:"output_text",text:content}]},
        ...toolCalls.map(call=>({type:"function_call",call_id:call.id,name:call.function.name,arguments:call.function.arguments})),
      ],status,...(usage?{usage}:{}),
    });
  }
}

export class AnthropicMessagesAdapter extends BaseProvider {
  constructor(model:string,baseUrl:string,apiKey:string,private readonly apiVersion="2023-06-01",provenance?:ModelRunProvenance,timeoutMs=180000,retryLimit=2) {
    super(model,"anthropic_messages",baseUrl,apiKey,provenance,timeoutMs,retryLimit);
  }
  protected endpoint():string { return this.baseUrl.replace(/\/$/,"")+"/messages"; }
  protected headers():Record<string,string> {
    return {"content-type":"application/json","x-api-key":this.apiKey,"anthropic-version":this.apiVersion};
  }
  protected requestBody(input:ProviderChatRequest,stream:boolean):JsonRecord {
    const conversation=anthropicMessages(input.messages);
    return {
      model:input.model ?? this.model,messages:conversation.messages,
      ...(conversation.system?{system:conversation.system}:{}),
      max_tokens:input.max_tokens ?? 1024,
      ...(input.temperature!==undefined?{temperature:input.temperature}:{}),
      ...(anthropicTools(input.tools)?{tools:anthropicTools(input.tools)}:{}),
      stream,
    };
  }
  protected normalize(data:JsonRecord):ChatResponse { return normalizeAnthropicResponse(data); }
  protected async stream(input:ProviderChatRequest,onTextDelta:(delta:string)=>void):Promise<ChatResponse> {
    const response=await this.fetchResponse(input,true);
    if(!response.ok) { await response.body?.cancel().catch(()=>undefined);throw new Error("Model stream failed with HTTP "+response.status+"."); }
    let text="",stopReason:string|null=null;
    const blocks=new Map<number,{id:string;name:string;json:string}>();
    let usage:JsonRecord={};
    await readSSE(response,(event,data)=>{
      let item:JsonRecord;
      try { item=JSON.parse(data) as JsonRecord; } catch { return; }
      const type=String(item["type"]??event);
      if(type==="content_block_start" && item["content_block"]&&typeof item["content_block"]==="object") {
        const block=item["content_block"] as JsonRecord;
        const index=typeof item["index"]==="number"?item["index"]:0;
        if(block["type"]==="tool_use") blocks.set(index,{id:String(block["id"]??""),name:String(block["name"]??""),json:""});
      }
      if(type==="content_block_delta" && item["delta"]&&typeof item["delta"]==="object") {
        const delta=item["delta"] as JsonRecord;
        if(delta["type"]==="text_delta" && typeof delta["text"]==="string") { text+=delta["text"];onTextDelta(delta["text"]); }
        if(delta["type"]==="input_json_delta" && typeof delta["partial_json"]==="string") {
          const index=typeof item["index"]==="number"?item["index"]:0;
          const block=blocks.get(index);if(block) block.json+=delta["partial_json"];
        }
      }
      if(type==="message_delta" && item["delta"]&&typeof item["delta"]==="object") {
        const delta=item["delta"] as JsonRecord;
        if(typeof delta["stop_reason"]==="string") stopReason=delta["stop_reason"];
        if(item["usage"]&&typeof item["usage"]==="object") usage={...usage,...item["usage"] as JsonRecord};
      }
      if(type==="message_start" && item["message"]&&typeof item["message"]==="object") {
        const message=item["message"] as JsonRecord;
        if(message["usage"]&&typeof message["usage"]==="object") usage={...usage,...message["usage"] as JsonRecord};
      }
    });
    const calls:ToolCall[]=[...blocks.values()].filter(block=>block.name).map(block=>({
      id:block.id||"tool_unknown",type:"function",function:{name:block.name,arguments:block.json||"{}"},
    }));
    return normalizeAnthropicResponse({
      content:[{type:"text",text},...calls.map(call=>({
        type:"tool_use",id:call.id,name:call.function.name,
        input:(()=>{try{return JSON.parse(call.function.arguments);}catch{return {};}})(),
      }))],
      stop_reason:stopReason,...(Object.keys(usage).length?{usage}:{}),
    });
  }
}

export async function createAssignedModelProvider(
  assignment:WorkerModelAssignment,
  secretResolver?:ProviderSecretResolver,
  signal?:AbortSignal,
):Promise<ModelProvider> {
  let credential="";
  if(assignment.secret_ref_id) {
    if(!secretResolver) throw new Error("Assigned model requires a protected secret resolver; refusing to use an unresolved credential.");
    credential=await secretResolver.resolve(assignment.secret_ref_id,{
      workerId:assignment.worker_id,modelProfileId:assignment.profile_id,purpose:"model_provider",
    },signal);
    if(!credential) throw new Error("Protected provider credential resolution returned an empty value.");
  }
  const provenance:ModelRunProvenance={
    model_profile_id:assignment.profile_id,
    model_profile_revision:assignment.profile_revision,
    provider_connection_id:assignment.provider_connection_id,
    provider_dialect:assignment.provider_dialect,
    provider_model_id:assignment.provider_model_id,
  };
  const timeout=Math.max(1000,Math.min(assignment.timeout_seconds*1000,600000));
  const withProfileDefaults=(input:ProviderChatRequest):ProviderChatRequest=>{
    if(assignment.capabilities.tool_calling==="none" && input.tools?.length) {
      throw new Error("Assigned model profile does not support native tool calling.");
    }
    const temperature=input.temperature ?? assignment.generation_defaults?.["temperature"];
    return {
      ...input,
      model:assignment.provider_model_id,
      max_tokens:Math.min(input.max_tokens ?? assignment.output_limit_tokens,assignment.output_limit_tokens),
      ...(temperature!==undefined?{temperature}:{}),
    };
  };
  let adapter:ModelProvider;
  switch(assignment.provider_dialect) {
    case "openai_chat_completions":
      adapter=new OpenAIChatCompletionsAdapter(assignment.provider_model_id,assignment.base_url,credential,provenance,timeout,assignment.retry_limit);
      break;
    case "openai_responses":
      adapter=new OpenAIResponsesAdapter(assignment.provider_model_id,assignment.base_url,credential,provenance,timeout,assignment.retry_limit);
      break;
    case "anthropic_messages":
      adapter=new AnthropicMessagesAdapter(assignment.provider_model_id,assignment.base_url,credential,assignment.api_version?.trim() || "2023-06-01",provenance,timeout,assignment.retry_limit);
      break;
    case "openai_compatible":
      adapter=new OpenAIChatCompletionsAdapter(assignment.provider_model_id,assignment.base_url,credential,{
        ...provenance,provider_dialect:"openai_compatible",
      },timeout,assignment.retry_limit);
      break;
    default: {
      const exhaustive:never=assignment.provider_dialect;
      throw new Error("Unsupported provider dialect: "+String(exhaustive));
    }
  }
  // Enforce profile limits at the provider boundary. Runs pin this immutable wrapper.
  return {
    model:assignment.provider_model_id,
    provenance,
    chat:async(input)=>adapter.chat(withProfileDefaults(input)),
    ...(assignment.capabilities.streaming && adapter.streamChat ? {
      streamChat:async(input,onDelta)=>adapter.streamChat!(withProfileDefaults(input),onDelta),
    } : {}),
  };
}
