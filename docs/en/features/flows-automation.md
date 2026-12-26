---
version: 16
lastUpdated: 2026-12-26T17:24:57.189Z
sourceLang: vi
translatedFrom: vi
sourceHash: 86f60e04e29f413b
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-26T17:24:57.189Z
codeVerifiedHash: 86f60e04e29f413b
codeVerifiedClaims: 28
contentHash: a3fe5733ba13b42f
---

# Flows / Operations Engine

LumiBase Flows enables multi-step workflow automation — similar to Directus Flows. A flow is a **graph of operations** that runs on a trigger (webhook, event, schedule, or manual).

## Tables

| Table | Purpose |
|-------|----------|
| `flows` | Definition: name, status, trigger type/options, graph, nextRunAt |
| `flow_runs` | Execution history: status, input, steps (per-node output), output, error |
| `flow_revisions` | State of the flow before each edit (without the webhook token) |
| `flow_mail_sends` | One row per `mail` node and run: status and recipient count, no addresses |
| `operations` | Declares the nodes in the graph: key, type, options, position |

Flow status: `active` / `inactive` / `draft`. Run status: `pending` / `running` / `success` / `error` / `cancelled`.

## Trigger types

| Type | When it triggers |
|------|-----------------|
| `webhook` | HTTP POST to the flow's public URL |
| `event` | Item lifecycle: `item.create` / `item.update` / `item.delete` (collection configured in `triggerOptions`) |
| `event` (auth) | Auth events: `user.created`, `user.verified`, `user.login`, `user.login_failed`, `session.revoked`, `session.refresh_grace`, `mfa.enrolled`. Set `authEvent` in `triggerOptions`; the flow then never runs on item changes. The run sees `event.type` and `event.userId` |
| `event` (form) | Submission of a [form](./forms.md) that is not spam. Set `formSubmission` in `triggerOptions` to a form key, several keys, or `*`; the flow then never runs on item changes. The run sees `event.form.key`, `event.submissionId` and `event.data`, with personal data as `[masked]` |
| `schedule` | Cron expression — `nextRunAt` is precomputed |
| `manual` | Admin clicks "Run" in Studio or calls `POST /api/v1/flows/:id/run` |

## Operation types

Declared in the `operations.type` column:

