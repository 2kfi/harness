import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { createWriteStream } from "node:fs";
import { Readable,Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ServerWorkspaceResource } from "./assignment-client.js";

const MAX_DOWNLOAD_BYTES=2*1024*1024*1024;
const MAX_COPY_FILES=100_000;
const MAX_COPY_BYTES=2*1024*1024*1024;

export interface MaterializedWorkspaceResource {
  resource_id:string;
  name:string;
  kind:ServerWorkspaceResource["kind"];
  path:string;
  resolved_revision:string;
  access_mode:"read_only"|"read_write";
}

export interface MaterializeWorkspaceOptions {
  workerID:string;
  workspaceRoot:string;
  localWorkspaceRoot:string;
  signal?:AbortSignal;
  artifactResolver?:(artifactID:string,signal?:AbortSignal)=>Promise<{
    name:string;relative_path:string;version:number;checksum_sha256:string;content:Uint8Array;
  }>;
}

function safeResourceName(name:string):string {
  const slug=name.toLowerCase().replace(/[^a-z0-9._-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,72);
  if(!slug||slug==="."||slug==="..") throw new Error("Workspace resource name is not a safe path component.");
  return slug;
}

function within(parent:string,child:string):boolean {
  const relative=path.relative(path.resolve(parent),path.resolve(child));
  return relative===""||(!relative.startsWith(".."+path.sep)&&relative!==".."&&!path.isAbsolute(relative));
}

function runGit(args:string[],cwd?:string,signal?:AbortSignal):Promise<string> {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){reject(signal.reason??new Error("Workspace materialization cancelled."));return;}
    execFile("git",args,{
      ...(cwd?{cwd}:{}),
      timeout:10*60*1000,
      maxBuffer:8*1024*1024,
      windowsHide:true,
      env:{
        PATH:process.env["PATH"]??"",
        HOME:os.homedir(),
        GIT_CONFIG_NOSYSTEM:"1",
        GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",
        GIT_TERMINAL_PROMPT:"0",
        GIT_LFS_SKIP_SMUDGE:"1",
      },
      ...(signal?{signal}:{}),
    },(error,stdout,stderr)=>{
      if(error){
        const message=(stderr||error.message||"Git operation failed.").toString().slice(0,800);
        reject(new Error("Git workspace materialization failed: "+message));
        return;
      }
      resolve(stdout.toString().trim());
    });
  });
}

async function copyDirectoryNoLinks(source:string,destination:string,counter:{files:number;bytes:number},signal?:AbortSignal):Promise<void> {
  if(signal?.aborted) throw signal.reason??new Error("Workspace materialization cancelled.");
  await fs.mkdir(destination,{recursive:true,mode:0o700});
  const entries=await fs.readdir(source,{withFileTypes:true});
  for(const entry of entries){
    if(signal?.aborted) throw signal.reason??new Error("Workspace materialization cancelled.");
    const from=path.join(source,entry.name);
    const to=path.join(destination,entry.name);
    const stat=await fs.lstat(from);
    if(stat.isSymbolicLink()) throw new Error("Workspace folder contains a symbolic link; refusing to materialize it.");
    if(stat.isDirectory()){
      await copyDirectoryNoLinks(from,to,counter,signal);
      continue;
    }
    if(!stat.isFile()) continue;
    counter.files++;counter.bytes+=stat.size;
    if(counter.files>MAX_COPY_FILES||counter.bytes>MAX_COPY_BYTES) throw new Error("Local Workspace resource exceeds the configured materialization limit.");
    await fs.copyFile(from,to);
    await fs.chmod(to,0o600);
  }
}

