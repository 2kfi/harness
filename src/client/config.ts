import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerClientOptions } from "./types.js";

interface ClientConfigFile {
  worker?: {
    url?: string;
    socketPath?: string;
  };
  server?: {
    url?: string;
  };
}

export interface ResolvedClientOptions extends WorkerClientOptions {
  connectionKey: string;
  home: string;
  serverUrl?: string;
}

/** Resolve connection settings without ever persisting a bearer token. */
export function resolveWorkerOptions(
  home = getHarnessHome(),
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): ResolvedClientOptions {
  const configPath = getClientConfigPath(env);
  if (isWithinDirectory(home, configPath)) {
    throw new Error("Client configuration must live outside the agent workspace: " + configPath);
  }
  let config: ClientConfigFile = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (isRecord(parsed)) config = parsed as ClientConfigFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Unable to read " + configPath + ": " + errorMessage(error));
    }
  }

  const configuredUrl = config.worker?.url;
  const configuredSocket = config.worker?.socketPath;
  const serverOverride = optionValue(args, "--server-url");
  const rawServerUrl = serverOverride ?? env["HARNESS_SERVER_URL"] ?? config.server?.url;
  const serverUrl = rawServerUrl ? normalizeServerUrl(rawServerUrl) : undefined;
  const urlOverride = optionValue(args, "--url") ?? optionValue(args, "--worker-url");
  const socketOverride = optionValue(args, "--socket") ?? optionValue(args, "--worker-socket");
  if (urlOverride && socketOverride) {
    throw new Error("Choose one Worker connection override: --url or --socket.");
  }

  const url = urlOverride ?? (socketOverride ? undefined : env["HARNESS_WORKER_URL"] ?? configuredUrl);
  const socketPath = socketOverride ?? (url ? undefined : env["HARNESS_WORKER_SOCKET"] ?? configuredSocket);
  // Environment-variable selection is an explicit operator CLI choice only;
  // a workspace-editable file cannot redirect which secret is sent as bearer auth.
  const tokenEnv = optionValue(args, "--token-env") ?? "HARNESS_WORKER_TOKEN";
  const token = env[tokenEnv]?.trim() || undefined;

  if (url) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("Do not put credentials or query parameters in a Worker URL. Use a scoped token environment variable.");
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname))) {
      throw new Error("Remote Worker URLs must use HTTPS. Plain HTTP is allowed only for loopback development.");
    }
    if (!token) {
      throw new Error("Remote Worker authentication is required. Set " + tokenEnv + " to a scoped TUI bearer token.");
    }
    return { url: parsed.toString().replace(/\/$/, ""), token, connectionKey: "url:" + parsed.origin + parsed.pathname, home, ...(serverUrl ? { serverUrl } : {}) };
  }

  const socket = expandHome(socketPath ?? path.join(home, "state", "worker.sock"));
  return { socketPath: path.resolve(socket), ...(token ? { token } : {}), connectionKey: "socket:" + path.resolve(socket), home, ...(serverUrl ? { serverUrl } : {}) };
}

export function getClientConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = process.platform === "win32"
    ? env["APPDATA"]?.trim() || path.join(os.homedir(), "AppData", "Roaming")
    : env["XDG_CONFIG_HOME"]?.trim() || path.join(os.homedir(), ".config");
  return path.join(path.resolve(root), "harness", "client.json");
}

export function getHarnessHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env["HARNESS_HOME"]?.trim() || path.join(os.homedir(), ".harness"));
}

export function optionValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}

function isWithinDirectory(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || host === "127.0.0.1" || /^127\./.test(host);
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeServerUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Do not put credentials, query parameters, or fragments in a Harness Server URL.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname))) {
    throw new Error("Remote Harness Server URLs must use HTTPS. Plain HTTP is allowed only for loopback development.");
  }
  return parsed.toString().replace(/\/$/, "");
}
