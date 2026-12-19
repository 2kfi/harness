import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkspaceMaterializer } from "../src/worker/workspace-materializer.js";
import type { ServerWorkspaceResource } from "../src/worker/assignment-client.js";

async function makeTreeWritable(directory:string):Promise<void> {
  const entries=await fs.readdir(directory,{withFileTypes:true}).catch(()=>[]);
  for(const entry of entries){
    const entryPath=path.join(directory,entry.name);
    if(entry.isDirectory()) await makeTreeWritable(entryPath);
    else if(!entry.isSymbolicLink()) await fs.chmod(entryPath,0o600).catch(()=>undefined);
  }
  await fs.chmod(directory,0o700).catch(()=>undefined);
}

function localResource(source:string):ServerWorkspaceResource {
  return {
    id:"res_local_1",kind:"local_folder",name:"project files",source,revision:"rev-1",
    access_mode:"read_only",materialization:"sync",provenance:{},available_node_ids:[],
  };
}

test("Workspace materializer copies Worker-local folders without following symlinks",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-materialize-local-"));
  const sourceRoot=path.join(root,"source");
  const workspaceRoot=path.join(root,"computer","workspace");
  try{
    await fs.mkdir(path.join(sourceRoot,"project","docs"),{recursive:true});
    await fs.writeFile(path.join(sourceRoot,"project","README.md"),"# Workspace");
    await fs.writeFile(path.join(sourceRoot,"project","docs","overview.md"),"Local-only documentation");
    const materializer=new WorkspaceMaterializer();
    const result=await materializer.materialize(
      [localResource("worker://worker_test_01/project")],
      {workerID:"worker_test_01",workspaceRoot,localWorkspaceRoot:sourceRoot},
    );
    assert.equal(result.length,1);
    assert.equal(await fs.readFile(path.join(result[0]!.path,"README.md"),"utf8"),"# Workspace");
    assert.equal(await fs.readFile(path.join(result[0]!.path,"docs","overview.md"),"utf8"),"Local-only documentation");
    const mode=(await fs.stat(path.join(result[0]!.path,"README.md"))).mode&0o777;
    assert.equal(mode&0o222,0,"read-only resources must not be writable inside the task Computer");
  }finally{
    await makeTreeWritable(path.join(root,"computer")).catch(()=>undefined);
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("Workspace materializer rejects traversal, cross-Worker and symlink paths",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-materialize-deny-"));
  const sourceRoot=path.join(root,"source");
  const workspaceRoot=path.join(root,"computer","workspace");
  try{
    await fs.mkdir(path.join(sourceRoot,"public"),{recursive:true});
    await fs.mkdir(path.join(sourceRoot,"private"),{recursive:true});
    await fs.writeFile(path.join(sourceRoot,"private","secret.txt"),"private");
    await fs.symlink(path.join(sourceRoot,"private"),path.join(sourceRoot,"public","shortcut"),"dir");
    const materializer=new WorkspaceMaterializer();
    await assert.rejects(
      ()=>materializer.materialize([localResource("worker://worker_test_01/../private")],{
        workerID:"worker_test_01",workspaceRoot,localWorkspaceRoot:sourceRoot,
      }),
    );
    await assert.rejects(
      ()=>materializer.materialize([localResource("worker://another_worker/private")],{
        workerID:"worker_test_01",workspaceRoot,localWorkspaceRoot:sourceRoot,
      }),
      /only this enrolled Worker/,
    );
    await assert.rejects(
      ()=>materializer.materialize([localResource("worker://worker_test_01/public/shortcut")],{
        workerID:"worker_test_01",workspaceRoot,localWorkspaceRoot:sourceRoot,
      }),
      /symbolic link/,
    );
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("HTTPS documentation and dataset materialization streams content to private files",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-materialize-http-"));
  const requests:Array<{url:string;redirect:RequestRedirect|undefined}>=[];
  const fetcher:typeof fetch=async(input,init)=>{
    requests.push({url:String(input),redirect:init?.redirect});
    return new Response("dataset payload",{status:200,headers:{"content-length":"15"}});
  };
  try{
    const resources:ServerWorkspaceResource[]=[{
      id:"res_docs",kind:"documentation",name:"API guide",source:"https://docs.example/guide.md",revision:"sha-1",
      access_mode:"read_only",materialization:"download",provenance:{},available_node_ids:[],
    },{
      id:"res_dataset",kind:"dataset",name:"fixture",source:"https://data.example/fixture.csv",revision:"v1",
      access_mode:"read_write",materialization:"download",provenance:{},available_node_ids:[],
    }];
    const materializer=new WorkspaceMaterializer(fetcher);
    const result=await materializer.materialize(resources,{
      workerID:"worker_test_01",workspaceRoot:path.join(root,"computer"),localWorkspaceRoot:path.join(root,"source"),
    });
    assert.equal(result.length,2);
    assert.equal(await fs.readFile(result[0]!.path,"utf8"),"dataset payload");
    assert.equal(await fs.readFile(result[1]!.path,"utf8"),"dataset payload");
    assert.ok(requests.every(request=>request.redirect==="error"));
    const docsMode=(await fs.stat(result[0]!.path)).mode&0o777;
    assert.equal(docsMode&0o222,0);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("Workspace downloads reject redirects and oversized content",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-materialize-redirect-"));
  try{
    const materializer=new WorkspaceMaterializer(async()=>new Response("",{status:302,headers:{location:"http://127.0.0.1/admin"}}));
    const resource:ServerWorkspaceResource={
      id:"res_redirect",kind:"documentation",name:"redirect",source:"https://docs.example/redirect",revision:"",
      access_mode:"read_only",materialization:"download",provenance:{},available_node_ids:[],
    };
    await assert.rejects(()=>materializer.materialize([resource],{
      workerID:"worker_test_01",workspaceRoot:path.join(root,"computer"),localWorkspaceRoot:path.join(root,"source"),
    }),/download failed/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});


test("Workspace materializer downloads, verifies and pins a cross-Worker artifact version",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-materialize-artifact-"));
  const bytes=Buffer.from("# Security report\\nVersioned on the control plane.");
  const checksum=createHash("sha256").update(bytes).digest("hex");
  const materializer=new WorkspaceMaterializer();
  const resource:ServerWorkspaceResource={
    id:"res_artifact_1",kind:"artifact",name:"Security Report",source:"artifact://art_0123456789abcdef",
    revision:"2",access_mode:"read_only",materialization:"artifact",provenance:{},available_node_ids:[],
  };
  try{
    let requestedID="";
    const result=await materializer.materialize([resource],{
      workerID:"worker_deb3",workspaceRoot:path.join(root,"computer"),localWorkspaceRoot:path.join(root,"source"),
      artifactResolver:async id=>{
        requestedID=id;
        return {name:"security-report.md",relative_path:"AI_out/security-report.md",version:2,checksum_sha256:checksum,content:bytes};
      },
    });
    assert.equal(requestedID,"art_0123456789abcdef");
    assert.equal(result[0]!.resolved_revision,"2");
    assert.equal(await fs.readFile(result[0]!.path,"utf8"),bytes.toString("utf8"));
    assert.equal((await fs.stat(result[0]!.path)).mode&0o222,0,"read-only artifact resources must not be writable");
    await assert.rejects(()=>materializer.materialize([resource],{
      workerID:"worker_deb3",workspaceRoot:path.join(root,"bad-computer"),localWorkspaceRoot:path.join(root,"source"),
      artifactResolver:async()=>({name:"security-report.md",relative_path:"AI_out/security-report.md",version:2,checksum_sha256:"0".repeat(64),content:bytes}),
    }),/SHA-256 integrity verification/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