- **`condition`** — compare a path with a value; the output `{ pass, branch: 'true' | 'false' }` drives `branches` (when the node has them) or `next`.
- **`transform`** — transform the payload with JSONata.
- **`http`** — call an external API (axios/fetch).
- **`mail`** — send an operational email when the `flows.mail` flag is on; sends nothing while it is off (see [Send Mail](#send-mail)).
- **`log`** — append to the activity log.
- **`sleep`** — pause for N seconds.
- **`run-extension`** — call a mounted extension.
- **`item.create`** / **`item.update`** / **`item.delete`** — CRUD against CMS data.
- **`notify`** — push a notification to a user/team.
- **`translate`** — translates the `translatable` fields of one item into other languages of the site and returns `translations` per language as the step's output; it never writes the item. Options: `collection`, `itemId`, `from`, `to`, `fields`, `provider`. See [Translations & i18n](./translations-i18n.md).
- **`ai:decision`** — a governed decision about one item that picks the `true`/`false`/`unknown`/`error` branch (see below).
- **`ai:apply-tags`** / **`editorial:route`** — read an upstream `ai:decision` and propose a tag or a review queue for the item; shadow by default (recorded only), and a live proposal becomes an approval (see [Jev automation](./jev-automation.md)).
- **`drift-scan`** — one Content OS reconciliation cycle for an intent (`options.intentId`): scans for drift per the `content_intents` rules (respecting pinned fields, time-boxed via `options.timeBudgetMs`, with cursor resume), then generates reconciler goals within the `maxGoalsPerCycle` budget. Schedule one `schedule`-triggered flow per intent following the intent's cron.

## Graph format

The `flows.graph` column stores the graph as:

```json
{
  "entry": "node-1",
  "nodes": [
    {
      "id": "node-1",
      "key": "fetch-user",
      "options": { "url": "https://api.example.com/users/{{input.id}}" },
      "next": "node-2",
      "onError": "node-error"
    },
    { "id": "node-2", "key": "log-result", "options": {}, "next": null }
  ]
}
```

`key` references `operations.key` (unique per flow). The `next` edge is for the success path, `onError` for the failure path. `position` keeps the node's place on the canvas.

## Explicit branches and `ai:decision` (#517)

A node may declare `branches`: a map from the branch key its operation returns to the next node. `null` ends the run on that branch.

```json
{
  "id": "decide",
  "key": "ai:decision",
  "options": { "profileKey": "moderation", "profileVersion": 3, "collection": "posts", "questionKey": "spam", "noulThreshold": 0.8 },
  "branches": { "true": "hold", "false": "publish", "unknown": "queue-review", "error": "notify-admin" }
}
```

Runner rules:

- A node with `branches` follows the `branch` its operation returned and never falls through to `next`. A returned branch missing from `branches` is a run error (`Unmapped branch "<key>" at node <id>`). An operation that returns no `branch` is also an error.
- Legacy `next`-only graphs run as before. `condition` additionally returns `branch: 'true' | 'false'` (and keeps `pass`).
- A cancelled or timed-out run starts no further node.
- `validateGraph` checks branch targets, branch keys and cycles through branches. An `active` flow with an `ai:decision` node that has no `branches` is refused (`GRAPH_BRANCHES_REQUIRED`).

The `ai:decision` operation makes one governed decision about one saved item:

| Option | Meaning |
|--------|---------|
| `profileKey`, `profileVersion` | Review profile and pinned version (required; the active version is never used implicitly) |
| `collection`, `itemId` | The item to decide on; without `itemId` it uses `input.itemId` |
| `questionKey` | The profile question that decides the branch |
| `noulThreshold` | `noul` questions: `true` when ≥ t, `false` when ≤ 1 − t, otherwise `unknown`. With t = 0.5 an answer of exactly 0.5 meets both and is `unknown` (`between_thresholds`) |
| `minConfidence` | `choice` questions: below it, or when the model abstains (`other`/`unknown`), the branch is `unknown` |

The output stored in the node's step: `{ branch, runId, replayed, decision, errorCode? }`. `runId` is the review run (provenance). `score` questions cannot drive a branch.

Governance, checked when the node executes, not when the run was queued:

- **Switches.** Needs the `aiDecisions` setting to have both `enabled: true` and `flows: true`. `flows` is off by default (Phase C). The site kill switch (`enabled: false`) stops flows too. A site admin switches `flows` in Studio under **Settings → AI decisions** (**Allow decisions in Flows**), or through the settings API.
- **Principal.** Only manual runs (`POST /api/v1/flows/:id/run`) carry a principal: a reference to the caller, with no capability snapshot. The worker re-resolves that principal, checks `ai:decide` on the live grant, and reads content with that person's own row and field permissions. Event, schedule and webhook runs have no one to decide for, so they are refused (`FORBIDDEN`) rather than run with system rights.
- **A failure is never `true`.** Forbidden, disabled, quota, timeout, cancel, provider errors and a missing profile or item take the `error` branch when it is mapped; otherwise the node fails and the runner follows `onError`.
- **Idempotency.** The review run key is `flow:<flowRunId>:<nodeId>`, per principal. Running the node again within the same flow run replays the stored decision with no second provider call. If the content changed since then, the replay returns `unknown` (`stale`). A review run that ended in `error` is retried.
- **Downstream nodes.** The runner does not resume step by step: an interrupted run is not retried by itself, and a new run starts from the beginning. Nodes with outside effects (http, deploy…) should be idempotent so that running again by hand is safe.
- **Runtime.** Docker/Node and Cloudflare Workers run the same processing code. On Docker/Node, `serve.ts` registers the `flow-runs` and `flow-events` consumers; on Workers, the queue handler `processCloudflareQueue` calls the same `registerFlowRunsWorker` / `registerFlowEventWorker` (`apps/cms/src/cloudflare-flow-queue.ts`) with the same cache, key provider and provider env. Until backlog B118 was fixed, Workers had no `flow-runs` consumer, so parity for asynchronous runs on Workers was not claimed. It is now verified by unit tests against the Workers handler and a local `wrangler dev` run, not on a deployed Worker. The idempotency notes above apply the same way on both runtimes. See [Cloudflare Workers: Flows queues](#cloudflare-workers-flows-queues).

Studio: the palette has an **AI Decision** block with four branch handles (true/false/unknown/error, plus the option keys listed in `choices`). Run history shows each decision: the branch taken, the value, the threshold, the model, the review run, and an explicit `unknown` or error state.

## Condition: the YES and NO branches

In Studio a Condition has three handles: **YES** (`branches.true`), **NO** (`branches.false`) and **ERROR** (`onError`). A branch that is not connected ends the run there. `onError` runs only when the step **fails** (for example on an invalid path), never because the condition is false.

```json
{
  "id": "check",
  "key": "condition",
  "options": { "path": "input.event.action", "operator": "==", "value": "create" },
  "branches": { "true": "notify", "false": null },
  "onError": "log-failure"
}
```

Before this version the NO handle was stored as an `onError` edge, so a false condition continued on `next`, just like a true one. Conditions stored that way **still run exactly as before**; LumiBase does not guess what the author meant. They are reported in three places: a warning on the node in Studio, `meta.warnings` when you save, and `GET /api/v1/flows/doctor`. For each old Condition, choose one:

| Choice | Result |
|---|---|
| `no-branch` | False goes to the step the red edge points to |
| `error-edge` | Keeps today's behaviour, written out as branches |
| `end-on-false` | False ends the run |

Choose in the node's settings column, or call `POST /api/v1/flows/:id/upgrade`. If the Condition's path is invalid, only `error-edge` is offered: fix the path first.

## Send Mail

The `mail` node sends real email once the `flows.mail` flag is released for the deployment and a site admin turns it on for the site (see [Release flags](./release-flags.md)). It is **off** by default. While it is off the node sends nothing, says so in its output, and the run goes on.

Use this node only for **operational notices** to people on your team. The message has no unsubscribe link; do not use it for marketing.

```json
{
  "id": "notify",
  "key": "mail",
  "options": {
    "to": ["ops@example.com", "{{input.event.payload.ownerEmail}}"],
    "templateKey": "item-published",
    "variables": { "title": { "path": "input.event.payload.title" }, "team": "Editorial" }
  },
  "next": null
}
```

| Option | Meaning |
|---|---|
| `to` | One address or a list. Each entry is a fixed address, or **as a whole** a reference such as `{{input.event.payload.ownerEmail}}` or `{{steps.lookup.email}}`. An address cannot be assembled from parts |
| `templateKey` | Key of a template in **Settings → Email**. Use this, or `subject` with `text`/`html`, not both |
| `subject`, `text`, `html` | Content written in the node. With only `text`, the HTML part is made from it |
| `variables` | Variable name → value, or `{ "path": "input.…" }` to read run data. Run data is always escaped: using it inside `{{{ }}}` makes the node refuse to send. A value holds at most 10,000 characters; the subject, bodies and layout together use at most 1,000 placeholders; the finished mail (subject, HTML and text) is at most 512 KiB |

`cc`, `bcc` and `from` are not accepted.

**Recipients.** By default mail can go only to active users of the site. To add other addresses, set the `flowsMail` setting:

```json
{
  "key": "flowsMail",
  "value": {
    "allowedRecipients": ["ops@example.com", "@example.org"],
    "maxRecipientsPerSend": 10,
    "recipientsPerDay": 500,
    "perFlowRecipientsPerHour": 60
  }
}
```

An entry is a full address or `@domain`. One recipient that is not allowed refuses the whole send. Addresses on the suppression list are skipped.

**Budget.** Counted per recipient: `perFlowRecipientsPerHour` and `recipientsPerDay` (UTC days). The deployment ceilings are `FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR` and `FLOW_MAIL_SITE_RECIPIENTS_PER_DAY`; a site can only go lower. A failed send is not refunded.

**A node sends at most once per run**, even when the job is redelivered. If the process stops while sending, the message is not sent again; the doctor reports it under `mail.unfinished`.

The output stored in the step contains no address or subject:

```json
{ "sent": true, "queued": true, "recipients": 2, "suppressed": 0 }
```

Not sent, and the run continues on `next` (`skipped: true`):

| Code | Reason |
|---|---|
| `FLOW_MAIL_DISABLED` | `flows.mail` is off |
| `FLOW_MAIL_ENVIRONMENT` | This Content Environment may not send notifications to the outside |
| `FLOW_MAIL_ALL_SUPPRESSED` | Every recipient is on the suppression list |

Not sent, the node fails and the run follows `onError`:

| Code | What to do |
|---|---|
| `FLOW_MAIL_BODY_REQUIRED` | Choose a template, or write `text`/`html` |
| `FLOW_MAIL_OPTIONS_INVALID` | Fix the option the message names |
| `FLOW_MAIL_NOT_CONFIGURED` | Configure email for the deployment. |
| `FLOW_MAIL_RECIPIENT_INVALID`, `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` | Fix the address, or add it to `allowedRecipients` |
| `FLOW_MAIL_TOO_MANY_RECIPIENTS` | Use fewer recipients, or raise `maxRecipientsPerSend` |
| `FLOW_MAIL_TEMPLATE_NOT_FOUND`, `FLOW_MAIL_TEMPLATE_DISABLED` | Choose another template, or enable it again |
| `FLOW_MAIL_RAW_VARIABLE_REFUSED` | Change `{{{ }}}` to `{{ }}` for a variable that reads run data |
| `FLOW_MAIL_VARIABLE_TOO_LONG` | Shorten the value in an earlier step; a variable holds at most 10,000 characters |
| `FLOW_MAIL_TOO_MANY_PLACEHOLDERS`, `FLOW_MAIL_TOO_LARGE` | Use the variables less often, or shorten the template or its layout |
| `FLOW_MAIL_BUDGET_EXCEEDED`, `FLOW_MAIL_QUOTA_UNAVAILABLE` | Wait for the next hour or day; check the deployment's cache |
| `FLOW_MAIL_DELIVERY_FAILED`, `FLOW_MAIL_UNAVAILABLE` | The email provider or the database returned an error; see the server log |

Every send, refusal and failure is audited (`flow_mail_sent`, `flow_mail_refused`, `flow_mail_failed`) with counts only, never addresses.

## Earlier versions and going back

Each time a flow is edited, LumiBase keeps the state **before** that edit (the latest 50 per flow). In Studio, open the **History** tab and press **Go back to this**. Going back is stored as well, so you can undo it. The webhook token is not stored there: going back keeps the current token.

Send `baseUpdatedAt` (the `updatedAt` you read) when you edit. If the flow has changed since, the server answers `409 FLOW_VERSION_CONFLICT` and writes nothing. The field is required for upgrade, revert and the skills; it is optional on `PATCH`.

## A run executes at most once

A redelivered job does not run the flow a second time: a run that has started or finished is left as it is. In return, if the process stops part-way the run is **not** retried. An hourly sweep closes it as `error` with `FLOW_RUN_INTERRUPTED`, about 3.5 hours after it started (with the default configuration). Run it again by hand if you need to.

## Agent runbook

Agents work with Flows through `/api/v1/mcp`. Creating or editing a flow waits for approval by a person signed in to LumiBase; an API key or another agent cannot approve it.

`listFlows`, `createFlow`, `deleteFlow` and `runFlow` work only for a site admin, like the REST routes. When an approval runs, the person who asked is checked again. A queued job is checked as the principal it was enqueued for; a job without one cannot use these skills directly. Webhook tokens appear as `***` in what the flow skills return.

| Task | Command or tool |
|---|---|
| Discover | `GET /api/v1/release-flags` (look for `flows.mail`); the `checkFlows` skill |
| Preflight | `checkFlows` → `checks[]`. Resolve every `fail` before you go on |
| Enable / disable | Done by a person: `PUT /api/v1/release-flags/site` with `{ "flags": { "flows.mail": true } }` |
| Modify | `updateFlow { id, baseUpdatedAt, change: { patch } }`; `upsertSetting { key: "flowsMail", value }` |
| Upgrade | `checkFlows` → `upgrade.flows[]` → `updateFlow { id, baseUpdatedAt, change: { conditionUpgrade: [{ nodeId, action }] } }` for each flow |
| Verify | `checkFlows` → `ok: true`; test the flow and read the run's `steps` |
| Roll back | Turn `flows.mail` off; `listFlowRevisions` → `revertFlow { id, baseUpdatedAt, revisionId }` |

`checkFlows` returns the same data as `GET /api/v1/flows/doctor` and only reads. `ok` is `false` when any check is `fail`; `off` means the feature is off, which is not an error.

## Upgrade

What changes as soon as you upgrade, before anyone presses anything:

| Thing | Change |
|---|---|
| Stored Conditions | No change. Old ones get a warning |
| `mail` nodes | Still send nothing. The output changes from `{ queued: true, to, subject }` to `{ sent: false, queued: false, skipped: true, code }` |
| Redelivered jobs | No longer run the flow again |
| Runs stuck in `running` for more than about 3.5 hours | Become `error` with `FLOW_RUN_INTERRUPTED` |
| `PATCH /api/v1/flows/:id` | Also returns `meta.warnings`, keeps the earlier version and stores node positions |

Before you turn `flows.mail` on:

1. Check graphs that read `steps.<mail>.queued`, `.to` or `.subject`: those values changed with the upgrade itself. This finds every flow with a `mail` node:

   ```sql
   SELECT id, site_id, name FROM lumibase_flows
   WHERE jsonb_path_exists(graph, '$.nodes[*] ? (@.key == "mail")');
   ```

2. Call `GET /api/v1/flows/doctor`. `mail.legacyNodes` counts nodes without content; they will fail with `FLOW_MAIL_BODY_REQUIRED` once the flag is on. Fix them first.
3. `mail` nodes created through the API that already have `text`, `html` or `templateKey` **start sending for real** once the flag is on.

Going back to the previous LumiBase version: Conditions converted to branches keep working, the two new tables are ignored, and the `mail` node returns `queued: true` again although it sends nothing.

## Cloudflare Workers: Flows queues

On Cloudflare Workers, Flows uses two queues with their own producer and consumer in every profile of `apps/cms/wrangler.toml` (B118):

| Profile | `flow-runs` (manual runs, async AI chat) | `flow-events` (event and schedule runs) |
|---|---|---|
| Local/default | `lumibase-flow-runs-local` | `lumibase-flow-events-local` |
| staging | `lumibase-flow-runs-staging` | `lumibase-flow-events-staging` |
| production | `lumibase-flow-runs-production` | `lumibase-flow-events-production` |
| dev | `lumibase-flow-runs-dev` | `lumibase-flow-events-dev` |
| demo | `lumibase-flow-runs-demo` | `lumibase-flow-events-demo` |

- The bindings are `FLOW_RUNS_QUEUE` and `FLOW_EVENTS_QUEUE`. Each consumer has a dead-letter queue with the same name plus `-dlq`.
- `max_retries = 2`, so at most 3 deliveries, equal to the BullMQ default `attempts: 3` on Docker. A failed message is retried after 30 seconds and goes to the DLQ when its retries run out.
- Delivery is at-least-once: a redelivered job does not run the flow a second time (see [A run executes at most once](#a-run-executes-at-most-once)).
- The Worker routes by queue name: `lumibase-<logical>-<profile>` → `agent-runs`, `flow-runs` or `flow-events`. If you rename a queue, keep the logical segment. A queue that matches no name has no consumer; its messages are retried and then go to the DLQ.
- The Worker's `* * * * *` cron sweeps due schedule flows onto `flow-events`, like the `flow-schedule` cron on Docker. Since backlog B131 this sweep is part of the content scheduler tick (`runSchedulerTick`), and it also runs on the `*/5 * * * *` trigger, so profiles without the minute trigger (such as staging) still run schedule flows, up to five minutes late. `next_run_at` only advances while the flow is still due, so overlapping sweeps enqueue each flow exactly once (B132).
- Missing binding: if the runtime has no `FLOW_RUNS_QUEUE`, `POST /api/v1/flows/:id/run` runs inline with `LUMIBASE_FLOW_SYNC_TIMEOUT` (it used to return 500 and leave a `pending` run behind), and AI chat `Prefer: respond-async` falls back to the sync path. Without `FLOW_EVENTS_QUEUE`, event flows are not enqueued and the schedule sweep consumes no slots.

Create these queues before you deploy this version to a named profile: a consumer bound to a queue that does not exist makes the deploy fail. Cloudflare creates a missing DLQ automatically ([Data location](https://developers.cloudflare.com/queues/configuration/data-location/)), but creating it first lets you monitor it.

```bash
cd apps/cms
for profile in staging production dev demo; do
  for q in flow-runs flow-events; do
    pnpm exec wrangler queues create "lumibase-$q-$profile"
    pnpm exec wrangler queues create "lumibase-$q-$profile-dlq"
  done
done
```

Local `wrangler dev` simulates queues, so there is nothing to create.

## API endpoints

```
GET    /api/v1/flows              List flows (filter by status/trigger)
POST   /api/v1/flows              Create a flow
GET    /api/v1/flows/:id          Detail
PATCH  /api/v1/flows/:id          Update (graph/status/options)
DELETE /api/v1/flows/:id          Delete
POST   /api/v1/flows/:id/run      Manual trigger with the body as input
GET    /api/v1/flows/:id/runs     Run history
GET    /api/v1/flows/doctor       Checks and upgrade report (read-only)
POST   /api/v1/flows/:id/upgrade  Apply the choices for old Conditions
GET    /api/v1/flows/:id/revisions                         Earlier versions
POST   /api/v1/flows/:id/revisions/:revisionId/revert      Go back to a version
```

Service runner: `apps/cms/src/services/flow-service.ts` — `runFlow(graph, input, ctx)`.

## Studio UI & Visual Flow Editor

LumiBase Studio provides a visual interface for drag-and-drop editing of workflows as a graph (`@xyflow/react`):
- **List view**: At `/automation/flows`, shows all existing flows with their trigger info, activity status (draft, active, inactive), and links to edit or trigger a Test Run.
- **Visual Canvas**: Supports drawing the graph with Next edges (a solid indigo directional line), Error edges (a dashed red line) and the YES/NO branches of a Condition. An amber ring is a warning, a red ring is an error.
- **Operation Palette**: A quick-pick panel of function blocks in the left column; double-click or press the `+` button to add a block: Condition (If), Transform (JS), HTTP Request, Send Mail, Log, Sleep, Run Extension, Database CRUD, AI Decision.
- **Node Config Panel**: The detailed configuration column on the right automatically shows a form when any node in the graph is selected (e.g. edit the Transform's JS script, choose the Method and URL for HTTP, choose recipients and a template for Mail, or set the Sleep delay).
- **Save & Test Run**: A button to save the graph directly to the API and test the flow in place. If someone else changed the flow after you opened it, Studio says so and does not overwrite it.
- **History**: Earlier versions of the flow, each with a button to go back to it.

## Multi-tenancy

Every `flows`, `flow_runs`, `flow_revisions`, `flow_mail_sends`, and `operations` query is `WHERE siteId = currentSiteId`. Cascade delete when a site is removed.

## Permissions

Requires the `flows:read` / `flows:write` / `flows:execute` capabilities (configured in policies).
