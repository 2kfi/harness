import fs from "node:fs/promises";
import type { ProviderSecretResolver, SecretResolutionScope } from "../providers/types.js";
import type { WorkerIdentity } from "./control-plane.js";

export class SecretResolutionError extends Error {
  constructor(readonly code:string,readonly status:number,message:string) {
    super(message);
    this.name="SecretResolutionError";
  }
}

export class HttpProviderSecretResolver implements ProviderSecretResolver {
  private readonly endpoint:URL;

  constructor(serverUrl:string,private readonly identityPath:string,private readonly fetcher:typeof fetch=fetch) {
    const base=new URL(serverUrl);
    const local=base.hostname==="localhost" || base.hostname.endsWith(".localhost") ||
      base.hostname==="127.0.0.1" || base.hostname==="::1";
    if(base.protocol!=="https:" && !(base.protocol==="http:" && local)) {
      throw new Error("Remote Secret Service URLs must use HTTPS.");
    }
    this.endpoint=new URL("v1/worker/secrets/resolve",base.toString().replace(/\/$/,"")+"/");
  }

  async validate(secretRefId:string,scope:SecretResolutionScope,signal?:AbortSignal):Promise<void> {
    const payload=await this.request(secretRefId,scope,signal,true);
    if(payload["authorized"]!==true) throw new SecretResolutionError("SECRET_GRANT_VALIDATION_FAILED",403,"Secret Service did not authorize this workload.");
  }

  async resolve(secretRefId:string,scope:SecretResolutionScope,signal?:AbortSignal):Promise<string> {
    const payload=await this.request(secretRefId,scope,signal,false);
    const value=payload["value"];
    if(typeof value!=="string" || !value) throw new SecretResolutionError("INVALID_SECRET_RESPONSE",502,"Secret Service returned an empty credential.");
    return value;
  }

  private async request(secretRefId:string,scope:SecretResolutionScope,signal:AbortSignal|undefined,validateOnly:boolean):Promise<Record<string,unknown>> {
    if(!/^sec_[A-Za-z0-9_-]{4,120}$/.test(secretRefId)) {
      throw new SecretResolutionError("INVALID_SECRET_REFERENCE",400,"Secret Reference ID is invalid.");
    }
    let identity:WorkerIdentity;
    try {
      const parsed:unknown=JSON.parse(await fs.readFile(this.identityPath,"utf8"));
      if(!parsed || typeof parsed!=="object") throw new Error("invalid identity");
      const value=parsed as Record<string,unknown>;
      if(typeof value["worker_id"]!=="string" || typeof value["credential"]!=="string" || !value["credential"]) {
        throw new Error("invalid identity");
      }
      identity={
        worker_id:value["worker_id"],
        credential:value["credential"],
        credential_expires_at:typeof value["credential_expires_at"]==="string"?value["credential_expires_at"]:null,
      };
    } catch {
      throw new SecretResolutionError("WORKER_IDENTITY_UNAVAILABLE",0,"Worker control-plane identity is unavailable.");
    }
    if(identity.worker_id!==scope.workerId) {
      throw new SecretResolutionError("SECRET_SCOPE_MISMATCH",403,"Secret resolution scope does not match this Worker.");
    }
    const timeout=AbortSignal.timeout(15000);
    const combined=signal?AbortSignal.any([signal,timeout]):timeout;
    let response:Response;
    try {
      response=await this.fetcher(this.endpoint,{
        method:"POST",
        headers:{
          "content-type":"application/json",
          "accept":"application/json",
          "authorization":"Bearer "+identity.credential,
        },
        body:JSON.stringify({
          secret_ref_id:secretRefId,
          model_profile_id:scope.modelProfileId,
          purpose:scope.purpose,
          validate_only:validateOnly,
        }),
        signal:combined,
        redirect:"error",
      });
    } catch {
      throw new SecretResolutionError("SECRET_SERVICE_UNREACHABLE",0,"Secret Service could not be reached.");
    }
    let payload:unknown;
    try { payload=await response.json(); } catch { payload={}; }
    if(!response.ok) {
      const envelope=payload && typeof payload==="object"?(payload as Record<string,unknown>)["error"]:undefined;
      const details=envelope && typeof envelope==="object"?envelope as Record<string,unknown>:{};
      throw new SecretResolutionError(
        typeof details["code"]==="string"?details["code"]:"SECRET_RESOLUTION_DENIED",
        response.status,
        "Secret Service denied credential resolution.",
      );
    }
    if(!payload || typeof payload!=="object") {
      throw new SecretResolutionError("INVALID_SECRET_RESPONSE",502,"Secret Service returned an invalid response.");
    }
    return payload as Record<string,unknown>;
  }
}


