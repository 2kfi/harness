import fs from "node:fs/promises";
import os from "node:os";
import { execFile } from "node:child_process";

export interface NodeInventory {
  collected_at: string;
  os: { name: string; distribution?: string; version?: string; kernel?: string; architecture: string };
  cpu: { model?: string; architecture?: string; physical_cores?: number; logical_cores?: number; features?: string[] };
  memory: { total_bytes: number; swap_total_bytes: number };
  gpus?: Array<{ vendor?: string; model: string; count: number; vram_bytes?: number; driver_version?: string; runtime?: string }>;
  storage?: Array<{ device?: string; filesystem?: string; total_bytes: number; available_bytes: number }>;
  container_runtime?: { kind: string; version?: string; rootless_supported: boolean; rootless_enabled: boolean; cgroup_version?: string };
  runtimes?: Array<{ name: string; version?: string; available: boolean }>;
  capabilities?: Array<{ name: string; detected: boolean; supported: boolean; available: boolean; permitted: boolean }>;
}

export interface NodeTelemetry {
  sampled_at: string;
  sample_interval_ms: number;
  cpu_utilization?: number;
  load_average?: number[];
  memory_available_bytes: number;
  swap_used_bytes?: number;
  storage_available_bytes?: number;
  gpus?: Array<{ index: number; utilization?: number; available_vram_bytes?: number }>;
  active_computers?: number;
  active_runs?: number;
  reserved?: { cpu_millicores?: number; memory_bytes?: number; vram_bytes?: number; disk_bytes?: number; pids?: number };
  worker_health: string;
}

export function parseOSRelease(content: string): { distribution?: string; version?: string } {
  const values = new Map<string,string>();
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (!match) continue;
    let value = match[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1,-1);
    }
    values.set(match[1]!,value);
  }
  const distribution = values.get("PRETTY_NAME") || values.get("NAME");
  const version = values.get("VERSION_ID") || values.get("VERSION");
  return {
    ...(distribution ? { distribution: distribution.slice(0,256) } : {}),
    ...(version ? { version: version.slice(0,128) } : {}),
  };
}

export function parseMemInfo(content: string): { swapTotalBytes: number; swapFreeBytes: number } {
  const values = new Map<string,number>();
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_]+):\s+(\d+)\s+kB$/);
    if (match) values.set(match[1]!,Number(match[2]!)*1024);
  }
  return {
    swapTotalBytes: values.get("SwapTotal") ?? 0,
    swapFreeBytes: values.get("SwapFree") ?? 0,
  };
}

export function parseCPUInfo(content: string): { model?: string; physicalCores?: number; features: string[] } {
  const model = content.match(/^(?:model name|Hardware)\s*:\s*(.+)$/m)?.[1]?.trim();
  const corePairs = new Set<string>();
  for (const block of content.split(/\n\s*\n/)) {
    const physical = block.match(/^physical id\s*:\s*(\S+)/m)?.[1];
    const core = block.match(/^core id\s*:\s*(\S+)/m)?.[1];
    if (core) corePairs.add((physical ?? "0") + ":" + core);
  }
  const featuresRaw = content.match(/^(?:flags|Features)\s*:\s*(.+)$/m)?.[1] ?? "";
  return {
    ...(model ? { model: model.slice(0,256) } : {}),
    ...(corePairs.size ? { physicalCores: corePairs.size } : {}),
    features: featuresRaw.split(/\s+/).filter(Boolean).slice(0,256),
  };
}

export function parseNvidiaSMI(content: string): Array<{ model: string; vramBytes?: number; utilization?: number; availableVramBytes?: number }> {
  const output: Array<{ model: string; vramBytes?: number; utilization?: number; availableVramBytes?: number }> = [];
  for (const line of content.split(/\r?\n/)) {
    const fields = line.split(",").map(part => part.trim());
    if (!fields[0] || fields[0].includes("N/A")) continue;
    const number = (value: string | undefined) => value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : undefined;
    const totalMiB = number(fields[1]);
    const utilization = number(fields[2]);
    const freeMiB = number(fields[3]);
    output.push({
      model: fields[0].slice(0,256),
      ...(totalMiB !== undefined ? { vramBytes: Math.round(totalMiB*1024*1024) } : {}),
      ...(utilization !== undefined && utilization <= 100 ? { utilization } : {}),
      ...(freeMiB !== undefined ? { availableVramBytes: Math.round(freeMiB*1024*1024) } : {}),
    });
  }
  return output;
}

