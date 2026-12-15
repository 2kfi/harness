import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface OutboundAgentMessage {
  from_agent_id:string;
  to_agent_id:string;
  kind:string;
  body:string;
  assignment_id?:string;
  run_id?:string;
  workspace_id?:string;
  artifact_ids?:string[];
  idempotency_key:string;
}

interface QueueEntry {
  message:OutboundAgentMessage;
  queued_at:string;
  status:"pending"|"failed";
  last_error_code?:string;
  last_error_message?:string;
}

interface QueueFile {
  version:1;
  entries:QueueEntry[];
}

const MAX_ENTRIES=1000;
const MAX_BYTES=8*1024*1024;

function isTransient(error:unknown):boolean {
  if(error&&typeof error==="object"&&"status" in error){
    const status=(error as {status?:unknown}).status;
    return typeof status==="number"&&(status===0||status===408||status===429||status>=500);
  }
  return true;
}

export class WorkerMessageOutbox {
  private operations:Promise<void>=Promise.resolve();

  constructor(private readonly filePath:string) {}

  private serialize<T>(operation:()=>Promise<T>):Promise<T> {
    const result=this.operations.then(operation,operation);
    this.operations=result.then(()=>undefined,()=>undefined);
    return result;
  }

  private async read():Promise<QueueFile> {
    try{
      const raw=await fs.readFile(this.filePath,"utf8");
      const parsed:unknown=JSON.parse(raw);
      if(!parsed||typeof parsed!=="object")throw new Error("Invalid Worker message outbox.");
      const value=parsed as Record<string,unknown>;
      if(value["version"]!==1||!Array.isArray(value["entries"])||value["entries"].length>MAX_ENTRIES){
        throw new Error("Worker message outbox has an unsupported or invalid format.");
      }
      for(const rawEntry of value["entries"]){
        if(!rawEntry||typeof rawEntry!=="object")throw new Error("Worker message outbox contains an invalid entry.");
        const entry=rawEntry as Record<string,unknown>;
        const message=entry["message"];
        if((entry["status"]!=="pending"&&entry["status"]!=="failed")||!message||typeof message!=="object"||
          typeof (message as Record<string,unknown>)["idempotency_key"]!=="string"||
          typeof (message as Record<string,unknown>)["from_agent_id"]!=="string"||
          typeof (message as Record<string,unknown>)["to_agent_id"]!=="string"||
          typeof (message as Record<string,unknown>)["body"]!=="string"){
          throw new Error("Worker message outbox contains an invalid entry.");
        }
      }
      return value as unknown as QueueFile;
    }catch(error){
      if((error as NodeJS.ErrnoException).code==="ENOENT")return {version:1,entries:[]};
      throw error;
    }
  }

  private async write(value:QueueFile):Promise<void> {
    const directory=path.dirname(this.filePath);
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    await fs.chmod(directory,0o700).catch(()=>undefined);
    const contents=JSON.stringify(value,null,2)+"\n";
    if(Buffer.byteLength(contents,"utf8")>MAX_BYTES)throw new Error("Worker message outbox exceeds its durable size limit.");
    const temporary=this.filePath+"."+randomUUID()+".tmp";
    await fs.writeFile(temporary,contents,{flag:"wx",mode:0o600});
    await fs.chmod(temporary,0o600).catch(()=>undefined);
    try{await fs.rename(temporary,this.filePath);}
    catch(error){await fs.rm(temporary,{force:true}).catch(()=>undefined);throw error;}
  }

  async enqueue(message:OutboundAgentMessage):Promise<{queued:boolean;pending:number}> {
    if(!message.idempotency_key||message.body.length>8000||!message.from_agent_id||!message.to_agent_id){
      throw new Error("Outbound Agent message is invalid or exceeds its bounds.");
    }
    return this.serialize(async()=>{
      const queue=await this.read();
      if(queue.entries.some(entry=>entry.message.idempotency_key===message.idempotency_key)){
        return {queued:false,pending:queue.entries.filter(entry=>entry.status==="pending").length};
      }
      if(queue.entries.length>=MAX_ENTRIES)throw new Error("Worker message outbox is full; refusing to discard older messages.");
      queue.entries.push({message:{...message},queued_at:new Date().toISOString(),status:"pending"});
      await this.write(queue);
      return {queued:true,pending:queue.entries.filter(entry=>entry.status==="pending").length};
    });
  }

  async flush(send:(message:OutboundAgentMessage)=>Promise<unknown>):Promise<{sent:number;failed:number;pending:number}> {
    return this.serialize(async()=>{
      const queue=await this.read();
      let sent=0;
      let failed=queue.entries.filter(entry=>entry.status==="failed").length;
      for(let index=0;index<queue.entries.length;){
        const entry=queue.entries[index]!;
        if(entry.status==="failed"){index++;continue;}
        try{
          await send(entry.message);
          queue.entries.splice(index,1);
          sent++;
          await this.write(queue);
        }catch(error){
          const code=error&&typeof error==="object"&&"code" in error&&typeof (error as {code?:unknown}).code==="string"
            ?(error as {code:string}).code:"OUTBOX_DELIVERY_FAILED";
          const message=error instanceof Error?error.message:"Message delivery failed.";
          if(isTransient(error)){
            await this.write(queue);
            break;
          }
          entry.status="failed";
          entry.last_error_code=code.slice(0,96);
          entry.last_error_message=message.slice(0,300);
          failed++;
          index++;
          await this.write(queue);
        }
      }
      return {sent,failed,pending:queue.entries.filter(entry=>entry.status==="pending").length};
    });
  }

  async snapshot():Promise<{pending:number;failed:number}> {
    return this.serialize(async()=>{
      const queue=await this.read();
      return {
        pending:queue.entries.filter(entry=>entry.status==="pending").length,
        failed:queue.entries.filter(entry=>entry.status==="failed").length,
      };
    });
  }
}