export interface WorkloadSecretResolutionScope {
  workerId:string;
  assignmentId:string;
  leaseToken:string;
  purpose:string;
}

export class HttpWorkloadSecretResolver {
  private readonly endpoint:URL;

  constructor(serverUrl:string,private readonly identityPath:string,private readonly fetcher:typeof fetch=fetch) {
    const base=new URL(serverUrl);
    const local=base.hostname==="localhost"||base.hostname.endsWith(".localhost")||base.hostname==="127.0.0.1"||base.hostname==="::1";
    if(base.protocol!=="https:"&&!(base.protocol==="http:"&&local)) throw new Error("Remote Secret Service URLs must use HTTPS.");
    this.endpoint=new URL("v1/worker/secrets/resolve",base.toString().replace(/\/$/,"")+"/");
  }

  async validate(secretRefId:string,scope:WorkloadSecretResolutionScope,signal?:AbortSignal):Promise<void> {
    const payload=await this.request(secretRefId,scope,signal,true);
    if(payload["authorized"]!==true) throw new SecretResolutionError("SECRET_GRANT_VALIDATION_FAILED",403,"Secret Service did not authorize this Assignment workload.");
  }

  async resolve(secretRefId:string,scope:WorkloadSecretResolutionScope,signal?:AbortSignal):Promise<string> {
    const payload=await this.request(secretRefId,scope,signal,false);
    const value=payload["value"];
    if(typeof value!=="string"||!value) throw new SecretResolutionError("INVALID_SECRET_RESPONSE",502,"Secret Service returned an empty workload credential.");
    return value;
  }

  private async request(secretRefId:string,scope:WorkloadSecretResolutionScope,signal:AbortSignal|undefined,validateOnly:boolean):Promise<Record<string,unknown>> {
    if(!/^sec_[A-Za-z0-9_-]{4,120}$/.test(secretRefId)||!scope.assignmentId||!scope.leaseToken||!scope.purpose.startsWith("workload_env:")) {
      throw new SecretResolutionError("INVALID_SECRET_REFERENCE",400,"Assignment Secret Reference scope is invalid.");
    }
    let identity:WorkerIdentity;
    try {
      const parsed:unknown=JSON.parse(await fs.readFile(this.identityPath,"utf8"));
      if(!parsed||typeof parsed!=="object") throw new Error("invalid identity");
      const value=parsed as Record<string,unknown>;
      if(typeof value["worker_id"]!=="string"||typeof value["credential"]!=="string"||!value["credential"]) throw new Error("invalid identity");
      identity={worker_id:value["worker_id"],credential:value["credential"],credential_expires_at:typeof value["credential_expires_at"]==="string"?value["credential_expires_at"]:null};
    } catch {
      throw new SecretResolutionError("WORKER_IDENTITY_UNAVAILABLE",0,"Worker control-plane identity is unavailable.");
    }
    if(identity.worker_id!==scope.workerId) throw new SecretResolutionError("SECRET_SCOPE_MISMATCH",403,"Secret resolution scope does not match this Worker.");
    const timeout=AbortSignal.timeout(15000);
    const combined=signal?AbortSignal.any([signal,timeout]):timeout;
    let response:Response;
    try {
      response=await this.fetcher(this.endpoint,{
        method:"POST",
        headers:{"content-type":"application/json","accept":"application/json","authorization":"Bearer "+identity.credential},
        body:JSON.stringify({secret_ref_id:secretRefId,assignment_id:scope.assignmentId,lease_token:scope.leaseToken,purpose:scope.purpose,validate_only:validateOnly}),
        signal:combined,redirect:"error",
      });
    } catch {
      throw new SecretResolutionError("SECRET_SERVICE_UNREACHABLE",0,"Secret Service could not be reached.");
    }
    let payload:unknown;
    try { payload=await response.json(); } catch { payload={}; }
    if(!response.ok) {
      const envelope=payload&&typeof payload==="object"?(payload as Record<string,unknown>)["error"]:undefined;
      const details=envelope&&typeof envelope==="object"?envelope as Record<string,unknown>:{};
      throw new SecretResolutionError(typeof details["code"]==="string"?details["code"]:"SECRET_RESOLUTION_DENIED",response.status,"Secret Service denied workload credential resolution.");
    }
    if(!payload||typeof payload!=="object") throw new SecretResolutionError("INVALID_SECRET_RESPONSE",502,"Secret Service returned an invalid response.");
    return payload as Record<string,unknown>;
  }
}