function runReadOnly(command: string, args: string[], timeout = 1500): Promise<string> {
  return new Promise(resolve => {
    execFile(command,args,{timeout,maxBuffer:64*1024,windowsHide:true},(error,stdout) => {
      resolve(error ? "" : String(stdout).trim());
    });
  });
}

async function readText(file: string): Promise<string> {
  try { return await fs.readFile(file,"utf8"); } catch { return ""; }
}

async function diskUsage(directory: string): Promise<{ totalBytes: number; availableBytes: number } | undefined> {
  try {
    const usage=await fs.statfs(directory);
    const blockSize=Number(usage.bsize);
    return {
      totalBytes: Math.max(0,Number(usage.blocks)*blockSize),
      availableBytes: Math.max(0,Number(usage.bavail)*blockSize),
    };
  } catch { return undefined; }
}

async function gpuSnapshot(): Promise<ReturnType<typeof parseNvidiaSMI>> {
  const result=await runReadOnly("nvidia-smi",[
    "--query-gpu=name,memory.total,utilization.gpu,memory.free",
    "--format=csv,noheader,nounits",
  ],2000);
  return result ? parseNvidiaSMI(result) : [];
}

async function dockerSnapshot(): Promise<NodeInventory["container_runtime"] | undefined> {
  const version=await runReadOnly("docker",["version","--format={{.Server.Version}}"],2500);
  if (!version) return undefined;
  const security=await runReadOnly("docker",["info","--format={{json .SecurityOptions}}"],2500);
  let rootless=false;
  try {
    const options=JSON.parse(security) as unknown;
    rootless=Array.isArray(options) && options.some(value=>String(value).toLowerCase().includes("rootless"));
  } catch { /* Runtime is installed but daemon security details are unavailable. */ }
  const cgroup=await readText("/sys/fs/cgroup/cgroup.controllers");
  return {
    kind:"docker",version:version.slice(0,128),rootless_supported:rootless,
    rootless_enabled:rootless,
    ...(cgroup ? {cgroup_version:"v2"} : {}),
  };
}

export async function collectStaticNodeInventory(workspaceDirectory: string, permitted: (capability: string) => boolean = () => false): Promise<NodeInventory> {
  const platform=os.platform();
  const architecture=os.arch();
  const cpuList=os.cpus();
  const [osRelease,cpuInfo,memInfo,disk,gpus,docker,python,go]=await Promise.all([
    readText("/etc/os-release"),
    readText("/proc/cpuinfo"),
    readText("/proc/meminfo"),
    diskUsage(workspaceDirectory),
    gpuSnapshot(),
    dockerSnapshot(),
    runReadOnly("python3",["--version"],1200),
    runReadOnly("go",["version"],1200),
  ]);
  const release=parseOSRelease(osRelease);
  const cpu=parseCPUInfo(cpuInfo);
  const cpuModel=cpu.model || cpuList[0]?.model;
  const memory=parseMemInfo(memInfo);
  const runtimes: NonNullable<NodeInventory["runtimes"]> = [
    {name:"node",version:process.version,available:true},
    {name:"python3",...(python ? {version:python.replace(/^Python\s+/,"").slice(0,128)} : {}),available:Boolean(python)},
    {name:"go",...(go ? {version:go.slice(0,128)} : {}),available:Boolean(go)},
  ];
  const capabilities: NonNullable<NodeInventory["capabilities"]> = [
    {name:"runtime.node",detected:true,supported:true,available:true,permitted:permitted("runtime.node")},
    {name:"container.docker",detected:Boolean(docker),supported:Boolean(docker),available:Boolean(docker),permitted:permitted("container.docker")},
    {name:"accelerator.nvidia",detected:gpus.length>0,supported:gpus.length>0,available:gpus.length>0,permitted:permitted("accelerator.nvidia")},
  ];
  const inventory: NodeInventory = {
    collected_at:new Date().toISOString(),
    os:{
      name:platform,architecture,
      ...(release.distribution ? {distribution:release.distribution} : {}),
      ...(release.version ? {version:release.version} : {}),
      ...(os.release() ? {kernel:os.release().slice(0,128)} : {}),
    },
    cpu:{
      ...(cpuModel ? {model:cpuModel.slice(0,256)} : {}),
      architecture,logical_cores:cpuList.length,
      ...(cpu.physicalCores ? {physical_cores:cpu.physicalCores} : {}),
      ...(cpu.features.length ? {features:cpu.features} : {}),
    },
    memory:{total_bytes:os.totalmem(),swap_total_bytes:memory.swapTotalBytes},
    ...(gpus.length ? {gpus:gpus.map(gpu=>({vendor:"NVIDIA",model:gpu.model,count:1,...(gpu.vramBytes ? {vram_bytes:gpu.vramBytes} : {}),runtime:"nvidia-smi"}))} : {}),
    ...(disk ? {storage:[{total_bytes:disk.totalBytes,available_bytes:disk.availableBytes}]} : {}),
    ...(docker ? {container_runtime:docker} : {}),
    runtimes,capabilities,
  };
  return inventory;
}

