# Agent development rules

- Keep the runtime model-agnostic and compatible with OpenAI Chat Completions tool calling.
- Never automatically promote `AI_out` into `wiki`.
- Context budgets must reserve space for tool outputs and final answers.
- Shell execution stays disabled by default.
- External MCP tool names must be namespaced.
- Prefer native Node APIs and few dependencies; avoid mandatory external vector databases.
- Add tests for context budgeting, trust boundaries, path confinement, and MCP wiring when those paths change.
- Do not claim a provider/model supports tool calling without checking its actual response behavior.