async function downloadHTTPS(source:string,destination:string,signal?:AbortSignal,fetcher:typeof fetch=fetch):Promise<void> {
  const url=new URL(source);
  if(url.protocol!=="https:"||url.username||url.password||url.hash||url.search) throw new Error("Workspace downloads require a credential-free HTTPS URL without query strings.");
  const response=await fetcher(url,{redirect:"error",...(signal?{signal}:{}),headers:{accept:"application/octet-stream,text/plain,application/json"}});
  if(!response.ok||!response.body) throw new Error("Workspace download failed with HTTP "+response.status+".");
  const length=Number(response.headers.get("content-length")??0);
  if(length>MAX_DOWNLOAD_BYTES) throw new Error("Workspace download exceeds the 2 GiB materialization limit.");
  await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
  const temporary=destination+"."+randomUUID()+".tmp";
  let bytes=0;
  const limit=new Transform({
    transform(chunk:Buffer,encoding,callback){
      bytes+=chunk.byteLength;
      if(bytes>MAX_DOWNLOAD_BYTES){callback(new Error("Workspace download exceeds the 2 GiB materialization limit."));return;}
      callback(null,chunk);
    },
  });
  try {
    const body=response.body;
    const chunks=async function* ():AsyncGenerator<Buffer> {
      const reader=body.getReader();
      try {
        while(true){
          const item=await reader.read();
          if(item.done) break;
          yield Buffer.from(item.value);
        }
      } finally { reader.releaseLock(); }
    };
    await pipeline(Readable.from(chunks()),limit,createWriteStream(temporary,{flags:"wx",mode:0o600}),...(signal?[{signal}]:[]));
    await fs.rename(temporary,destination);
  } catch(error) {
    await fs.rm(temporary,{force:true});
    throw error;
  }
}

async function applyAccessMode(target:string,mode:ServerWorkspaceResource["access_mode"]):Promise<void> {
  if(mode==="read_write") return;
  const root=await fs.lstat(target);
  if(root.isSymbolicLink()) throw new Error("Materialized resource path became a symbolic link.");
  if(root.isDirectory()){
    const entries=await fs.readdir(target,{withFileTypes:true});
    for(const entry of entries) await applyAccessMode(path.join(target,entry.name),"read_only");
    await fs.chmod(target,0o555);
  }else if(root.isFile()){
    await fs.chmod(target,0o444);
  }else{
    throw new Error("Unsupported file type in materialized Workspace resource.");
  }
}

export class WorkspaceMaterializer {
  constructor(private readonly fetcher:typeof fetch=fetch) {}

