# Harness Client architecture

The Client is an interactive API consumer. The Worker remains the only agent runtime and the authority for sessions, prompt composition, context, model execution, tools, MCP, permissions, and run lifecycle.

## Process boundary

    Terminal
      |
      v
    Harness Client / TUI
      |
      | Worker API v1 (JSON + SSE)
      |   local: Unix socket
      |   remote: HTTPS + scoped bearer token
      v
    Harness Worker
      |
      +-- Agent runtime
      +-- model/provider
      +-- context and transcript storage
      +-- tools and MCP
      +-- Worker policy

The TUI does not import Worker runtime classes, open the Worker database, assemble prompts, call models, execute tools, or connect to MCP. It calls the same versioned API available to other clients. The Server is not in this request path.

## Module boundaries

- \`src/client/transport.ts\`: HTTP and Unix-domain socket transport, response limits, error normalization, bearer redaction, and SSE framing.
- \`src/client/api.ts\`: typed v1 endpoint wrapper. This is the only layer aware of endpoint paths and response envelopes.
- \`src/client/config.ts\`: local/remote connection discovery and environment-only bearer token resolution.
- \`src/client/events.ts\`: durable SSE cursor tracking, run inspection after disconnect, and exponential reconnect.
- \`src/client/runner.ts\`: create a Worker run and translate public events into UI callbacks. It contains no execution engine.
- \`src/client/tui.ts\`: terminal rendering, conversation presentation, session navigation, keyboard input, and client-side state.
- \`src/client/keyboard.ts\`: pure input editing helpers.

The API wrapper is isolated so a future protocol revision changes one module rather than the renderer.

## Connection configuration

Local default:

- Socket: \`~/.harness/state/worker.sock\`
- Socket mode: \`0600\`, enforced by Worker.
- Authentication: operating-system socket access. The Worker grants its local transport profile.

Remote:

- Use HTTPS and a scoped \`tui\` bearer token.
- The token is read from an environment variable and is never written to \`client.json\`, client state, terminal output, or logs.
- Plain HTTP is allowed only for loopback development.

Optional \`~/.harness/client.json\`:

\`\`\`json
{
  "worker": {
    "url": "https://worker.example:4070",
    "tokenEnv": "HARNESS_WORKER_TOKEN"
  }
}
\`\`\`

A local custom socket can be configured as \`worker.socketPath\`. CLI overrides are \`--url URL\` or \`--socket PATH\`; use \`--token-env NAME\` to select another environment variable. Environment overrides are \`HARNESS_WORKER_URL\`, \`HARNESS_WORKER_SOCKET\`, and \`HARNESS_WORKER_TOKEN\`.

## Keyboard model

- Enter submits a task; while a run is active, Enter queues the typed message locally.
- Ctrl+J inserts a newline.
- Up/Down recalls one-line prompt history.
- Page Up/Down scrolls the transcript.
- Slash commands provide session selection, status/context inspection, client instructions, cancellation, reconnection, help, and detach.
- Ctrl+C and \`/quit\` detach the terminal. They abort the Client's event-stream request only; they do not send Worker cancellation.

## Resilience and local state

The Worker owns the authoritative transcript and event history. The client follows a run by ID, remembers the latest SSE event ID, and resumes with \`Last-Event-ID\`. After a stream break it inspects the run resource before reconnecting. It never repeats a run POST merely because the stream disconnected.

The client stores only the last run ID per Worker/session in \`state/client-state.json\` (mode \`0600\`) so it can reattach to its own active run after the terminal closes. It does not store prompts or bearer tokens. The Worker API v1 has no list-runs endpoint, so the TUI cannot discover runs launched by unrelated clients unless their run IDs are supplied separately.

An ambiguous network failure during the initial POST is shown as an unknown submission outcome. The client does not blindly resubmit it. The Worker supports idempotency keys, so future retry UI can safely reuse a saved request key if the user explicitly elects to retry.

## Worker API v1 limitations

- The current provider is non-streaming. The Worker emits the complete assistant response as one \`message.delta\` event; the client is ready to render incremental deltas when available.
- Tool events expose names, success, and duration, not arguments or raw tool output. The client does not invent hidden details.
- v1 has no approval-response endpoint. If a future Worker event asks for approval, the TUI displays the action/scope available in the event and clearly states that it cannot submit a decision yet.
- v1 does not expose context-token usage or a model identifier. The context panel reports that these metrics are unavailable instead of reading Worker internals.
- The API has restricted scopes for TCP clients. The TUI surfaces capability and permission failures rather than assuming administration rights.

## Paperclip boundary

Paperclip is a separate API client with its own Worker credential. There is no Paperclip code or dependency in the TUI. Both connect directly to the Worker; neither goes through the Server or the other client process.
