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
  "/agents                  List agent profiles advertised by the Worker",
  "/agent <name>            Select build or plan for the next run",
  "/children [run_id]       List child agents for a parent run",
  "/child <run_id>          Attach the transcript view to a child agent",
  "/cancel-child <run_id>   Cancel a delegated child run",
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
  let selectedAgent = "build";
  let lastRunId: string | undefined;
  let instructions = options.instructions ?? "";
  let shouldExit = false;
  let busy = false;
  let scrollOffset = 0;
  let spinner = 0;
  let streamController: AbortController | undefined;
  let currentAssistant: DisplayLine | undefined;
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
    const width = Math.max(48, Math.min(stdout.columns ?? 80, 160));
    const height = Math.max(14, stdout.rows ?? 24);
    const innerWidth = width - 5;
    const bodyHeight = Math.max(3, height - 11);
    const lines: string[] = [];
    for (const item of display) {
      const label = item.role === "user" ? color("36;1", "you")
        : item.role === "assistant" ? color("32;1", "harness")
        : item.role === "tool" ? color("33;1", "tool")
        : item.role === "approval" ? color("35;1", "approval")
        : item.role === "error" ? color("31;1", "error")
        : color("2", "info");
      lines.push("  " + label);
      lines.push(...wrapText(item.text || "(empty)", innerWidth).map(line => "  " + line));
      lines.push("");
    }
    const end = Math.max(0, lines.length - scrollOffset);
    const start = Math.max(0, end - bodyHeight);
    const visible = lines.slice(start, end);
    const pad = Math.max(0, bodyHeight - visible.length);

    const inputLines = input.split("\n");
    const shownInput = inputLines.slice(-3);
    const cursorLines = input.slice(0, cursor).split("\n");
    const cursorLine = Math.max(0, shownInput.length - inputLines.length) + Math.max(0, cursorLines.length - 1);
    const cursorColumn = (cursorLines.at(-1) ?? "").length;
    const worker = stringField(health, "name") ?? stringField(health, "worker_id") ?? "Worker";
    const version = stringField(capabilities, "worker_version") ?? "version unknown";
    const model = isRecord(capabilities["model"]) ? JSON.stringify(capabilities["model"]) : stringField(capabilities, "model") ?? "not reported";
    const runLabel = activeRunId ? activeRunState + " · " + activeRunId : "idle";
    const stateColor = connection === "connected" ? color("32;1", "● connected")
      : connection === "connecting" ? color("33;1", "◌ connecting")
      : color("31;1", "● disconnected");

    const output: string[] = [];
    output.push(color("1;36", " HARNESS ") + color("2", "// CLIENT") + "  " + fitLine(worker, 22) + "  " + stateColor);
    output.push(color("2", "─".repeat(width)));
    output.push(" " + color("36;1", "worker") + " " + fitLine(version, 18) + "  " + color("2", "·") + "  " +
      color("36;1", "model") + " " + fitLine(model, 20) + "  " + color("2", "·") + "  " +
      color("36;1", "session") + " " + fitLine(sessionId ?? "none", 18));
    output.push(" " + color("36;1", "run") + " " + fitLine(runLabel, Math.max(12, width - 10)) +
      (instructions ? color("2", "  · task instructions set") : ""));
    output.push(color("2", "─".repeat(width)));
    output.push(...Array(pad).fill(""));
    output.push(...visible);
    output.push(color("2", "─".repeat(width)));
    output.push(" " + color("36;1", "›") + " " + shownInput.join("\n   "));
    if (shownInput.length < 3) output.push(...Array(3 - shownInput.length).fill(""));
    output.push(color("2", "─".repeat(width)));
    const activity = busy ? SPIN[spinner % SPIN.length] + " " + status : status;
    output.push(" " + color("2", fitLine(activity, width - 2)));
    output.push(color("2", fitLine(" Enter send  Ctrl+J newline  PgUp/PgDn scroll  /help commands  /quit detach", width)));
    stdout.write("\u001b[?25l\u001b[2J\u001b[H" + output.slice(0, height).join("\n"));
    const promptTop = height - 6;
    const row = Math.min(height - 3, promptTop + cursorLine + 1);
    const col = Math.min(width, 4 + cursorColumn);
    stdout.write("\u001b[" + row + ";" + col + "H\u001b[?25h");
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
        agent: selectedAgent,
        ...(sessionId ? { sessionId } : {}),
        ...(instructions ? { clientInstructions: instructions } : {}),
        signal: controller.signal,
        onRunAccepted: async (run, session) => {
          sessionId = session.id;
          activeRunId = run.id;
          lastRunId = run.id;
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
          if (event.event === "agent.started" || event.event === "agent.completed" || event.event === "agent.failed") {
            try {
              const payload: unknown = JSON.parse(event.data);
              const details = isRecord(payload) && isRecord(payload["data"]) ? payload["data"] : {};
              const agent = stringField(details, "agent") ?? "agent";
              const childId = stringField(details, "run_id") ?? "unknown";
              const text = stringField(details, "text");
              add("system", agent + " " + event.event.replace("agent.", "") + " · " + childId + (text ? "\n" + text : ""));
              render();
            } catch { /* The child run remains inspectable through the Worker API. */ }
          }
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
        case "agents": {
          const agents = await api.listAgents();
          add("system", agents.map(agent => {
            const name = stringField(agent, "name") ?? "unnamed";
            const description = stringField(agent, "description") ?? "";
            const mode = stringField(agent, "mode") ?? "unknown";
            const readOnly = agent["readOnly"] === true ? " · read-only" : "";
            const model = stringField(agent, "model");
            return name + " [" + mode + readOnly + "]" + (model ? " · model " + model : "") + "\n" + description;
          }).join("\n\n") || "Worker did not advertise any agent profiles.");
          status = agents.length + " agent profiles";
          break;
        }
        case "agent": {
          if (!argument) {
            const agents = await api.listAgents();
            add("system", "Selected agent: " + selectedAgent + "\n\n" + agents
              .filter(agent => stringField(agent, "mode") === "primary")
              .map(agent => (stringField(agent, "name") ?? "unknown") + " · " + (stringField(agent, "model") ?? "default model") + " — " + (stringField(agent, "description") ?? ""))
              .join("\n"));
            status = "Agent selection";
            break;
          }
          const agents = await api.listAgents();
          const selected = agents.find(agent => stringField(agent, "name") === argument);
          if (!selected || stringField(selected, "mode") !== "primary") {
            throw new Error("Choose a primary agent profile. Use /agents to see all profiles.");
          }
          selectedAgent = argument;
          add("system", "New runs will use the " + selectedAgent + " agent.");
          status = "Selected agent · " + selectedAgent;
          break;
        }
        case "children": {
          const parentRunId = argument || activeRunId || lastRunId;
          if (!parentRunId) throw new Error("Usage: /children [run_id] (no recent run is available).");
          const children = await api.listChildRuns(parentRunId);
          add("system", children.map(child => {
            const resultText = isRecord(child.result) && typeof child.result["text"] === "string" ? String(child.result["text"]) : "";
            return (child.agent_name ?? "agent") + " · " + child.state + " · " + child.id +
              (resultText ? "\n" + resultText : "");
          }).join("\n\n") || "This run has no delegated child agents.");
          status = children.length + " child agents";
          break;
        }
        case "cancel-child": {
          if (!argument) throw new Error("Usage: /cancel-child <run_id>");
          await api.cancelRun(argument);
          add("system", "Cancellation requested for child run " + argument + ".");
          status = "Child cancellation requested";
          break;
        }
        case "child": {
          if (!argument) throw new Error("Usage: /child <run_id>");
          if (busy || activeRunId) throw new Error("Detach from the current active run before switching to a child session.");
          const child = await api.getRun(argument);
          if (!child.parent_run_id) throw new Error("The requested run is not a delegated child run.");
          if (!child.session_id) throw new Error("The child run did not return a session ID.");
          sessionId = child.session_id;
          lastRunId = child.id;
          await loadSession();
          add("system", "Viewing " + (child.agent_name ?? "child agent") + " session · " + child.id);
          if (!isTerminal(child.state)) {
            activeRunId = child.id;
            activeRunState = child.state ?? "running";
            state.lastRunBySession[stateKey(sessionId)] = child.id;
            await saveState(statePath, state);
            void followExistingRun(child.id);
            status = "Following child agent";
          } else {
            const resultText = child.result?.text;
            if (resultText) add("assistant", resultText);
            status = "Child run · " + (child.state ?? "finished");
          }
          break;
        }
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

function approvalSummary(details: JsonObject): string {
  const action = stringField(details, "action") ?? "Worker action";
  const scope = stringField(details, "scope") ?? "unspecified scope";
  return "Requested · " + action + "\nScope · " + scope +
    "\nWorker API v1 does not expose an approval-response endpoint. No approval was sent.";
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
