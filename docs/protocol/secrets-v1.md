# Secret Service v1

**Status:** Harness 2.0 PR4. The Server stores encrypted values and authorizes Worker-side delivery. Workload-specific Agent/Computer/Assignment grants are represented in the schema; PR5 completes their use in assignment execution.

## Master key and startup behavior

Set `HARNESS_SECRET_MASTER_KEY` in the Server process environment to a base64 encoding of exactly 32 cryptographically random bytes. For example, generate a new key with:

```sh
openssl rand -base64 32
```

Do not put the key in `server.json`, source control, container images, logs, or a Worker config file. The Config struct excludes it from JSON serialization. The Server uses AES-256-GCM with a unique random nonce per secret version and authenticated additional data containing the Secret Reference ID and version.

When the database contains secrets, startup fails if the master key is missing or cannot authenticate the latest stored ciphertext. No plaintext fallback or automatic overwrite is attempted. On a fresh database, the vault endpoints remain unavailable until the key is configured.

Back up the master key separately from the database. Losing it makes stored secret values unrecoverable. The current release does not implement master-key rewrapping/key rotation; rotate individual secret values through the API instead.

## Admin API

All endpoints use the existing authenticated admin middleware.

| Method | Path | Operation |
|---|---|---|
| POST | `/v1/admin/secrets` | Create a Secret Reference and encrypt its first version. |
| GET | `/v1/admin/secrets` | List metadata only; never returns values or ciphertext. |
| PUT | `/v1/admin/secrets/{id}` | Rotate to a new encrypted version. |
| POST | `/v1/admin/secrets/{id}/grants` | Add a scoped eligibility/delivery grant. |
| DELETE | `/v1/admin/secrets/{id}/grants/{grantID}` | Revoke one grant. |
| POST | `/v1/admin/secrets/{id}/revoke` | Revoke the Secret Reference and deny future resolution. |

The create body contains `name`, optional `description`, and `value`. The value is accepted only over the authenticated admin API, encrypted before persistence, and never echoed in responses or audit metadata. Rotation stores a new monotonically numbered version; old versions remain encrypted for audit/recovery history.

Grant scopes are `global`, `worker`, `node`, `group`, `project`, `team`, `agent`, `computer`, and `assignment`. A grant also names a purpose such as `model_provider` or `workload_env`; wildcard purposes are rejected. Expiring grants use RFC3339 timestamps.

A `global` grant is an eligibility rule only. It never authorizes delivery on its own. Current model-provider resolution requires an explicit Worker or Node grant. The more granular project/team/agent/computer/assignment scopes are stored for PR5's assignment/workload authorization path; they are not silently treated as Worker-wide grants.

## Worker resolution protocol

A Worker authenticates with its existing bearer credential and POSTs to `/v1/worker/secrets/resolve`:

```json
{
  "secret_ref_id": "sec_opaque_reference",
  "model_profile_id": "mdl_profile",
  "purpose": "model_provider",
  "validate_only": false
}
```

For model credentials, the Server verifies:
1. The caller is an active Worker.
2. The Worker is currently assigned the specified Model Profile.
3. The profile's Provider Connection points to exactly the requested Secret Reference.
4. An unrevoked, unexpired grant exists for that Worker or its enrolled Node and the exact purpose.
5. The Secret Reference is not revoked and its current encrypted version authenticates.

With `validate_only: true`, the Server checks those conditions and returns only authorization/version metadata. The Worker uses this during desired-state reconciliation and does not acknowledge a model assignment whose grant is absent. The actual value is delivered only when the Worker constructs the provider for a run. Resolution is audited by Worker, Secret Reference, grant, profile, purpose, and version; raw values are never logged.

The Worker resolver rejects remote HTTP Server URLs, authenticates with the Worker bearer token, refuses redirects, checks the exact Worker identity and does not write returned values to configuration, environment files, shell history, agent memory, or event payloads. Model-provider credentials exist in Worker process memory and provider authorization headers only.

## Revocation and rotation semantics

Secret rotation and grant/Secret revocation bump the Server control revision, prompting enrolled Workers to reconcile. Revoking a grant blocks future resolution; revoking a Secret Reference blocks all future resolution. A run that has already started keeps its in-memory provider snapshot and credential until it ends; rotation/revocation does not retroactively terminate an active request. Operators should cancel active runs when immediate cutoff is required.

## Current limitations

- Current delivery enforces Worker/Node grants for model-provider credentials. PR5 must complete resource-scoped grants for project/team/agent/computer/assignment workloads.
- `python-kaggle` advertises `KAGGLE_TOKEN` as a required Secret Reference, but PR4 does not inject it into an interactive Agent shell. That would make it visible to shell commands and is deliberately not implemented. PR5 must route Kaggle access through a narrowly scoped workload operation that cannot expose the value to the agent.
- Master-key rewrapping/key rotation is not yet implemented.
