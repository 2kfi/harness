# Worker agents and subagent orchestration

The Worker owns agent profiles and delegation. The TUI and other Clients remain thin: they submit a root run, follow its durable events, and inspect or cancel child runs through the Worker API.

## Built-in profiles

| Profile | Mode | Capabilities | Can delegate |
|---|---|---|---|
| `build` | Primary | Workspace read/write, configured shell, knowledge and memory operations, MCP | Yes, one level |
| `plan` | Primary | Workspace read, knowledge search and memory recall | Yes, read-only children |
| `explore` | Subagent | Workspace read, knowledge search and memory recall | No |
| `review` | Subagent | Workspace read, knowledge search and memory recall | No |
| `research` | Subagent | Workspace read, knowledge search and memory recall | No |
| `general` | Primary | Same configured toolset as build | Yes, one level |

The Worker advertises these profiles at `GET /v1/agents`. Root run creation accepts an optional `agent` field; only primary profiles may be selected as root agents. The default is `build`.

## Per-agent model selection

The optional `agent.models` configuration maps profile names to model IDs on the Worker's configured OpenAI-compatible endpoint. The API catalogue reports the effective model for each profile, and each child uses its own profile's configured model.

```json
{
  "agent": {
    "models": {
      "build": "qwen-coder",
      "plan": "qwen-reasoner",
      "explore": "qwen-small",
      "review": "qwen-reasoner",
      "research": "qwen-small"
    }
  }
}
```

This changes the model identifier only. The profiles currently share the Worker's configured base URL, credentials, temperature, token ceiling, and provider implementation. Separate endpoints/credentials per agent are not part of this increment. Omitted entries fall back to the Worker's default model; unknown profile keys and invalid model values are ignored when loading configuration.

## Delegation tools

Primary agents receive `delegate_task` when their profile and current depth permit delegation. The tool accepts:

- `agent`: `explore`, `review`, or `research`.
- `task`: a focused task of 1–20,000 characters.
- `wait_for_completion`: defaults to true. Set false to start a background child and continue.

The runtime executes tool calls returned in the same model turn concurrently. This permits a primary agent to delegate multiple independent specialist tasks in parallel, subject to Worker limits.

A delegated child receives its own session and durable run record. Parent and child transcripts are separate. A waiting delegation returns the specialist's result to the parent model. A background delegation returns its run ID; the parent can call `agent_task_status` to retrieve its state and eventual result. The parent also receives durable `agent.started`, `agent.completed`, and `agent.failed` events. Child runs have their own ordinary Worker event stream.

## Permission enforcement

Agent permissions are applied when the runtime constructs its callable tool set and checked again when resolving each tool call. The parent/child grant is the intersection of the parent's effective grants and the specialist profile's grants.

Read-only specialists receive only:
- `workspace_read`
- `knowledge_search`
- `memory_recall`

They do not receive workspace writes, shell access, knowledge proposals, memory writes, or MCP tools. MCP is treated as potentially mutating and is therefore withheld from the built-in read-only profiles. Unknown tool names are classified as MCP tools, not silently granted.

Client instructions cannot widen these grants. Child runs use the same Worker credential owner as their parent, so existing run ownership rules apply to reading and cancellation.

## Limits and cancellation

- At most four direct child runs may be created by one parent run.
- Child creation is subject to the Worker-wide active-run ceiling.
- Child timeout is capped at two minutes and cannot outlive an aborted parent.
- Cancelling an active parent propagates cancellation to its active children.
- Background children may continue after a parent finishes; they can be inspected or cancelled by their run ID.
- Nested subagent delegation is currently disabled by the profile depth rules.

The direct children of a run are available at `GET /v1/runs/{run_id}/children`. A child can be read or cancelled using the normal `GET /v1/runs/{child_id}` and `POST /v1/runs/{child_id}/cancel` endpoints.

## Client commands

- `/agents` lists the Worker profiles.
- `/agent` shows the active selection; `/agent build`, `/agent plan`, or `/agent general` selects the primary profile for future runs.
- `/children [run_id]` lists direct child runs for the latest or specified parent run.
- `/child <run_id>` attaches the transcript view to a child session and follows it if still active.
- `/cancel-child <run_id>` requests cancellation of a delegated child.

The one-shot CLI also accepts `harness run "task" --agent plan`.

## Deliberate limitations

Subagents currently share the Worker workspace, but specialist profiles are read-only. They do not receive isolated Git worktrees or filesystem snapshots. Per-agent model/provider selection, approval-based tool permissions, arbitrary custom agent definitions, and nested delegation are not implemented by this increment. Profile descriptions and permission lists are Worker policy metadata; enforcement is performed by the runtime tool registry and Worker orchestration, not by Client UI behavior.
