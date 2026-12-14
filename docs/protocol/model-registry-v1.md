# Central model registry and Worker assignment protocol

**Status:** Harness 2.0 PR3 contract. Provider adapters and profile assignment ship here; protected Secret Service delivery is owned by PR4.

## Admin API

Every path below is authenticated with the Server's existing admin route middleware and follows its existing `/v1/admin` error envelope.

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/admin/provider-connections` | Create a named provider endpoint and optional Secret Reference. |
| GET | `/v1/admin/provider-connections` | List connections with redacted credential state. |
| POST | `/v1/admin/model-profiles` | Create a versioned model profile. |
| GET | `/v1/admin/model-profiles` | List registered profiles and declared capabilities. |
| PUT | `/v1/admin/model-profiles/{id}` | Update a profile and increment its revision. |
| PUT | `/v1/admin/workers/{id}/model-assignment` | Assign one profile to one active Worker. |
| GET | `/v1/admin/workers/{id}/model-assignment` | Compare desired and applied profile metadata. |
| DELETE | `/v1/admin/workers/{id}/model-assignment` | Remove the Worker profile assignment. |

### Provider connection

The create request accepts `name`, `provider_family`, `dialect`, `base_url`, optional `api_version`, and optional opaque `secret_ref_id`. Accepted dialects are:
- `openai_chat_completions`
- `openai_responses`
- `anthropic_messages`
- `openai_compatible`

Provider family and dialect must be compatible. Endpoints must be absolute HTTP(S) URLs without embedded credentials, query strings, or fragments. Non-loopback endpoints require HTTPS and a Secret Reference with the `sec_` opaque-ID prefix. Plain HTTP is permitted only for loopback endpoints intended for local inference services. Raw API keys and credential fields are not accepted by this API.

Administrative create/list responses expose only `credential_configured`; they never return Secret Reference identifiers or values. The Secret Reference prefix is a cross-workstream identifier convention for PR4's Secret Service. It is a reference, not a credential.

### Model profile

Profiles are distinct from provider connections and contain:
- Provider connection ID, provider-native model ID, and explicit dialect.
- Context/output token limits.
- Native tool-call capability, structured-output capability, and streaming capability.
- Request timeout, bounded retry count, and generation defaults.
- A monotonically increasing profile revision, serialized as a decimal string. The initial provider-neutral runtime accepts the `temperature` default (0–2); unsupported provider-specific generation keys are rejected instead of being stored but ignored.

The Server validates token bounds, enum values, generation defaults, endpoint/dialect compatibility, and retry/timeout ranges. Updating an existing profile increments its revision. A model change increments the Server control revision in the same database transaction, so Workers polling with the old revision receive the new desired assignment.

## Worker desired-state contract

An assigned Worker receives an additive `model_assignment` field in the existing desired-state response:

```json
{
  "worker_id": "wrk_...",
  "profile_id": "mdl_...",
  "profile_revision": "2",
  "profile_name": "Research Model",
  "provider_connection_id": "prv_...",
  "provider_family": "openai",
  "provider_dialect": "openai_responses",
  "provider_model_id": "provider-native-model-name",
  "base_url": "https://provider.example/v1",
  "api_version": "",
  "secret_ref_id": "sec_...",
  "context_window_tokens": 65536,
  "output_limit_tokens": 4096,
  "capabilities": {
    "streaming": true,
    "tool_calling": "native",
    "structured_output": true,
    "max_context_tokens": 65536,
    "max_output_tokens": 4096
  },
  "timeout_seconds": 180,
  "retry_limit": 2,
  "generation_defaults": {"temperature": 0.2}
}
```

The desired-state payload contains only the opaque Secret Reference—not the credential value. The Worker validates that the assignment targets itself, the dialect and limits are supported, the endpoint uses HTTPS unless loopback, and all required metadata is present. It reports a stable redacted error and does not advance the applied revision when it cannot apply the request.

The initial PR3 Worker intentionally rejects any assignment with a Secret Reference as `SECRET_RESOLVER_UNAVAILABLE`. PR4 must supply the protected resolver and scoped delivery implementation before remote secret-backed profiles can become active. There is no plaintext key, environment-variable, ordinary-config, or prompt fallback.

Successful assignments are atomically written to a private configuration file outside the agent workspace. The Worker sends `model_assignment_applied` with profile ID, exact profile revision, dialect, and native model ID. The Server accepts that report only when it matches its current desired assignment, then stores the applied provenance on the Worker record. Clearing an assignment removes the local file and reports `cleared: true`.

The Worker stores the last applied revision and local profile identity. If the private assignment file disappears or does not match the recorded identity, the next poll requests the full desired state rather than accepting an `unchanged` response. A malformed/unreadable assignment file fails closed.

## Provider runtime and run pinning

The TypeScript agent loop remains in place and consumes the provider-neutral `ModelProvider` interface. Adapters are implemented for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and generic OpenAI-compatible Chat Completions. Each adapter normalizes text, tool calls/results, usage, cancellation, errors, and SSE streaming where the profile declares streaming support. Unsupported native tool calling is rejected; the existing auto tool-mode may fall back to its own JSON action protocol.

Timeout and retry limits from the profile are enforced at the provider HTTP boundary. Only transient network errors, HTTP 429, and HTTP 5xx responses are retried, up to the profile limit. The provider error shown to the runtime contains the HTTP status or sanitized network failure, not a raw provider response body.

A new provider snapshot is constructed for each run. The run keeps that immutable provider/profile revision until completion; a concurrent profile update affects the next run, not the active one. Run start/completion events and the persisted Worker run result include:
- model profile ID and exact revision
- provider connection ID
- provider dialect
- provider-native model ID

No inference proxy is introduced. Centrally managed Workers call the assigned provider directly. Standalone Workers with no central assignment continue to use the existing local `HARNESS_BASE_URL`, `HARNESS_MODEL`, and key configuration through the legacy local provider.

## Migration

SQLite migration 3 adds provider connection, model profile, Worker model assignment tables and applied-profile provenance columns. It is append-only and follows PR2's ordered transactional migration runner. No existing applied schema migration is rewritten.

## Deferred to PR4

- Encrypted-at-rest Secret Service with explicit master-key policy.
- Scoped grants, authorization checks, rotation, revocation, delivery audit, and workload-only secret resolution.
- Passing a concrete Secret Service resolver into `WorkerServiceOptions.secretResolver`.
- Once PR4 is integrated, validate that only the selected Worker/computer/run can resolve the credential and that it never enters agent-visible context, logs, event payloads, artifacts, or shell history.
