# Agent development rules

- Keep the runtime model-agnostic and compatible with OpenAI Chat Completions tool calling.
- Never automatically promote `AI_out` into `wiki`.
- Context budgets must reserve space for tool outputs and final answers.
- Shell execution stays disabled by default.
- External MCP tool names must be namespaced.
- Prefer native Node APIs and few dependencies; avoid mandatory external vector databases.
- Add tests for context budgeting, trust boundaries, path confinement, and MCP wiring when those paths change.
- Do not claim a provider/model supports tool calling without checking its actual response behavior.

- Keep the Worker execution API and Server control-plane API separate. Paperclip and interactive clients connect directly to Workers; the Server must never proxy runs, tools, or run events.
- Keep Server enrollment and synchronization aligned with the Worker-owned `WorkerControlPlaneTransport`, `WorkerIdentity`, `WorkerActualState`, and `WorkerDesiredState` contracts.
- Treat Worker credentials, control-plane identity files, MCP secrets, and user sessions as secrets; never place plaintext secret values in shared resource definitions, prompts, workspace-readable files, or logs.
- Keep the Server optional: disconnected Workers must retain their last valid local execution state and cached resources.
- Run `go test ./...` and `go vet ./...` from `server/` when changing the Go control plane.
