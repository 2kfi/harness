export type ComputerKind = "persistent_agent" | "ephemeral_task";
export type ComputerState = "created" | "running" | "stopped" | "failed" | "removed";

export interface ComputerResources {
  cpuCores: number;
  memoryBytes: number;
  pidsLimit: number;
  timeoutMs: number;
}

export interface ComputerRecord {
  id: string;
  name: string;
  kind: ComputerKind;
  state: ComputerState;
  image: string;
  createdAt: string;
  updatedAt: string;
  workspacePath: string;
  resources: ComputerResources;
  networkPolicy: "none";
  rootless: true;
  /** Variable names only; values are never persisted in Computer metadata. */
  requiredSecretEnvironmentKeys?: string[];
  /** Stable persistent Agent Computer whose home is mounted read/write at /agent-home for task Computers. */
  agentHomeComputerID?: string;
}

export interface CreateComputerInput {
  name: string;
  kind: ComputerKind;
  image: string;
  resources?: Partial<ComputerResources>;
  /** One-run workload credentials. Accepted only for disposable task Computers. */
  secrets?: Record<string,string>;
  /** Existing persistent Agent Computer ID; never accepts a host path. */
  agentHomeComputerID?: string;
  /** No caller-supplied host path, mount, runtime option, or Docker argument is accepted. */
}

export interface ComputerCommand {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ComputerCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

export interface ComputerCommandExecutor {
  runCommand(input: ComputerCommand): Promise<ComputerCommandResult>;
  /** Optional fixed operation support for authorized secret-bearing task Computers. */
  runWorkloadOperation?(input:ComputerWorkloadOperationInput):Promise<ComputerWorkloadOperationResult>;
}

export type ComputerWorkloadOperation = "kaggle_dataset_download" | "kaggle_competition_download";

export interface ComputerWorkloadOperationInput {
  operation: ComputerWorkloadOperation;
  resourceId: string;
  destination?: string;
}

export interface ComputerWorkloadOperationResult {
  operation: ComputerWorkloadOperation;
  destination: string;
  exitCode: number;
  status: "completed" | "failed";
}

/** Only fixed, non-shell operations may run inside a secret-bearing workload Computer. */
export interface ComputerWorkloadExecutor {
  runWorkloadOperationIn(id: string,input: ComputerWorkloadOperationInput): Promise<ComputerWorkloadOperationResult>;
}

export interface ContainerRuntimeInfo {
  available: boolean;
  rootless: boolean;
  version?: string;
}

export interface ContainerRuntime {
  info(): Promise<ContainerRuntimeInfo>;
  create(args: string[]): Promise<string>;
  start(containerId: string): Promise<void>;
  stop(containerId: string, timeoutSeconds: number): Promise<void>;
  remove(containerId: string, force?: boolean): Promise<void>;
  inspect(containerId: string): Promise<{id:string;running:boolean;image:string}>;
  /** Lists containers carrying the Harness managed label, including stopped containers. */
  listManaged?():Promise<string[]>;
  exec(containerId: string,args: string[],options:{cwd:string;timeoutMs:number;signal?:AbortSignal}):Promise<ComputerCommandResult>;
}

export interface ComputerManagerOptions {
  rootDirectory: string;
  requireRootless?: boolean;
  allowedImages?: string[];
  maxCpuCores?: number;
  maxMemoryBytes?: number;
  maxPids?: number;
}

export interface ComputerManager {
  create(input:CreateComputerInput):Promise<ComputerRecord>;
  inspect(id:string):Promise<ComputerRecord>;
  start(id:string,secrets?:Record<string,string>):Promise<ComputerRecord>;
  stop(id:string):Promise<ComputerRecord>;
  reset(id:string,secrets?:Record<string,string>):Promise<ComputerRecord>;
  rebuild(id:string,secrets?:Record<string,string>):Promise<ComputerRecord>;
  remove(id:string,options?:{purgePersistentState?:boolean}):Promise<void>;
  list():Promise<ComputerRecord[]>;
}

export class ComputerRuntimeError extends Error {
  constructor(readonly code:string,message:string) {
    super(message);
    this.name="ComputerRuntimeError";
  }
}
