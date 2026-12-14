import type { ComputerCommandExecutor,ComputerCommandResult } from "./types.js";

export type EnvironmentProfileID = "python-venv" | "python-kaggle" | "go-build" | "node-typescript";

export interface EnvironmentProfile {
  id: EnvironmentProfileID;
  version: number;
  description: string;
  requiredSecrets: string[];
  prepare(executor:ComputerCommandExecutor,signal?:AbortSignal):Promise<ComputerCommandResult[]>;
}

const profiles:Record<EnvironmentProfileID,Omit<EnvironmentProfile,"prepare"> & {commands:string[]}> = {
  "python-venv":{
    id:"python-venv",version:1,
    description:"Python virtual environment with isolated package and wheel cache.",
    requiredSecrets:[],
    commands:[
      "python3 -m venv .venv",
      "mkdir -p /cache/pip/wheels .cache",
      ". .venv/bin/activate && python -m pip config set global.cache-dir /cache/pip",
    ],
  },
  "python-kaggle":{
    id:"python-kaggle",version:1,
    description:"Python virtual environment with the Kaggle client. KAGGLE_TOKEN is a separately granted Secret Reference and is never written into the profile.",
    requiredSecrets:["KAGGLE_TOKEN"],
    commands:[
      "python3 -m venv .venv",
      "mkdir -p /cache/pip/wheels .cache",
      ". .venv/bin/activate && python -m pip config set global.cache-dir /cache/pip",
      ". .venv/bin/activate && python -m pip install --no-index --find-links=/cache/pip/wheels kaggle",
    ],
  },
  "go-build":{
    id:"go-build",version:1,
    description:"Go build environment using the shared managed module/build cache.",
    requiredSecrets:[],
    commands:[
      "mkdir -p /cache/go/pkg/mod /cache/go/build",
      "go env -w GOMODCACHE=/cache/go/pkg/mod GOCACHE=/cache/go/build",
    ],
  },
  "node-typescript":{
    id:"node-typescript",version:1,
    description:"Node/TypeScript environment using the shared npm cache and lockfile-only offline install.",
    requiredSecrets:[],
    commands:[
      "mkdir -p /cache/npm",
      "npm config set cache /cache/npm",
      "if [ -f package-lock.json ]; then npm ci --offline --ignore-scripts --no-audit --no-fund; fi",
    ],
  },
};

export class EnvironmentProfileService {
  list():EnvironmentProfile[] {
    return Object.values(profiles).map(({commands,...profile})=>({
      ...profile,
      prepare:(executor,signal)=>this.runCommands(executor,commands,signal),
    }));
  }

  get(id:string):EnvironmentProfile {
    if(!Object.prototype.hasOwnProperty.call(profiles,id)) throw new Error("Unsupported Environment Profile.");
    const profile=profiles[id as EnvironmentProfileID];
    return {
      id:profile.id,version:profile.version,description:profile.description,
      requiredSecrets:[...profile.requiredSecrets],
      prepare:(executor,signal)=>this.runCommands(executor,profile.commands,signal),
    };
  }

  async prepare(id:string,executor:ComputerCommandExecutor,signal?:AbortSignal):Promise<ComputerCommandResult[]> {
    return this.get(id).prepare(executor,signal);
  }

  private async runCommands(executor:ComputerCommandExecutor,commands:string[],signal?:AbortSignal):Promise<ComputerCommandResult[]> {
    const results:ComputerCommandResult[]=[];
    for(const command of commands) {
      const result=await executor.runCommand({command,cwd:"/workspace",timeoutMs:30*60*1000,...(signal?{signal}:{})});
      results.push(result);
      if(result.exitCode!==0) break;
    }
    return results;
  }
}
