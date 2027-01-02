import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { WorkerPrincipal, WorkerScope } from "./types.js";

interface StoredCredential {
  id: string;
  label: string;
  token_hash: string;
  scopes: WorkerScope[];
  created_at: string;
  revoked_at?: string;
}
interface CredentialStore { credentials: StoredCredential[] }

export const DEFAULT_CLIENT_SCOPES: WorkerScope[] = [
  "capabilities:read", "sessions:read", "sessions:write",
  "runs:read", "runs:write", "runs:cancel",
];
export const PAPERCLIP_SCOPES: WorkerScope[] = [
  // Paperclip submits and follows runs directly; it does not administer the Worker.
  "capabilities:read", "runs:read", "runs:write", "runs:cancel",
];
export const ADMIN_SCOPES: WorkerScope[] = [
  ...DEFAULT_CLIENT_SCOPES, "sessions:read:any", "runs:read:any", "runs:cancel:any",
  "mcp:read", "skills:read", "worker:admin", "mcp:admin", "skills:admin",
  "policy:admin", "credentials:admin",
];

function storePath(stateDir: string): string {
  return path.join(stateDir, "worker-tokens.json");
}

function readStore(stateDir: string): CredentialStore {
  const file = storePath(stateDir);
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as CredentialStore).credentials)) {
      throw new Error("Invalid Worker credential store.");
    }
    return parsed as CredentialStore;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { credentials: [] };
    throw error;
  }
}

function writeStore(stateDir: string, store: CredentialStore): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = storePath(stateDir);
  const temporary = file + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs supersede POSIX mode bits. */ }
}

/** Create a high-entropy bearer token. Only its SHA-256 digest is persisted. */
export function createClientCredential(
  stateDir: string,
  label: string,
  scopes: WorkerScope[] = DEFAULT_CLIENT_SCOPES,
): { id: string; token: string; scopes: WorkerScope[] } {
  const token = "hwr_" + randomBytes(32).toString("base64url");
  const id = randomBytes(8).toString("hex");
  const normalized = [...new Set(scopes)];
  const store = readStore(stateDir);
  store.credentials.push({
    id, label: label.trim().slice(0, 80) || "client",
    token_hash: createHash("sha256").update(token).digest("hex"),
    scopes: normalized, created_at: new Date().toISOString(),
  });
  writeStore(stateDir, store);
  return { id, token, scopes: normalized };
}

export function revokeClientCredential(stateDir: string, id: string): boolean {
  const store = readStore(stateDir);
  const credential = store.credentials.find(item => item.id === id && !item.revoked_at);
  if (!credential) return false;
  credential.revoked_at = new Date().toISOString();
  writeStore(stateDir, store);
  return true;
}

export function hasActiveClientCredentials(stateDir: string): boolean {
  return readStore(stateDir).credentials.some(item => !item.revoked_at);
}

export function authenticateRequest(
  headers: IncomingHttpHeaders,
  stateDir: string,
  transport: "unix" | "http",
): WorkerPrincipal | undefined {
  // A Unix socket is only reachable by users allowed by its 0600 filesystem mode.
  if (transport === "unix") {
    return { id: "local", scopes: new Set<WorkerScope>([
      "capabilities:read", "sessions:read", "sessions:read:any", "sessions:write",
      "runs:read", "runs:read:any", "runs:write", "runs:cancel", "runs:cancel:any",
      "mcp:read", "skills:read", "worker:admin", "mcp:admin", "skills:admin", "policy:admin",
    ]), transport };
  }

  const authorization = headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return undefined;
  const token = authorization.slice(7).trim();
  if (!token || token.length > 256) return undefined;
  const presented = createHash("sha256").update(token).digest();
  const store = readStore(stateDir);
  for (const credential of store.credentials) {
    if (credential.revoked_at) continue;
    const expected = Buffer.from(credential.token_hash, "hex");
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) {
      return { id: credential.id, scopes: new Set(credential.scopes), transport };
    }
  }
  return undefined;
}

export function hasScope(principal: WorkerPrincipal, scope: WorkerScope): boolean {
  return principal.scopes.has(scope);
}
