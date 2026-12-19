import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectAIOutArtifacts } from "../src/worker/artifact-collector.js";

test("AI_out collector exports only regular files and redacts Assignment secrets before hashing",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-artifact-collector-"));
  try{
    await fs.mkdir(path.join(root,"AI_out","reports"),{recursive:true});
    await fs.writeFile(path.join(root,"AI_out","reports","security.md"),"# Report\nKAGGLE_TOKEN=fake-kaggle-secret-value\n");
    await fs.writeFile(path.join(root,"AI_out",".env"),"SHOULD_NOT_EXPORT=yes");
    await fs.writeFile(path.join(root,"AI_out","credentials.json"),"{\"token\":\"should-not-export\"}");
    const artifacts=await collectAIOutArtifacts(root,["fake-kaggle-secret-value"]);
    assert.equal(artifacts.length,1);
    const artifact=artifacts[0]!;
    assert.equal(artifact.relative_path,"AI_out/reports/security.md");
    assert.equal(artifact.media_type,"text/markdown");
    assert.ok(artifact.content.toString("utf8").includes("[REDACTED]"));
    assert.ok(!artifact.content.toString("utf8").includes("fake-kaggle-secret-value"));
    assert.equal(artifact.size_bytes,artifact.content.byteLength);
    assert.match(artifact.checksum_sha256,/^[a-f0-9]{64}$/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("AI_out collector refuses symlink paths rather than exporting host files",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-artifact-symlink-"));
  const outside=path.join(root,"private.txt");
  try{
    await fs.mkdir(path.join(root,"AI_out"),{recursive:true});
    await fs.writeFile(outside,"not an artifact");
    await fs.symlink(outside,path.join(root,"AI_out","leak.txt"));
    await assert.rejects(()=>collectAIOutArtifacts(root),/symbolic link/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("AI_out collector treats a missing output directory as an empty artifact set",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-artifact-empty-"));
  try{assert.deepEqual(await collectAIOutArtifacts(root),[]);}
  finally{await fs.rm(root,{recursive:true,force:true});}
});
