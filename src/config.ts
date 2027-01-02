import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface ModelRouteConfig {
  baseUrl?: string;
  model: string;
  apiKey?: string;
  temperature?: number;
  maxOutputTokens?: number;
  maxContextTokens?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  latencyMsHint?: number;
  costWeight?: number;
}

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
  agent: {
    maxToolRounds: number;
    maxToolOutputChars: number;
    allowShell: boolean;
    toolMode: "auto" | "native" | "json";
    models?: Record<string, string>;
    maxRepeatedToolCalls?: number;
    maxFailedToolRounds?: number;
    stream?: boolean;
  };
  routing?: {
    enabled?: boolean;
    routes?: Record<string, ModelRouteConfig>;
    default?: string;
  };
  retrieval?: {
    rerank?: boolean;
    queryTransform?: boolean;
    maxCandidates?: number;
  };
  metrics?: { enabled?: boolean };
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

function parseNumber(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${name}: expected a number.`);
  return parsed;
}

function parseInteger(name: string, value: string | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = parseNumber(name, value, fallback);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max === Number.MAX_SAFE_INTEGER ? "MAX_SAFE_INTEGER" : max}.`);
  }
  return parsed;
}

function expectFiniteNumber(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid ${name}: expected a finite number.`);
  return value;
}

function expectInteger(name: string, value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = expectFiniteNumber(name, value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max === Number.MAX_SAFE_INTEGER ? "MAX_SAFE_INTEGER" : max}.`);
  }
  return parsed;
}

