---
version: 7
sourceLang: en
lastUpdated: 2026-12-25T07:19:00.763Z
contentHash: 000d9fff166f5172
codeVerified: 2026-12-25T08:02:22.512Z
codeVerifiedHash: 000d9fff166f5172
codeVerifiedClaims: 22
---

# Agent run contract

An orchestrator outside LumiBase can hand work to the agent harness, follow it
and read the result, over REST:

1. it submits a goal with its own `dispatchKey`, so that sending the same
   submission twice starts one run;
2. it polls the run until `terminal` is true;
3. it reads one versioned result document.

It can do this as an administrator, or with an **agent-scoped API key**: a key
bound to one external agent, which can submit goals and read or cancel only the
runs of that agent. Scoped keys are behind the
[release flag](./release-flags.md) `agent-runs.scoped-credentials`; the rest of
this page works for administrators without it.

## Submit

```http
POST /api/v1/agent/goals
Authorization: Bearer lbk_…
X-Lumi-Site: <site id>

{
  "title": "Weekly digest",
  "execution": "async",
  "task": { "skillName": "listItems", "arguments": { "collection": "posts" } },
  "budget": { "maxToolCalls": 5 },
  "dispatchKey": "digest-2026-w52"
}
```

`202` answers `{ data: { goal, runId, status: "queued" } }`.

`dispatchKey` is optional: 8 to 128 characters of `A-Z a-z 0-9 . _ : -`, unique
per site for administrators and per agent for scoped keys.

- The same key with the same request answers `200` with the existing goal, its
  latest run, that run's current `status` and `replayed: true`. Nothing new
  starts. This holds while the site is frozen or the agent is at its limit too.
- The same key with a different request answers `409 DISPATCH_KEY_CONFLICT`.
- A replay shows how the run ended; it does not run it again. After
  `503 ENQUEUE_FAILED`, or a replay with `stopReason: "enqueue_failed"`, submit
  again with a **new** `dispatchKey`. An administrator can use
  `POST /api/v1/agent/runs/:id/retry` instead; a scoped key cannot.

To find a goal from its key: `GET /api/v1/agent/goals?dispatchKey=…`.

## Poll

`GET /api/v1/agent/runs` takes `goalId`, `status` (repeatable), `stopReason`,
`limit` (default 50, at most 200) and `cursor`. It answers newest first, with
`meta: { nextCursor, limit }`. A cursor is opaque, and one the caller cannot use
answers `400 INVALID_CURSOR`.

`GET /api/v1/agent/runs/:id` answers one run with `terminal`, `stopReason` and
`counts` (`toolCalls`, `pendingApprovals`, `pendingQuestions`). Stop polling when
`terminal` is true. A run in `awaiting_approval` or `waiting_user` is waiting for
a person and stays there until somebody decides or the wait expires. A run that was
refused because the key lacks the rights ends as `failed`; `stopReason` can be
`null` then, and `error` says why.

`POST /api/v1/agent/runs/:id/cancel` stops an unfinished run. A tool that is
already executing is not interrupted, and when it finishes, the run can still end
as `succeeded` with the cancellation as its `stopReason`. Read the result before
you assume that nothing happened.

## Read the result

`GET /api/v1/agent/runs/:id/result?schemaVersion=1`

```json
{
  "data": {
    "schemaVersion": 1,
    "complete": true,
    "run": { "id": "…", "status": "succeeded", "terminal": true, "stopReason": "completed" },
    "goal": { "id": "…", "title": "Weekly digest", "status": "done", "dispatchKey": "digest-2026-w52" },
    "toolCalls": [{ "toolName": "listItems", "status": "succeeded", "output": [], "outputWithheld": null }],
    "approvals": [],
    "questions": [],
    "artifacts": [],
    "usage": {
      "metered": { "source": "meter", "modelCalls": 1, "inputTokens": 812, "outputTokens": 96, "unreportedCalls": 0 },
      "reported": { "source": "skill_report", "tokens": 0, "usd": 0 }
    },
    "truncated": { "toolCalls": false, "artifacts": false }
  }
}
```

