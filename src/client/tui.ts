import * as readline from "node:readline";
import { stdin, stdout } from "node:process";
import fs from "node:fs/promises";
import path from "node:path";
import type { Key } from "node:readline";
import { WorkerApiClient, isRecord, stringField } from "./api.js";
import { followRunEvents, isTerminal } from "./events.js";
import { runTask } from "./runner.js";
import { editInput } from "./keyboard.js";
import type { ConnectionState, JsonObject, SseEvent, WorkerCapabilities, WorkerHealth, WorkerRun, WorkerSession } from "./types.js";
import { stripTerminalControls } from "./terminal.js";
import { ServerApiClient } from "./server-api.js";
import {
  formatNodeDetail,
  formatOperatorPage,
  labelFor,
  loadOperatorPage,
  OPERATOR_VIEWS,
  operatorViewForKey,
} from "./operator.js";
import type { NodeDTO, OperatorPage, OperatorView } from "./operator.js";

interface DisplayLine { role: "user" | "assistant" | "tool" | "system" | "approval" | "error"; text: string }
interface ClientState { lastRunBySession: Record<string, string> }
export interface ClientTUIOptions {
  sessionId?: string;
  instructions?: string;
  statePath?: string;
  serverUrl?: string;
}

interface AssignmentDraft {
  title: string;
  instructions: string;
  policyTier: "routine" | "restricted" | "protected";
  maxAttempts: number;
  agentId?: string;
  teamId?: string;
  targetName?: string;
  workspaceId?: string;
  workspaceName?: string;
}

type OperatorAction =
  | { kind: "node-select"; items: JsonObject[]; selected: number }
  | { kind: "node-detail"; node: NodeDTO }
  | { kind: "model-worker"; items: JsonObject[]; selected: number }
  | { kind: "model-profile"; items: JsonObject[]; selected: number; workerId: string }
  | { kind: "approval-select"; items: JsonObject[]; selected: number; decision: "approve" | "deny" }
  | { kind: "approval-confirm"; approval: JsonObject; decision: "approve" | "deny" }
  | { kind: "assignment-text"; field: "title" | "instructions"; value: string; draft: AssignmentDraft }
  | { kind: "assignment-select"; stage: "target" | "workspace" | "policy"; items: JsonObject[]; selected: number; draft: AssignmentDraft }
  | { kind: "assignment-confirm"; draft: AssignmentDraft }
  | { kind: "assignment-lifecycle-select"; action: "cancel" | "resume"; items: JsonObject[]; selected: number }
  | { kind: "assignment-lifecycle-confirm"; action: "cancel" | "resume"; assignment: JsonObject };

const SPIN = ["◐", "◓", "◑", "◒"];
const HELP = [
  "/help                    Show commands and keyboard shortcuts",
  "/new                     Create a new Worker session",
  "/sessions                List recent sessions",
  "/session <id>            Attach to a session",
  "/instructions <text>     Add untrusted, task-specific client instructions",
  "/instructions            Clear client instructions",
  "/context                 Inspect Worker context capabilities",
  "/status                  Show Worker identity, version, scopes and status",
  "/cancel                  Request cancellation of the active run",
  "/reconnect               Reconnect and refresh the Worker",
  "/clear                   Clear the visible transcript",
  "/quit                    Detach; the Worker keeps running",
  "",
  "Enter sends · Ctrl+J inserts a newline · ↑/↓ prompt history · PgUp/PgDn scroll",
  "Ctrl+O navigation · 1–9, 0, - select view · L sign in to Server",
  "Models: A assign model · Approvals: A/D decide · Activity: N create · C cancel · Shift+R resume",
];

