import test from "node:test";
import assert from "node:assert/strict";
import type { ComputerCommandExecutor,ComputerCommandResult } from "../src/worker/computers/types.js";
import { EnvironmentProfileService } from "../src/worker/computers/environments.js";

class FakeExecutor implements ComputerCommandExecutor {
  readonly commands:string[]=[];
  async runCommand(input:{command:string}):Promise<ComputerCommandResult> {
    this.commands.push(input.command);
    return {stdout:"ok",stderr:"",exitCode:0,truncated:false};
  }
}

test("Environment Profiles expose versioned setup and cache-aware built-in profiles",async()=>{
  const service=new EnvironmentProfileService();
  const profiles=service.list();
  assert.deepEqual(profiles.map(profile=>profile.id).sort(),["go-build","node-typescript","python-kaggle","python-venv"]);
  assert.ok(profiles.every(profile=>profile.version===1));
  const python=new FakeExecutor();
  await service.prepare("python-venv",python);
  assert.ok(python.commands.some(command=>command.includes("python3 -m venv .venv")));
  assert.ok(python.commands.some(command=>command.includes("/cache/pip")));
  const kaggle=service.get("python-kaggle");
  assert.deepEqual(kaggle.requiredSecrets,["KAGGLE_TOKEN"]);
  const go=new FakeExecutor();
  await service.prepare("go-build",go);
  assert.ok(go.commands.some(command=>command.includes("GOMODCACHE=/cache/go/pkg/mod")));
  const node=new FakeExecutor();
  await service.prepare("node-typescript",node);
  assert.ok(node.commands.some(command=>command.includes("npm ci --offline --ignore-scripts")));
});

test("Environment Profile stops after a failed setup step",async()=>{
  const commands:string[]=[];
  const executor:ComputerCommandExecutor={
    async runCommand(input) {
      commands.push(input.command);
      return {stdout:"",stderr:"setup failed",exitCode:1,truncated:false};
    },
  };
  const result=await new EnvironmentProfileService().prepare("python-venv",executor);
  assert.equal(result.length,1);
  assert.equal(commands.length,1);
});
