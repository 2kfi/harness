import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import {
  parseCPUInfo,
  parseMemInfo,
  parseNvidiaSMI,
  parseOSRelease,
  collectNodeTelemetry,
  collectStaticNodeInventory,
} from "../src/worker/inventory.js";

test("parseOSRelease reads quoted and unquoted distribution metadata",()=>{
  const parsed=parseOSRelease([
    'NAME="Debian GNU/Linux"',
    'VERSION_ID="13"',
    'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"',
  ].join("\n"));
  assert.equal(parsed.distribution,"Debian GNU/Linux 13 (trixie)");
  assert.equal(parsed.version,"13");
});

test("parseMemInfo converts kB to bytes and defaults absent swap values",()=>{
  assert.deepEqual(parseMemInfo("MemTotal:  8192 kB\nSwapTotal: 2048 kB\nSwapFree: 512 kB"),{
    swapTotalBytes:2097152,swapFreeBytes:524288,
  });
  assert.deepEqual(parseMemInfo("MemTotal: 8192 kB"),{swapTotalBytes:0,swapFreeBytes:0});
});

test("parseCPUInfo reports model, physical cores, and CPU feature tokens",()=>{
  const parsed=parseCPUInfo([
    "processor : 0","physical id : 0","core id : 0","model name : Example CPU",
    "flags : sse sse2 avx","",
    "processor : 1","physical id : 0","core id : 1","model name : Example CPU",
  ].join("\n"));
  assert.equal(parsed.model,"Example CPU");
  assert.equal(parsed.physicalCores,2);
  assert.deepEqual(parsed.features,["sse","sse2","avx"]);
});

test("parseNvidiaSMI accepts available measurements and skips unavailable fields",()=>{
  assert.deepEqual(parseNvidiaSMI("NVIDIA Example GPU, 8192, 34, 4096\nNVIDIA Other GPU, N/A, N/A, N/A"),[
    {model:"NVIDIA Example GPU",vramBytes:8589934592,utilization:34,availableVramBytes:4294967296},
    {model:"NVIDIA Other GPU"},
  ]);
});

test("node probes remain best-effort when optional host tools are absent",async()=>{
  const workspace=await fs.mkdtemp(path.join(os.tmpdir(),"harness-node-inventory-"));
  try {
    const inventory=await collectStaticNodeInventory(workspace);
    assert.ok(inventory.collected_at);
    assert.equal(inventory.os.name,os.platform());
    assert.equal(inventory.os.architecture,os.arch());
    assert.ok(inventory.cpu.logical_cores && inventory.cpu.logical_cores>0);
    assert.ok(inventory.memory.total_bytes>0);
    assert.ok(inventory.runtimes?.some(runtime=>runtime.name==="node" && runtime.available));
    // Optional probes may return no GPU, Docker, or Python details on CI hosts.
    assert.ok(Array.isArray(inventory.capabilities));
    const telemetry=await collectNodeTelemetry(workspace,{sampleIntervalMs:30000,activeRuns:2});
    assert.ok(telemetry.sampled_at);
    assert.ok(telemetry.memory_available_bytes>=0);
    assert.equal(telemetry.active_runs,2);
    assert.equal(telemetry.sample_interval_ms,30000);
  } finally {
    await fs.rm(workspace,{recursive:true,force:true});
  }
});
