import type {
  WorkerActualState,
  WorkerControlPlaneTransport,
  WorkerDesiredState,
  WorkerEnrollmentRequest,
  WorkerIdentity,
} from "./control-plane.js";

export class ControlPlaneRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ControlPlaneRequestError";
  }
}

export class HttpWorkerControlPlaneTransport implements WorkerControlPlaneTransport {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly fetcher: typeof fetch = fetch) {
    const parsed = new URL(baseUrl);
    const local = parsed.hostname === "localhost" || parsed.hostname.endsWith(".localhost") ||
      parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
      throw new Error("Remote control-plane URLs must use HTTPS.");
    }
    this.baseUrl = new URL(parsed.toString().replace(/\/$/,"") + "/");
  }

  async enroll(request: WorkerEnrollmentRequest): Promise<WorkerIdentity> {
    const result = await this.request<{worker_id:string;node_id?:string;credential:string;credential_expires_at:string|null}>(
      "/v1/workers/enroll",{method:"POST",body:JSON.stringify(request)},
    );
    if (!result.worker_id || !result.credential) throw new Error("Control plane returned an incomplete Worker identity.");
    return {
      worker_id:result.worker_id,
      ...(result.node_id ? {node_id:result.node_id} : {}),
      credential:result.credential,
      credential_expires_at:result.credential_expires_at ?? null,
    };
  }

  async heartbeat(identity: WorkerIdentity, actual: WorkerActualState): Promise<void> {
    await this.request("/v1/worker/heartbeat",{
      method:"POST",identity,body:JSON.stringify(actual),
    });
  }

  async getDesiredState(identity: WorkerIdentity, currentRevision: string|null): Promise<WorkerDesiredState> {
    const url=new URL("v1/worker/desired-state",this.baseUrl);
    if (currentRevision) url.searchParams.set("current_revision",currentRevision);
    return this.requestUrl<WorkerDesiredState>(url,{method:"GET",identity});
  }

  async reportActualState(identity: WorkerIdentity, actual: WorkerActualState): Promise<void> {
    await this.request("/v1/worker/applied-state",{
      method:"POST",identity,body:JSON.stringify(actual),
    });
  }

  private request<T=Record<string,unknown>>(path:string,options:{
    method:"GET"|"POST";identity?:WorkerIdentity;body?:string;
  }):Promise<T> {
    return this.requestUrl<T>(new URL(path.replace(/^\//,""),this.baseUrl),options);
  }

  private async requestUrl<T>(url:URL,options:{
    method:"GET"|"POST";identity?:WorkerIdentity;body?:string;
  }):Promise<T> {
    const headers:Record<string,string>={accept:"application/json"};
    if(options.body!==undefined) headers["content-type"]="application/json";
    if(options.identity) headers["authorization"]="Bearer "+options.identity.credential;
    let response:Response;
    try {
      response=await this.fetcher(url,{
        method:options.method,headers,
        ...(options.body!==undefined ? {body:options.body} : {}),
        signal:AbortSignal.timeout(15000),
        redirect:"error",
      });
    } catch {
      throw new ControlPlaneRequestError(0,"CONTROL_PLANE_UNREACHABLE","Control plane could not be reached.");
    }
    let payload:unknown;
    try { payload=await response.json(); } catch { payload={}; }
    if(!response.ok) {
      const envelope=payload && typeof payload==="object" ? (payload as Record<string,unknown>)["error"] : undefined;
      const details=envelope && typeof envelope==="object" ? envelope as Record<string,unknown> : {};
      throw new ControlPlaneRequestError(
        response.status,
        typeof details["code"]==="string" ? details["code"] : "CONTROL_PLANE_REQUEST_FAILED",
        typeof details["message"]==="string" ? details["message"] : "Control plane rejected the request.",
      );
    }
    return payload as T;
  }
}