function validateConfig(config: HarnessConfig): HarnessConfig {
  expectInteger("config.context.maxTokens", config.context.maxTokens, 256);
  expectInteger("config.context.reserveOutputTokens", config.context.reserveOutputTokens, 0);
  expectInteger("config.context.retrievalTokens", config.context.retrievalTokens, 0);
  expectInteger("config.context.recentMessages", config.context.recentMessages, 0);
  expectFiniteNumber("config.context.compactAtRatio", config.context.compactAtRatio);
  if (config.context.compactAtRatio <= 0 || config.context.compactAtRatio > 1) {
    throw new Error("Invalid config.context.compactAtRatio: expected a number > 0 and <= 1.");
  }
  expectInteger("config.agent.maxToolRounds", config.agent.maxToolRounds, 0);
  expectInteger("config.agent.maxToolOutputChars", config.agent.maxToolOutputChars, 1);
  expectInteger("config.agent.maxRepeatedToolCalls", config.agent.maxRepeatedToolCalls ?? 2, 0);
  expectInteger("config.agent.maxFailedToolRounds", config.agent.maxFailedToolRounds ?? 3, 0);
  expectInteger("config.model.maxOutputTokens", config.model.maxOutputTokens, 1);
  expectFiniteNumber("config.model.temperature", config.model.temperature);
  expectInteger("config.worker.httpPort", config.worker.httpPort, 1, 65535);
  expectInteger("config.retrieval.maxCandidates", config.retrieval?.maxCandidates ?? 24, 1);
  if (config.context.reserveOutputTokens >= config.context.maxTokens) {
    throw new Error("Invalid config: context.reserveOutputTokens must be less than context.maxTokens.");
  }
  return config;
}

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
      temperature: parseNumber("HARNESS_TEMPERATURE", process.env["HARNESS_TEMPERATURE"], 0.2),
      maxOutputTokens: parseInteger("HARNESS_MAX_OUTPUT_TOKENS", process.env["HARNESS_MAX_OUTPUT_TOKENS"], 1024, 1),
    },
    embeddings: {
      baseUrl: process.env["HARNESS_EMBEDDING_BASE_URL"] ?? "",
      model: process.env["HARNESS_EMBEDDING_MODEL"] ?? "",
      apiKey: process.env["HARNESS_EMBEDDING_API_KEY"] ?? "",
    },
    context: {
      maxTokens: parseInteger("HARNESS_CONTEXT_TOKENS", process.env["HARNESS_CONTEXT_TOKENS"], 8192, 256),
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
      models: {},
      maxRepeatedToolCalls: 2,
      maxFailedToolRounds: 3,
      stream: bool(process.env["HARNESS_STREAM"], false),
    },
    routing: { enabled: bool(process.env["HARNESS_ROUTING"], false), routes: {}, default: "" },
    retrieval: { rerank: bool(process.env["HARNESS_RETRIEVAL_RERANK"], false), queryTransform: bool(process.env["HARNESS_QUERY_TRANSFORM"], true), maxCandidates: parseInteger("HARNESS_RETRIEVAL_CANDIDATES", process.env["HARNESS_RETRIEVAL_CANDIDATES"], 24, 1) },
    metrics: { enabled: bool(process.env["HARNESS_METRICS"], true) },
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
      httpPort: parseInteger("HARNESS_WORKER_PORT", process.env["HARNESS_WORKER_PORT"], 4070, 1, 65535),
      socketPath: path.join(root, "state", "worker.sock"),
      allowRemote: bool(process.env["HARNESS_WORKER_ALLOW_REMOTE"], false),
      tlsCertFile: process.env["HARNESS_WORKER_TLS_CERT"] ? path.resolve(root, process.env["HARNESS_WORKER_TLS_CERT"]) : "",
      tlsKeyFile: process.env["HARNESS_WORKER_TLS_KEY"] ? path.resolve(root, process.env["HARNESS_WORKER_TLS_KEY"]) : "",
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
  const agentModels = Object.fromEntries(Object.entries(user.agent?.models ?? {})
    .filter(([name, model]) => /^[a-z][a-z0-9_-]{0,31}$/i.test(name) && typeof model === "string" && Boolean(model.trim()) && model.length <= 128)
    .map(([name, model]) => [name, model.trim()]));
  const routes = Object.fromEntries(Object.entries(user.routing?.routes ?? {})
    .filter(([name, route]) => /^[a-z][a-z0-9_-]{0,31}$/i.test(name) && route && typeof route === "object" && typeof (route as ModelRouteConfig).model === "string" && String((route as ModelRouteConfig).model).trim())
    .map(([name, route]) => {
      const r = route as ModelRouteConfig;
      return [name, {
        model: r.model.trim(),
        ...(typeof r.baseUrl === "string" && r.baseUrl.trim() ? { baseUrl: r.baseUrl.trim() } : {}),
        ...(typeof r.apiKey === "string" ? { apiKey: r.apiKey } : {}),
        ...(typeof r.temperature === "number" ? { temperature: r.temperature } : {}),
        ...(typeof r.maxOutputTokens === "number" ? { maxOutputTokens: r.maxOutputTokens } : {}),
        ...(typeof r.maxContextTokens === "number" ? { maxContextTokens: r.maxContextTokens } : {}),
        ...(typeof r.supportsVision === "boolean" ? { supportsVision: r.supportsVision } : {}),
        ...(typeof r.supportsTools === "boolean" ? { supportsTools: r.supportsTools } : {}),
        ...(typeof r.latencyMsHint === "number" ? { latencyMsHint: r.latencyMsHint } : {}),
        ...(typeof r.costWeight === "number" ? { costWeight: r.costWeight } : {}),
      } satisfies ModelRouteConfig];
    }));
  return validateConfig({
    ...base,
    ...user,
    model: { ...base.model, ...user.model },
    embeddings: { ...base.embeddings, ...user.embeddings },
    context: { ...base.context, ...user.context },
    agent: { ...base.agent, ...user.agent, models: { ...base.agent.models, ...agentModels } },
    routing: { ...base.routing, ...user.routing, routes: { ...(base.routing?.routes ?? {}), ...routes } },
    retrieval: { ...base.retrieval, ...user.retrieval },
    metrics: { ...base.metrics, ...user.metrics },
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
  });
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
