import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface HarnessConfig {
  model: {
    baseUrl: string;
    name: string;
    apiKey: string;
    temperature: number;
    maxOutputTokens: number;
  };
  embeddings: { baseUrl: string; model: string; apiKey: string };
  context: {
    maxTokens: number;
    reserveOutputTokens: number;
    retrievalTokens: number;
    recentMessages: number;
    compactAtRatio: number;
  };
  agent: { maxToolRounds: number; maxToolOutputChars: number; allowShell: boolean; toolMode: "auto" | "native" | "json" };
  paths: { raw: string; wiki: string; aiOut: string; state: string; workspace: string };
  mcp: { servers: Record<string, MCPServerConfig> };
  worker: {
    httpHost: string;
    httpPort: number;
    socketPath: string;
    allowRemote: boolean;
    tlsCertFile: string;
    tlsKeyFile: string;
  };
  controlPlane: {
    enabled: boolean;
    serverUrl: string;
    displayName: string;
    syncIntervalMs: number;
  };
  computers: {
    enabled: boolean;
    rootDirectory: string;
    requireRootless: boolean;
    defaultImage: string;
    allowedImages: string[];
    maxCpuCores: number;
    maxMemoryBytes: number;
    maxPids: number;
  };
}

export interface MCPServerConfig {
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

const bool = (value: string | undefined, fallback: boolean) => value === undefined ? fallback : value.toLowerCase() === "true";
const number = (value: string | undefined, fallback: number) => value === undefined ? fallback : Number.isFinite(Number(value)) ? Number(value) : fallback;

/** The single default home for configuration, data, sessions, logs, and skills. */
export function getHarnessHome(): string {
  const configured = process.env["HARNESS_HOME"]?.trim();
  return path.resolve(configured || path.join(os.homedir(), ".harness"));
}

export function defaultConfig(root = getHarnessHome()): HarnessConfig {
  return {
    model: {
      baseUrl: process.env["HARNESS_BASE_URL"] ?? "http://127.0.0.1:11434/v1",
      name: process.env["HARNESS_MODEL"] ?? "qwen3.5:0.8b",
      apiKey: process.env["HARNESS_API_KEY"] ?? "",
      temperature: number(process.env["HARNESS_TEMPERATURE"], 0.2),
      maxOutputTokens: number(process.env["HARNESS_MAX_OUTPUT_TOKENS"], 1024),
    },
    embeddings: {
      baseUrl: process.env["HARNESS_EMBEDDING_BASE_URL"] ?? "",
      model: process.env["HARNESS_EMBEDDING_MODEL"] ?? "",
      apiKey: process.env["HARNESS_EMBEDDING_API_KEY"] ?? "",
    },
    context: {
      maxTokens: number(process.env["HARNESS_CONTEXT_TOKENS"], 8192),
      reserveOutputTokens: 1024,
      retrievalTokens: 1600,
      recentMessages: 10,
      compactAtRatio: 0.78,
    },
    agent: {
      maxToolRounds: 8,
      maxToolOutputChars: 7000,
      allowShell: bool(process.env["HARNESS_ALLOW_SHELL"], false),
      toolMode: process.env["HARNESS_TOOL_MODE"] === "json" || process.env["HARNESS_TOOL_MODE"] === "native" ? process.env["HARNESS_TOOL_MODE"] : "auto",
    },
    paths: {
      raw: path.join(root, "RAW"),
      wiki: path.join(root, "wiki"),
      aiOut: path.join(root, "AI_out"),
      state: path.join(root, "state"),
      workspace: root,
    },
    mcp: { servers: {} },
    worker: {
      httpHost: process.env["HARNESS_WORKER_HOST"] ?? "127.0.0.1",
      httpPort: number(process.env["HARNESS_WORKER_PORT"], 4070),
      socketPath: path.join(root, "state", "worker.sock"),
      allowRemote: bool(process.env["HARNESS_WORKER_ALLOW_REMOTE"], false),
      tlsCertFile: process.env["HARNESS_WORKER_TLS_CERT"] ? path.resolve(root, process.env["HARNESS_WORKER_TLS_CERT"]) : "",
      tlsKeyFile: process.env["HARNESS_WORKER_TLS_KEY"] ? path.resolve(root, process.env["HARNESS_WORKER_TLS_KEY"]) : "",
    },
    controlPlane: {
      enabled: bool(process.env["HARNESS_CONTROL_PLANE_ENABLED"], false),
      serverUrl: process.env["HARNESS_SERVER_URL"] ?? "",
      displayName: process.env["HARNESS_SERVER_DISPLAY_NAME"] ?? "",
      syncIntervalMs: number(process.env["HARNESS_CONTROL_PLANE_INTERVAL_MS"], 30000),
    },
    computers: {
      enabled: bool(process.env["HARNESS_MANAGED_COMPUTERS_ENABLED"], process.env["HARNESS_CONTROL_PLANE_ENABLED"] === "true"),
      rootDirectory: path.resolve(root,process.env["HARNESS_COMPUTER_ROOT"] ?? "computers"),
      requireRootless: bool(process.env["HARNESS_COMPUTER_REQUIRE_ROOTLESS"], true),
      defaultImage: process.env["HARNESS_COMPUTER_DEFAULT_IMAGE"] ?? "python:3.12-slim",
      allowedImages: (process.env["HARNESS_COMPUTER_ALLOWED_IMAGES"] ??
        "python:3.12-slim,node:22-bookworm-slim,golang:1.24-bookworm").split(",").map(value=>value.trim()).filter(Boolean),
      maxCpuCores: number(process.env["HARNESS_COMPUTER_MAX_CPU"], 4),
      maxMemoryBytes: number(process.env["HARNESS_COMPUTER_MAX_MEMORY_BYTES"], 8*1024*1024*1024),
      maxPids: number(process.env["HARNESS_COMPUTER_MAX_PIDS"], 256),
    },
  };
}

export function loadConfig(root = getHarnessHome()): HarnessConfig {
  loadDotEnv(root);
  const base = defaultConfig(root);
  const modernPath = path.join(root, "config.json");
  const legacyPath = path.join(root, "harness.config.json");
  const configPath = fs.existsSync(modernPath) ? modernPath : legacyPath;
  if (!fs.existsSync(configPath)) return base;

  const user = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<HarnessConfig>;
  const relativeOrAbsolute = (value: string | undefined, fallback: string) => {
    if (!value) return fallback;
    return path.isAbsolute(value) ? value : path.resolve(root, value);
  };
  return {
    ...base,
    ...user,
    model: { ...base.model, ...user.model },
    embeddings: { ...base.embeddings, ...user.embeddings },
    context: { ...base.context, ...user.context },
    agent: { ...base.agent, ...user.agent },
    paths: {
      raw: relativeOrAbsolute(user.paths?.raw, base.paths.raw),
      wiki: relativeOrAbsolute(user.paths?.wiki, base.paths.wiki),
      aiOut: relativeOrAbsolute(user.paths?.aiOut, base.paths.aiOut),
      state: relativeOrAbsolute(user.paths?.state, base.paths.state),
      workspace: relativeOrAbsolute(user.paths?.workspace, base.paths.workspace),
    },
    mcp: { ...base.mcp, ...user.mcp, servers: { ...base.mcp.servers, ...user.mcp?.servers } },
    worker: {
      ...base.worker,
      ...user.worker,
      socketPath: relativeOrAbsolute(user.worker?.socketPath, base.worker.socketPath),
      tlsCertFile: relativeOrAbsolute(user.worker?.tlsCertFile, base.worker.tlsCertFile),
      tlsKeyFile: relativeOrAbsolute(user.worker?.tlsKeyFile, base.worker.tlsKeyFile),
    },
    controlPlane: { ...base.controlPlane, ...user.controlPlane },
    computers: {
      ...base.computers,
      ...user.computers,
      rootDirectory: user.computers?.rootDirectory
        ? relativeOrAbsolute(user.computers.rootDirectory,base.computers.rootDirectory)
        : base.computers.rootDirectory,
    },
  };
}

/** Save paths relative to the Harness home to keep config portable. */
export function writeConfig(root: string, config: HarnessConfig): void {
  const relative = (value: string) => path.relative(root, value) || ".";
  const serializable = {
    ...config,
    paths: {
      raw: relative(config.paths.raw),
      wiki: relative(config.paths.wiki),
      aiOut: relative(config.paths.aiOut),
      state: relative(config.paths.state),
      workspace: relative(config.paths.workspace),
    },
    worker: {
      ...config.worker,
      socketPath: relative(config.worker.socketPath),
      tlsCertFile: config.worker.tlsCertFile ? relative(config.worker.tlsCertFile) : "",
      tlsKeyFile: config.worker.tlsKeyFile ? relative(config.worker.tlsKeyFile) : "",
    },
  };
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, "config.json");
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(serializable, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
  try { fs.chmodSync(target, 0o600); } catch { /* ACLs may replace POSIX mode bits. */ }
}

function loadDotEnv(root: string): void {
  const file = path.join(root, ".env");
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1]!;
    // One-time enrollment credentials must be injected by the service manager,
    // never loaded from .env inside the agent-readable workspace.
    if (key === "HARNESS_SERVER_ENROLLMENT_TOKEN") continue;
    if (process.env[key] !== undefined) continue;
    let value = match[2]!.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try { value = JSON.parse(value) as string; } catch { value = value.slice(1, -1); }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    process.env[key] = value;
  }
}