  async materialize(resources:ServerWorkspaceResource[],options:MaterializeWorkspaceOptions):Promise<MaterializedWorkspaceResource[]> {
    const root=path.resolve(options.workspaceRoot);
    await fs.mkdir(root,{recursive:true,mode:0o700});
    const rootReal=await fs.realpath(root);
    const result:MaterializedWorkspaceResource[]=[];
    for(const resource of resources){
      if(options.signal?.aborted) throw options.signal.reason??new Error("Workspace materialization cancelled.");
      if(!resource.id||!resource.name||resource.name.length>128||!resource.source) throw new Error("Workspace resource contract is incomplete.");
      const directory=path.resolve(root,safeResourceName(resource.name));
      if(!within(rootReal,directory)) throw new Error("Workspace resource path escaped its task Computer.");
      await fs.mkdir(directory,{recursive:true,mode:0o700});
      let resolvedRevision="";
      let outputPath=directory;
      switch(resource.kind){
        case "git_repository": {
          const source=new URL(resource.source);
          if(source.protocol!=="https:"||source.username||source.password||source.search||source.hash) throw new Error("Git resources require a credential-free HTTPS repository URL.");
          if(resource.access_mode==="read_only"&&resource.materialization!=="git_clone") throw new Error("Read-only Git repositories must use an isolated clone.");
          await runGit(["-c","protocol.ext.allow=never","-c","protocol.file.allow=never","-c","http.followRedirects=false","clone","--no-tags","--no-checkout","--filter=blob:none","--",source.toString(),directory],undefined,options.signal);
          if(resource.revision){
            await runGit(["-c","protocol.ext.allow=never","-c","protocol.file.allow=never","-C",directory,"fetch","--no-tags","--depth=1","origin",resource.revision],undefined,options.signal);
            await runGit(["-C",directory,"checkout","--detach","FETCH_HEAD"],undefined,options.signal);
          }else{
            await runGit(["-C",directory,"checkout","--detach","HEAD"],undefined,options.signal);
          }
          resolvedRevision=await runGit(["-C",directory,"rev-parse","HEAD"],undefined,options.signal);
          break;
        }
        case "local_folder": {
          const prefix="worker://"+options.workerID+"/";
          if(!resource.source.startsWith(prefix)) throw new Error("Local Workspace resources may reference only this enrolled Worker's workspace.");
          const relative=resource.source.slice(prefix.length);
          if(!relative||path.isAbsolute(relative)||relative.split(/[\\/]/).some(part=>!part||part==="."||part==="..")) throw new Error("Local Workspace resource path is invalid.");
          const source=path.resolve(options.localWorkspaceRoot,relative);
          if(!within(options.localWorkspaceRoot,source)) throw new Error("Local Workspace resource escaped its configured root.");
          let componentPath=path.resolve(options.localWorkspaceRoot);
          for(const component of relative.split(/[\\/]/)){
            componentPath=path.join(componentPath,component);
            const componentStat=await fs.lstat(componentPath);
            if(componentStat.isSymbolicLink()) throw new Error("Local Workspace resource path contains a symbolic link.");
          }
          const sourceReal=await fs.realpath(source);
          if(!within(await fs.realpath(options.localWorkspaceRoot),sourceReal)) throw new Error("Local Workspace resource resolved outside its configured root.");
          const stat=await fs.lstat(sourceReal);
          if(stat.isSymbolicLink()) throw new Error("Local Workspace resource must not be a symbolic link.");
          if(stat.isDirectory()) await copyDirectoryNoLinks(sourceReal,directory,{files:0,bytes:0},options.signal);
          else if(stat.isFile()) await fs.copyFile(sourceReal,path.join(directory,path.basename(sourceReal)));
          else throw new Error("Local Workspace resource must be a regular file or directory.");
          resolvedRevision=resource.revision;
          break;
        }
        case "documentation":
        case "dataset": {
          if(!resource.source.startsWith("https://")) throw new Error("Only HTTPS documentation and dataset resources are supported by this Worker.");
          const url=new URL(resource.source);
          const basename=path.basename(url.pathname).replace(/[^A-Za-z0-9._-]/g,"_").slice(-120)||"download";
          outputPath=path.join(directory,basename);
          await downloadHTTPS(resource.source,outputPath,options.signal,this.fetcher);
          resolvedRevision=resource.revision;
          break;
        }
        case "environment_profile": {
          if(!resource.source.startsWith("env://")) throw new Error("Environment Profile reference is invalid.");
          outputPath=resource.source.slice("env://".length);
          if(!/^(python-venv|python-kaggle|go-build|node-typescript)$/.test(outputPath)) throw new Error("Environment Profile is not supported on this Worker.");
          resolvedRevision=resource.revision;
          break;
        }
        case "artifact": {
          if(!resource.source.startsWith("artifact://")||!options.artifactResolver){
            throw new Error("Artifact materialization requires an authorized Worker artifact transfer resolver.");
          }
          const artifactID=resource.source.slice("artifact://".length);
          if(!/^art_[A-Za-z0-9_-]{4,120}$/.test(artifactID)) throw new Error("Workspace Artifact reference is invalid.");
          const artifact=await options.artifactResolver(artifactID,options.signal);
          if(!artifact.relative_path.startsWith("AI_out/")||!Number.isSafeInteger(artifact.version)||artifact.version<1){
            throw new Error("Downloaded Artifact metadata is invalid.");
          }
          const checksum=createHash("sha256").update(artifact.content).digest("hex");
          if(checksum!==artifact.checksum_sha256) throw new Error("Downloaded Artifact failed SHA-256 integrity verification.");
          const basename=path.posix.basename(artifact.relative_path);
          if(!basename||basename==="."||basename===".."||basename.startsWith(".")){
            throw new Error("Downloaded Artifact filename is not safe to materialize.");
          }
          outputPath=path.join(directory,basename);
          if(!within(rootReal,outputPath)) throw new Error("Artifact path escaped the task Computer workspace.");
          await fs.writeFile(outputPath,Buffer.from(artifact.content),{flag:"wx",mode:0o600});
          resolvedRevision=String(artifact.version);
          break;
        }
        default:
          throw new Error("Unsupported Workspace resource kind.");
      }
      if(resource.kind!=="environment_profile") await applyAccessMode(outputPath,resource.access_mode);
      result.push({resource_id:resource.id,name:resource.name,kind:resource.kind,path:outputPath,resolved_revision:resolvedRevision,access_mode:resource.access_mode});
    }
    return result;
  }
}
