import { stdin, stdout } from "node:process";
import fs from "node:fs/promises";
import path from "node:path";
import { WorkerApiClient, isRecord, stringField } from "./api.js";
import { followRunEvents, isTerminal } from "./events.js";
import { runTask } from "./runner.js";
import type { ConnectionState, JsonObject, SseEvent, WorkerCapabilities, WorkerHealth } from "./types.js";
import { stripTerminalControls } from "./terminal.js";
import { ProcessTerminal, TuiMainScreen, Container, Text, Markdown, Loader, Editor } from "../pi-tui/index.js";
import type { EditorTheme, MarkdownTheme } from "../pi-tui/index.js";

interface DisplayLine { role: "user" | "assistant" | "tool" | "system" | "approval" | "error"; text: string }
interface ClientState { lastRunBySession: Record<string, string> }
export interface ClientTUIOptions {
  sessionId?: string;
  instructions?: string;
  statePath?: string;
}

const SPIN = ["◐", "◓", "◑", "◒"];
const HELP = [
  "/help                    Show commands and keyboard shortcuts",
  "/new                     Create a new Worker session",
  "/sessions                List recent sessions",
  "/use <id>                Attach to a saved session",
  "/agents                  List agent profiles advertised by the Worker",
  "/agent <name>            Select the agent for the next run",
  "/runs                    Show active/last run for this session",
  "/run <task>              Submit a task to the Worker",
  "/children [run_id]       List child agents for a parent run",
  "/child <run_id>          Attach the transcript view to a child agent",
  "/cancel-child <run_id>   Cancel a delegated child run",
  "/instructions <text>     Set task-specific client instructions (or clear with no text)",
  "/context                 Inspect Worker context capabilities",
  "/status                  Show Worker identity, version, scopes and status",
  "/cancel                  Request cancellation of the active run",
  "/reconnect               Reconnect and refresh the Worker",
  "/clear                   Clear the visible transcript",
  "/exit                    Detach; the Worker keeps running",
  "",
  "Enter sends · Shift+Enter/Ctrl+J inserts a newline · /help commands · /exit detach",
].join("\n");