export async function startClientTUI(api: WorkerApiClient, options: ClientTUIOptions = {}): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("The Harness client needs an interactive terminal.");
  }

  const statePath = options.statePath ?? path.join(
    process.env["HARNESS_HOME"] || path.join(process.env["HOME"] || ".", ".harness"),
    "state",
    "client-state.json",
  );
  const state = await loadState(statePath);
  const history: string[] = [];
  const queued: string[] = [];
  let historyIndex = 0;
  let input = "";
  let cursor = 0;
  let sessionId = options.sessionId;
  let sessionTitle = "Connecting";
  let display: DisplayLine[] = [];
  let health: WorkerHealth = {};
  let capabilities: WorkerCapabilities = {};
  let connection: ConnectionState = "connecting";
  let status = "Connecting to Worker";
  let activeRunId: string | undefined;
  let activeRunState = "idle";
  let instructions = options.instructions ?? "";
  let shouldExit = false;
  let busy = false;
  let scrollOffset = 0;
  let spinner = 0;
  let streamController: AbortController | undefined;
  let currentAssistant: DisplayLine | undefined;
  const serverApi = options.serverUrl ? new ServerApiClient({ baseUrl: options.serverUrl }) : undefined;
  let activeView: OperatorView = "chat";
  let operatorPage: OperatorPage | undefined;
  let operatorRefreshSequence = 0;
  let operatorScrollOffset = 0;
  let operatorSelectedIndex = 0;
  let navOpen = false;
  let navIndex = 0;
  let loginMode: "username" | "password" | undefined;
  let loginUsername = "";
  let loginPassword = "";
  let loginInput = "";
  let operatorAction: OperatorAction | undefined;
  let operatorNotice = "";
  const rawBefore = stdin.isRaw;

  const stateKey = (id: string) => api.connectionKey + "::" + id;

  function color(code: string, value: string): string {
    if (process.env["NO_COLOR"] || !stdout.isTTY) return value;
    return "\u001b[" + code + "m" + value + "\u001b[0m";
  }

  function fitLine(value: string, width: number): string {
    const safe = stripTerminalControls(value).replace(/[\n\t]/g, " ");
    if (safe.length <= width) return safe;
    return safe.slice(0, Math.max(0, width - 1)) + "…";
  }

  function wrapText(value: string, width: number): string[] {
    const lines: string[] = [];
    for (const raw of value.split("\n")) {
      if (!raw) { lines.push(""); continue; }
      let rest = raw;
      while (rest.length > width) {
        let split = rest.lastIndexOf(" ", width);
        if (split < Math.floor(width * 0.55)) split = width;
        lines.push(rest.slice(0, split));
        rest = rest.slice(split).replace(/^\s+/, "");
      }
      lines.push(rest);
    }
    return lines;
  }

  function render(): void {
    const width = Math.max(24, Math.min(stdout.columns ?? 80, 160));
    const height = Math.max(10, stdout.rows ?? 24);
    const innerWidth = Math.max(16, width - 5);
    const isChat = activeView === "chat" && !navOpen && !operatorAction;
    const bodyHeight = Math.max(2, height - (isChat ? 14 : 10));
    const transcriptLines: string[] = [];
    for (const item of display) {
      const label = item.role === "user" ? color("36;1", "you")
        : item.role === "assistant" ? color("32;1", "harness")
        : item.role === "tool" ? color("33;1", "tool")
        : item.role === "approval" ? color("35;1", "approval")
        : item.role === "error" ? color("31;1", "error")
        : color("2", "info");
      transcriptLines.push("  " + label);
      transcriptLines.push(...wrapText(item.text || "(empty)", innerWidth).map(line => "  " + line));
      transcriptLines.push("");
    }
    const transcriptEnd = Math.max(0, transcriptLines.length - scrollOffset);
    const transcriptStart = Math.max(0, transcriptEnd - bodyHeight);
    const transcriptVisible = transcriptLines.slice(transcriptStart, transcriptEnd);
    const transcriptPad = Math.max(0, bodyHeight - transcriptVisible.length);

    const inputLines = input.split("\n");
    const shownInput = inputLines.slice(-3);
    const cursorLines = input.slice(0, cursor).split("\n");
    const cursorLine = Math.max(0, shownInput.length - inputLines.length) + Math.max(0, cursorLines.length - 1);
    const cursorColumn = (cursorLines.at(-1) ?? "").length;
    const worker = stringField(health, "name") ?? stringField(health, "worker_id") ?? "Worker";
    const version = stringField(capabilities, "worker_version") ?? "version unknown";
    const model = isRecord(capabilities["model"]) ? JSON.stringify(capabilities["model"]) : stringField(capabilities, "model") ?? "not reported";
    const agentContext = isRecord(capabilities["agent"]) ? capabilities["agent"] : {};
    const nodeContext = isRecord(capabilities["node"]) ? capabilities["node"] : {};
    const computerContext = isRecord(capabilities["computer"]) ? capabilities["computer"] : {};
    const workspaceContext = isRecord(capabilities["workspace"]) ? capabilities["workspace"] : {};
    const agentName = stringField(agentContext, "name") ?? stringField(capabilities, "agent_name") ?? "not reported";
    const agentRole = stringField(agentContext, "role") ?? stringField(capabilities, "agent_role") ?? "not reported";
    const nodeName = stringField(nodeContext, "name") ?? stringField(capabilities, "node_name") ?? "not reported";
    const computerName = stringField(computerContext, "name") ?? stringField(capabilities, "computer_name") ?? "not reported";
    const workspaceName = stringField(workspaceContext, "name") ?? stringField(capabilities, "workspace_name") ?? "not reported";
    const runLabel = activeRunId ? activeRunState + " · " + activeRunId : "idle";
    const stateColor = connection === "connected" ? color("32;1", "● connected")
      : connection === "connecting" ? color("33;1", "◌ connecting")
      : color("31;1", "● disconnected");
    const serverLabel = serverApi?.authenticated
      ? color("32;1", "Server signed in")
      : options.serverUrl ? color("33;1", "Server sign-in required") : color("2", "Server not configured");

    const navLabel = OPERATOR_VIEWS.map(item => activeView === item.id
      ? color("1;36", "[" + item.label + "]")
      : color("2", item.label)).join("  ");
    const output: string[] = [];
    if (width < 76) {
      output.push(fitLine("HARNESS // OPERATOR · " + worker + " · " + connection, width));
      output.push(fitLine("Agent " + agentName + " · " + agentRole + " · Node " + nodeName, width));
      output.push(fitLine("Computer " + computerName + " · Workspace " + workspaceName, width));
      output.push(fitLine("Model " + model + " · Session " + (sessionId ?? "none"), width));
      output.push(fitLine("Run " + runLabel + " · " +
        (serverApi?.authenticated ? "Server signed in" : options.serverUrl ? "Server sign-in required" : "Server not configured"), width));
    } else {
      output.push(color("1;36", " HARNESS ") + color("2", "// OPERATOR") + "  " + fitLine(worker, 16) + "  " + stateColor);
      output.push(" " + color("36;1", "worker") + " " + fitLine(version, 14) + "  " +
        color("36;1", "model") + " " + fitLine(model, 16) + "  " +
        color("36;1", "session") + " " + fitLine(sessionId ?? "none", 14));
      output.push(" " + color("36;1", "run") + " " + fitLine(runLabel, Math.max(8, width - 8)) +
        "  " + fitLine(serverLabel, 24));
      output.push(" " + color("36;1", "agent") + " " + fitLine(agentName, 14) +
        " · " + color("36;1", "role") + " " + fitLine(agentRole, 14) +
        " · " + color("36;1", "node") + " " + fitLine(nodeName, 12) +
        " · " + color("36;1", "computer") + " " + fitLine(computerName, 12) +
        " · " + color("36;1", "workspace") + " " + fitLine(workspaceName, 12));
    }
    output.push(color("2", "─".repeat(width)));
    output.push(fitLine(navLabel, width));

    if (navOpen) {
      output.push(" NAVIGATION · choose a workspace");
      output.push(" ↑/↓ move · Enter open · Esc close · number key jump");
      output.push("");
      for (let index = 0; index < OPERATOR_VIEWS.length; index++) {
        const item = OPERATOR_VIEWS[index]!;
        const selected = index === navIndex;
        output.push((selected ? color("36;1", " › ") : "   ") +
          fitLine(item.key + "  " + item.label, width - 6));
      }
    } else if (operatorAction) {
      output.push(" OPERATOR ACTION");
      if (operatorAction.kind === "node-detail") {
        output.push("NODE DETAIL · Esc returns");
        output.push("");
        output.push(...formatNodeDetail(operatorAction.node).flatMap(line => wrapText(line, Math.max(16, width - 6))));
      } else if (operatorAction.kind === "assignment-text") {
        output.push("NEW ASSIGNMENT · " + (operatorAction.field === "title" ? "Title" : "Task instructions"));
        output.push("Type text, Enter continues, Esc cancels" +
          (operatorAction.field === "instructions" ? " · Ctrl+J inserts a newline" : ""));
        output.push("");
        output.push(...wrapText(operatorAction.value || "›", Math.max(16, width - 8)).map(line => "  " + line));
      } else if (operatorAction.kind === "assignment-confirm") {
        const draft = operatorAction.draft;
        output.push("CREATE DURABLE ASSIGNMENT?");
        output.push("Title: " + safeActionText(draft.title));
        output.push("Instructions: " + safeActionText(draft.instructions));
        output.push("Target: " + (draft.targetName ?? "unknown"));
        output.push("Workspace: " + (draft.workspaceName ?? "none"));
        output.push("Policy: " + draft.policyTier + " · max attempts " + draft.maxAttempts);
        output.push("");
        output.push("Press Y to submit, or Esc/N to cancel.");
      } else if (operatorAction.kind === "assignment-lifecycle-confirm") {
        const assignment = operatorAction.assignment;
        output.push((operatorAction.action === "cancel" ? "CANCEL" : "RESUME") + " ASSIGNMENT?");
        output.push("Title: " + safeActionText(stringField(assignment, "title") ?? "Untitled Assignment"));
        output.push("ID: " + (stringField(assignment, "id") ?? "unknown"));
        output.push("State: " + (stringField(assignment, "state") ?? "unknown"));
        output.push("Worker: " + (stringField(assignment, "assigned_worker_id") ?? "unassigned"));
        output.push("");
        output.push(operatorAction.action === "cancel"
          ? "This stops the current Assignment and records a cancellation. Press Y to confirm."
          : "This requeues the blocked Assignment for Worker scheduling. Press Y to confirm.");
        output.push("Esc/N cancels this dialog.");
      } else if (operatorAction.kind === "node-select" || operatorAction.kind === "model-worker" || operatorAction.kind === "model-profile" || operatorAction.kind === "approval-select" || operatorAction.kind === "assignment-select" || operatorAction.kind === "assignment-lifecycle-select") {
        const title = operatorAction.kind === "node-select" ? "Choose a Node"
          : operatorAction.kind === "model-worker" ? "Choose the target Worker"
          : operatorAction.kind === "model-profile" ? "Choose the Model Profile to assign"
          : operatorAction.kind === "approval-select" ? "Choose the Approval request"
          : operatorAction.kind === "assignment-lifecycle-select" ? "Choose the Assignment to " + operatorAction.action
          : operatorAction.stage === "target" ? "Choose an Agent or Team"
          : operatorAction.stage === "workspace" ? "Choose an optional Workspace"
          : "Choose the Assignment policy tier";
        output.push(title + " · ↑/↓ move · Enter select · Esc cancel");
        output.push("");
        for (let index = 0; index < operatorAction.items.length; index++) {
          const item = operatorAction.items[index]!;
          const name = stringField(item, "name") ?? stringField(item, "title") ??
            stringField(item, "operation") ?? stringField(item, "id") ?? "Unnamed record";
          const id = stringField(item, "id") ?? (item["_none"] === true ? "optional" : "ID unavailable");
          const stateText = operatorAction.kind === "approval-select"
            ? " · " + (stringField(item, "operation") ?? "operation") + " · " + (stringField(item, "status") ?? "unknown")
            : operatorAction.kind === "assignment-lifecycle-select"
              ? " · " + (stringField(item, "state") ?? "unknown") + " · " + (stringField(item, "assigned_worker_id") ?? "unassigned")
            : operatorAction.kind === "node-select"
              ? " · " + (stringField(item, "status") ?? (item["online"] === true ? "online" : "offline"))
              : operatorAction.kind === "assignment-select" && operatorAction.stage === "target"
                ? " · " + (stringField(item, "_target_kind") ?? "target")
                : "";
          output.push((index === operatorAction.selected ? color("36;1", " › ") : "   ") +
            fitLine(name + " · " + id + stateText, width - 6));
        }
      } else {
        const approval = operatorAction.approval;
        output.push((operatorAction.decision === "approve" ? "APPROVE" : "DENY") + " · " +
          (stringField(approval, "operation") ?? "requested operation"));
        output.push("Agent " + (stringField(approval, "agent_name") ?? stringField(approval, "requested_by_agent_id") ?? "unknown"));
        output.push("Scope " + safeActionText(JSON.stringify(approval["details"] ?? {})));
        output.push("Risk " + safeActionText(stringField(approval, "risk_reason") ?? "not reported"));
        output.push("");
        output.push("Press Y to confirm this audited decision, or Esc/N to cancel.");
      }
    } else if (isChat) {
      output.push(...Array(transcriptPad).fill(""));
      output.push(...transcriptVisible);
    } else {
      const page = operatorPage ?? {
        view: activeView,
        title: labelFor(activeView),
        rows: ["Loading…"],
        status: "loading" as const,
      };
      const pageLines = formatOperatorPage(page, width, height);
      const pageEnd = Math.max(0, pageLines.length - operatorScrollOffset);
      const pageStart = Math.max(0, pageEnd - bodyHeight);
      const visible = pageLines.slice(pageStart, pageEnd);
      output.push(...Array(Math.max(0, bodyHeight - visible.length)).fill(""));
      output.push(...visible);
      if (operatorNotice) output.push(color("33;1", fitLine(operatorNotice, width - 2)));
    }

    output.push(color("2", "─".repeat(width)));
    if (loginMode) {
      const shown = loginMode === "password" ? "•".repeat(loginInput.length) : loginInput;
      output.push(" Server sign-in · " + loginMode + ": " + fitLine(shown, width - 26));
      output.push(" Enter continue · Esc cancel · password is hidden and never saved");
    } else if (operatorAction) {
      output.push(" Action is not submitted until you confirm the selection.");
      output.push(" Esc cancel · Ctrl+O return to navigation");
    } else if (isChat) {
      output.push(" " + color("36;1", "›") + " " + shownInput.join("\n   "));
      if (shownInput.length < 3) output.push(...Array(3 - shownInput.length).fill(""));
      output.push(color("2", "─".repeat(width)));
      const activity = busy ? SPIN[spinner % SPIN.length] + " " + status : status;
      output.push(" " + color("2", fitLine(activity, width - 2)));
      output.push(color("2", fitLine(" Enter send  Ctrl+J newline  Ctrl+O navigate  /help  /quit detach", width)));
    } else {
      const activity = busy ? SPIN[spinner % SPIN.length] + " " + status : status;
      output.push(" " + color("2", fitLine(activity, width - 2)));
      output.push(color("2", fitLine(" Ctrl+O navigate  Esc Chat  r refresh  L sign in  ↑/↓ scroll  Enter details", width)));
    }
    const screen = output.slice(0, height).map(line => line + "\u001b[K").join("\n");
    stdout.write("\u001b[?25l\u001b[H" + screen + "\u001b[J");
    if (isChat && !loginMode && !operatorAction && !navOpen) {
      const promptTop = height - 6;
      const row = Math.min(height - 3, promptTop + cursorLine + 1);
      const col = Math.min(width, 4 + cursorColumn);
      stdout.write("\u001b[" + row + ";" + col + "H\u001b[?25h");
    } else {
      stdout.write("\u001b[?25l");
    }
  }
  async function refreshOperatorView(): Promise<void> {
    if (activeView === "chat") return;
    const sequence = ++operatorRefreshSequence;
    operatorScrollOffset = 0;
    operatorNotice = "";
    if (!serverApi) {
      operatorPage = {
        view: activeView, title: labelFor(activeView), status: "offline",
        rows: ["No Harness Server URL is configured.", "Set HARNESS_SERVER_URL or server.url in ~/.config/harness/client.json, then restart the client."],
      };
      render();
      return;
    }
    if (!serverApi.authenticated) {
      operatorPage = {
        view: activeView, title: labelFor(activeView), status: "offline",
        rows: ["Server " + serverApi.baseUrl, "Sign in with L to load authoritative control-plane data.", "The local Worker chat remains available independently."],
      };
      render();
      return;
    }
    operatorPage = { view: activeView, title: labelFor(activeView), rows: [], status: "loading" };
    render();
    const page = await loadOperatorPage(serverApi, activeView);
    if (sequence !== operatorRefreshSequence || activeView !== page.view) return;
    operatorPage = page;
    if (!serverApi.authenticated) {
      operatorPage.status = "offline";
      operatorPage.notice = "Server session expired. Press L to sign in again.";
    }
    status = page.status === "error" ? "Server view failed" : "Server · " + page.title;
    render();
  }

  function openOperatorView(view: OperatorView): void {
    activeView = view;
    navOpen = false;
    operatorAction = undefined;
    operatorSelectedIndex = 0;
    operatorScrollOffset = 0;
    scrollOffset = 0;
    if (view === "chat") {
      operatorRefreshSequence++;
      status = busy ? "Following Worker run" : "Chat";
      render();
      return;
    }
    void refreshOperatorView();
    render();
  }

  function openNavigation(): void {
    navIndex = Math.max(0, OPERATOR_VIEWS.findIndex(item => item.id === activeView));
    navOpen = true;
    render();
  }

  function startServerLogin(): void {
    if (!serverApi) {
      operatorNotice = "Configure HARNESS_SERVER_URL before signing in.";
      status = "Server URL not configured";
      render();
      return;
    }
    loginUsername = "";
    loginPassword = "";
    loginInput = "";
    loginMode = "username";
    render();
  }

  async function completeServerLogin(): Promise<void> {
    if (!serverApi) return;
    const password = loginPassword;
    loginPassword = "";
    try {
      await serverApi.login(loginUsername, password);
      status = "Signed in to Harness Server";
      add("system", "Authenticated to Harness Server as " + (serverApi.currentUser?.username ?? "operator") +
        " · role " + (serverApi.currentUser?.role ?? "unknown") + ". The session stays in memory only.");
      await refreshOperatorView();
    } catch (error) {
      status = "Server sign-in failed";
      operatorNotice = errorMessage(error);
      add("error", "Server sign-in failed · " + errorMessage(error));
    } finally {
      loginPassword = "";
      loginInput = "";
      loginMode = undefined;
      render();
    }
  }

  async function beginNodeDetails(): Promise<void> {
    if (!serverApi) return;
    try {
      const nodes = await serverApi.list<NodeDTO>("/v1/admin/nodes?limit=100", "nodes");
      if (!nodes.length) { operatorNotice = "No Nodes are available."; render(); return; }
      operatorAction = { kind: "node-select", items: nodes, selected: 0 };
      render();
    } catch (error) {
      operatorNotice = errorMessage(error);
      render();
    }
  }

  async function beginModelAssignment(): Promise<void> {
    if (!serverApi) return;
    try {
      serverApi.requireAdministrator();
      const workers = await serverApi.list<JsonObject>("/v1/admin/workers?limit=100", "workers");
      if (!workers.length) { operatorNotice = "No Workers are available for model assignment."; render(); return; }
      operatorAction = { kind: "model-worker", items: workers, selected: 0 };
      render();
    } catch (error) {
      operatorNotice = errorMessage(error);
      render();
    }
  }

  async function beginAssignmentCreation(): Promise<void> {
    if (!serverApi) return;
    try {
      serverApi.requireAdministrator();
      operatorAction = {
        kind: "assignment-text",
        field: "title",
        value: "",
        draft: { title: "", instructions: "", policyTier: "routine", maxAttempts: 3 },
      };
      operatorNotice = "";
    } catch (error) {
      operatorNotice = errorMessage(error);
    }
    render();
  }

  async function finishAssignmentText(action: Extract<OperatorAction, { kind: "assignment-text" }>): Promise<void> {
    const value = action.value.trim();
    if (!value) {
      operatorNotice = action.field === "title" ? "Assignment title is required." : "Task instructions are required.";
      render();
      return;
    }
    const draft: AssignmentDraft = { ...action.draft, [action.field]: value };
    if (action.field === "title") {
      operatorAction = { kind: "assignment-text", field: "instructions", value: "", draft };
      operatorNotice = "Add the task instructions.";
      render();
      return;
    }
    try {
      const [agents, teams] = await Promise.all([
        serverApi!.list<JsonObject>("/v1/admin/agents", "agents"),
        serverApi!.list<JsonObject>("/v1/admin/teams", "teams"),
      ]);
      const targets: JsonObject[] = [
        ...agents.filter(item => !["disabled", "archived", "deleted"].includes(String(item["state"] ?? "").toLowerCase()))
          .map(item => ({ ...item, _target_kind: "agent" })),
        ...teams.map(item => ({ ...item, _target_kind: "team" })),
      ];
      if (!targets.length) {
        operatorAction = undefined;
        operatorNotice = "Create an available Agent or Team before submitting an Assignment.";
        render();
        return;
      }
      operatorAction = { kind: "assignment-select", stage: "target", items: targets, selected: 0, draft };
      operatorNotice = "";
    } catch (error) {
      operatorAction = undefined;
      operatorNotice = errorMessage(error);
    }
    render();
  }

  async function selectAssignmentOption(action: Extract<OperatorAction, { kind: "assignment-select" }>): Promise<void> {
    const selected = action.items[action.selected];
    if (!selected || !serverApi) return;
    const draft = { ...action.draft };
    if (action.stage === "target") {
      const id = stringField(selected, "id");
      const kind = stringField(selected, "_target_kind");
      if (!id || (kind !== "agent" && kind !== "team")) {
        operatorNotice = "The selected target has no valid Agent/Team identity.";
        operatorAction = undefined;
        render();
        return;
      }
      if (kind === "agent") {
        draft.agentId = id;
        delete draft.teamId;
      } else {
        draft.teamId = id;
        delete draft.agentId;
      }
      draft.targetName = stringField(selected, "name") ?? id;
      const workspaces = await serverApi.list<JsonObject>("/v1/admin/workspaces", "workspaces");
      operatorAction = {
        kind: "assignment-select",
        stage: "workspace",
        items: [{ id: "", name: "No Workspace", _none: true }, ...workspaces],
        selected: 0,
        draft,
      };
    } else if (action.stage === "workspace") {
      if (selected["_none"] === true || !stringField(selected, "id")) {
        delete draft.workspaceId;
        delete draft.workspaceName;
      } else {
        draft.workspaceId = stringField(selected, "id")!;
        draft.workspaceName = stringField(selected, "name") ?? draft.workspaceId;
      }
      operatorAction = {
        kind: "assignment-select",
        stage: "policy",
        items: [
          { id: "routine", name: "Routine · standard work" },
          { id: "restricted", name: "Restricted · policy-limited work" },
          { id: "protected", name: "Protected · requires human approval" },
        ],
        selected: 0,
        draft,
      };
    } else {
      const tier = stringField(selected, "id");
      if (tier !== "routine" && tier !== "restricted" && tier !== "protected") {
        operatorNotice = "The selected policy tier is invalid.";
        operatorAction = undefined;
        render();
        return;
      }
      draft.policyTier = tier;
      operatorAction = { kind: "assignment-confirm", draft };
    }
    render();
  }

  async function submitAssignmentDraft(draft: AssignmentDraft): Promise<void> {
    if (!serverApi) return;
    operatorAction = undefined;
    try {
      const result = await serverApi.createWorkAssignment({
        title: draft.title,
        instructions: draft.instructions,
        policy_tier: draft.policyTier,
        max_attempts: draft.maxAttempts,
        ...(draft.agentId ? { agent_id: draft.agentId } : {}),
        ...(draft.teamId ? { team_id: draft.teamId } : {}),
        ...(draft.workspaceId ? { workspace_id: draft.workspaceId } : {}),
      });
      const id = stringField(result, "id") ?? "ID not returned";
      const state = stringField(result, "state") ?? "unknown";
      status = "Assignment submitted";
      operatorNotice = "Created " + id + " · " + state + ". Server owns placement and execution. Check Activity before retrying an uncertain request.";
      add("system", "Created Assignment " + id + " for " + (draft.targetName ?? "target") +
        " · policy " + draft.policyTier + " · state " + state + ".");
      await refreshOperatorView();
    } catch (error) {
      operatorNotice = errorMessage(error);
      if (error instanceof Error && !("status" in error)) {
        operatorNotice += " Check Activity before manually retrying.";
      }
    }
    render();
  }

  async function beginAssignmentLifecycleAction(action: "cancel" | "resume"): Promise<void> {
    if (!serverApi) return;
    try {
      serverApi.requireAdministrator();
      const assignments = await serverApi.list<JsonObject>("/v1/admin/work-assignments?limit=100", "assignments");
      const candidates = assignments.filter(item => action === "cancel"
        ? !["succeeded", "failed", "cancelled", "expired"].includes(String(item["state"] ?? ""))
        : item["state"] === "blocked");
      if (!candidates.length) {
        operatorNotice = action === "cancel"
          ? "No non-terminal Assignments are available to cancel."
          : "No blocked Assignments are available to resume.";
        render();
        return;
      }
      operatorAction = { kind: "assignment-lifecycle-select", action, items: candidates, selected: 0 };
      operatorNotice = "";
    } catch (error) {
      operatorNotice = errorMessage(error);
    }
    render();
  }

  async function applyAssignmentLifecycleAction(action: "cancel" | "resume", assignment: JsonObject): Promise<void> {
    if (!serverApi) return;
    const id = stringField(assignment, "id");
    if (!id) {
      operatorAction = undefined;
      operatorNotice = "The selected Assignment has no stable ID.";
      render();
      return;
    }
    operatorAction = undefined;
    try {
      const result = action === "cancel"
        ? await serverApi.cancelWorkAssignment(id)
        : await serverApi.resumeBlockedAssignment(id);
      const state = stringField(result, "state") ?? (action === "cancel" ? "cancelled" : "queued");
      status = action === "cancel" ? "Assignment cancelled" : "Assignment resumed";
      operatorNotice = "Assignment " + id + " is now " + state + ". The Server remains authoritative for scheduling.";
      add("system", "Assignment " + id + " · " + state + " by the operator.");
      await refreshOperatorView();
    } catch (error) {
      operatorNotice = errorMessage(error);
    }
    render();
  }

  async function beginApprovalDecision(decision: "approve" | "deny"): Promise<void> {
    if (!serverApi) return;
    try {
      serverApi.requireAdministrator();
      const approvals = await serverApi.list<JsonObject>("/v1/admin/approvals", "approvals");
      const pending = approvals.filter(item => stringField(item, "status") === "pending");
      if (!pending.length) { operatorNotice = "There are no pending approvals."; render(); return; }
      operatorAction = { kind: "approval-select", items: pending, selected: 0, decision };
      render();
    } catch (error) {
      operatorNotice = errorMessage(error);
      render();
    }
  }

  async function selectOperatorAction(): Promise<void> {
    if (!operatorAction || !serverApi) return;
    const action = operatorAction;
    if (action.kind === "node-select") {
      const node = action.items[action.selected];
      const nodeId = node ? stringField(node, "id") : undefined;
      if (!nodeId) { operatorNotice = "The selected Node has no stable ID."; operatorAction = undefined; render(); return; }
      try {
        const detail = await serverApi.get<NodeDTO>("/v1/admin/nodes/" + encodeURIComponent(nodeId));
        operatorAction = { kind: "node-detail", node: detail };
      } catch (error) {
        operatorAction = undefined;
        operatorNotice = errorMessage(error);
      }
      render();
      return;
    }
    if (action.kind === "model-worker") {
      const worker = action.items[action.selected];
      const workerId = worker ? stringField(worker, "id") : undefined;
      if (!workerId) { operatorNotice = "The selected Worker has no stable ID."; operatorAction = undefined; render(); return; }
      try {
        const profiles = await serverApi.list<JsonObject>("/v1/admin/model-profiles", "model_profiles");
        if (!profiles.length) { operatorNotice = "Register a Model Profile before assigning one."; operatorAction = undefined; render(); return; }
        operatorAction = { kind: "model-profile", items: profiles, selected: 0, workerId };
      } catch (error) {
        operatorAction = undefined;
        operatorNotice = errorMessage(error);
      }
      render();
      return;
    }
    if (action.kind === "model-profile") {
      const profile = action.items[action.selected];
      const profileId = profile ? stringField(profile, "id") : undefined;
      if (!profileId) { operatorNotice = "The selected Model Profile has no stable ID."; operatorAction = undefined; render(); return; }
      operatorAction = undefined;
      try {
        await serverApi.assignWorkerModel(action.workerId, profileId);
        status = "Model assignment published";
        operatorNotice = "Desired model assignment submitted. The Worker must reconcile and report the applied revision.";
        add("system", "Published model profile " + profileId + " to Worker " + action.workerId + ". Applied state is not assumed.");
        await refreshOperatorView();
      } catch (error) {
        operatorNotice = errorMessage(error);
      }
      render();
      return;
    }
    if (action.kind === "assignment-select") {
      try {
        await selectAssignmentOption(action);
      } catch (error) {
        operatorAction = undefined;
        operatorNotice = errorMessage(error);
        render();
      }
      return;
    }
    if (action.kind === "approval-select") {
      const approval = action.items[action.selected];
      if (!approval) { operatorNotice = "No approval is selected."; operatorAction = undefined; render(); return; }
      operatorAction = { kind: "approval-confirm", approval, decision: action.decision };
      render();
      return;
    }
    if (action.kind === "assignment-lifecycle-select") {
      const assignment = action.items[action.selected];
      if (!assignment) { operatorNotice = "No Assignment is selected."; operatorAction = undefined; render(); return; }
      operatorAction = { kind: "assignment-lifecycle-confirm", action: action.action, assignment };
      render();
    }
  }

  async function confirmOperatorAction(): Promise<void> {
    if (!operatorAction || !serverApi) return;
    if (operatorAction.kind === "assignment-confirm") {
      await submitAssignmentDraft(operatorAction.draft);
      return;
    }
    if (operatorAction.kind === "assignment-lifecycle-confirm") {
      await applyAssignmentLifecycleAction(operatorAction.action, operatorAction.assignment);
      return;
    }
    if (operatorAction.kind !== "approval-confirm") return;
    const { approval, decision } = operatorAction;
    const approvalId = stringField(approval, "id");
    if (!approvalId) { operatorAction = undefined; operatorNotice = "The Approval has no stable ID."; render(); return; }
    operatorAction = undefined;
    try {
      await serverApi.decideApproval(
        approvalId,
        decision,
        (decision === "approve" ? "Approved" : "Denied") + " by the operator from Harness TUI.",
      );
      status = "Approval decision recorded";
      operatorNotice = "The Server recorded the decision. Worker-side policy remains authoritative at execution time.";
      add("system", "Approval " + approvalId + " · " + decision + ". The Worker still rechecks local policy.");
      await refreshOperatorView();
    } catch (error) {
      operatorNotice = errorMessage(error);
    }
    render();
  }

  function moveActionSelection(delta: number): void {
    if (!operatorAction) return;
    if (operatorAction.kind === "approval-confirm" || operatorAction.kind === "node-detail" ||
      operatorAction.kind === "assignment-text" || operatorAction.kind === "assignment-confirm" ||
      operatorAction.kind === "assignment-lifecycle-confirm") return;
    const total = operatorAction.items.length;
    const selected = (operatorAction.selected + delta + total) % total;
    operatorAction = { ...operatorAction, selected };
    render();
  }

  function add(role: DisplayLine["role"], text: string): void {
    display.push({ role, text: stripTerminalControls(text) });
    scrollOffset = 0;
  }

  async function refreshConnection(): Promise<void> {
    connection = "connecting";
    status = "Connecting to Worker";
    render();
    try {
      const [nextHealth, nextCapabilities] = await Promise.all([api.health(), api.capabilities()]);
      health = nextHealth;
      capabilities = nextCapabilities;
      connection = "connected";
      if (!sessionId) {
        const sessions = await api.listSessions(30);
        const selected = sessions[0] ?? await api.createSession("Harness session");
        sessionId = selected.id;
        sessionTitle = selected.title ?? selected.id;
      }
      await loadSession();
      status = "Connected · " + (stringField(capabilities, "worker_version") ?? "Worker API v1");
      await recoverActiveRun();
    } catch (error) {
      connection = "disconnected";
      status = errorMessage(error);
      add("error", "Worker connection unavailable.\n" + status + "\nYour typed input remains in this client. Use /reconnect to try again.");
    }
    render();
    if (connection === "connected" && !busy) await drainQueue();
  }

  async function loadSession(): Promise<void> {
    if (!sessionId) return;
    const response = await api.getSession(sessionId);
    const session = isRecord(response["session"]) ? response["session"] : response;
    sessionTitle = stringField(session, "title") ?? sessionId;
    const messages = Array.isArray(response["messages"]) ? response["messages"] : [];
    display = messages.flatMap(item => {
      if (!isRecord(item)) return [];
      const role = stringField(item, "role");
      const content = stripTerminalControls(typeof item["content"] === "string" ? item["content"] : "");
      if (role === "user" || role === "assistant") return [{ role, text: content } as DisplayLine];
      if (role === "tool") return [{ role: "tool" as const, text: stripTerminalControls(stringField(item, "name") ?? "tool") + "\n" + content }];
      if (role === "system") return [{ role: "system" as const, text: content }];
      return [];
    });
    scrollOffset = 0;
  }

  async function recoverActiveRun(): Promise<void> {
    if (!sessionId || activeRunId) return;
    const key = stateKey(sessionId);
    const runId = state.lastRunBySession[key];
    if (!runId) return;
    try {
      const run = await api.getRun(runId);
      if (isTerminal(run.state)) {
        delete state.lastRunBySession[key];
        await saveState(statePath, state);
        return;
      }
      activeRunId = runId;
      activeRunState = run.state ?? "running";
      add("system", "Reattached to active Worker run " + runId + ". The Worker continued while the TUI was closed.");
      void followExistingRun(runId);
    } catch (error) {
      if (!(error instanceof Error && "status" in error && (error as { status?: number }).status === 404)) {
        status = "Could not inspect previous run: " + errorMessage(error);
      } else {
        delete state.lastRunBySession[key];
        await saveState(statePath, state);
      }
    }
  }

  function handleEvent(event: SseEvent): void {
    let payload: JsonObject = {};
    try {
      const parsed: unknown = JSON.parse(event.data);
      if (isRecord(parsed)) payload = parsed;
    } catch {
      payload = { type: event.event, data: { text: event.data } };
    }
    const data = isRecord(payload["data"]) ? payload["data"] as JsonObject : payload;
    const type = (stringField(payload, "type") ?? event.event).toLowerCase();
    if (type === "run.started") activeRunState = "running";
    else if (type === "run.accepted") activeRunState = "queued";
    else if (type === "message.delta") {
      const delta = stringField(data, "delta") ?? stringField(data, "text");
      if (delta) appendAssistant(delta);
    } else if (type === "tool.started") {
      add("tool", "Started · " + (stringField(data, "name") ?? "tool"));
    } else if (type === "tool.completed") {
      const name = stringField(data, "name") ?? "tool";
      const duration = typeof data["duration_ms"] === "number" ? " · " + data["duration_ms"] + " ms" : "";
      add("tool", (data["success"] === false ? "Failed · " : "Completed · ") + name + duration);
    } else if (type.startsWith("approval.")) {
      add("approval", approvalSummary(data));
    } else if (type === "run.failed") {
      add("error", "Run failed · " + (stringField(data, "message") ?? stringField(data, "code") ?? "Worker error"));
    } else if (type === "run.cancelled") {
      add("system", "Worker cancelled the run.");
    }
    render();
  }

  function appendAssistant(text: string): void {
    if (!currentAssistant) {
      currentAssistant = { role: "assistant", text: "" };
      display.push(currentAssistant);
    }
    currentAssistant.text += stripTerminalControls(text);
    scrollOffset = 0;
  }

  async function followExistingRun(runId: string): Promise<void> {
    const controller = new AbortController();
    streamController = controller;
    busy = true;
    try {
      const run = await followRunEvents(api, runId, {
        signal: controller.signal,
        onEvent: handleEvent,
        onConnection: (connected, error) => {
          connection = connected ? "connected" : "disconnected";
          status = connected ? "Following run" : "Reconnecting to Worker" + (error ? " · " + errorMessage(error) : "");
          render();
        },
      });
      if (run) activeRunState = run.state ?? "unknown";
      if (isTerminal(activeRunState)) await clearRecoveredRun(runId);
      status = activeRunState === "completed" ? "Run completed"
        : activeRunState === "cancelled" ? "Run cancelled"
        : activeRunState === "failed" ? "Run failed" : "Run stopped following";
    } catch (error) {
      status = "Unable to follow run: " + errorMessage(error);
      add("error", status);
    } finally {
      if (streamController === controller) streamController = undefined;
      activeRunId = undefined;
      busy = false;
      currentAssistant = undefined;
      render();
      await drainQueue();
    }
  }

  async function clearRecoveredRun(runId: string): Promise<void> {
    if (!sessionId) return;
    delete state.lastRunBySession[stateKey(sessionId)];
    await saveState(statePath, state);
    try { await loadSession(); } catch { /* The event transcript remains visible if refresh fails. */ }
    void runId;
  }

  async function submitTask(task: string): Promise<void> {
    if (!task.trim()) return;
    if (connection !== "connected") {
      queued.push(task);
      add("system", "Queued locally because the Worker is disconnected. Use /reconnect to submit it.");
      render();
      return;
    }
    if (activeRunId || busy) {
      queued.push(task);
      add("system", "Queued · " + task);
      render();
      return;
    }

    history.push(task);
    historyIndex = history.length;
    add("user", task);
    busy = true;
    status = "Submitting run";
    activeRunState = "submitting";
    currentAssistant = undefined;
    streamController = new AbortController();
    const controller = streamController;
    render();

    try {
      const result = await runTask(api, task, {
        ...(sessionId ? { sessionId } : {}),
        ...(instructions ? { clientInstructions: instructions } : {}),
        signal: controller.signal,
        onRunAccepted: async (run, session) => {
          sessionId = session.id;
          activeRunId = run.id;
          activeRunState = run.state ?? "queued";
          state.lastRunBySession[stateKey(session.id)] = run.id;
          await saveState(statePath, state);
          status = "Run " + activeRunState;
          render();
        },
        onText: text => { appendAssistant(text); status = "Receiving Worker output"; render(); },
        onTool: (name, stateText, details) => {
          const duration = isRecord(details) && typeof details["duration_ms"] === "number" ? " · " + details["duration_ms"] + " ms" : "";
          add("tool", stateText + " · " + name + duration);
          render();
        },
        onApproval: details => { add("approval", approvalSummary(details)); render(); },
        onEvent: event => {
          if (event.event === "run.failed" || event.event === "run.cancelled") handleEvent(event);
        },
        onConnection: (connected, error) => {
          connection = connected ? "connected" : "disconnected";
          status = connected ? "Following Worker run" : "Disconnected; reconnecting" + (error ? " · " + errorMessage(error) : "");
          render();
        },
      });
      activeRunState = result.run.state ?? "completed";
      if (sessionId) {
        delete state.lastRunBySession[stateKey(sessionId)];
        await saveState(statePath, state);
      }
      status = "Run " + activeRunState;
      await loadSession();
    } catch (error) {
      status = "Run error · " + errorMessage(error);
      add("error", status + "\nIf the connection failed during submission, the outcome may be unknown. Check the Worker before manually resubmitting.");
    } finally {
      if (streamController === controller) streamController = undefined;
      activeRunId = undefined;
      busy = false;
      currentAssistant = undefined;
      render();
      await drainQueue();
    }
  }

  async function drainQueue(): Promise<void> {
    if (busy || connection !== "connected" || queued.length === 0 || shouldExit) return;
    const next = queued.shift();
    if (next) await submitTask(next);
  }

  async function runCommand(raw: string): Promise<void> {
    const command = raw.trim();
    if (!command) return;
    if (!command.startsWith("/")) { await submitTask(command); return; }
    const firstSpace = command.indexOf(" ");
    const verb = (firstSpace < 0 ? command.slice(1) : command.slice(1, firstSpace)).toLowerCase();
    const argument = firstSpace < 0 ? "" : command.slice(firstSpace + 1).trim();

    try {
      switch (verb) {
        case "help": add("system", HELP.join("\n")); status = "Help"; break;
        case "quit": case "exit": shouldExit = true; break;
        case "clear": display = []; status = "Transcript cleared"; break;
        case "new": {
          const session = await api.createSession("New session");
          sessionId = session.id;
          sessionTitle = session.title ?? session.id;
          display = [];
          status = "New session " + session.id;
          break;
        }
        case "sessions": {
          const sessions = await api.listSessions(30);
          add("system", sessions.map(item => item.id + "  " + (item.title ?? "Untitled") + "  " + (item.updated_at ?? "")).join("\n") || "No saved Worker sessions.");
          status = sessions.length + " sessions";
          break;
        }
        case "session":
          if (!argument) throw new Error("Usage: /session <id>");
          await api.getSession(argument);
          sessionId = argument;
          await loadSession();
          status = "Session " + sessionId;
          break;
        case "instructions":
          instructions = argument;
          status = instructions ? "Client instructions set for future runs" : "Client instructions cleared";
          add("system", instructions ? "Task-specific client instructions are active. They are untrusted user content; Worker policy and permissions remain authoritative." : "Client instructions cleared.");
          break;
        case "context": {
          const limits = isRecord(capabilities["limits"]) ? capabilities["limits"] : {};
          add("system", "Worker API: " + (stringField(capabilities, "api_version") ?? "unknown") +
            "\nWorker version: " + (stringField(capabilities, "worker_version") ?? "unknown") +
            "\nMax input: " + (limits["max_input_chars"] ?? "not reported") + " characters" +
            "\nMax client instructions: " + (limits["max_client_instructions_chars"] ?? "not reported") + " characters" +
            "\nContext tokens/usage: not exposed by Worker API v1.");
          status = "Worker context capabilities";
          break;
        }
        case "status": {
          const [currentHealth, currentCaps] = await Promise.all([api.health(), api.capabilities()]);
          health = currentHealth;
          capabilities = currentCaps;
          const permissions = Array.isArray(capabilities["permissions"]) ? capabilities["permissions"].join(", ") : "not reported";
          add("system", "Worker: " + (stringField(health, "name") ?? "Worker") +
            "\nAPI: " + (stringField(capabilities, "api_version") ?? "unknown") +
            "\nVersion: " + (stringField(capabilities, "worker_version") ?? "unknown") +
            "\nConnection: " + connection +
            "\nPermissions: " + permissions +
            "\nSSE resumable: " + String(isRecord(capabilities["streaming"]) && capabilities["streaming"]["resumable"] === true));
          status = "Worker status";
          break;
        }
        case "cancel":
          if (!activeRunId) throw new Error("There is no active run to cancel.");
          await api.cancelRun(activeRunId);
          status = "Cancellation requested · Worker will report the final state";
          add("system", "Cancellation requested for " + activeRunId + ".");
          break;
        case "reconnect":
          await refreshConnection();
          break;
        default:
          throw new Error("Unknown command: /" + verb + ". Type /help.");
      }
    } catch (error) {
      status = errorMessage(error);
      add("error", status);
    }
    scrollOffset = 0;
    render();
  }

  function onKeypress(character: string, key: Key): void {
    if (key.ctrl && key.name === "c") {
      shouldExit = true;
      return;
    }

    if (loginMode) {
      if (key.name === "escape") {
        loginMode = undefined;
        loginInput = "";
        loginPassword = "";
        status = "Server sign-in cancelled";
      } else if (key.name === "backspace") {
        loginInput = loginInput.slice(0, -1);
      } else if (key.name === "return") {
        if (loginMode === "username") {
          loginUsername = loginInput.trim();
          loginInput = "";
          if (!loginUsername) operatorNotice = "Enter a Server username.";
          else { loginMode = "password"; operatorNotice = ""; }
        } else {
          loginPassword = loginInput;
          loginInput = "";
          loginMode = undefined;
          void completeServerLogin();
        }
      } else if (!key.ctrl && !key.meta && character && !/[\u0000-\u001f\u007f]/.test(character)) {
        loginInput += character;
      }
      render();
      return;
    }

    if (key.ctrl && key.name === "o") {
      if (navOpen) navOpen = false;
      else openNavigation();
      render();
      return;
    }

    if (navOpen) {
      if (key.name === "escape") navOpen = false;
      else if (key.name === "up" || key.name === "k") navIndex = Math.max(0, navIndex - 1);
      else if (key.name === "down" || key.name === "j") navIndex = Math.min(OPERATOR_VIEWS.length - 1, navIndex + 1);
      else if (key.name === "return") openOperatorView(OPERATOR_VIEWS[navIndex]!.id);
      else {
        const selected = operatorViewForKey(character);
        if (selected) openOperatorView(selected);
      }
      render();
      return;
    }

    if (operatorAction) {
      if (operatorAction.kind === "assignment-text") {
        if (key.name === "escape") {
          operatorAction = undefined;
          operatorNotice = "Assignment creation cancelled; nothing was sent.";
        } else if (key.name === "backspace") {
          operatorAction = { ...operatorAction, value: operatorAction.value.slice(0, -1) };
        } else if (key.ctrl && key.name === "j" && operatorAction.field === "instructions") {
          operatorAction = { ...operatorAction, value: operatorAction.value + "\n" };
        } else if (key.name === "return") {
          void finishAssignmentText(operatorAction);
        } else if (!key.ctrl && !key.meta && character && /[\u0000-\u001f\u007f]/.test(character) === false) {
          operatorAction = { ...operatorAction, value: operatorAction.value + character };
        }
        render();
        return;
      }
      if (key.name === "escape" || key.name === "n") {
        operatorAction = undefined;
        operatorNotice = "Action cancelled; nothing was sent.";
      } else if (operatorAction.kind === "approval-confirm" || operatorAction.kind === "assignment-confirm") {
        if (key.name === "y" || key.name === "return") void confirmOperatorAction();
      } else if (key.name === "up" || key.name === "k") moveActionSelection(-1);
      else if (key.name === "down" || key.name === "j") moveActionSelection(1);
      else if (key.name === "return") void selectOperatorAction();
      render();
      return;
    }

    if (key.ctrl && key.name === "r") {
      if (activeView === "chat") void refreshConnection();
      else void refreshOperatorView();
      return;
    }

    if (activeView !== "chat") {
      if (key.name === "escape") {
        openOperatorView("chat");
        return;
      }
      if (key.name === "l") {
        startServerLogin();
        return;
      }
      if (key.name === "r" && !key.shift) {
        void refreshOperatorView();
        return;
      }
      if (activeView === "fleet" && key.name === "return") {
        void beginNodeDetails();
        return;
      }
      if (key.name === "u" && activeView === "settings" && serverApi?.authenticated) {
        void serverApi.logout().then(() => {
          operatorNotice = "Signed out of Harness Server.";
          status = "Server signed out";
          void refreshOperatorView();
        }).catch(error => {
          operatorNotice = errorMessage(error);
          render();
        });
        return;
      }
      if (key.name === "pageup" || key.name === "up") {
        operatorScrollOffset = Math.min(500, operatorScrollOffset + Math.max(3, (stdout.rows ?? 24) - 10));
      } else if (key.name === "pagedown" || key.name === "down") {
        operatorScrollOffset = Math.max(0, operatorScrollOffset - Math.max(3, (stdout.rows ?? 24) - 10));
      } else if (activeView === "models" && key.name === "a") {
        void beginModelAssignment();
        return;
      } else if (activeView === "approvals" && key.name === "a") {
        void beginApprovalDecision("approve");
        return;
      } else if (activeView === "approvals" && key.name === "d") {
        void beginApprovalDecision("deny");
        return;
      } else if (activeView === "activity" && key.name === "n") {
        void beginAssignmentCreation();
        return;
      } else if (activeView === "activity" && key.name === "c") {
        void beginAssignmentLifecycleAction("cancel");
        return;
      } else if (activeView === "activity" && key.name === "r" && key.shift) {
        void beginAssignmentLifecycleAction("resume");
        return;
      } else if (key.name === "?" ) {
        add("system", HELP.join("\n"));
        status = "Help";
      }
      render();
      return;
    }

    if (key.ctrl && key.name === "j") {
      const edit = editInput(input, cursor, "\n", { ...key, name: "j", ctrl: false } as Key);
      input = edit.value;
      cursor = edit.cursor;
    } else if (key.name === "return") {
      const current = input;
      input = "";
      cursor = 0;
      if (busy) {
        if (current.trim()) { queued.push(current); add("system", "Queued message for after the active run."); }
      } else {
        void runCommand(current);
      }
    } else if ((key.name === "up" || key.name === "down") && cursor === input.length && !input.includes("\n") && history.length > 0) {
      if (key.name === "up") historyIndex = Math.max(0, historyIndex - 1);
      else historyIndex = Math.min(history.length, historyIndex + 1);
      input = history[historyIndex] ?? "";
      cursor = input.length;
    } else if (key.name === "pageup") {
      scrollOffset = Math.min(display.length * 20, scrollOffset + Math.max(5, (stdout.rows ?? 24) - 10));
    } else if (key.name === "pagedown") {
      scrollOffset = Math.max(0, scrollOffset - Math.max(5, (stdout.rows ?? 24) - 10));
    } else if (key.name === "escape") {
      input = "";
      cursor = 0;
    } else {
      const edit = editInput(input, cursor, character, key);
      input = edit.value;
      cursor = edit.cursor;
    }
    render();
  }
  readline.emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on("keypress", onKeypress);
  stdout.on("resize", render);
  stdout.write("\u001b[?1049h");
  const timer = setInterval(() => { if (busy) { spinner++; render(); } }, 120);
  render();

  try {
    await refreshConnection();
    while (!shouldExit) await new Promise(resolve => setTimeout(resolve, 80));
  } finally {
    clearInterval(timer);
    streamController?.abort(new Error("Client detached."));
    stdin.off("keypress", onKeypress);
    stdout.off("resize", render);
    stdin.setRawMode(rawBefore ?? false);
    stdout.write("\u001b[?25h\u001b[?1049l");
  }
}

function safeActionText(value: string): string {
  return stripTerminalControls(value)
    .replace(/Bearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|token|password|secret|authorization)[A-Za-z0-9_-]*\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
}

function approvalSummary(details: JsonObject): string {
  const action = stringField(details, "action") ?? "Worker action";
  const scope = stringField(details, "scope") ?? "unspecified scope";
  return "Requested · " + action + "\nScope · " + scope +
    "\nWorker events are informational. Use the Server-backed Approvals view for an authorized, auditable decision.";
}

async function loadState(file: string): Promise<ClientState> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (isRecord(parsed) && isRecord(parsed["lastRunBySession"])) {
      return { lastRunBySession: Object.fromEntries(Object.entries(parsed["lastRunBySession"]).filter((entry): entry is [string, string] => typeof entry[1] === "string")) };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Unable to read client state: " + errorMessage(error));
  }
  return { lastRunBySession: {} };
}

async function saveState(file: string, state: ClientState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = file + ".tmp";
  await fs.writeFile(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(temporary, file);
  if (process.platform !== "win32") await fs.chmod(file, 0o600);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