async function cpuUtilization(sampleMs: number): Promise<number | undefined> {
  if (os.platform()==="win32") return undefined;
  const before=os.cpus().map(cpu=>cpu.times);
  await new Promise(resolve=>setTimeout(resolve,Math.max(50,Math.min(sampleMs,1000))));
  const after=os.cpus().map(cpu=>cpu.times);
  let idle=0,total=0;
  for (let i=0;i<Math.min(before.length,after.length);i++) {
    const first=before[i]!,last=after[i]!;
    const deltaIdle=last.idle-first.idle;
    const deltaTotal=Object.keys(last).reduce((sum,key)=>sum+((last as Record<string,number>)[key]-(first as unknown as Record<string,number>)[key]),0);
    if (deltaIdle>=0 && deltaTotal>0) { idle+=deltaIdle; total+=deltaTotal; }
  }
  return total>0 ? Math.max(0,Math.min(100,100*(1-idle/total))) : undefined;
}

export async function collectNodeTelemetry(
  workspaceDirectory: string,
  options: { sampleIntervalMs?: number; activeRuns?: number; activeComputers?: number } = {},
): Promise<NodeTelemetry> {
  const sampledAt=new Date().toISOString();
  const [cpu,disk,gpus,memInfo]=await Promise.all([
    cpuUtilization(100),
    diskUsage(workspaceDirectory),
    gpuSnapshot(),
    readText("/proc/meminfo"),
  ]);
  const swap=parseMemInfo(memInfo);
  const load=os.loadavg();
  const telemetry: NodeTelemetry = {
    sampled_at:sampledAt,
    sample_interval_ms:options.sampleIntervalMs ?? 30000,
    memory_available_bytes:os.freemem(),
    worker_health:"healthy",
    ...(cpu !== undefined ? {cpu_utilization:cpu} : {}),
    ...(load.some(value=>value>0) ? {load_average:load} : {}),
    ...(swap.swapTotalBytes>0 ? {swap_used_bytes:Math.max(0,swap.swapTotalBytes-swap.swapFreeBytes)} : {}),
    ...(disk ? {storage_available_bytes:disk.availableBytes} : {}),
    ...(gpus.length ? {gpus:gpus.map((gpu,index)=>({index,...(gpu.utilization!==undefined ? {utilization:gpu.utilization} : {}),...(gpu.availableVramBytes!==undefined ? {available_vram_bytes:gpu.availableVramBytes} : {})}))} : {}),
    ...(options.activeRuns!==undefined ? {active_runs:Math.max(0,options.activeRuns)} : {}),
    ...(options.activeComputers!==undefined ? {active_computers:Math.max(0,options.activeComputers)} : {}),
  };
  return telemetry;
}