/**
 * Harness client TUI, rendered with pi-tui (vendored from badlogic/pi-mono).
 * Worker/client run logic is unchanged; only rendering/input are delegated to pi-tui.
 */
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
  let sessionId = options.sessionId;
  let sessionTitle = "Connecting";
  let display: DisplayLine[] = [];
  let health: WorkerHealth = {};
  let capabilities: WorkerCapabilities = {};
  let connection: ConnectionState = "connecting";
  let status = "Connecting to Worker";
  let activeRunId: string | undefined;
  let activeRunState = "idle";
  let selectedAgent = "build";
  let lastRunId: string | undefined;
  let instructions = options.instructions ?? "";
  let shouldExit = false;
  let busy = false;
  let spinner = 0;
  let streamController: AbortController | undefined;
  let currentAssistant: DisplayLine | undefined;
  let currentAssistantComponent: Markdown | Text | undefined;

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

  // --- pi-tui setup ---
  const term = new ProcessTerminal();
  const tui = new TuiMainScreen(term);
  const header = new Text("", 1, 0);
  const info = new Text("", 1, 0);
  const transcript = new Container();
  const loader = new Loader(
    tui,
    (s) => color("33;1", s),
    (s) => color("2", s),
    "Connecting to Worker",
  );
  loader.stop();

  const editorTheme: EditorTheme = {
    borderColor: (s: string) => color("2", s),
    selectList: {
      selectedPrefix: (s: string) => color("36;1", s),
      selectedText: (s: string) => color("1", s),
      description: (s: string) => color("2", s),
      scrollInfo: (s: string) => color("2", s),
      noMatch: (s: string) => color("2", s),
    },
  };
  const editor = new Editor(tui, editorTheme, { paddingX: 1 });
  editor.disableSubmit = false;

  const mdTheme: MarkdownTheme = {
    heading: (s) => color("1;36", s),
    link: (s) => color("36", s),
    linkUrl: (s) => color("2", s),
    code: (s) => color("33", s),
    codeBlock: (s) => s,
    codeBlockBorder: (s) => color("2", s),
    quote: (s) => color("2", s),
    quoteBorder: (s) => color("2", s),
    hr: (s) => color("2", s),
    listBullet: (s) => color("36", s),
    bold: (s) => color("1", s),
    italic: (s) => s,
    strikethrough: (s) => s,
    underline: (s) => s,
  };

  const root = new Container();
  root.addChild(header);
  root.addChild(info);
  root.addChild(new Text(color("2", "─".repeat(60)), 1, 0));
  root.addChild(transcript);
  root.addChild(loader);
  root.addChild(new Text(color("2", "─".repeat(60)), 1, 0));
  root.addChild(editor);
  tui.addChild(root);
  tui.setFocus(editor);

  function syncHeader(): void {
    const worker = stringField(health, "name") ?? stringField(health, "worker_id") ?? "Worker";
    const version = stringField(capabilities, "worker_version") ?? "version unknown";
    const model = isRecord(capabilities["model"]) ? JSON.stringify(capabilities["model"]) : stringField(capabilities, "model") ?? "not reported";
    const runLabel = activeRunId ? activeRunState + " · " + activeRunId : "idle";
    const stateColor = connection === "connected" ? color("32;1", "● connected")
      : connection === "connecting" ? color("33;1", "◌ connecting")
      : color("31;1", "● disconnected");
    const width = Math.max(48, Math.min(process.stdout.columns ?? 80, 160));
    header.setText(color("1;36", " HARNESS ") + color("2", "// CLIENT (pi-tui)") + "  " + fitLine(worker, 22) + "  " + stateColor);
    info.setText(
      color("36;1", "worker") + " " + fitLine(version, 18) + "  " + color("2", "·") + "  " +
      color("36;1", "model") + " " + fitLine(model, 24) + "  " + color("2", "·") + "  " +
      color("36;1", "session") + " " + fitLine(sessionId ?? "none", 18) + "\n" +
      color("36;1", "run") + " " + fitLine(runLabel, Math.max(12, width - 10)) +
      (instructions ? color("2", "  · task instructions set") : "") + "\n" +
      color("2", fitLine(status, Math.max(12, width - 2)))
    );
  }

  function requestRender(): void {
    syncHeader();
    tui.requestRender();
  }

  function add(role: DisplayLine["role"], text: string): void {
    const safe = stripTerminalControls(text);
    display.push({ role, text: safe });
    const label = role === "user" ? color("36;1", "you")
      : role === "assistant" ? color("32;1", "harness")
      : role === "tool" ? color("33;1", "tool")
      : role === "approval" ? color("35;1", "approval")
      : role === "error" ? color("31;1", "error")
      : color("2", "info");
    transcript.addChild(new Text(label, 1, 0));
    if (role === "assistant") {
      const md = new Markdown(safe || "(empty)", 1, 0, mdTheme);
      transcript.addChild(md);
      currentAssistantComponent = md;
    } else {
      transcript.addChild(new Text(safe || "(empty)", 1, 0));
      currentAssistantComponent = undefined;
    }
    transcript.addChild(new Text("", 0, 0));
    requestRender();
  }
  function appendAssistant(delta: string): void {
    const safe = stripTerminalControls(delta);
    if (!currentAssistant) {
      currentAssistant = { role: "assistant", text: "" };
      display.push(currentAssistant);
      transcript.addChild(new Text(color("32;1", "harness"), 1, 0));
      currentAssistantComponent = new Markdown("", 1, 0, mdTheme);
      transcript.addChild(currentAssistantComponent);
      transcript.addChild(new Text("", 0, 0));
    }
    currentAssistant.text += safe;
    if (currentAssistantComponent instanceof Markdown) {
      currentAssistantComponent.setText(currentAssistant.text || "(empty)");
    } else if (currentAssistantComponent instanceof Text) {
      currentAssistantComponent.setText(currentAssistant.text || "(empty)");
    }
    requestRender();
  }

  function finishAssistant(): void {
    currentAssistant = undefined;
    currentAssistantComponent = undefined;
  }

  async function refreshConnection(): Promise<void> {
    connection = "connecting";
    status = "Connecting to Worker";
    requestRender();
    try {
      const [nextHealth, nextCapabilities] = await Promise.all([api.health(), api.capabilities()]);
      health = nextHealth;
      capabilities = nextCapabilities;
      connection = "connected";
      if (!sessionId) {
        const sessions = await api.listSessions(30);
        const selected = sessions[0] ?? await api.createSession("Harness session");
        sessionId = selected.id;
        sessionTitle = (selected.title ?? selected.id) as string;
      }
      await loadSession();
      status = "Connected · " + (stringField(capabilities, "worker_version") ?? "Worker API v1");
      await recoverActiveRun();
    } catch (error) {
      connection = "disconnected";
      status = errorMessage(error);
      add("error", "Worker connection unavailable.\n" + status + "\nYour typed input remains in this client. Use /reconnect to try again.");
    }
    requestRender();
  }

  async function loadSession(): Promise<void> {
    if (!sessionId) return;
    const response = await api.getSession(sessionId);
    const session = isRecord(response["session"]) ? response["session"] : response;
    sessionTitle = stringField(session, "title") ?? sessionId;
    const messages = Array.isArray(response["messages"]) ? response["messages"] : [];
    transcript.clear();
    display = [];
    currentAssistant = undefined;
    currentAssistantComponent = undefined;
    for (const item of messages) {
      if (!isRecord(item)) continue;
      const role = stringField(item, "role");
      const content = stripTerminalControls(typeof item["content"] === "string" ? item["content"] : "");
      if (role === "user" || role === "assistant") add(role, content);
      else if (role === "tool") add("tool", stripTerminalControls(stringField(item, "name") ?? "tool") + "\n" + content);
      else if (role === "system") add("system", content);
    }
    requestRender();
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
      lastRunId = runId;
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
      finishAssistant();
      add("tool", "started " + (stringField(data, "name") ?? "tool"));
    } else if (type === "tool.completed") {
      finishAssistant();
      add("tool", "completed " + (stringField(data, "name") ?? "tool"));
    } else if (type === "run.approval.required") {
      finishAssistant();
      add("approval", "Worker requested approval: " + (stringField(data, "action") ?? "action") + "\nScope: " + (stringField(data, "scope") ?? "unspecified") + "\nRun /status or use an authorized operator surface to decide.");
    } else if (type === "run.failed") {
      finishAssistant();
      add("error", stringField(data, "message") ?? "Run failed.");
    } else if (type === "run.cancelled") {
      finishAssistant();
      add("system", "Run cancelled.");
    } else if (type === "run.completed") {
      finishAssistant();
    }
    requestRender();
  }

  async function followExistingRun(runId: string): Promise<void> {
    busy = true;
    loader.setMessage("Following active run");
    loader.start();
    requestRender();
    streamController = new AbortController();
    try {
      const final = await followRunEvents(api, runId, {
        signal: streamController.signal,
        onEvent: handleEvent,
        onConnection: (connected, error, attempt) => {
          status = connected ? "Streaming Worker events" : "Worker disconnected while streaming · retry " + attempt + ": " + errorMessage(error);
          connection = connected ? "connected" : "disconnected";
          requestRender();
        },
      });
      activeRunState = final?.state ?? activeRunState;
      status = final ? "Run " + (final.state ?? "finished") : status;
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) {
        add("error", "Lost run stream: " + errorMessage(error));
      }
    } finally {
      if (sessionId) {
        const key = stateKey(sessionId);
        if (activeRunState && ["completed", "failed", "cancelled"].includes(activeRunState)) {
          delete state.lastRunBySession[key];
        } else if (activeRunId) {
          state.lastRunBySession[key] = activeRunId;
        }
        await saveState(statePath, state);
      }
      activeRunId = undefined;
      busy = false;
      loader.stop();
      requestRender();
      await drainQueue();
    }
  }
  async function submitInput(raw: string): Promise<void> {
    const value = raw.trimEnd();
    const trimmed = value.trim();
    if (!trimmed) { requestRender(); return; }
    if (!trimmed.startsWith("/")) {
      history.push(trimmed);
      historyIndex = history.length;
      if (busy) {
        queued.push(trimmed);
        add("system", "Queued message. It will run after the active run completes.");
        requestRender();
        return;
      }
      await startRun(trimmed);
      return;
    }

    history.push(trimmed);
    historyIndex = history.length;
    const [command, ...rest] = trimmed.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();
    try {
      switch ((command ?? "").toLowerCase()) {
        case "help":
          add("system", HELP);
          break;
        case "quit":
        case "exit":
          shouldExit = true;
          break;
        case "clear":
          transcript.clear();
          display = [];
          currentAssistant = undefined;
          currentAssistantComponent = undefined;
          status = "Screen cleared";
          break;
        case "new": {
          const session = await api.createSession("Harness session");
          sessionId = session.id;
          sessionTitle = (session.title ?? session.id) as string;
          await loadSession();
          status = "New session " + session.id;
          break;
        }
        case "sessions": {
          const sessions = await api.listSessions(20);
          add("system", sessions.length ? sessions.map(s => s.id + "  " + (String(s["title"] ?? "")) + "  " + (String(s["updated_at"] ?? ""))).join("\n") : "No sessions.");
          break;
        }
        case "session":
        case "use":
          if (!arg) throw new Error("Usage: /use <id>");
          sessionId = arg;
          await loadSession();
          status = "Attached to session " + arg;
          await recoverActiveRun();
          break;
        case "instructions":
          instructions = arg;
          add("system", arg ? "Client instructions set for future runs." : "Client instructions cleared.");
          break;
        case "agents": {
          const caps = await api.capabilities();
          const agents = Array.isArray(caps["agents"]) ? caps["agents"] : [];
          add("system", agents.length ? JSON.stringify(agents, null, 2) : "No agents reported.");
          break;
        }
        case "agent":
          if (!arg) throw new Error("Usage: /agent <name>");
          selectedAgent = arg;
          add("system", "Selected agent: " + selectedAgent);
          break;
        case "runs": {
          const lines = [activeRunId ? `active\t${activeRunId}\t${activeRunState}` : "", lastRunId ? `last\t${lastRunId}` : ""].filter(Boolean);
          add("system", lines.length ? lines.join("\n") : "No known runs for this client session.");
          break;
        }
        case "run":
          if (!arg) throw new Error("Usage: /run <task>");
          if (busy) {
            queued.push(arg);
            add("system", "Queued message. It will run after the active run completes.");
          } else {
            await startRun(arg);
          }
          break;
        case "children": {
          const parent = arg || lastRunId;
          if (!parent) throw new Error("Usage: /children <run_id>");
          const children = await api.listChildRuns(parent);
          add("system", children.length ? children.map(child => child.id + "  " + (String(child["state"] ?? "unknown")) + "  " + (String(child["title"] ?? ""))).join("\n") : "No child runs.");
          break;
        }
        case "child":
          if (!arg) throw new Error("Usage: /child <run_id>");
          await attachRunTranscript(arg);
          break;
        case "cancel-child":
          if (!arg) throw new Error("Usage: /cancel-child <run_id>");
          await api.cancelRun(arg);
          add("system", "Cancellation requested for child run " + arg + ".");
          break;
        case "context": {
          const caps = await api.capabilities();
          add("system", JSON.stringify(caps["context"] ?? caps, null, 2));
          break;
        }
        case "status": {
          const [h, caps] = await Promise.all([api.health(), api.capabilities()]);
          health = h; capabilities = caps;
          add("system", JSON.stringify({ health: h, capabilities: caps, sessionId, activeRunId, lastRunId, selectedAgent }, null, 2));
          break;
        }
        case "cancel":
          if (!activeRunId) throw new Error("No active run.");
          await api.cancelRun(activeRunId);
          add("system", "Cancellation requested for " + activeRunId + ".");
          break;
        case "reconnect":
          await refreshConnection();
          break;
        default:
          throw new Error("Unknown command: /" + command + ". Type /help.");
      }
    } catch (error) {
      add("error", errorMessage(error));
    }
    requestRender();
  }

  async function attachRunTranscript(runId: string): Promise<void> {
    const run = await api.getRun(runId);
    const session = run.session_id;
    if (session) {
      sessionId = session;
      await loadSession();
    }
    add("system", "Attached to run " + runId + " (" + (run.state ?? "unknown") + ").");
    if (!isTerminal(run.state)) {
      activeRunId = runId;
      lastRunId = runId;
      activeRunState = run.state ?? "running";
      void followExistingRun(runId);
    }
  }

  async function startRun(text: string): Promise<void> {
    if (!sessionId) await refreshConnection();
    if (!sessionId) return;
    busy = true;
    currentAssistant = undefined;
    currentAssistantComponent = undefined;
    add("user", text);
    loader.setMessage("Running");
    loader.start();
    status = "Running";
    requestRender();
    try {
      const result = await runTask(api, text, {
        sessionId,
        agent: selectedAgent,
        ...(instructions ? { clientInstructions: instructions } : {}),
        onRunAccepted: (run) => {
          activeRunId = run.id;
          lastRunId = run.id;
          activeRunState = run.state ?? "queued";
          const key = stateKey(sessionId!);
          state.lastRunBySession[key] = run.id;
          void saveState(statePath, state);
          status = "Run accepted";
          requestRender();
        },
        onEvent: handleEvent,
        onConnection: (connected, error, attempt) => {
          status = connected ? "Streaming Worker events" : "Worker disconnected while streaming · retry " + attempt + ": " + errorMessage(error);
          connection = connected ? "connected" : "disconnected";
          requestRender();
        },
      });
      activeRunState = result.run.state ?? activeRunState;
      status = "Run " + (result.run.state ?? "finished");
      const key = stateKey(sessionId);
      delete state.lastRunBySession[key];
      await saveState(statePath, state);
    } catch (error) {
      add("error", errorMessage(error));
      status = "Error";
    } finally {
      activeRunId = undefined;
      busy = false;
      loader.stop();
      requestRender();
      await drainQueue();
    }
  }

  async function drainQueue(): Promise<void> {
    if (busy || shouldExit) return;
    const next = queued.shift();
    if (!next) return;
    await startRun(next);
  }

  // Wire editor submit.
  editor.onSubmit = (text: string) => {
    if (shouldExit) return;
    void (async () => {
      await submitInput(text);
      if (shouldExit) {
        try { tui.stop(); } catch {}
        process.exit(0);
      }
    })();
  };

  // Ctrl+C exits cleanly; let editor handle the rest.
  tui.addInputListener((data) => {
    if (data === "\x03") { // Ctrl+C
      shouldExit = true;
      try { tui.stop(); } catch {}
      process.exit(0);
    }
    return undefined;
  });

  tui.start();
  requestRender();
  await refreshConnection();

  // Keep process alive until exit.
  await new Promise<void>((resolve) => {
    const check = setInterval(() => {
      if (shouldExit) {
        clearInterval(check);
        try { tui.stop(); } catch {}
        resolve();
      }
    }, 200);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadState(statePath: string): Promise<ClientState> {
  try {
    const raw = JSON.parse(await fs.readFile(statePath, "utf8")) as unknown;
    if (isRecord(raw) && isRecord(raw["lastRunBySession"])) {
      const entries = Object.entries(raw["lastRunBySession"]).filter((entry): entry is [string, string] => typeof entry[1] === "string");
      return { lastRunBySession: Object.fromEntries(entries) };
    }
  } catch {}
  return { lastRunBySession: {} };
}

async function saveState(statePath: string, state: ClientState): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
}
