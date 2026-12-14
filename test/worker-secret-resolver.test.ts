import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HttpProviderSecretResolver,SecretResolutionError } from "../src/worker/secret-resolver.js";

test("Worker secret resolver authenticates and sends only opaque scope metadata",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-secret-worker-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"wrk_test",
    credential:"worker-bearer-test",
    credential_expires_at:null,
  }),{mode:0o600});
  let captured:{url:string;headers:Record<string,string>;body:Record<string,unknown>}|undefined;
  const resolver=new HttpProviderSecretResolver("https://harness.example",identityPath,async(input,init)=>{
    captured={
      url:String(input),
      headers:init?.headers as Record<string,string>,
      body:JSON.parse(String(init?.body)) as Record<string,unknown>,
    };
    return new Response(JSON.stringify({value:"provider-secret"}),{
      status:200,headers:{"content-type":"application/json"},
    });
  });
  try {
    const value=await resolver.resolve("sec_provider",{
      workerId:"wrk_test",modelProfileId:"mdl_test",purpose:"model_provider",
    });
    assert.equal(value,"provider-secret");
    assert.equal(captured?.url,"https://harness.example/v1/worker/secrets/resolve");
    assert.equal(captured?.headers["authorization"],"Bearer worker-bearer-test");
    assert.deepEqual(captured?.body,{
      secret_ref_id:"sec_provider",model_profile_id:"mdl_test",
      purpose:"model_provider",validate_only:false,
    });
    assert.ok(!JSON.stringify(captured?.body).includes("provider-secret"));
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("Worker validates grants without receiving credential values",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-secret-validate-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"wrk_test",credential:"worker-bearer-test",credential_expires_at:null,
  }));
  let body:Record<string,unknown>={};
  const resolver=new HttpProviderSecretResolver("https://harness.example",identityPath,async(_input,init)=>{
    body=JSON.parse(String(init?.body)) as Record<string,unknown>;
    return new Response(JSON.stringify({authorized:true,version:"2"}),{status:200});
  });
  try {
    await resolver.validate("sec_provider",{workerId:"wrk_test",modelProfileId:"mdl_test",purpose:"model_provider"});
    assert.equal(body["validate_only"],true);
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test("Worker refuses HTTP remote secret endpoints and cross-Worker scope",async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"harness-secret-policy-"));
  const identityPath=path.join(root,"worker-identity.json");
  await fs.writeFile(identityPath,JSON.stringify({
    worker_id:"wrk_test",credential:"worker-bearer-test",credential_expires_at:null,
  }));
  try {
    assert.throws(()=>new HttpProviderSecretResolver("http://remote.example",identityPath),/HTTPS/);
    const resolver=new HttpProviderSecretResolver("http://127.0.0.1:8080",identityPath,async()=>new Response("{}",{status:200}));
    await assert.rejects(()=>resolver.resolve("sec_provider",{
      workerId:"wrk_another",modelProfileId:"mdl_test",purpose:"model_provider",
    }),(error:unknown)=>error instanceof SecretResolutionError && error.code==="SECRET_SCOPE_MISMATCH");
    await assert.rejects(()=>resolver.resolve("bad-ref",{
      workerId:"wrk_test",modelProfileId:"mdl_test",purpose:"model_provider",
    }),(error:unknown)=>error instanceof SecretResolutionError && error.code==="INVALID_SECRET_REFERENCE");
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});
