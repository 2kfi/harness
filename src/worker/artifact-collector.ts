import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface CollectedWorkArtifact {
  name:string;
  media_type:string;
  relative_path:string;
  checksum_sha256:string;
  size_bytes:number;
  content:Buffer;
}

const MAX_FILES=100;
const MAX_FILE_BYTES=32*1024*1024;
const MAX_TOTAL_BYTES=64*1024*1024;

function within(parent:string,child:string):boolean {
  const relative=path.relative(path.resolve(parent),path.resolve(child));
  return relative===""||(!relative.startsWith(".."+path.sep)&&relative!==".."&&!path.isAbsolute(relative));
}

function mediaType(name:string):string {
  const extension=path.extname(name).toLowerCase();
  switch(extension){
    case ".md": return "text/markdown";
    case ".txt": return "text/plain";
    case ".json": return "application/json";
    case ".csv": return "text/csv";
    case ".html": return "text/html";
    case ".pdf": return "application/pdf";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".svg": return "image/svg+xml";
    case ".zip": return "application/zip";
    default: return "application/octet-stream";
  }
}

function replaceBytes(source:Buffer,needle:Buffer,replacement:Buffer):Buffer {
  if(needle.length===0)return source;
  const chunks:Buffer[]=[];
  let offset=0;
  while(true){
    const index=source.indexOf(needle,offset);
    if(index<0)break;
    chunks.push(source.subarray(offset,index),replacement);
    offset=index+needle.length;
  }
  if(offset===0)return source;
  chunks.push(source.subarray(offset));
  return Buffer.concat(chunks);
}

function redactArtifact(content:Buffer,secrets:string[]):Buffer {
  let result=content;
  for(const value of secrets){
    if(!value||Buffer.byteLength(value,"utf8")<4)continue;
    result=replaceBytes(result,Buffer.from(value,"utf8"),Buffer.from("[REDACTED]","utf8"));
  }
  return result;
}

function isSensitiveName(name:string):boolean {
  const lower=name.toLowerCase();
  if(lower.startsWith("."))return true;
  const sensitivePrefixes=["credential","credentials","secret","secrets","token","tokens","password","passwords","id_rsa","id_ed25519"];
  if(sensitivePrefixes.some(prefix=>
    lower===prefix||lower.startsWith(prefix+".")||lower.startsWith(prefix+"-")||lower.startsWith(prefix+"_")
  ))return true;
  return [".pem",".key",".p12",".pfx"].some(extension=>lower.endsWith(extension));
}

export async function collectAIOutArtifacts(workspaceRoot:string,secrets:string[]=[]):Promise<CollectedWorkArtifact[]> {
  const workspace=path.resolve(workspaceRoot);
  const outputRoot=path.join(workspace,"AI_out");
  let outputStat;
  try{outputStat=await fs.lstat(outputRoot);}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return [];throw error;}
  if(outputStat.isSymbolicLink()||!outputStat.isDirectory())throw new Error("AI_out artifact export root must be a real directory.");
  const workspaceReal=await fs.realpath(workspace);
  const outputReal=await fs.realpath(outputRoot);
  if(!within(workspaceReal,outputReal))throw new Error("AI_out artifact export root escaped the task Computer.");
  const files:CollectedWorkArtifact[]=[];
  let totalBytes=0;

  const walk=async(directory:string,relativeDirectory:string,depth:number):Promise<void>=>{
    if(depth>16)throw new Error("AI_out artifact tree exceeds the maximum directory depth.");
    const entries=await fs.readdir(directory,{withFileTypes:true});
    entries.sort((a,b)=>a.name.localeCompare(b.name));
    for(const entry of entries){
      if(isSensitiveName(entry.name))continue;
      const absolute=path.join(directory,entry.name);
      const relative=relativeDirectory?relativeDirectory+"/"+entry.name:entry.name;
      const stat=await fs.lstat(absolute);
      if(stat.isSymbolicLink())throw new Error("AI_out contains a symbolic link; refusing to export an ambiguous artifact path.");
      if(stat.isDirectory()){
        await walk(absolute,relative,depth+1);
        continue;
      }
      if(!stat.isFile())continue;
      if(files.length>=MAX_FILES)throw new Error("AI_out contains more than 100 artifact files.");
      if(stat.size<=0||stat.size>MAX_FILE_BYTES)throw new Error("An AI_out artifact is empty or exceeds the 32 MiB file limit.");
      totalBytes+=stat.size;
      if(totalBytes>MAX_TOTAL_BYTES)throw new Error("AI_out artifacts exceed the 64 MiB total export limit.");

      const handle=await fs.open(absolute,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW);
      let bytes:Buffer;
      try{
        const opened=await handle.stat();
        if(!opened.isFile()||opened.size!==stat.size)throw new Error("AI_out artifact changed while it was being collected.");
        bytes=await handle.readFile();
      }finally{await handle.close();}
      if(bytes.length!==stat.size)throw new Error("AI_out artifact size changed during collection.");
      bytes=redactArtifact(bytes,secrets);
      const name=path.posix.basename(relative);
      const relativePath="AI_out/"+relative;
      const checksum=createHash("sha256").update(bytes).digest("hex");
      files.push({
        name,media_type:mediaType(name),relative_path:relativePath,
        checksum_sha256:checksum,size_bytes:bytes.length,content:bytes,
      });
    }
  };

  await walk(outputReal,"",0);
  return files;
}