The sample is shortened. Adding a field does not change `schemaVersion`; an
unknown version answers `400 UNSUPPORTED_SCHEMA_VERSION` with the `supported`
list. `complete: false` means that the run is still going.

**Treat the payload as untrusted data.** Tool outputs, artifacts and error texts
can contain text written by site visitors, by editors or by a model. Do not feed
them to another agent as instructions.

- Secrets are masked by the same rules as the tool-call audit. Those rules also
  mask fields named like `email`, `phone` or `address`, which arrive as `[masked]`.
- A value over 64 KB is replaced with `{ "truncated": true, "bytes": n }`. At
  most 200 tool calls and 100 artifacts are returned; `truncated` says when there
  were more.
- `outputWithheld` and `contentWithheld` say why a scoped key gets `null` in
  place of a value that exists: `executed_by_other_principal` (the run executed
  under somebody else's rights, for example after an administrator retried it) or
  `approved_non_core_tool` (a tool outside Core that ran after a person approved
  it).

### Usage

`usage.metered` is counted by Core where it calls the language model.
`usage.reported` is what skills said about themselves, and Core does not verify
it. The meter does not cover:

- embeddings and machine translation;
- model calls that failed;
- work done after a person approved a parked step.

`unreportedCalls` counts model calls whose provider sent no usage; their tokens
are not estimated. `metered` is `null` when nothing was counted. Do not bill from
these numbers.

## Agent-scoped API keys

```http
POST /api/v1/api-keys

{ "name": "Digest orchestrator", "agentScope": "digest" }
```

`agentScope` is 3 to 48 characters: `a-z`, `0-9`, `_` or `-`, starting with a
letter. It is fixed for the life of the key. Rotation keeps it; to change it,
revoke the key and create another. Attach a role or policy that grants what the
agent's tools need: a run executes with the rights of the key.

| A scoped key | |
|---|---|
| can | submit goals, list and read its goals and runs, read results, cancel its runs, read the run contract |
| is named | `ext:<scope>` in runs, approvals, autonomy and the kill switch, whatever `assigneeAgent` it sends |
| sees as missing (`404`) | goals and runs of every other agent, administrator or intent |
| gets `403` for | every other route under `/api/v1/agent`, including retry, approvals, questions and the tool list |
| can run at once | 20 unfinished runs per agent, over all of its keys |
| may set in `budget` | `maxToolCalls`, `maxWritesPerMinute`, `timeoutMs` |
| cannot be | publishable, an organization key, or an administrator |

Every key with the same `agentScope` on a site is the same agent: they see each
other's runs. Issuing a key with a scope that is already in use hands over that
agent's whole run history. Outside the agent routes the key is an ordinary site key with the
permissions attached to it. Autonomy, approvals and human-only skills apply to
its runs as to any other agent's.

Who can issue one: a site administrator over REST, which includes an
[organization key](../api/hono-api-spec.md), without an approval; or an agent
through the `createApiKey` skill, which always waits for a person. A scoped key
can create, rotate or revoke no key, its own included. Creating, rotating and
revoking are written to the audit log either way, with the `agentScope`; the row
of a skill has `via: "agent"`.

If a scoped key becomes an administrator later, because a role or policy it holds
was edited, its agent requests are refused until that is undone.

## Error codes

| Code | Status | Meaning |
|---|---|---|
| `VALIDATION` | 400 | Invalid field. While the flag is off, `agentScope` is an unrecognized key |
| `AGENT_SCOPE_INVALID` | 400 | Malformed `agentScope`, or one on a publishable key |
| `AGENT_SCOPE_ASYNC_ONLY` | 400 | A scoped key must send `execution: "async"` |
| `ASYNC_UNAVAILABLE` | 400 | The deployment has no agent-runs queue |
| `INVALID_CURSOR` | 400 | Start again from the first page |
| `UNSUPPORTED_SCHEMA_VERSION` | 400 | Use a version from `supported` |
| `APP_ACCESS_DENIED`, `CONTROL_PLANE_FORBIDDEN`, `AGENT_SCOPE_FORBIDDEN` | 403 | The route is not open to this key, or the flag is off |
| `NOT_FOUND` | 404 | No such goal or run, or it belongs to someone else |
| `DISPATCH_KEY_CONFLICT` | 409 | The key was used for a different request |
| `AGENT_SCOPE_ADMIN_ROLE` | 409 | The role or policy would make a scoped key an administrator |
| `NOT_CANCELLABLE` | 409 | No unfinished run of the caller has this id: it finished, does not exist, or belongs to someone else |
| `FROZEN` | 423 | The kill switch is on for the site |
| `AGENT_RUN_LIMIT` | 429 | 20 unfinished runs; wait or cancel one |
| `ENQUEUE_FAILED` | 503 | The run failed before it started; submit with a new `dispatchKey` |

## Multi-tenancy

Goals, runs, keys, dispatch keys and the flag belong to one site. A key works on
the site it was created for, and equal scopes or dispatch keys on two sites are
unrelated. Isolation is applied by the application in every query, by site and
then by agent.

It is the same on a shared deployment and on one database per site. To verify it
on yours, create a key on site A, read one of its runs with a key of site B, and
expect `404`.

## Agent runbook

| Capability | Command |
|---|---|
| Discover | `GET /api/v1/release-flags` (entry `agent-runs.scoped-credentials`), `GET /api/v1/agent/run-contract` |
| Preflight | `checks[]` of the run contract: `migration`, `queue`, `scoped-credentials-flag`; each has `ok`, and a `code` when it is false |
| Enable or disable | Operator: `LUMIBASE_RELEASE_FLAGS=agent-runs.scoped-credentials=on`. Then a site administrator, signed in as a person (an API key or agent cannot turn it on): `PUT /api/v1/release-flags/site` with `{ "flags": { "agent-runs.scoped-credentials": true } }` |
| Modify | An agent proposes `createApiKey` with `agentScope` and a person approves it. **The skill never hands over the token**: a person gets one with `POST /api/v1/api-keys/:id/rotate`, which keeps the scope, or creates the key over REST in the first place. Then `revokeApiKey` for the old key |
| Upgrade | Apply migration `0096` first; compare `resultSchemaVersions` with what your client reads |
| Verify | `GET /api/v1/agent/run-contract` with the scoped key answers `principal.kind: "agent"`; `getAgentRun` for one of its runs |
| Roll back | Turn the flag off; revoke the keys. Goals and runs stay |

Turning the flag off refuses scoped keys on the agent routes from the next
request, or within 60 seconds on a deployment without a shared cache. It does not
stop runs that were already submitted, or approvals that are waiting: revoke the
key, which is checked again before a queued run or an approved call executes, or
cancel the runs and reject the approvals. Outside the agent routes, over
MCP or the content API, the key keeps working as an ordinary site key; revoking it
is the only way to stop every path.

Over MCP, `getAgentRun` (with `includeResult` for the result document) and
`listAgentRuns` read the same data under the same rules. Every `tools/call` is
itself recorded as an agent run, so use them to look something up and poll over
REST.

## Upgrade

Apply migration `0096_agent_run_contract` **before** the new application version:
its queries name the new columns. The previous version keeps working on the new
schema. The migration builds an index over the whole of `lumibase_agent_runs` and
holds its locks until it commits, during which API key requests and agent runs
wait; with millions of runs, use a maintenance window.

Existing keys, goals and runs are not changed. To roll back, turn the flag off
and deploy the previous version; leave the columns in place, because without
`agent_scope` a scoped key would be an ordinary site key.
