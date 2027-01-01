# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Source: [github.com/khuepm/lumibase](https://github.com/khuepm/lumibase) · Website: [lumibase.dev](https://lumibase.dev)

## [Unreleased]

### Highlights
- **Feature catalog** (epic feature-lifecycle): every switchable feature in one place, with a check before a change, a
  verification after it, a history and an undo. In Studio, over REST and as agent tools; an agent can propose a change and
  a signed-in site admin approves it.
- **Approvals people can rely on** (epic approval-integrity): approvals expire, and only a signed-in person can approve
  what cannot be undone or what extends the system's own privileges.
- **Agent run contract** (#1116): an outside orchestrator submits goals idempotently, follows runs and reads versioned
  results, optionally with a key bound to one agent.
- **Flows send real mail** (epic flows-reliability), keep earlier versions, run a redelivered job once and take the NO
  branch of a Condition.
- Flow mail, agent-scoped keys and agent-proposed feature changes ship switched off.
- **Security:** agent skills follow the same checks as the REST routes.

### Upgrade notes
- Upgrade to 2.7.0 first, or follow its upgrade notes as well: they apply to every database that comes from 2.6 or earlier.
- Apply the migrations `0098`–`0101`, then re-apply `rls-policies.sql` if you use it.
- **Going back after this upgrade.** Keep the database as it is. 2.7.0 starts on it with nothing to set. 2.6 and earlier need
  their migration step off, see `docs/en/operations/upgrades.md#rollback-app`.
- **Support window.** Fixes, security fixes included, now ship only for the latest minor of the current major and are not
  backported. The earlier commitment to security fixes for `1.0.x` until 2027-05-10 ends with this release; upgrade to stay
  covered. See `SECURITY.md`.
- **Agents and extension tools:**
  - *Agents.* `deleteFlow`, `deleteWebhook` and `triggerDeployment` wait for a signed-in person at every autonomy level. An
    agent that deployed by itself with an L3 or L4 grant now needs an approval per deploy; a flow with `deploy:trigger` or
    the deployments API does not.
  - *Extension tools.* A tool call approved for a job that no user or API key started runs without item access. Start
    such jobs as a user or an API key.
- **Flows.** These change as soon as you upgrade; details and the migration steps are in
  `docs/en/features/flows-automation.md#upgrade`:
  - Stored Condition steps run exactly as before. Ones drawn with the old NO handle, where a false condition continues like
    a true one, now show a warning; a person or an approved agent chooses what each should do.
  - The Send Mail step still sends nothing until `flows.mail` is on. Its output changes from `{ queued: true, to, subject }`
    to `{ sent: false, queued: false, skipped: true, code }`, so check graphs that read `steps.<mail>.queued`, `.to` or
    `.subject`. To find the flows with such a step:
    `SELECT id, site_id, name FROM lumibase_flows WHERE jsonb_path_exists(graph, '$.nodes[*] ? (@.key == "mail")');`
  - A flow mail has limits: 10,000 characters per variable, 1,000 placeholders, and 512 KiB for the finished mail. Over a
    limit the step fails with `FLOW_MAIL_VARIABLE_TOO_LONG`, `FLOW_MAIL_TOO_MANY_PLACEHOLDERS` or `FLOW_MAIL_TOO_LARGE`.
  - A redelivered job no longer runs its flow again. A run whose process stopped part-way is not retried.
  - Runs stuck in `running` for more than about 3.5 hours become `error` with `FLOW_RUN_INTERRUPTED`.
  - `PATCH /api/v1/flows/:id` also returns `meta.warnings`, keeps the earlier version and stores node positions.
  - Before you turn `flows.mail` on, call `GET /api/v1/flows/doctor`: steps without content start to fail with
    `FLOW_MAIL_BODY_REQUIRED`, and steps created through the API that already have a body or a template start sending.
  - The agent skills `listFlows`, `createFlow`, `deleteFlow` and `runFlow` need a site admin, like `/api/v1/flows`. A queued agent job that was enqueued without
    a user or an API key can no longer run `deleteFlow` or `runFlow` by itself, whatever its autonomy level (`FORBIDDEN`).
    `runFlow` now follows the synchronous time limit of a manual run (`LUMIBASE_FLOW_SYNC_TIMEOUT`).
  - Flow skills return a webhook token as `***`.
  - Rolling back to 2.7 or 2.6: converted Conditions keep working, the two new tables are ignored, and the Send Mail step reports
    `queued: true` again although it sends nothing.
- Approvals parked after the upgrade expire after 168 hours, and their run fails with `approval_expired`. Set another
  value, or `null` for no deadline, in Mission Control or with `PUT /api/v1/agent/approvals/policy`. Approvals that were
  already pending never expire; `pendingWithoutExpiry` counts them.
- One agent may have 500 approvals with a deadline waiting on a site. At the limit its next run is deferred with
  `APPROVAL_BACKLOG_FULL` until some are decided or expire, so split a job that asks for more. A site has 5,000 over all
  its agents. Approvals from before the upgrade do not count. `assigneeAgent` of a goal is 1 to
  100 characters: an empty one is now a `400`, so leave it out for the default agent.
- Cancelling a run now closes the approvals it was waiting on as `cancelled`.
- If `LLM_PROVIDER` names an unknown provider or one without its credentials, the Copilot now answers
  `503 LLM_NOT_CONFIGURED` instead of the keyword stub. Fix the variable, or set `LLM_PROVIDER=echo` to keep the stub.
- With an active constitution that has an `llm_judge` evaluator, publishing an artifact now calls the site's model and is
  charged to its generation quota. Content over 48,000 characters is refused, not judged in part.
- The skills listed under Changed below, and external-action tools, can be approved only by a signed-in user. An
  automation that approves them with an API key, an OAuth token or the generic chat webhook gets
  `403 HUMAN_APPROVAL_REQUIRED`; have a person approve them in Mission Control, or with the Slack button. This also
  applies to approvals that were already pending when you upgrade.
- People who reach LumiBase only through a trusted external issuer's JWT must sign in to LumiBase itself to approve those
  skills or to decide an autonomy promotion (`403 HUMAN_APPROVAL_REQUIRED` otherwise). Everything else they could decide,
  including deployments, GitOps, ordinary external-action tools and tool secrets, is unchanged.
- An agent with an L4 grant could run `createIntent` and `createCdcSubscription` by itself. Both now wait for a person.
- With `contentOs.agentReview` on, the agent reviewer no longer decides those approvals (`403 HUMAN_ONLY`). They wait in
  the inbox like any other approval.
- **Email templates.** A value inserted into a template is sent as it is; placeholders inside a value are no longer
  replaced. Templates render the same as before unless a variable's value itself contains `{{ name }}` or `{{{ name }}}` and
  relied on that: put the placeholder in the template or the layout instead.
- Apply migration `0100_agent_run_contract` before deploying the new version, whose queries name its columns. It builds an
  index over the whole of `lumibase_agent_runs`, and API key requests and agent runs wait until it commits: with millions of
  runs, use a maintenance window. Do not drop the columns when rolling back.
- `GET /api/v1/agent/runs` now answers `400` for an invalid query parameter and returns pages (`meta.nextCursor`).
- Agents can no longer change `contentOs`, `aiDecisions` or `release.flags` through the `upsertSetting` and
  `deleteSetting` skills, even with an approval (`SETTING_MANAGED`).
- An API key, an OAuth connector token or a Cloudflare Access session without a LumiBase user can no longer switch on
  `content-os.agent-review` or `content-os.veto-window`, through `PUT /api/v1/release-flags/site` or through
  `POST /api/v1/settings` (`403 HUMAN_REQUIRED`). A signed-in admin can, and anyone who could before can still switch
  them off.
- Migration `0101` adds the table `lumibase_feature_changes`. If you use `rls-policies.sql`, re-apply it after migrating.

### Added
- **Six libraries, usable without LumiBase.** Pure parts of the CMS are now npm packages of their own, for Node and edge
  runtimes: `@lumibase/ssrf-guard` (outbound URL validation and a redirect-safe `fetch`), `@lumibase/upload-security`
  (content sniffing, polyglot detection, SVG sanitiser and serving headers), `@lumibase/media-metadata` (EXIF, IPTC and
  XMP reading, GPS stripping), `@lumibase/auth-primitives` (password hashing and TOTP), `@lumibase/email-render` (the
  `{{variable}}` email renderer) and `@lumibase/pressure-limiter` (load shedding for Node servers). The CMS uses them
  through the same import paths as before.
- **Flows send real mail (`flows.mail`, off by default).** The Send Mail step takes a template or its own subject and text,
  writes only to active users of the site and to `flowsMail.allowedRecipients`, stays within a budget per flow and per site,
  and sends at most once per run. New optional environment variables `FLOW_MAIL_SITE_RECIPIENTS_PER_DAY` and
  `FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR`. Migration `0099` adds `lumibase_flow_revisions` and `lumibase_flow_mail_sends`.
- **Earlier versions of a flow.** Each edit keeps the state before it; `GET /api/v1/flows/:id/revisions` lists them and
  `POST …/revisions/:revisionId/revert` goes back. `baseUpdatedAt` on a write answers `409 FLOW_VERSION_CONFLICT` instead of
  overwriting someone else's edit. Studio uses both.
- **`GET /api/v1/flows/doctor`** checks mail configuration, old Conditions and stuck runs;
  `POST /api/v1/flows/:id/upgrade` applies the choices for old Conditions.
- Agent skills `checkFlows`, `listFlowRevisions`, and the human-only `updateFlow` and `revertFlow`.
- **Approvals expire.** Every approval the harness parks has a deadline: 168 hours, or the site's own value (1 to 2160
  hours, or `null`). A decision after it is refused with `EXPIRED`, a sweep on Docker and Cloudflare settles the approval
  and its run, and the site is notified once before that. Read and change it with `GET`/`PUT
  /api/v1/agent/approvals/policy`, in Mission Control, or through the skills `getApprovalPolicy` and `setApprovalTtl`
  (human-only). The inbox shows the time left.
- The person whose agent run asked a question with `askUser` can read and answer it through the API without being an
  administrator (`GET /api/v1/agent/questions/:id`, `POST .../answer`). Studio has no screen for this yet.
- **Agent run contract** (#1116): an orchestrator can submit an agent goal idempotently (`dispatchKey`), page through runs
  (`GET /agent/runs`, `/runs/:id`), read a versioned result (`GET /agent/runs/:id/result`) with metered token usage, and ask
  what the site supports (`GET /agent/run-contract`). Over MCP: the tools `getAgentRun` and `listAgentRuns`. See `docs/en/features/agent-run-contract.md`.
- The skills `createApiKey`, `rotateApiKey` and `revokeApiKey` write the audit events `api_key_created`, `api_key_rotated` and
  `api_key_revoked`, like REST, with `via: "agent"`. All of these rows now carry `agentScope`.
- **Agent-scoped API keys** (#1116), behind the release flag `agent-runs.scoped-credentials` (dark): `POST /api/v1/api-keys`
  and the `createApiKey` skill take `agentScope`. Such a key submits goals and reads or cancels only the runs of its own
  agent; every other agent route stays closed to it. The SDK's API key types carry `agentScope`.
- **Human-only skills.** A skill or external-action tool can declare `humanOnly: true`: it never runs without an
  approval, at any autonomy level, and only a signed-in user can give that approval. `GET /api/v1/agent/tools` and the
  SDK's `AgentToolDefinition` carry `humanOnly`.
- **Switches only a person can loosen** (epic feature-lifecycle). A release flag can be declared `humanOnly`:
  `content-os.agent-review`, `content-os.veto-window` and the new `feature-lifecycle.agent-writes` and
  `agent-runs.scoped-credentials` are. An organization
  cannot set a default for them. `GET /api/v1/release-flags` returns `humanOnly` to site admins.
- **Feature catalog API** (epic feature-lifecycle), for site admins at `/api/v1/system/feature-catalog`: list features
  with their state, preflight a change, make it, verify, read the history and roll back. The same reads
  are agent tools: `listFeatures`, `getFeature`, `preflightFeature`, `verifyFeature`, `listFeatureChanges` (stdio:
  `list_features`, `get_feature`, `preflight_feature`, `verify_feature`, `list_feature_changes`). The feature
  `approvals` reports an expiry sweep that does not run and a stored deadline that is ignored.
- **Studio: Settings → System → Features** (epic feature-lifecycle): every feature with its switches, a check, and the
  history with undo. Site admins only.
- **Agents can propose feature changes** (epic feature-lifecycle): `proposeFeatureChange` and `rollbackFeatureChange`
  (stdio: `propose_feature_change`, `rollback_feature_change`). Each one waits for a signed-in site admin, and is refused
  before anybody is asked when its preflight fails or it names a switch only a person may change. Off by default: the
  deployment has to release `feature-lifecycle.agent-writes` and a site admin has to switch it on.
- **Agents can look at upgrades** (epic feature-lifecycle): `getUpgradeStatus` and `preflightUpgrade` answer the
  signed-in bootstrap admin what `/api/v1/system/upgrade` answers. No agent tool starts an upgrade.
- **The live OpenAPI document types `geopoint`, `richtext`, `blocks` and timezone-aware datetime fields.** They were
  emitted as the untyped schema `{}`. They now match `lumibase typegen`: `{ lat, lng }`, a recursive `RichTextDocument`,
  `{ id, type, data }` blocks narrowed per allowed template, and `ZonedDateTime` on reads (`ZonedDateTimeInput` on
  writes). A test fails when a field type has no schema.

### Security
- **`deleteFlow`, `deleteWebhook` and `triggerDeployment` are human-only skills.** Only a user signed in to LumiBase
  approves them.
- **Config import and restore write the approval policy only for a person signed in to LumiBase**, like the settings
  routes. For anybody else the site keeps its value, and the answer says so.
- **An approved extension tool never uses the approver's item permissions.** Without a requesting user or API key it has
  no item access.

### Changed
- In the flow editor the YES and NO handles of a Condition are the branches `true` and `false`; a separate ERROR handle is
  the `onError` edge.
- **Security:** the skills that cannot be undone or that extend the system's own privileges are human-only:
  `deleteCollection`, `deleteField`, `deleteRole`, `deletePolicy`, `deleteRelation`, `revokeApiKey`, `removeUser`,
  `installExtension`, `updateExtension`, `uninstallExtension`, `createApiKey`, `rotateApiKey`, `createWebhook`,
  `updateWebhook`, `createFlow`, `upsertSetting`, `deleteSetting`, `createRole`, `createPolicy`, `inviteUser`,
  `updateUser`, `createCdcSubscription`, `createIntent` and the new `setApprovalTtl`. API keys, OAuth tokens, the agent
  reviewer and the generic chat webhook cannot approve them. The agent reviewer cannot reject them either.
- An API key that decides an approval, `approved` or `rejected`, gets `403 HUMAN_APPROVAL_REQUIRED` instead of a `500`:
  a decision is recorded under a user. An agent reviewer that calls with an API key no longer fails the same way.
- A misconfigured `LLM_PROVIDER` is an error (`503 LLM_NOT_CONFIGURED`, naming the missing variable) instead of answers
  from the `echo` stub. The stub still runs when `LLM_PROVIDER` is unset or `echo`.
- New approvals have UUIDv7 ids. Existing ids are unchanged.
- **Security:** a session acting as another user (a token with an `act` claim) no longer counts as a person where one is
  required: human-only approvals, autonomy promotions, deployment and GitOps approvals, external-action tools and their
  secrets.
- **Security:** `POST /api/v1/agent/autonomy/promotions/:id/decide` requires a user signed in to LumiBase and answers
  `403 HUMAN_APPROVAL_REQUIRED` to anyone else.
- `POST /api/v1/agent/approvals/:id/decide` answers `403 HUMAN_APPROVAL_REQUIRED` for such a refusal instead of
  `409 EXECUTION_FAILED`. `POST /api/v1/ai/approvals/:id/decide` still answers `403`, now with the specific code (for
  example `HUMAN_APPROVAL_REQUIRED` or `APPROVAL_PROVENANCE_MISSING`) instead of always `FORBIDDEN`.
- `PUT /api/v1/release-flags/site` records each change in the feature history and publishes a `settings.update` event.
  An API key or a connector token can no longer switch on a flag that is `humanOnly` (`403 HUMAN_REQUIRED`); switching
  one off still works.
- `POST` and `DELETE /api/v1/settings` record what they change about a feature in the feature history, and follow the
  same rule for `humanOnly` flags. They accept the approval deadline (`agentApprovals`) only from an admin signed in to
  LumiBase (`403 HUMAN_REQUIRED`).
- Config import and `POST /api/v1/admin/restore`, unless a signed-in person runs them, keep the site's value of a
  `humanOnly` flag they would switch on and of `agentApprovals`, apply everything else and answer with the warning
  `SETTING_HUMAN_ONLY_FIELD`. Imported release-flag choices now take effect at once.
- The agent skills `upsertSetting` and `deleteSetting` refuse settings keys managed by the feature catalog
  (epic feature-lifecycle). The refusal comes before an approval is created.
- `create-lumibase --template nextjs` now scaffolds a Next.js 16 project (`next` `^16.5.3`, was `^15.5.4`), ahead of the
  end of Next.js 15 security releases on 2027-01-31. The template's `tsconfig.json` ships in the shape Next.js 16 writes
  (`"jsx": "react-jsx"`, `.next/dev/types` included), so the first `next dev` no longer rewrites it. Projects scaffolded
  earlier are not changed. CI still builds the template on Next.js 15 and 16 (#677).

### Fixed
- **Security:** a hostile image can no longer stall an upload. A file with crafted XMP metadata could keep the metadata
  reader busy for tens of seconds; reading and GPS stripping now take time in proportion to the file size. The same
  applies to a TOTP secret with a long run of `=`, and to an outbound URL whose hostname is a long run of dots.
- The health checks no longer add a job to the queue: `/health` and `/health/ready` ask the queue whether it answers. The
  worker removes the leftover `_health` queue once when it starts.
- **Security:** flow agent skills apply the same site-admin check as the REST routes, to the caller and again to the
  requester when an approval runs, and hide webhook tokens in their results (B340, B342).
- **Security:** the email renderer fills the layout around the finished body and reads every placeholder once.
- The `runFlow` skill runs a flow the way a manual run does, with the same record, cache and credentials (B343).
- The flow editor's NO edge never ran when a Condition was false (B117).
- A redelivered flow job ran the whole flow again and overwrote the first result (B166).
- Saving a flow dropped the positions of its nodes (B116).
- The Send Mail step reported `queued: true` without sending anything (B243).
- Publishing an artifact under a constitution with an `llm_judge` evaluator always failed with `LLM_NOT_CONFIGURED`. The
  judge now runs, on the whole content instead of its first 6,000 characters.
- **Security:** an extension tool that runs after an approval uses the item permissions of the principal that called it,
  like the core skills.
- Rejecting through `POST /api/v1/ai/approvals/:id/decide`, the Slack button or the chat webhook left the approval
  pending in the Mission Control inbox.
- The Approvals tab of the agent harness page never showed interrupted (`failed`) approvals, so their Reopen button was
  out of reach.

### Migrations
- `0098_agent_approvals_expiry_idx`: one partial index on `lumibase_agent_approvals` for the expiry sweep. Writes to that
  table wait while it is built.
- `0099_flow_revisions_mail_sends`: earlier versions of flows and the mail ledger.
- `0100_agent_run_contract`: columns and indexes on `lumibase_agent_goals`, `lumibase_agent_runs` and API keys. Apply it
  before the new version serves requests; see the upgrade notes for large tables.
- `0101_feature_changes`: the history of feature changes.

## [2.7.0] - 2026-12-31

### Version
- `v2.7.0`

### Date
- `2026-12-31`

### Highlights
- **A Change Feed that does not lose, reorder or hold up events:** checkpoints move only forward, one site or one broken
  consumer no longer delays the others, and a transaction that stays open holds only its own site, for a bounded time.
- **Data sync** (#1254): the setup for replicating to ClickHouse moved to Settings → Integrations, in three steps, in
  English and Vietnamese.
- **Security:** search, item writes, editorial review, releases and publish times follow the caller's item permissions,
  and encrypted fields are no longer in the search index. Read the upgrade notes: some roles need a permission they did
  not need before.
- **Marketplace:** one install per extension and site, and clear refusals when publishing.

### Upgrade notes
- Apply the migrations `0094`–`0097`, then re-apply `rls-policies.sql` if you use it.
- **Going back to 2.6 after this upgrade.** Keep the database as it is and start 2.6.1 with its migration step off, because
  the 2.6 runner refuses migrations it does not know and its error message tells you to drop the database. Do not drop it.
  - Docker and Compose: set `SKIP_MIGRATIONS=true` in the environment of the CMS container (in Compose under `environment:`;
    `.env` alone does not reach it).
  - Helm: not `helm rollback`, but `helm upgrade … --version 2.6.1 -f my-values.yaml --set migrations.mode=none`.
  - Cloudflare Workers: roll back the Worker only.

  Remove the setting when you upgrade again. For the same reason, a 2.6 pod that restarts during the rollout to 2.7.0 stays
  in `Init` until the rollout replaces it. Going back to 2.7.0 from a later version needs none of this (see Fixed). See
  `docs/en/operations/upgrades.md#rollback-app`.
- Item writes answer with only the fields the caller may read (see Security). A client that writes with a restricted role and
  relied on other fields in the response must be granted `read` on them. What is stored does not change.
- **Editorial review, releases and publish times follow item permissions** (see Security). Check these before you upgrade:
  - *Who loses access.* Members whose policies lack `update` on an item, or `update` on its `status` field, can no longer
    submit, decide, bundle, schedule or publish it. Users without Studio access, end-user sessions and publishable
    API keys can no longer use `/api/v1/editorial` and `/api/v1/releases`; API keys without a policy get nothing there.
    Only site admins read pageview statistics. Grant `update` including `status` on the collections a role publishes, and `read` to publish
    a release.
  - *Reviews.* An API key may submit an item for review but not approve or reject it. With `requireSeparateReviewer`, a
    review submitted by a key can only be rejected; a person then submits the item again.
  - *Scheduled releases must be scheduled again.* Who scheduled them was not recorded, so when they are due they become
    `failed` with `SCHEDULER_UNKNOWN` instead of being published. List them before upgrading:
    `SELECT site_id, id, name, publish_at FROM lumibase_releases WHERE status = 'scheduled' ORDER BY publish_at;`
    After the upgrade set a new `publishAt` on each. The server logs a warning with the number it did not publish.
  - *Publish times on items.* In a collection with an editorial workflow, a due item now waits for an approval. List the
    items with a pending publish time:
    `SELECT site_id, collection_id, id, publish_at, editorial_state FROM lumibase_items WHERE publish_at IS NOT NULL AND status <> 'published' AND deleted_at IS NULL ORDER BY publish_at;`
  - *Rolling upgrade.* A server on the older version keeps the older behaviour. Finish the rollout everywhere, workers
    included, before you rely on these rules.
- **Other routes that now ask for more** (see Security):
  - *Translation strings.* Creating, changing, importing and deleting them needs `lumibase_translation_memory` for that
    action in a policy. Migration `0093` gave it to the policies that could update content then (`delete` to those that
    could delete content). Grant it to other roles that maintain interface strings. The permission covers both translation
    memory and interface strings, and Studio labels it so: a role that has it for one can write the other.
  - *Push notifications.* `/api/v1/push` needs Studio access, and `POST /api/v1/push/test` a site admin. A subscription
    of someone without Studio access gets nothing until access is given back, and is removed if a full site needs the room.
    A push endpoint must be a public https address (`PUSH_ENDPOINT_NOT_ALLOWED`); a stored one that is not is removed. One
    person keeps 10 subscriptions per site and a site 500 (`PUSH_SUBSCRIPTION_LIMIT`).
  - *Utilities.* `POST /api/v1/utils/render-template` needs a signed-in user or an API key, and
    `POST /api/v1/utils/revalidate` a site admin: a build hook that calls it needs a key with admin rights.
  - *Revoked API keys stay revoked.* Rotating one answers `409 API_KEY_REVOKED`. Create a new key instead. If you revoked
    a key in the past and rotated it since, check on the API Keys page that it should be active.
- **Search: reindex after upgrading.** Run `lumibase reindex`, or `POST /api/v1/search/reindex` until `nextCursor` is
  `null`, for every collection that has encrypted fields or from which items were erased, shredded or removed by a
  retention policy. Until then the engine keeps the documents the earlier version wrote. Details
  in `docs/en/features/search.md#upgrade`.
  - Encrypted fields can no longer be searched, filtered or sorted on (`403 FIELD_FORBIDDEN`), and are not in the hits.
  - A page can be shorter than `limit`; keep paging by `limit`.
  - An erasure request ends as `failed` when the search engine did not confirm the removal, although the items are erased.
    Execute it again to retry only that part.
  - `POST /api/v1/search/reindex` takes more calls than before: after the items it checks the index for documents without
    a live item. Clients that follow `nextCursor` need no change.
  - `GET /api/v1/search` across collections answers `503` when none of them could be searched, and a reindex page of which
    no item was accepted answers `503`: call again with the same cursor.
- Migration `0094` rebuilds the outbox indexes (`lumibase_cdc_change_events`) and adds `lumibase_cdc_pruned`.
- Migration `0095` moves the `occurred_at` stamp of `lumibase_cdc_change_events` from a column default to triggers. It
  changes no data and no policy. It can run before or after the new code is deployed: instances of the previous
  release keep waiting for open transactions, of every site as before, until they are replaced. The migration needs
  the table for a moment; if a transaction that wrote events is open it gives up after 10 seconds without changing
  anything. Run it again then.
- Migration `0096` adds a unique index on installed extensions (`site_id`, `marketplace_slug`). Where a site holds
  duplicate installed copies it deletes all but one first. **Back up the database before it.**
  - Kept copy, per site and slug: an enabled copy before a disabled one; then by version read as
    `[v]MAJOR.MINOR.PATCH[-prerelease][+build]` (a version of that form before one that is not, higher numbers first, a
    release before a pre-release of the same numbers); then the newest.
  - The kept copy keeps its own granted capabilities. Grants on a deleted copy are not carried over; grant them again
    if needed.
  - Every deleted row is copied whole to `lumibase_extensions_dedupe_0096` (`kept_id`, `removed_at`, `row`). Tool rows
    (`lumibase_agent_tools`) of a deleted copy move to the kept copy when it has no tool of that name, and to
    `lumibase_agent_tools_dedupe_0096` otherwise. Both tables exist only when a row was copied, are readable by the
    database owner and `BYPASSRLS` roles, and can be dropped once reviewed.
  - It works with a non-superuser owner under `FORCE ROW LEVEL SECURITY`. Only with duplicates and such an owner it
    takes an `ACCESS EXCLUSIVE` lock on `lumibase_extensions` until the migration run commits. It waits at most 30
    seconds for a lock and otherwise fails without changing anything; run it again.
- `POST /marketplace/publish` no longer accepts a slug that differs from the submitted one, and
  `POST /marketplace/submit` answers `200` when it replaces the account's earlier submission of the slug.
- `GET /marketplace/submissions` returns at most 100 rows per request; read further pages with `page`.

### Security
- **This release contains security fixes that apply to every earlier version.** Upgrade to 2.7.0 to get
  them. The upgrade notes say who needs which permission afterwards.
- **Editorial review, content releases and publish times require the caller's item permissions.** Submitting a review
  needs `update` on the item; a decision needs a signed-in person, and any transition that changes `status` needs the
  right to write it. A release needs `update` including `status` on every item in it, and lists only what the caller may
  read. Setting, changing or clearing `publishAt` / `unpublishAt` needs the right to write `status`. Users without Studio
  access, end-user sessions and publishable API keys are refused.
- **Scheduled publishing checks rights and approval when it runs.** A scheduled release publishes with the current rights
  of whoever scheduled it, and an item with a due `publishAt` in an editorial-workflow collection publishes only once
  approved. What was not published carries its reason (`statusReason`, `publishBlockedReason`), also in Studio.
- **Pageview statistics are for site admins**, for at most 366 days per request.
- **Writing translation strings needs a permission** (`lumibase_translation_memory`), over REST as for the translation
  memory.
- **Push notifications go to staff.** The push routes need Studio access, the test notification a site admin, and every
  notification is sent only to subscriptions whose user has Studio access at that moment.
- **`/api/v1/utils/render-template` and `/api/v1/utils/revalidate` run behind the normal sign-in chain**; the second is
  for site admins.
- **A revoked API key cannot be rotated** (`409 API_KEY_REVOKED`), over REST and by the `rotateApiKey` skill.
- The item returned by create, update, replace, bulk writes, revision revert and restore, and by the skills
  and GraphQL mutations built on them, follows the caller's `read` permission, like `GET`: masked fields are left out, and
  `data` is empty when the caller has no `read` grant or its row rule does not match the item. The same holds for the
  `data` of an updated content version. Pins and translation status name only readable fields, and listing or releasing a
  pin follows the row rule.
- The `rotateApiKey` skill keeps a publishable key publishable, like the REST route. If an agent rotated a
  publishable key before this version, check its prefix: a key you ship to browsers must start with `lbk_pub_`.
- **Search** returns an item only when the items API would return it to the same caller at that moment. This includes row
  rules on system columns such as `status`, and deleted items are never returned. `meta.liveChecked` reports the check, and
  `meta.failedCollections` names collections a cross-collection search could not reach.
- **Encrypted fields** are not part of the search document, on any write path, and search leaves them out of
  every hit. Read them through the items API.

### Changed
- **Studio: CDC is now Data sync, under Settings → Integrations.** The separate CDC item is gone from the main
  navigation. Setup is three steps (Data, Destination, Review), in English and Vietnamese, and the pages say
  what is known: one-way PostgreSQL → ClickHouse, whole tables, and no copying until the sync is started.
  Only administrators of the site can open it. The `/api/v1/cdc` API, the SDK, the MCP tools and existing
  pipelines are unchanged. **Upgrade note:** bookmarks to `/cdc`, `/cdc/new` and `/cdc/<id>` (with or without
  the admin path) redirect to `/settings/data-sync`. Known limitation, unchanged by this work: the CMS does not
  create the replication engine for a saved sync, so starting a new one is refused with `CONNECTOR_ERROR`
  (#1254).
- A new webhook or extension subscription starts at the head of the feed. Use replay to send it the retained history.
- `POST /cdc/subscriptions/:id/ack` answers 409 `ACK_NOT_ALLOWED` for webhook and extension subscriptions, and
  `POST …/dispatch` answers `dispatched: false` when this runtime cannot deliver that kind.
- **Docs: sign-in is described as built into the CMS, not as Logto.** LumiBase has signed users in itself since before
  1.0, but the docs, agent instructions and config samples still named Logto as the auth provider and listed `LOGTO_*`
  variables that nothing reads. They are gone, and ADR-007 is marked superseded by ADR-011. Nothing changes at runtime:
  sign-in needs only `JWT_SECRET`, and a site can still trust Logto or another OIDC provider as an external issuer.
  `logtoId` in `GET /api/v1/auth/me` is still sent and is now marked deprecated in the OpenAPI file; use `userId`, or
  `externalId` for an external identity (#1380).
- One `PATCH /api/v1/releases/:id` adds or removes at most 200 items; build a larger release with several requests.
- "Forgot admin path" sends at most three mails per bootstrap admin per day, whoever asks, and none while the rate limiter
  cannot answer. A backup code keeps working. An IPv6 client is counted by its /64.

### Fixed
- Marketplace: the Studio **Publish extension** dialog listed the extensions installed on the site, which the API
  always refused with `404`. It now lists approved submissions waiting to be published.
- Marketplace: installing an extension twice through the API created two rows; the second install now answers
  `409 ALREADY_INSTALLED`. Install also picks the newest published version of a slug.
- Marketplace: a bundle that cannot be downloaded is reported as `BUNDLE_UNAVAILABLE` instead of a bad signature.
- Marketplace: two installs of one extension running at the same time no longer leave two rows on the site; a unique
  index refuses the second.
- Marketplace: `POST /marketplace/publish` answers `409 SLUG_TAKEN` for a slug that another publisher has published,
  `409 SLUG_MISMATCH` for a slug other than the one the row was submitted under, and holds a `lumibase-` slug to an
  official signature. Two rows can no longer take one free slug at the same time.
- Marketplace: `GET /marketplace/submissions` is paged (`page`, `perPage`, at most 100 rows) and takes
  `published=true|false`. `POST /marketplace/submit` bounds its string lengths, keeps one unpublished row per account
  and slug (a repeat replaces it and answers `200`), refuses a slug in another account's open submission, and answers
  `429 SUBMISSION_LIMIT` when the account already has 10 submissions waiting for review or publication.
- Studio: the **Publish extension** dialog reads every page of approved submissions and shows a disabled "No item"
  entry with a hint when there is none.
- **Change Feed no longer loses, reorders or falsely expires events.** An event written by a transaction longer than two
  seconds (a config import) was skipped by consumers that had read on; events of one item written in one transaction
  could arrive reversed; on a database whose time zone is not UTC events arrived hours late. A subscription that had
  received everything turned `stale`, and a pull consumer got 410, after a quiet week.
- A replay requested during a delivery is no longer undone, a late delivery no longer moves the checkpoint back, and
  pausing a subscription stops its running backlog.
- One consumer that is down no longer holds up other sites and subscriptions. Retention also runs for sites that only pull.
- **Change Feed: an open transaction of one site no longer delays the feed of every site.** The reader waits only for
  open transactions of its own site, and for at most 60 seconds before they commit. A transaction that stays open
  longer loses no event: its events are stamped again when it commits, so their `occurred_at` is the time of the
  commit. A commit the database cannot finish (a synchronous standby that does not answer) holds the feed of that one
  site until it does. A transaction that writes events for several sites holds each of them.
- Change Feed readers of one site share one open-transaction lookup per second per process, a transaction takes its
  feed locks once instead of once per second, and a process delivers on at most five lanes of one site at a time.
- The start-up message for `JWT_SECRET` says only what is needed, and translation status treats every field and language
  name as a plain key.
- Change Feed: subscriptions that are failing take turns, so one that has recovered is not held up by others that stay
  down.
- **Erasure, retention and crypto-shredding** remove the item from the search engine and report a removal that was not
  confirmed, in the response of the erasure and in the audit log.
- **Reindexing** a collection removes every document whose item is not live, in every collection and for an index of any
  size, and reports `removed` and `orphanScan`. It no longer stops at an item whose key was destroyed, and `failed` counts
  the items the engine did not accept. Search providers can implement the new optional `documentIds`.
- "Forgot admin path" sends the bootstrap admin the sign-in address by email, when the instance has an email transport and
  the address matches (#1346). The link uses `LUMIBASE_STUDIO_URL`, or `LUMIBASE_PUBLIC_URL`; without either the mail names
  the path. A backup code at `/recovery/backup-code` keeps working and is the only way without email.
- **App rollback and rolling upgrades:** the migration runner refused a database that a newer release had already migrated,
  and told the operator to drop it. It now reports `Database is ahead of this build`, applies nothing and exits 0, so 2.7.0
  starts again after a rollback from a later version. A history that differs in any other way is still refused.

### Migrations
- `0094_cdc_feed_no_lost_events`: outbox indexes and `lumibase_cdc_pruned`.
- `0095_cdc_feed_per_site_watermark`: triggers that stamp and order events per site.
- `0096_extensions_site_slug_unique`: one installed extension per site and slug.
- `0097_release_principals`: two nullable columns on `lumibase_releases`, who created and who scheduled a release.

## [2.6.1] - 2026-12-25

### Version
- `v2.6.1`

### Date
- `2026-12-25`

### Highlights
- Security release. From 2.6.0 there is no migration; from an earlier version, follow the 2.6.0 upgrade notes too.

### Security
- **A site API key with the Administrator role no longer reads administration data through agent tools (Medium, CVSS 4.9; affects 1.0.0–1.0.2 and 2.0.0–2.6.0).**
  REST already refused such a key on members, roles and policies, API keys, settings, webhooks, translations,
  extensions, flows, teams and Change Feed subscriptions, but the matching tools on `/api/v1/mcp` and in Copilot chat
  ran. Webhooks include their signing secret. The key now resolves to a data-plane administrator on every agent
  transport: content, schema, deployments and AI decisions keep working. A frontend session of an admin account gets
  the same limit. Keys without the Administrator role were never affected.

### Upgrade notes
- A site API key with the Administrator role can no longer call these tools over MCP: `listUsers`, `listRoles`,
  `listPolicies`, `listApiKeys`, `listTeams`, `listSettings`, `mapDesignTokens`, `listTranslations`, `listWebhooks`,
  `listExtensions`, `listFlows`, `listCdcSubscriptions` and `getCdcSubscriptionStatus`. An agent that needs them
  signs in as a site admin (OAuth or a session token) or uses an organization key. This replaces the 2.6.0 note that
  pointed site keys to the HTTP endpoint for access tools; its schema tools still accept a site key.
- If a site turned on `contentOs.mcp` and gave out a site key with the Administrator role, rotate its webhook secrets
  and replace the key with one that has only the permissions it needs.

### Migrations
- None since 2.6.0

## [2.6.0] - 2026-12-24

### Version
- `v2.6.0`

### Date
- `2026-12-24`

### Highlights
- **A language registry per site** (epic #1164): enabled languages with fallbacks, one language switcher for the whole
  item, per-language write permissions and translation status, real machine translation, and Studio in right-to-left
  languages.
- **MCP on the 2026-07-28 revision** (epic #361): resources, prompt templates per site, an event stream and
  `subscriptions/listen`, next to the older revisions.
- **GitOps** (part of epic #362): apply schema and intents from the repository behind the approval gate, write back as a pull
  request, and per-PR preview environments.
- **End-user authentication** (#1202, #1248, #1250): SDK auth client and hosted login, generic OIDC providers, guest
  accounts, captcha, and shorter access tokens.
- **Realtime and Change Feed** (epic #363): updates cross Docker replicas, events are masked per subscriber, and
  settings changes are events too.
- **Security hardening**: per-site budgets for machine translation, reranking, agent dispatch and flows, and a stricter
  guard on outbound requests.
- Presigned uploads work again; they were always refused from v2.2.1 through v2.5.2.

### Upgrade notes
- Apply the migrations, then re-apply `rls-policies.sql` if you use it.
- Docker: a flow `http` step or an extension that calls an internal service by name (`http://n8n:5678`), or any address
  in `100.64.0.0/10`, needs that host in `OUTBOUND_ALLOW_PRIVATE_HOSTS`. An invalid entry in that variable stops the
  server at startup.
- Docker: the bundled object storage is now RustFS instead of MinIO, and the production overlay no longer runs with
  default credentials; read both entries under Changed before you recreate the containers.
- Frontend (end-user) access tokens last 15 minutes instead of 30 days; clients must use the refresh token.
- `/api/v1/tm` needs the two translation permissions. Migration `0093` grants them to policies that could already
  update content.
- A flow that ran more than 60 times a minute, or a site past the default machine-translation budget, now gets `429`.
- Known limit: over MCP, a site API key cannot use the schema and access tools of the stdio server
  (`403 APP_ACCESS_DENIED`). Use the HTTP endpoint or a user session for those.
- Known limit: the "forgot admin path" page does not send its email yet (#1346). Recover with a setup backup code
  at `/recovery/backup-code`.

### Added
- **Studio interface languages** (epic #1164, LM14). A per-user **Text direction** choice (automatic, left to right, right to left) saved as `preferences.textDirection`; `pnpm studio-locales:check` fails CI when a bundled interface language lacks a key of `en`; a documented process for adding an interface language.
- **Preview language** (epic #1164, LM13). Studio's preview pane has a language switcher limited to the site's enabled languages; the choice fills the `{locale}` variable of the collection's preview URL template and is carried in the preview token.
- **Per-language write permissions and translation status** (epic #1164, LM12). A `create`/`update` permission row takes `locales`; a write to another language's value is refused with `403 LOCALE_FORBIDDEN` on REST, GraphQL and MCP. Every translated value has a status (`missing`, `machine`, `draft`, `review`, `approved`) read and set through `/api/v1/items/:collection/:id/translation-status`; `translations=approved` on a locale read returns approved translations only; revisions record the languages a write changed. Studio shows the status in the item editor, makes unassigned languages read-only, and has a "Writable languages" box on permission rows. Migration `0091_language_permissions_status`.
- **Real machine translation** (epic #1164, LM11). Two providers replace the placeholders: `llm` (the site's language model, through the AI provider settings, quota and metering) and `deepl` (`DEEPL_API_KEY`). `POST /api/v1/tm/translate-item` translates an item's field values into one language without saving; rich text keeps its structure and slugs stay URL-safe. Studio's item editor has a "Translate with AI" dialog with per-language retry and cancel, Flows have a `translate` operation, and the SDK has `tm.translateItem`. **Changed:** the `echo`, `openai` and `workers-ai` provider names are gone; with no provider configured `POST /api/v1/tm/translate` answers `503 MT_NOT_CONFIGURED` instead of placeholder text.
- **Translation strings: fallback, bulk upsert, import and export** (epic #1164, LM10). `GET /api/v1/translations` takes `fallback=true` (a key the language lacks comes from its fallback chain, then the default language) and `missing=<language>` (the strings that language lacks). New `POST /api/v1/translations/bulk` (up to 2000 strings, keyed by language + namespace + key), `GET /api/v1/translations/export` and `POST /api/v1/translations/import` (JSON and CSV, with `dryRun`). The Studio Translations page gains a "Missing only" filter, export and import. SDK: `translations.list({ fallback, missing })`, `bulkUpsert`, `export`, `import`. XLIFF is not included.
- **Schema labels per interface language** (epic #1164, LM9). Studio shows collection names, field labels, notes, placeholders and choice labels from the `translations` of the collection or field, by the person's interface language (`pt-BR`, then `pt`, then the original text). A label can be a `$t:<key>` reference to a translation string in the `field` namespace. The raw JSON editor for `translations` in Data Model is replaced by a per-language form, for fields (Storage tab) and collections (Display template tab), with a translation-string picker on every input. API names and responses are unchanged. The stdio MCP field tools now pass `translatable`.
- **Item-level language in the editor** (epic #1164, LM8). The item editor has one language switcher for the whole item: picking a language there or on any field's tab moves every `translatable` field, each language shows the share of translatable fields filled, and a field's input follows the language's text direction. Items open in the site's default language, or in the person's Studio language with "Open items in my language"; a collection can open on Translation mode. Both choices are stored in the browser. The Translations module gains a **Content** tab: an item × language matrix whose cells open the editor on that language. The completion badge in the collection list view is not part of this change.
- **Language registry** (epic #1164, LM2). The site setting `locales` is now a validated registry:
  `{ version, languages[{ code, name, direction, enabled, fallback }], supported }`, with BCP-47 codes stored in
  canonical form, an explicit order, a per-language fallback chain (no loops, enabled targets only) and the default
  language (`sites.default_language`) always present and enabled. New API `GET/POST /api/v1/languages`,
  `PATCH/DELETE /api/v1/languages/:code`, `PUT /api/v1/languages/order`, `PUT /api/v1/languages/default`,
  `GET /api/v1/languages/:code/usage` and `GET /api/v1/languages/catalog`; reads for any member, writes for site
  admins. Removing a language never deletes content and answers `409 LANGUAGE_IN_USE` with the counts until
  `?confirm=true`. `POST /api/v1/settings` validates the `locales` key by the same rules. SDK `client.languages`.
  The setup wizard seeds the registry with the language chosen at install. Decisions: ADR-1164.
  Studio gains **Settings → Languages** (LM3): searchable add, drag or arrow reorder, enable/disable, default,
  fallback chain editor, removal with a usage report, and content completeness per language
  (`GET /api/v1/languages/completeness`, site admin; `GET /api/v1/languages/:code/usage` is site admin too).
  Fields gain a **`translatable` flag** (LM4, migration `0090_fields_translatable`): allowed on `string`, `text`,
  `richtext`, `json` and `file` fields, set automatically on `translatable-text` fields. `POST
  /api/v1/collections/:name/translatable` (+ `/preview`) turns it on or off for several fields and converts stored
  values both ways with an affected-item count; Studio adds **Data Model → Fields → Translations** and edits any
  flagged field one language at a time. Export, duplicate, typegen, OpenAPI, environment promotion and the locale
  generator read the flag instead of the interface name. **Upgrade:** a write to a translatable field must send an
  object keyed by language code; a flat value is refused (`translatable_map_expected`).
  Translatable fields are validated **per language** (LM5): `required` asks for the default language, or every
  enabled language with `options.translatableRequired: "all"`; `unique` is checked per language; a refused write
  returns `issues[{ field, code, message, locale? }]` and Studio opens the language tab that has the problem.
  **Upgrade:** a write in a language that is not in the site's registry is refused (`locale_not_supported`).
  Reads resolve a language (LM6): `?locale=` (with `fallback=true|false|<codes>`) on items REST, GraphQL
  (`locale` / `fallback` arguments, `_locale` field) and page delivery returns one value per translatable field,
  filters and sorts in that language, and reports which fields fell back in `meta.locale`. Without `locale`
  nothing changes. Delivery cache keys and ETags use the resolved language chain. SDK: `locale` / `fallback` on
  `list`, `detail`, `readItems`, `readItem`; typegen emits `<Collection>Localized`.
  **Upgrade:** in GraphQL a field flagged `translatable` is now typed `JSON` (it holds a language map).
  Search can run in one language (LM7): `GET /api/v1/search?locale=` matches and returns translatable fields in
  that language, with the fallback chain applied at index time; `POST /api/v1/search/reindex` rebuilds a
  collection page by page; `lumibase reindex` writes the per-language text.
  **Upgrade:** run `lumibase reindex` (or the reindex endpoint) once for collections with translatable fields,
  and again after changing languages or fallback chains; until then `meta.reindexRequired` names the collection.
  **Upgrade:** Studio and the server no longer assume English and Vietnamese when a site has no `locales` setting;
  such a site now has its default language only. Migration `0089_language_registry_backfill` writes
  `[default language, en, vi]` for every existing site without the setting, so existing sites keep the languages they
  were shown. Data only, re-runnable. Remove a language you do not use in the registry afterwards.
- **PR preview environments hardened (#352, still opt-in).** Per-site concurrency quota
  (`sync_config.previewMaxConcurrent`, default 5), a hard 7-day expiry, an hourly sweep on both runtimes that removes
  expired previews, previews of closed PRs and orphaned preview sites, rollback of a half-built site when provisioning
  fails, a `lumibase/preview` commit status on the PR head, and a seed strategy (`sync_config.previewSeed`: `snapshot`,
  `subset` or `schema`). Turning previews on by default waits for staging verification.
- **git-sync agent proposes CI fixes (#351, opt-in).** With `sync_config.ciFix: true`, a failed CI run starts the
  `git-sync` agent: the stored log is secret-masked and given to the model as untrusted data, the model may read a few
  files at the failing commit, and a valid proposal becomes a **draft** PR on a fresh `lumibase/fix-ci-<run>` branch —
  never a push to an existing branch. CI and repository-automation files and `lumibase/` config can be neither read nor
  changed. Bounded by turns, files and model cost; gated by the kill switch, the `git:pr` grant (≥ L1) and the
  load-guard write budget; three failed attempts on one job open an `agent_incident` instead of retrying.
- **GitOps auto-reconcile on merge (#350).** A verified push or merged PR/MR to the tracked branch now runs the GitOps
  sync in the background at that commit: intents are reconciled, schema changes become a pending approval requested by
  the `git-sync` agent (never applied), and the result is posted as the `lumibase/gitops-reconcile` commit status.
  Triggers are coalesced per integration and skipped while agents are frozen. **On by default** for connected
  integrations — opt out with `sync_config.autoSync: false`; `sync_config.branch` picks the tracked branch.
- **YAML GitOps config (#350).** `lumibase/intents` and `lumibase/schema` may be `.json`, `.yaml` or `.yml`. YAML is
  parsed with the JSON schema only (no aliases or custom tags); two variants of the same file are an error.
- **GitOps write-back as a pull request (#349).** `POST /integrations/git/:id/gitops/export` (Studio: GitOps sync →
  Export to repository) writes `lumibase/schema.json`, `lumibase/intents.json` and `lumibase/access.json` (roles and
  policies only) to a `lumibase/sync-<timestamp>` branch and opens a PR, or updates the open sync PR. Output is
  deterministic, so an unchanged site opens nothing; API keys, tokens, user/key bindings, webhooks and settings are never
  exported, and the default branch is never written. Opt-in auto-export after schema changes
  (`sync_config.autoExport`) opens a draft PR when the `git-sync` role holds `git:pr` at L1 or above. Re-syncing an
  unchanged intent now reports `unchanged` and writes nothing. GitHub/GitLab file reads now decode UTF-8 correctly.
- **GitOps schema apply from the repository, behind the approval gate (#348).** `POST /integrations/git/:id/gitops/sync`
  now also reads `lumibase/schema.json` (the config manifest format) and turns a non-empty schema diff into a pending
  approval instead of applying it. A signed-in person approves it in Studio (Settings → Git repositories → GitOps
  sync) or through `POST /integrations/git/:id/gitops/approvals/:approvalId/decide`; destructive entries need
  `confirmDestructive`, the diff must still match the site (`PLAN_STALE` otherwise), and each touched collection gets a
  `schema` provenance row for the commit. `webhooks` and `settings` in the file are ignored. `POST
  /integrations/git/:id/gitops/schema/plan` is the dry run.
- **Read-only GraphQL for the public realm (#356).** On a site with public access, a request with no credential
  reaches `/api/v1/graphql` as the anonymous principal the REST read paths use. It is served a schema with no
  `Mutation` and no `Subscription` type that names only the collections the `public` role may read; any non-query
  operation is refused at validation (`PUBLIC_READ_ONLY`). Every read goes through `ItemService` with the `public`
  role (site scope, published rows, field masks, soft-delete filter, `live` cohort). Introspection stays off in every
  environment unless the site opened its API description to the public realm (`PUT /api/v1/openapi/config`), field
  suggestions are removed from errors, and the limits are tighter: depth 8 (`LUMIBASE_GQL_PUBLIC_MAX_DEPTH`), cost 300
  (`LUMIBASE_GQL_PUBLIC_MAX_COST`). Sites without public access keep answering `401`; signed-in callers are unchanged.
- **Role inheritance through `roles.parentId` (#357, ADR-357).** A role now inherits the permission rows of every
  policy attached to its ancestor roles, in addition to its own (additive; nothing is overridden). `adminAccess` and
  `appAccess` never inherit, from an ancestor's role column or from its policies, and the `public` role never
  inherits. An inherited policy keeps its IP guard, validity window and `enforceTfa`. A cycle or a chain deeper than
  8 levels makes the role inherit nothing. `POST/PATCH /api/v1/roles` refuse such a parent with `400`
  (`ROLE_PARENT_SELF`, `ROLE_PARENT_NOT_FOUND`, `ROLE_PARENT_CYCLE`, `ROLE_PARENT_TOO_DEEP`, `ROLE_PARENT_PUBLIC`),
  access import validates the tree, and deleting a role detaches its children. `GET /api/v1/roles/:id` returns
  `inherited` and `inheritance.status`; `GET /api/v1/permissions/me` returns `inheritedRoles`; Studio's role page
  gains an "Inherits from" panel. **Upgrade note:** until now the evaluator ignored `parent_id`. If a site set it as
  grouping metadata, members of the child role gain the ancestors' permission rows after upgrading. Review
  `SELECT site_id, id, name, parent_id FROM lumibase_roles WHERE parent_id IS NOT NULL;` first. No migration.
- **Policies are the only source of Admin access / App access (#358, migration `0088`).** The permission evaluator
  no longer ORs `roles.admin_access`/`app_access` into the result. Every role that carries a flag gets one flag-only
  managed policy (`policies.managedRoleId`) with the exact same values and no guard; the database keeps it in step on
  every write to the role (trigger `lumibase_roles_flag_policy_sync`) and restores it if any writer deletes or edits
  it (`lumibase_policies_managed_heal`). Role columns stay writable as the place to set the flags. Editing, deleting,
  re-attaching or detaching a managed policy by hand answers `409 ROLE_FLAG_POLICY_MANAGED`; Studio shows it
  read-only; access export leaves it out. Publishable keys, pooled end-user roles and share links now screen every
  policy a role confers. **Upgrade note:** no manual step and no change in who has access. Policies from the old
  manual `backfill:role-policies` run (`legacy_role_flags_*`) are adopted when untouched. `backfill:role-policies`
  is now `verify` (post-check, must return no row) and repair; its `rollback` command is gone, because deleted managed
  policies come back. To undo the migration use the SQL in the header of `0088_role_flag_policies.sql`.
- Permission rows of one principal now merge in policy order (ancestors first, then `priority`), so `presets` and
  `validation` from a later policy reliably override an earlier one; the order used to follow the database's row order.
- **MCP `subscriptions/listen`** (revision 2026-07-28): a modern POST whose response is an SSE stream —
  `notifications/subscriptions/acknowledged` first, then `notifications/tools/list_changed` and
  `notifications/prompts/list_changed` for the types the client opted in to, each tagged with the subscription id;
  the server ends it after 5 minutes with the request's result. No event ids (the revision has no `Last-Event-ID`).
  `server/discover` reports `tools.listChanged` and `prompts.listChanged` on the site plane. The legacy `GET`
  stream is unchanged for 2025-06-18 clients (#347).
- **MCP prompt-list change notifications**: the event stream (`GET /api/v1/mcp`) also sends
  `notifications/prompts/list_changed` when the prompt list the caller is offered changes (a Site Skill activated,
  archived, shared or unshared, its listed arguments edited, an extension prompt added or removed), following the
  same rule as `prompts/list`. `initialize` now reports `prompts.listChanged: true` on the site plane. Stream ids
  issued before this change still resume (#345).
- **MCP revision 2026-07-28** on `POST /api/v1/mcp`, next to the legacy `2025-06-18`/`2025-03-26` (dual-era, same
  URL, same governance). A request whose `_meta` names `2026-07-28` is served statelessly: `server/discover`,
  `resultType` and `serverInfo` on every result, `ttlMs`/`cacheScope: "private"` on list results and on
  `resources/read` (`ttlMs: 0`). The `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers must match the body,
  or the request is refused with `400` / `-32020` before it is read; an unknown version is `400` / `-32022`.
  Requests without that `_meta` behave as before. See `docs/en/mcp/index.md` (#344).
- **MCP event stream**: `GET /api/v1/mcp` with `Accept: text/event-stream` opens the SSE half of Streamable HTTP
  (same auth and `contentOs.mcp` flag as `POST`). It sends `notifications/tools/list_changed` when the site's tool
  registry changes — `initialize` now reports `tools.listChanged: true` — and `notifications/progress` for a run
  that outlives a `tools/call` sent with `_meta.progressToken` (approval, execution, failure), to the caller that
  made it. `Last-Event-ID` resumes. The stream re-reads database state every 5 seconds and closes itself after
  5 minutes; it does not use a Durable Object, so it behaves the same on Workers and multi-node Docker. See
  `docs/en/mcp/index.md` (#347).
- **MCP prompt templates per site**: a Site Skill can declare `arguments` (`{{name}}` in the body). `prompts/list`
  lists them and `prompts/get` validates the client's arguments before interpolating — an undeclared, missing,
  non-string or over-long argument is refused and nothing is rendered. `audience: capability` shares an MCP-only
  prompt with callers that hold all of its required capabilities (API keys included); the default stays
  admin-only. `POST /api/v1/agent/skills/starters` (Studio: **Add starter prompts**) installs Planner, Writer,
  Translator, SEO and FactChecker prompts as drafts and never overwrites an existing skill. The stdio server
  forwards prompt arguments. Migration `0085_site_skill_prompt_arguments` adds two columns with constant defaults;
  existing skills keep their hash. See `docs/en/features/site-skills.md` (#345).
- **MCP resources** on `POST /api/v1/mcp`: `resources/list`, `resources/read` and `resources/templates/list` serve
  `lumibase://{siteId}/collections/{name}/schema`, `lumibase://{siteId}/items/{collection}/{id}` (field-masked by the
  caller's permissions) and `lumibase://{siteId}/constitution/active`. A resource read runs through the agent harness
  like a `tools/call`, so the token's capabilities, OAuth scopes, the kill switch and the per-site tool switch apply.
  Three read tools back them and also appear in `tools/list`: `getCollection`, `getItem`, `getActiveConstitution`.
  See `docs/en/mcp/index.md` (#344).
- **Studio data tables (#1256).** The collection table stores its sort, filters, columns and column order in saved
  views (user > role > global; opening a list never writes one). Headers sort by type with an `id` tie-breaker and
  `aria-sort`; columns are added, hidden and reordered by mouse or keyboard; a manual-sort collection gets an Order
  column with drag handles and Alt+↑/↓ (enabled under Data model → Display → Manual order); a search box and
  type-aware filter operators and inputs; relation columns (`author.name`, to-many with a count) read with the list
  request through `deep`. The other Studio list tables (users, roles, policies, API keys, collections, activity) share
  the sortable header. See `docs/en/features/bookmarks-presets.md`.
- **Sort and filter through a many-to-one relation** on item lists: `sort=author.name`,
  `filter[author.name][_starts_with]=Ad`, one level deep. The related collection's field and row permissions and the
  requested `publicationState` apply; an unreadable related field is refused with `403 FIELD_FORBIDDEN` before any
  query runs, exactly like a hidden field (#1256).
- **`GET /api/v1/activity?sort=`** sorts the activity log on the server (`created_at`, `user_id`, `action`,
  `collection`, `ip`, `-` for descending); the SDK's `client.activity.list` takes `sort` (#1256).
- **`settings.*` Change Feed events and a push transport** (#355). A write to a site setting now appends
  `settings.create` / `settings.update` / `settings.delete` to the Change Feed (`collection` `settings:site`, `itemId`
  = the key), from `POST`/`DELETE /settings`, the `upsertSetting`/`deleteSetting` agent skills and the dedicated config
  endpoints (upload policy, DAM, OpenAPI, preview, envelope encryption). Secret values never reach the outbox: fields
  named like a secret or a key, PEM blocks and URLs with credentials are stored as `[redacted]`. New
  `GET /api/v1/cdc/stream` serves the same feed over Server-Sent Events — cursor-resumable through `Last-Event-ID`,
  at-least-once, same filters, guard and retention as the pull API. `@lumibase/sdk` adds `followCdcEvents`, which
  streams and falls back to long-polling on its own. Consumers with an empty `collections` filter start receiving
  `settings.*` events.
- **Realtime across Docker replicas** (#354). The Node realtime hubs of all replicas (and worker processes) now fan
  out to each other, so a client on one replica receives mutations made on another: over Redis pub/sub when `REDIS_URL`
  is set, otherwise over Postgres `LISTEN/NOTIFY`. Each subscriber gets an event exactly once (node-id skip-echo),
  channels are per site, permission filtering runs on the receiving replica, and presence, field focus and soft locks
  are shared across replicas. While the transport is down, cross-replica publishes are dropped and counted, never
  buffered; after a reconnect each affected session gets one `resync` message so the client refetches. The Postgres
  transport sends messages over the 8000-byte `NOTIFY` limit by reference through the new table
  `lumibase_realtime_relay` (migration `0087`; re-apply `rls-policies.sql`) and needs a direct connection
  (`LUMIBASE_REALTIME_DATABASE_URL`, default `DATABASE_SYSTEM_URL` then `DATABASE_URL`). `GET /health` reports
  `realtime` and turns `degraded` while the link is down. New optional `LUMIBASE_REALTIME_TRANSPORT`
  (`auto`|`redis`|`postgres`|`memory`) and `LUMIBASE_REALTIME_CHANNEL_PREFIX`. Cloudflare (`SiteRoom`) is unchanged.
  See [Multiple Docker replicas](docs/en/features/websockets-realtime.md#multiple-docker-replicas).
- **Realtime: per-subscriber masking on fan-out** (#353). A studio realtime event now carries the item
  (`payload: { id, status, data }`) reduced to what the subscriber may read: the row rule is evaluated against the item
  before and after the write and the fields are masked with the REST read's own mask, per permission group. A
  subscriber who cannot see a row receives nothing for it (not even its id); a row that leaves a subscriber's view
  arrives as a data-free `delete`; encrypted fields are never sent. After a role, policy or permission change, sessions
  still on the old permission version get `PERMISSIONS_CHANGED` and are closed with WebSocket code `4403`
  (`RealtimeClient` reconnects by itself). New table `lumibase_realtime_permission_groups` (migration `0086`; re-apply
  `rls-policies.sql`). Before this, studio events were signal-only (`payload: null`) and were sent for every row of a
  subscribed collection regardless of row rules.
- **Identity service (`@lumibase/cms/identity`)**, a versioned facade (`IDENTITY_SERVICE_VERSION = 1`) for code
  that wraps the CMS: create, read, update and detach a site's identity pool; provision end users of that pool
  with or without a password, disable, enable, sign out everywhere, delete (soft) and hard-delete them; look them up by id or email.
  Every call is confined to the request's site and reuses core's existing checks, sessions, audit entries and auth
  events — no new auth behaviour. Nothing changes for a stock build. See
  `docs/en/architecture/platform-extension-points.md` → Identity service (#1241).
- **Trusted client-IP forwarding** for a login page or identity gateway in front of the end-user auth API: in
  process with `forwardClientIp(request, ip)` (`@lumibase/cms/identity`), or remotely with `X-LumiBase-Client-IP`
  signed by `X-LumiBase-Client-IP-Signature` (HMAC-SHA256 with the new optional `LUMIBASE_CLIENT_IP_FORWARDING_SECRET`,
  bound to method and path, 60 s). Every per-IP brake then keys on the end user, so one visitor behind the gateway
  cannot block the others. From any other caller the headers are ignored (#1250).
- **Identity service v2** (`IDENTITY_SERVICE_VERSION = 2`): `users.setInitialPassword(userId, { password, origin:
  'migration' })` gives an account its first password by compare-and-set and never overwrites one
  (`PASSWORD_ALREADY_SET`); `users.provision` is idempotent on `externalId` (`EXTERNAL_ID_TAKEN` for a conflicting
  email); the account view carries `externalId` (#1250).
- **Identity service v3** (`IDENTITY_SERVICE_VERSION = 3`, #1250): a suspension records its source
  (`suspendedBy`: `admin`, `directory_sync`, `anomaly`) and only that source lifts it — `users.enable(userId,
  { source })` now requires the source, another one is `SUSPENSION_SOURCE_MISMATCH`, and the admin route
  `PATCH /api/v1/users/:id` lifts only an `admin` suspension; `users.changeRole(userId, roleId)` changes the role of an
  account on the site to one without Studio access or admin bypass (audited, its access tokens end); the account view carries `emailVerified` and
  `emailVerifiedAt`. Migration `0081_account_state_signals` adds `suspended_by` (existing suspensions become `admin`)
  and `email_verified_at` (recorded by the verification link, an accepted invite, a completed reset, an emailed code or
  link, a Member Portal sign-in link, and a provider-verified social login; cleared by a trigger when the address
  changes); a second trigger keeps `suspended_by` NULL on accounts that are not suspended. The `updateUser` AI skill
  follows the admin route's suspension rules and reaches only members of its site. SCIM deactivation suspends as
  `directory_sync`, and SCIM `active: true` lifts only that source's suspension (any other stays; the resource reads
  `active: false` and the refusal is audited). The admin status write compare-and-sets on the status and source it read.
- **Impersonation guard**: an access token with an RFC 8693 `act` claim is refused the owner-only self-service routes
  (password, second factors, linked identities, sessions, consents, account deletion including leaving the Member
  Portal, data export) and minting or rotating an API key, with `403 IMPERSONATION_FORBIDDEN` (#1250). Auth hooks
  cannot add `act` or `may_act` (now in `RESERVED_TOKEN_CLAIMS`): impersonation tokens come from a trusted external
  issuer.
- **Feature gate seam and feature discovery endpoint (#1107).** A deployment that adds modules on top of the CMS can register `features` with `registerPlatformSeams()` to say which of them exist for a site. `GET /api/v1/system/features` (any authenticated principal of the site) returns the list; Studio gains two optional slots (`nav.sidebar`, `nav.more`, in `apps/studio/src/lib/feature-slots.tsx`) that render registered UI only for a listed feature. Nothing built in depends on the gate, and a source-level test keeps it that way. With nothing registered the list is empty, Studio makes no extra request and renders exactly as before; a gate that fails is read as "not enabled". See [Platform extension points](docs/en/architecture/platform-extension-points.md#feature-gate). No migration.
- **Tenant state guard seam (#1106).** A deployment entry can register `tenantState` with `registerPlatformSeams()` to put a site into `read_only` or `suspended` mode without deleting it. `read_only` serves safe methods and public delivery and answers every other request `403 TENANT_READ_ONLY` (sign-in, `/api/v1/me` and data export keep working). `suspended` answers the authenticated API `403 TENANT_SUSPENDED` (except sign-in and data export) and public delivery `404 TENANT_NOT_FOUND`, identical to an unknown site. Queue consumers and scheduled sweeps check the state before working for a site, on Docker and Workers, including the 2.5.0 members, ActivityPub and Content Environments ticks; WebFinger and ActivityPub are gated like other public surfaces (the inbox as a write). With nothing registered every site is `active`, nothing is looked up and no response changes; a guard that fails is treated as `active`. See [Platform extension points](docs/en/architecture/platform-extension-points.md#tenant-state-guard). No migration.
- **Entitlement checks for count dimensions (#1113).** With an entitlement resolver registered, the CMS asks it before creating a site (`sites`), adding an organization member (`seats`), adding a hostname (`hostnames`), accepting an upload (`storage.bytes`, TUS creation and presigned registration) and starting an agent run (`agent.runs`), passing what the organization holds as `current`. The count and the write run under one per-organization, per-dimension advisory lock, so two concurrent creations at `limit - 1` cannot both succeed. A refusal is `403 LIMIT_EXCEEDED` with `dimension`, `limit`, `current` and the resolver's optional `upgradeUrl`, the same on REST and on MCP tool results (GraphQL has no entry point for these); a resolver warning is relayed in `X-Lumi-Entitlement-Warning`. With nothing registered nothing is counted, locked or asked. See [Platform extension points](docs/en/architecture/platform-extension-points.md#count-dimensions). No migration.
- **Instance-plane provisioning of an organization with its first site (#1108).** `POST /api/v1/instance/organizations` creates (or links) the owner account, the organization, the `owner` membership, the first site with its roles and an optional free subdomain in one transaction on the system connection. It is gated by the new static credential `LUMIBASE_INSTANCE_TOKEN` (≥ 32 chars, compared in constant time): unset, the whole `/api/v1/instance` prefix answers `404`. A per-IP rate limit (`LUMIBASE_INSTANCE_RATE_LIMIT`, default 30/min, no off switch, fails closed) runs before the credential check and before any database statement. `Idempotency-Key` is required: a replay returns the stored result, the same key with another payload is `422 IDEMPOTENCY_KEY_REUSED`, and of concurrent requests for one slug exactly one commits. `organization.slug` is optional: without it the slug is derived from the name (suffixed when taken); a caller-chosen slug is used exactly and may not be a reserved name (`RESERVED_ORGANIZATION_SLUGS`). The credential is creation-only — no read, update or delete exists on the plane — and each provisioning writes an `instance_organization_provisioned` audit row in the same transaction, carrying `organizationId` and a non-secret fingerprint of the credential. ADR-013 §6 is amended accordingly (en+vi). Migration `0058_instance_provisionings` adds the receipt table `lumibase_instance_provisionings` (additive, no backfill; RLS forced with no policy — re-apply `rls-policies.sql` after migrating). See [ADR-013](docs/en/architecture/decisions/adr-013-organization-plane.md) and the [API spec](docs/en/api/hono-api-spec.md).

- **SDK auth client (`createAuthClient`, #1248)**: end-user authentication with a managed session in `@lumibase/sdk`. Sign-up, sign-in by password, email code, magic link, social (PKCE + `state` check) and passkey under `auth.signIn.*`; the second factor (`auth.mfa.verifyTotp`, `verifyRecoveryCode`, `verifyPasskey`, `sendEmailCode`/`verifyEmailCode`); enrolling and removing TOTP and passkeys; password change, forgot and reset; email verification; `signOut({ scope })` and `onAuthStateChange`. Sessions go through a pluggable storage (`localStorage`, memory, cookies, or your own), refresh ahead of expiry and once on a 401 with one refresh at a time per client and across tabs (Web Locks, then a storage re-read, so a rotated refresh token is never presented twice), sync across tabs over `BroadcastChannel` with a `storage`-event fallback (in a browser only: off on servers, where Node/Bun/Deno share one channel per process), and judge expiry on the server's clock. `auth.fetch` plugs into `createLumiClient`. New `verifyAccessToken(token, { issuer, audience, jwksUrl })` checks session tokens on your server with WebCrypto against the CMS's JWKS (keys cached by `kid`, rate-limited refetch, `none`/`HS*` refused, bounded skew). Thin React hooks (`@lumibase/sdk/react`) and Next.js middleware / server helpers (`@lumibase/sdk/next`, incl. `safeNextPath` for the post-sign-in redirect) are separate subpath exports; React and Next.js are optional peers. `legacyRest().auth.me()` is typed from `CurrentUser`; its `logtoId` field is kept as deprecated because the server still sends it. See `docs/en/sdk/auth.md`.
- **SDK hosted login and auth components (`@lumibase/sdk/oidc`, #1248)**: `createOidcClient({ issuer, clientId, redirectUri })` signs end users in through any OpenID Connect provider's hosted login page with the authorization code flow and PKCE S256 only (no implicit or hybrid flow). Discovery with an exact issuer match and `https` endpoints, single-use `state` and `nonce` (10 min), the RFC 9207 `iss` check, and the ID token verified through `verifyAccessToken`'s JWKS cache (asymmetric algorithms only, `aud`, `azp`, `exp`, `nonce`, `at_hash`). Refresh has the same safety as `createAuthClient` (single-flight, cross-tab lock and storage re-read, revoke-after-sign-out, backoff; cross-tab sync in a browser only); `signOut()` revokes the refresh token and uses RP-initiated logout when the provider offers it. Storage, crypto and the redirect are pluggable, so it runs in a browser, a Next.js client component and React Native / Expo (`openUrl` returning the auth session's URL). `@lumibase/sdk/react` adds `OidcProvider`, `useOidc`, `OidcCallback` and the prebuilt `<SignIn/>`, `<SignUp/>`, `<UserButton/>`, `<OrganizationSwitcher/>`: hosted login by default, embedded forms over `createAuthClient` with `mode="embedded"`, unstyled with an optional CSS-variables theme (`authThemeCss`), labelled and keyboard-operable, checked with axe-core; the organization switcher reads common org claims and renders nothing or plain text when there is nothing to choose. Also fixed in the unreleased auth client: the auto-refresh timer could fire just before the refresh margin and then never re-arm, and it now re-arms after any run that had nothing to refresh (a wall-clock step). Hardened before release: plain `http` endpoints are allowed only to a real loopback host (`http://localhost.evil.example` was accepted), `signOut()` drops the local session first, revokes the latest refresh token across tabs and gives up on revocation after 5 s, and `<OidcCallback/>` navigates by default only to a `returnTo` on the app's own origin. See `docs/en/sdk/oidc.md`.
- **Bot protection (captcha) for end-user auth.** A site can require a Cloudflare Turnstile token
  (`captchaToken` in the body) on `POST /auth/register`, `/auth/login`, `/auth/forgot-password`,
  `/auth/otp/request`, `/auth/magic-link/request` and `/auth/resend-verification`: site setting
  `auth.captcha`, Studio
  **Settings → Bot protection**. The token is checked before any account is read, so answers stay the
  same for known and unknown addresses. The secret is referenced by variable name only
  (`LUMIBASE_CAPTCHA_SECRET[_NAME]`), and a named secret is usable only by the sites listed in
  `LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES` (the unnamed one by every site unless
  `LUMIBASE_CAPTCHA_SECRET_SITES` narrows it). Each token is single use, and its action and hostname
  are checked.
  A provider outage follows the site's failure policy: `fail_open_with_stricter_limits` (default, a
  tighter per-IP limit) or `fail_closed` (`503 CAPTCHA_UNAVAILABLE`). `GET /auth/password-policy`
  returns the site key and actions as `data.captcha`, and the SDK takes `captchaToken`. Verification
  goes through the new `CaptchaVerifier` on the runtime (`c.get('runtime').captcha`) on Workers and
  Docker. Staff sign-in (Studio, desktop and mobile apps) is not challenged. See
  `docs/en/security/captcha.md` (#1261).
- **Generic OIDC / OAuth 2.0 social providers, configured without code.** A site admin adds any provider
  with `PUT /api/v1/admin/social-providers/{id}`: issuer + discovery URL or explicit endpoints, scopes,
  claim mapping (dot paths), PKCE (on by default), token auth method, and a client secret that is sealed
  or referenced as `env:LUMIBASE_OAUTH_<NAME>` (bound to the sites listed in `LUMIBASE_OAUTH_<NAME>_SITES`,
  or `*`). Presets for Microsoft, Facebook, LINE and Zalo
  (`GET /api/v1/admin/social-providers/presets`). ID tokens are checked for signature, `iss`, `aud`, `azp`,
  `exp`/`iat` (required), `nonce` and an allowed algorithm (never `none`); endpoints are SSRF-guarded and
  responses capped at 1 MiB. Identities are keyed per site and provider, so a generic provider can never
  assert a built-in's or another site's identity. A provider address is verified only on the provider's
  `email_verified` claim or the admin's explicit `trustEmail` (off by default), and a generic provider
  never links into an existing account automatically (sign in, then link); `emailOptional` providers
  create accounts without an address. Google, Apple and GitHub are
  unchanged. See `docs/en/security/social-login.md`.
- **Anonymous (guest) accounts** for the frontend realm, opt-in per site (`auth.anonymous`):
  `POST /api/v1/auth/anonymous` (rate-limited per IP, CAPTCHA token handed to the `beforeSignUp` hook)
  creates a short-lived account with a stable id; `/api/v1/me/anonymous/upgrade/email` (+ `/verify`)
  or linking a social provider upgrades the same account in place. Upgrading into an address another
  account owns is refused without revealing it; guests cannot change credentials, enrol second factors,
  create API keys or export data; expired guests are removed by an hourly job. SDK: `signInAnonymously`,
  `anonymousStatus`, `startAnonymousUpgrade`, `verifyAnonymousUpgrade`. See
  `docs/en/security/anonymous-accounts.md`. Migration `0084_generic_oidc_anonymous` (additive).
- **SDK sign-in for apps (`auth()`)**: `createLumiClient({ url, siteId, token: '' }).with(auth())` adds `lumi.auth.register`, `verifyEmail`, `login` (with the second-factor step: `verifyTotp`, `sendEmailOtp`/`verifyEmailOtp`), `refresh`, `logout`, `forgotPassword`/`resetPassword`, `currentUser` and `passwordPolicy`. Sign-in adopts the session on the client, so later calls run as the user and refresh on a 401; each method is also a plain command. The client gains `setSession()`, sends no `Authorization` header while it has no token, and `with()` now keeps every earlier plugin's members in the type. A `401` from a sign-in route (wrong password, wrong code) no longer makes the client refresh and send the request again or call `onUnauthorized`, and a silent refresh that finishes after `setSession()` no longer overwrites the newer session. `auth.logout()` without an argument revokes the refresh token the client holds, now readable as `client.refreshToken`.
- **`VOYAGE_API_BASE_URL`**: Voyage embeddings and rerank can use a key issued by MongoDB Atlas (`https://ai.mongodb.com/v1`). Only that host and `api.voyageai.com` are accepted, and the Atlas endpoint is its own egress destination (`mongodb-atlas`), so an existing `voyage` transfer grant does not cover it.

- **`lumibase migrate mongodb`**: migrate MongoDB-backed content (Payload CMS, older Strapi, custom apps) from a
  directory of `mongoexport --jsonArray` files (`--dir`) or a live database (`MONGODB_URI` + `--db`), with the schema
  inferred from the documents, ObjectId references as links, upload collections as files, and rich text or nested
  objects kept as JSON with a warning. See `docs/en/features/content-migration.md`.
- **Hosted auth pages** for sites without a web frontend (desktop and mobile apps). The site setting
  `auth.hostedPages` (`{ enabled, returnUrl?, appName? }`) makes the verification and password-reset
  emails link to `GET /api/v1/hosted-auth/verify-email` and `/reset-password`, served on the site's own
  domain or free `*.lumibase.dev` subdomain. The pages call the existing public `/auth/*` endpoints, and
  `returnUrl` may be an app URL scheme (`myapp://…`) to reopen the app afterwards. See
  `docs/en/security/user-management.md` §4h.
- **Studio: visual icon picker for collections.** The Icon field of Data model → New collection is now a
  searchable grid of every lucide icon instead of a text box. It still stores the icon name (`newspaper`);
  an existing name lucide does not know is kept and marked "unknown icon". The icon catalogue loads in its
  own chunk only when the picker is shown (#1181).
- **Retrieval evaluation: experiment E7 (MongoDB Atlas Vector Search).** `eval:retrieval` gains `E7`
  (hybrid) and `E7v` (vector-only ANN), the analogues of E5 and E4, on an eval-only store with the same
  embeddings as pgvector. Needs `MONGODB_URI`; the runner creates the Atlas indexes and drops its data.
  Evidence for ADR-016 R06 only — MongoDB is not a production datastore.

### Changed
- **Docker: RustFS replaces MinIO as the bundled object storage.** MinIO's
  community images can no longer be pulled (`minio/minio` and `minio/mc` are
  gone from Docker Hub), so `docker compose up` failed on a fresh machine. The
  `minio` and `minio-init` services are now `rustfs` (`rustfs/rustfs:1.0.7`) and
  `rustfs-init` in every Compose file, and `S3_ENDPOINT` /
  `IMGPROXY_S3_ENDPOINT` inside the network are `http://rustfs:9000`.
  `MINIO_API_PORT` and `MINIO_CONSOLE_PORT` still work; `RUSTFS_API_PORT` and
  `RUSTFS_CONSOLE_PORT` take precedence. **Upgrade step:** RustFS starts with a
  new, empty volume (`rustfsdata`), so copy existing media as described in
  `docs/en/deployment/docker.md` ("Moving media from MinIO to RustFS"), and
  change `S3_ENDPOINT` if your own overrides point at `http://minio:9000`. The
  old `miniodata` volume is not removed.
  `rustfs-init` now also creates the `lumibase-backups` bucket (`S3_BACKUP_BUCKET`)
  that `docker/scripts/backup.sh` and the backup guide write to.
- **Docker production: object storage no longer runs with `minioadmin`.**
  `docker-compose.prod.yml` passed the operator's `S3_ACCESS_KEY` / `S3_SECRET_KEY`
  to imgproxy only, so the bundled storage, its init job and the CMS kept the
  well-known development pair. All four now use the operator's pair, Compose
  refuses to start while either key is unset, and the RustFS console is off in
  production. **Upgrade step:** set `S3_ACCESS_KEY` and `S3_SECRET_KEY` in
  `docker/.env` before `up -d`; when copying media from MinIO, use the
  per-side credentials shown in `docs/en/deployment/docker.md`.
- **Docker monitoring overlay:** the `pg-backup` service listed S3 settings with
  `minioadmin` that its image never reads (it backs up to the `backupdata` volume
  only). They are removed; use `docker/scripts/backup.sh` for an off-site copy.
- `GET /api/v1/mcp` no longer answers `405`: it opens the MCP event stream. Without `Accept: text/event-stream` it
  answers `406 NOT_ACCEPTABLE`; an organization key still gets `405`. Self-hosted reverse proxies must pass
  `text/event-stream` through unbuffered (the response sets `X-Accel-Buffering: no`) (#347).
- **Sign-in answers for end users of a site's own identity pool** (#1250): a locked account is answered exactly like a
  wrong password (`401 INVALID_CREDENTIALS`, same work and body) instead of `423 ACCOUNT_LOCKED`; staff and default-pool
  accounts are unchanged. A wrong second factor (TOTP, recovery code, email code, passkey) no longer spends the MFA
  challenge: each challenge allows 5 attempts, and a right answer spends it. A password-only access token, and its
  renewals, carry `amr: ["pwd"]`.
- **Sign-in and session lifetime** (#1250): a registered account that has not verified its email yet gets
  `403 ACCOUNT_NOT_VERIFIED` after the right password (a suspended one keeps `ACCOUNT_DISABLED`). An access token is
  never valid past its session: its lifetime is capped at the expiry of the refresh token it is minted with.
- **Frontend access tokens now live 15 minutes (was 30 days).** The default `FRONTEND_SESSION_TTL` for the `frontend` (end-user) realm is `15m`, so a service that verifies tokens locally from `/.well-known/jwks.json` sees a sign-out or a revoked session within 15 minutes instead of up to 30 days. Users are not signed out more often: the refresh token (`FRONTEND_REFRESH_TTL`, still `90d`) renews the access token silently, which the SDK and Studio already do on a `401`. The Studio (`studio`) realm is unchanged (`12h`). `FRONTEND_SESSION_TTL` is now validated: `60` seconds to `30d`; the Node server refuses to start on any other value (`Invalid session configuration`), Workers log it and use `15m`. **Operators who need the old behaviour set `FRONTEND_SESSION_TTL=30d`.** An identity pool's `accessTtlSeconds` still only shortens the lifetime, so a pool value above `900` has no effect under the new default. Upgrade notes: access tokens issued before the upgrade keep their own `exp` and stay valid until it passes (no forced sign-out); during the 30 days after the upgrade, a signing-key rotation must wait that long or accept that those older tokens are rejected and renewed. See [User management §3 (token audiences) and §4d](docs/en/security/user-management.md).
- **Refresh grace window (frontend realm).** `POST /auth/refresh` no longer revokes a subscriber session when the same client presents a refresh token it rotated a few seconds ago (two tabs without Web Locks, two serverless Next.js instances): within `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` (default `10`, `0` = off, at most `60`) it answers with the same successor refresh token and an access token for the same session, once per rotation. It applies only when the token was retired by a rotation, its successor is in the same family and still unused, and the request carries the same `User-Agent`; outside those conditions reuse detection revokes the family exactly as before, a sign-out in progress wins (the successor row is locked first), and the window is measured with the database clock. Every grace answer writes an audit row `refresh_grace_used` and publishes the new auth event `session.refresh_grace` (user and session ids, realm, rotation age, keyed per-site User-Agent hash; no token, IP or raw User-Agent) to flows and the change feed. The staff (`studio`) realm keeps strict reuse detection unless `STUDIO_REFRESH_REUSE_GRACE_SECONDS` (`0`–`60`, default `0`) opts in. The successor's secret is derived with HMAC-SHA256 under a purpose subkey of `JWT_SECRET`, so it is never stored. Migration `0083_refresh_grace` (additive, nullable `grace_used_at` on `lumibase_refresh_tokens`; the previous version ignores it, so a rolling upgrade is safe).
- **CMS: Hono 5.** `apps/cms` moves from `hono` 4.13 to `^5.0.1`. No API or response changes. `c.req.json()`
  now returns `unknown`, so the four handlers that read fields from an unparsed body
  (`POST /api-keys`, `POST /auth/verify-email`, `PUT /collections/:name/fields/:field`, `POST /collections/diff`)
  state the body type. None of the other v5 breaking changes apply: the CMS uses no runtime adapter
  from `hono/*` (Node serving is `@hono/node-server`, which supports v5), no signed cookies, no `app.mount()`,
  and no route shape v5 rejects. A non-`Error` value thrown in a handler now reaches the error handler
  as a 500 instead of escaping `app.fetch()`. The starters and examples stay on `hono ^4`.
- **Release:** a tag release now applies the database migrations to production before it deploys the CMS Worker. The new job `migrate-production-database` runs the published image's migrator over SSH through `scripts/release/production-migrate.sh`, which dumps the database before applying anything. The Worker deploy waits for that job and does not run if it fails. Set-up: `docs/en/deployment/cloudflare.md`, section Production database migrations.

### Removed
- **`POST /api/v1/users/:id/impersonate`** and the SDK's `users.impersonate`: a mock that returned a token nothing
  accepted (#1250).
### Security
- **An anomaly lock no longer confirms the password of an end user in a site's own pool.** With `anomalyAction: "lock"`
  the sign-in answered `423 ANOMALY_LOCK` only when the password was right. A pooled account now gets the same
  `401 INVALID_CREDENTIALS` as a wrong password; the account is still locked and its owner still gets the recovery
  email. Staff and accounts in the default pool keep the `423` (#1252).
- **Bounded machine translation, agent dispatch and flow tools.** DeepL, shared by every site on an instance, had no
  budget: every DeepL call (`/api/v1/tm/translate`, `/tm/translate-item`, locale generation, the `translate` Flow
  operation) is now charged to a per-site budget before it is sent (`MT_SITE_REQUESTS_PER_HOUR`,
  `MT_SITE_CHARS_PER_DAY`, `MT_PRINCIPAL_REQUESTS_PER_HOUR`; a site may only tighten them in its
  `machineTranslation` setting, each field read on its own; fails closed). An item translation is sized and
  reserved against that budget before its first paid call, batched per DeepL request and kept for 24 hours in an
  exact-match result cache (never translation memory, never fuzzy-matched), so a retry or repeat never pays twice; an
  empty DeepL answer fails only its text; background work gets at most half the budget, and one user or API key at
  most `MT_PRINCIPAL_CHARS_PERCENT` (default 50) of the site's daily characters (a job that fits the share but not
  today's remainder is a `429` with `Retry-After`; one larger than the whole share is a `429` without it, asking to
  split the job or raise the share); the
  cache key includes the LLM model, and its reads and writes run concurrently. Invalid `machineTranslation`
  settings are refused on write and read as `0`. `/api/v1/tm` refuses
  publishable API keys and frontend sessions (`403`) and now requires the `lumibase_translation_memory` and
  `lumibase_machine_translation` permissions; it caps a text at 20,000 characters and an item translation at 500
  texts / 100,000 characters (`413 MT_REQUEST_TOO_LARGE`); fuzzy lookups rank each text's candidates by a cheap bound
  and compare best-first within a per-request cell budget (lengths in code points; recall equal to a full scan up to the per-text candidate limit, measured exact
  on 100–5,000 entries with 100 texts per request; above it, e.g. 20,000 or 50,000 entries, a near match closer in
  length than the limit can be missed and the lookup reports `limited`, never a silent miss; an indexed similarity
  search is the follow-up; a locale suggestion approved on its own is stored as `human` and matches fuzzily, one approved
  through `decide-bulk` stays `mt`;
  `meta.limited` when a budget cuts one short, exposed by the SDK's `tm.lookupWithMeta` and shown in Studio; threshold
  floor 50) and a site holds at most `TM_MAX_ENTRIES_PER_SITE` entries (`409 TM_FULL`).
  Locale generation jobs no longer pay again for values that already have a suggestion, pause (progress kept) when
  a budget refuses, fail a single value that can never fit instead of the whole job, rotate fairly across sites and
  cancel immediately while paused; one site's failing job no longer aborts the tick. Studio surfaces Learn-TM failures
  (`TM_FULL`, `403`) and gates the translation-memory page, menu and suggestions on the permissions.
  Reconciler dispatch has one time budget per tick across all database passes, advances at least one goal per
  visited site and counts work it leaves behind (`lumibase_agent_dispatch_deferred_total`); a repeatedly deferred
  goal backs off (from the run's finish, jittered, filtered in SQL, capped at one hour) and is never blocked for it:
  it resumes on its own, its streak is visible as `metadata.deferredStreak` / `deferredUntil` and in
  `lumibase_agent_goal_deferrals_total`, and a human retry clears the backoff; a site whose dispatch pass fails is
  counted (`failedSites`, `lumibase_agent_dispatch_site_failures_total`); reconciler runs are admitted through the `agent.runs` entitlement. The agent write budget is
  an atomic shared counter per scope and per site with platform ceilings (`AGENT_MAX_WRITES_PER_MINUTE` 600,
  `AGENT_SITE_MAX_WRITES_PER_MINUTE` 1200) that a run's `maxWritesPerMinute` may only lower; a missing or invalid
  value no longer means unlimited. A write the budget denies on a synchronous path (Copilot, MCP) settles its run as
  `cancelled` / `deferred` at once; every harness (REST, MCP, chat and flow workers) reads the ceilings from the
  deployment env, so Workers bindings apply. Agent writes require the shared counter (Redis / `PAGEVIEW_COUNTER`) and
  fail closed without it.
  The SSRF guard refuses IPv4-mapped / -compatible / 6to4 / NAT64 / Teredo IPv6 forms of private addresses, the
  reserved IPv4 ranges (CGNAT, `0/8`, benchmarking, multicast) and trailing-dot hosts; every guarded outbound call
  resolves the hostname, refuses a name that does not resolve and on Docker/Node connects only to the addresses it
  checked (DNS rebinding); redirects are followed by hand with the check on every hop (at most 5; a cross-origin
  hop, meaning any change of scheme, host or port including `http`→`https` and apex↔`www.`, drops Authorization,
  Cookie and Proxy-Authorization, exactly as fetch does). On Docker/Node the request is undici's `fetch` over a
  per-request connection pool that may only connect to the vetted addresses, so a malformed status (`HTTP/1.1 999`) no
  longer crashes the process and default headers, decoding and timeouts match `fetch`; the transport also keeps an
  unread response body alive across garbage collection, sends a `FormData` body as multipart, and refuses a literal-IP
  URL that is not among the vetted addresses. Metadata addresses are compared by bytes; ECS `169.254.170.2`, EKS Pod
  Identity `169.254.170.23` / `fd00:ec2::23`, Azure `168.63.129.16`, Oracle `192.0.0.192` and GCP `fd20:ce::254` join
  the metadata set, which is refused with its embedded IPv6 forms (mapped, compatible, NAT64 including
  `64:ff9b:1::/48`, 6to4, Teredo) even inside an allowlisted range; `OUTBOUND_ALLOW_PRIVATE_HOSTS` fails startup on an
  entry naming a metadata address or host, malformed IPs, leading-zero octets (`010.0.0.1`) or prefix lengths
  (`/08`; IPv6 groups such as `fd00::0001` are
  unaffected), IPv6 zone ids, TLD wildcards (a two-label rule, not a public-suffix list) and CIDRs with host bits. The Flow `http` step reads at most 1 MiB; extension bundle verification, the sandbox
  bundle download and extension `ctx.fetch` go through the same guard with timeouts and streaming caps, and an MCP
  tool timeout aborts its requests. On Cloudflare Workers the guard applies its literal URL checks only: Workers has
  no DNS API and no way to choose the connect address. Unattended flow runs are capped per flow and per site
  (`FLOW_RUNS_PER_MINUTE`, `FLOW_SITE_RUNS_PER_HOUR`, and `FLOW_SITE_SCHEDULED_RUNS_PER_HOUR` for schedules), so a
  flow that triggers itself stalls; a refused event or scheduled run is re-enqueued to a later window and, if it
  still cannot run, recorded as a `skipped` run (one row per flow, hour and refusal code, written by a
  deterministic-id upsert) and counted in `lumibase_flow_run_refusals_total`; a run whose accounting is still
  unavailable on the queue's last delivery is recorded the same way instead of vanishing into the dead-letter queue; a run has a 5-minute active-execution budget that sleeps do not consume
  (`FLOW_RUN_MAX_ACTIVE_MS`) and a graph has at most 200 nodes. **Upgrading:** `168.63.129.16` (Azure wireserver) and the other new metadata
  addresses are now refused, and an `OUTBOUND_ALLOW_PRIVATE_HOSTS` entry that is malformed, uses a leading-zero
  octet or prefix length or a zone id, or names a metadata address or host now stops the server at startup; a flow or
  extension request that relied on `Authorization` or `Cookie` surviving an `http`→`https` or apex↔`www.` redirect
  must target the final URL; a stored `maxWritesPerMinute` above `AGENT_MAX_WRITES_PER_MINUTE` is clamped to the ceiling; a site that sent more than the
  defaults to DeepL, or a flow that ran more than 60 times a minute, now gets `429`; migration `0093_translation_permissions_backfill` grants the two
  translation permissions to every policy with content `update` (and TM `delete` with content `delete`), live within
  ~60 s; other principals get `403` on `/api/v1/tm` until granted; `MT_PRINCIPAL_CHARS_PERCENT=100` restores the old
  per-user character behaviour; `translate-item` results drop `memory.notSaved` and add `cached` and `failed`; an existing `machineTranslation`
  setting with a string, negative or fractional field now reads as `0` (that limit switched off) until it is fixed —
  list such sites with `SELECT site_id, value FROM lumibase_settings WHERE key = 'machineTranslation' AND CASE WHEN jsonb_typeof(value) <> 'object' THEN true ELSE EXISTS (SELECT 1 FROM jsonb_each(value) f(name, v) WHERE f.name IN ('requestsPerHour','charsPerDay','principalRequestsPerHour','principalCharsPercent') AND CASE jsonb_typeof(f.v) WHEN 'null' THEN false WHEN 'number' THEN f.v::numeric < 0 OR f.v::numeric <> trunc(f.v::numeric) ELSE true END) END`;
  migration 0093 grants only to policies that existed when it ran and had `update` on a real collection, so a policy
  created later, or one whose only `update` is on a pseudo-collection, needs the grant from the Translation group of
  the Access screen; locale suggestions approved unedited before this version are `mt` entries and stay exact-only
  until their origin is set to `human`; on Docker an internal service reached by
  name (`http://n8n:5678`) from a flow `http` step or extension, or any destination in `100.64.0.0/10`, must be
  listed in `OUTBOUND_ALLOW_PRIVATE_HOSTS` (CDC webhooks, revalidation, commerce and federation already refused
  hostnames resolving to RFC 1918 addresses).
- **Reranking is charged to a per-site budget.** A governed-retrieval rerank call reached the paid provider without any quota, unlike generation and embedding. Every rerank call is now charged before it is sent (`services/rerank-quota.ts`): `AI_SITE_RERANK_REQUESTS_PER_HOUR` (default 1000) and `AI_SITE_RERANK_TOKENS_PER_DAY` (default 5,000,000 estimated billed tokens, counted as query tokens × documents + document tokens and settled with the provider-reported usage); the `aiRerank` site setting (`requestsPerHour`, `budgetPerDay`) can only tighten them, `0` turns reranking off, and accounting that is unavailable refuses the call. A refusal makes no provider call and returns the engine's order with `degraded: rerank-quota`. One call sends at most 100 candidates and a query of at most 2000 characters. A provider failure during rerank answers in the engine's order too (`degraded: rerank-failed`, charge kept), is logged with its status and counted in `lumibase_ai_rerank_failures_total{reason}`; a rerank call times out after 10 seconds. New metric `lumibase_ai_rerank_refusals_total`. **Also changed for `aiGeneration` and `aiEmbedding`:** each field of a site quota setting is now read on its own, and a field that is present but invalid reads as its tightest value (`0`, `1` for `maxConcurrent`) instead of discarding the whole setting, which silently dropped a valid `0` kill switch next to a typo; every generic settings writer (`POST /settings`, the `upsertSetting` skill, config import, restore) now refuses such a value with `400 SETTING_INVALID`. **Upgrade note:** a row written before this release with a non-integer field (for example `"100"` as a string) now reads as `0` and switches that feature off for the site; find such rows with `SELECT site_id, key, value FROM lumibase_settings WHERE key IN ('aiGeneration', 'aiEmbedding', 'aiRerank') AND (jsonb_typeof(value) <> 'object' OR EXISTS (SELECT 1 FROM jsonb_each(value) f WHERE jsonb_typeof(f.value) <> 'number' OR f.value::text !~ '^[0-9]+$'));` and rewrite them with whole numbers. No migration; no production caller enables reranking today (content assist does not), so this closes a latent path. See [Governed retrieval](docs/en/features/governed-retrieval.md).
- **Co-editing: field permissions inside a session** (#916, epic #854). A rich-text field with a sensitivity
  class (`classification` other than `none`) was still co-edited when it was not encrypted (`internal`): the check
  read a property that does not exist. It is now refused like encrypted fields. When a field is encrypted or
  classified after people co-edited it, its co-editing documents — the value and its history in clear — are removed
  in that request and by the hourly sweep (`coedit.purged` in the activity log). A permission change now reaches open
  co-editing sessions within 10 seconds instead of at the end of the one-minute grant (`doc.error` with
  `DOC_GRANT_RENEW`). A refused co-editing write is recorded (`coedit.denied`). No migration, no new setting.
- **Social sign-in requires an enrolled second factor.** `POST /auth/social/exchange` issued a full session (`amr: ["fed"]`) to an account that had a TOTP or passkey, and automatically linked a new provider identity to an existing account on a provider-verified email, so the second factor was not asked for. It now answers such an account (and every account on a site whose `auth.frontendMfa.mode` is `required`) with the password sign-in's `mfa_required` challenge — same body, token, 5-minute TTL, single use and verify endpoints — and the session opened after the factor has `amr: ["fed", <factor>]`. An automatic link is written only after the factor is verified. Linking a provider from the account (`POST /me/identities/{provider}/link`) takes a fresh `code` / `recoveryCode` / passkey proof when a factor is enrolled (`401 SECOND_FACTOR_REQUIRED` otherwise; passkey ceremony at `POST /me/identities/passkey-options`), and `complete` refuses a flow started without one (`403 STEP_UP_REQUIRED`). Accounts without a factor are unaffected. Clients that call `exchange` must handle the challenge as after a password; `@lumibase/sdk` adds `startSocialSignIn` / `exchangeSocialCode` returning the same `LoginResult` as `login`. See `docs/en/security/social-login.md` §2a.
- **The emailed code no longer stands in for an enrolled TOTP or passkey.** `POST /auth/email-otp/send` and `/auth/verify-email-otp` accepted any frontend challenge on a site that offers the emailed code, so a challenge whose `methods` were `["totp"]` could be finished with a code sent to the account's mailbox — after a social sign-in, often the mailbox the provider had just proved. Both endpoints now answer `403 MFA_NOT_SUPPORTED` unless `email_otp` is a method the challenge could offer (nothing enrolled; after a social sign-in, any passkey counts).

### Fixed
- **Studio: Settings → Encryption and the security audit log work again.** Both called the API without the session token
  and the site header, so the server refused every request; the encryption page could not show or change envelope mode.
  The password rules on the Security page now follow the instance policy instead of the built-in default.
- **Invitation links work in a browser that has never opened the site.** The accept page sent no site, so the server
  answered `X-Lumi-Site header is required` and an invited teammate could not set a password or join, unless a proxy
  or the site's own domain named the site. The page now names the site of the invitation and signs in there.
- **Studio: publishing no longer looks like someone else's edit.** After Publish or Unpublish the item editor said a newer
  version had been saved by someone else. A version that changes nothing in the form is now followed silently.
- Studio: the organization key and site id fields check their format again; their patterns were invalid in browsers that
  compile them with the `v` flag, which skipped the check.
- **Settings events arrive in the order the settings were written.** A `settings.*` Change Feed event was published
  after the response, so two quick writes to one key could reach consumers swapped and leave them on the older value.
  The write now waits for its event (#1317).
- **MCP streams resume after a disconnect that came before the first notification.** The resume cursor was sent as a
  bare `id` line, which SSE parsers drop, so a tool or prompt change made while the client was away was missed. A quiet
  stream now opens with a `cursor` event that has an `id` and empty `data` (#892).
- **Redis cache on Docker: concurrent first requests share one connection attempt.** While the first connection was
  opening, every other command failed at once, so a cold replica could answer a shared-counter check as unavailable
  (#1252).
- **Presigned uploads are accepted again** (v2.2.1 through v2.5.2). `PUT /api/v1/files/upload/:key` on a URL from
  `POST /api/v1/files/presigned-url` was always refused with `400 UPLOAD_UNSAFE_FILENAME (path_traversal)`, and
  `POST /api/v1/files` refused every `filenameDisk`: the upload guard checked the whole site-scoped key
  (`sites/<siteId>/files/…`) as a filename. A key is now checked as a key (`validateUploadStorageKey`: no control or
  bidi character, `..`, `\`, leading `/` or empty segment) and its basename as the filename; `filenameDownload` is
  still checked as a filename, and the MIME, extension and content checks are unchanged. Studio (TUS) was not
  affected; the SDK's `files.getPresignedUrl` flow and direct API clients were.
- **Config import `replace-managed` now deletes the collections its diff reports.** A managed collection missing from
  the manifest was shown as a deletion in the dry run but kept on apply. It is now deleted, still only with
  `allowDestructive`.
- MCP `serverInfo.version` now reports the release version on both transports. The HTTP endpoint answered a
  hardcoded `1.0.0` and the stdio server `0.9.0`, whatever was deployed (#361).
- **Co-editing in the Studio item editor** (#917, epic #854). A co-edited rich-text field became read-only for the
  second editor as soon as the first one typed, because the soft lock of editorial UX applied to it; co-edited fields
  are now exempt from soft locks, and the "also working on this item" banner says which fields merge. Remote carets
  had no styles (the name label sat inside the text and pushed it apart); the caret is now a thin line with the name
  above it. When the realtime socket never opens (8 s), rich-text fields fall back to the normal save with its
  optimistic lock; when it drops mid-session the field keeps merging over HTTP every 5 s and says so.
- Item lists sorted by the manual-order column (`sort=sort`) now break ties by creation time and id, so paging through
  items that share a `sort` value shows each one exactly once (#1256).
- Saving a user's default list view now removes that user's older default rows for the collection, left over from
  when Studio inserted a new default on every change. The newest one already won, so nothing visible changes (#1256).
- **Backend templates and relation fields in Studio.** A template installed under a prefix or a name map now points its relation pickers and relation displays (`options.collection`, `displayOptions.collection`) at the renamed collections; before, a prefixed install offered the items of the unprefixed collection. The many-to-one picker shows the name of a saved value at once, including a value that is not on the first page of options; it showed the first characters of the id until it was opened. Item forms and list headers show a field's label when it has one. In a collection that has its own `status` field, the list names the system column `publication`, so the two are told apart. Install a template again to get the corrected picker targets: installed backends are not changed.
- **Official backend template `wordpress-alike` 1.0.1** replaces 1.0.0 in the bundle. Its relation fields use the `relation-m2o` picker and the `relation` display; 1.0.0 declared `select-dropdown-m2o`, an interface Studio does not have, so those fields were a text box holding an id. Collections, fields, relations and the demo pack are otherwise the same. Requests that name `version: "1.0.0"` of the official template now answer not found: use `1.0.1`. A backend installed from 1.0.0 is not changed; set the interface of its relation fields in Data model, or install 1.0.1 under a prefix.
- **SCIM writes are audited again.** Each successful SCIM write was logged with `user_id = 'scim'`, which fails the
  foreign key to accounts, so no SCIM write was ever recorded. The actor is now in the payload (#1250).
- **Retrieval eval runner**: with a real embedder, every query embedding was refused by the site quota (the runner has no quota accounting), so vector and hybrid strategies silently measured the lexical fallback. The runner now uses the resolved query embedder and stops on an unembedded semantic query. First real E7 tuning run recorded in ADR-016 R06.
- **Astro starter: `css-what` raised to `^8.1.0`.** `astro` reaches `css-what@7` through `svgo`, which three
  moderate advisories cover ([GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4),
  [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942),
  [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff)), and no `astro` or `svgo` release
  carries the fix yet. The template now declares the override for both npm and pnpm, so `npm audit` and
  `pnpm audit` are clean on a new project. Projects already created need the same override in their
  `package.json` and a reinstall.
- **Astro starter: `css-select` raised to `^7.0.0` and `domutils` to `^4.1.0`.** Same path as `css-what`
  (`astro > svgo`), for six `domutils` advisories, two of them high. `npm audit` and `pnpm audit` are clean on a new
  project again; projects already created need the same overrides.

- **Studio: "Agent request failed: 401" once the access token expired.** The Agent Harness page, Mission Control and several Settings, Automation, Presets, Insights and content version screens called the API with a bare `fetch` and the stored access token. When that short-lived token expired they failed with 401 while the rest of Studio kept working. They now go through the shared Studio client (new `studioFetch` helper), which refreshes the token and retries once, and signs out only when the refresh fails too.

- **Site domains stopped resolving after a day.** The host → site cache entry of a custom domain or free
  subdomain expired after 24 hours and nothing rewrote it, so the domain stopped routing to its site. The
  entry no longer expires (it is deleted with the domain). If it is missing from the cache, the domain is
  found again in `lumibase_site_domains` on the default database, within a per-IP lookup budget; unknown
  hosts are cached as unknown for a minute. A refill that read the database before a domain was deleted or
  moved to another site is taken back instead of restoring the old mapping (per-host generation counter).

- **A site could claim a platform host as its free subdomain.** Labels such as `api`, `studio`, `docs`
  and `www` (`RESERVED_SUBDOMAIN_LABELS`) and the hosts of `LUMIBASE_PUBLIC_URL` / `LUMIBASE_STUDIO_URL`
  are now refused when a domain is created, and host routing ignores them even if an older row exists.

### Changed (database routing)
- **`lumibase_site_domains` is control plane.** With a database resolver registered (#1110), the domains
  routes now read and write site domains on the default database, where the hostname lookup reads them.
  A deployment that already routes sites must copy those sites' `lumibase_site_domains` rows to the
  default database: `pnpm -F @lumibase/database copy:site-domains` (dry run by default, `--apply` to
  write; see `docs/en/architecture/platform-extension-points.md`, "Moving site domains to the default
  database"). Hosted auth pages accept `?site=` only on a shared host (`LUMIBASE_PUBLIC_URL`,
  `api.<free suffix>`, the other platform hosts, `localhost`).

### Migrations
- `0081_account_state_signals` through `0093_translation_permissions_backfill` (13). All add tables or columns, or
  backfill data. `0092_cdc_occurred_at_millis` rewrites the Change Feed outbox tables under a lock, which is short
  because retention keeps them small.

## [2.5.2] - 2026-12-23

### Version
- `v2.5.2`

### Date
- `2026-12-23`

### Highlights
- Security release. Upgrade from any earlier version; there is no migration.

### Security
- **Insights panel queries read only what the caller may read ([GHSA-5p98-q9gx-frh9](https://github.com/khuepm/lumibase/security/advisories/GHSA-5p98-q9gx-frh9), High; affects 0.11.0–2.5.1).**
  `POST /dashboards/:id/panels/preview` and `/panels/:panelId/data` aggregated every item of any collection on the
  site, so a site member without `read` on a collection — a self-registered subscriber included — got its raw field
  values back as `groupBy` labels. A panel query now needs `read` on the collection (`403 FORBIDDEN`), applies the
  same row rule as `/items`, and may name only the fields that permission exposes (`400 INVALID_FIELD`). Creating,
  editing and deleting dashboards and panels now needs Studio access. Reported by EQSTLab.
- **A member-portal magic link no longer signs in or adds an account that reaches beyond the site ([GHSA-5w6p-c3mm-h248](https://github.com/khuepm/lumibase/security/advisories/GHSA-5w6p-c3mm-h248), Medium; affects 2.5.0–2.5.1).**
  `POST /portal/magic-link/verify` opened a `frontend` session for, and added as a subscriber, an organization owner
  or member, a member of another site and, with `LUMIBASE_DB_RLS=enforce`, staff of another site, because the
  "subscriber-only" check ignored organization membership, accepted other sites' subscriber memberships and read
  memberships through the site-scoped request db. The check now reads with the system db, and outside a site identity
  pool a magic link opens only an account that belongs to this site alone and to no organization; any other account
  gets `409 PASSWORD_LOGIN_REQUIRED` and is not added to the site.

### Upgrade notes
- Insights: clients that query panels need `read` on the panel's collection and may group or aggregate only fields
  that permission exposes; dashboard and panel writes need Studio access.
- Member Portal: an organization member or a member of another site who used a magic link on a site outside an
  identity pool now signs in with a password instead (`409 PASSWORD_LOGIN_REQUIRED`). Memberships added by a magic
  link before this release are not removed; review them under Members if needed.

### Migrations
- None

## [2.5.1] - 2026-12-19

### Version
- `v2.5.1`

### Date
- `2026-12-19`

### Highlights
- Security release. Upgrade from any earlier version; there is no migration.

### Security
- **Social sign-in no longer reaches the Studio without the account's second factor ([GHSA-xmq9-28v6-283v](https://github.com/khuepm/lumibase/security/advisories/GHSA-xmq9-28v6-283v), Critical; affects 2.1.0–2.5.0).**
  A social sign-in opens a `frontend` session, but `/auth/refresh` resolved the realm again on every renewal and
  renewed it as `studio` for an account with Studio access. Whoever held a Google, Apple or GitHub account linked to a
  staff account got into the Studio without its TOTP or passkey, on every site without `enforceTfa`, and the session
  carried the staff role into the content API from the first token. A renewal now narrows the realm but never widens
  it: a `frontend` family of an account that has Studio access on the site is revoked with `401 SIGN_IN_REQUIRED`, and
  `/auth/social/exchange` refuses a staff account of the site with `403 SOCIAL_SIGN_IN_NOT_ALLOWED` (sign in at
  `/auth/login`). A member promoted into the Studio since signing in now signs in again once.

### Upgrade notes
- A member who was given Studio access after signing in with a social account, an emailed code, a magic link or a site passkey is signed out at the next token renewal and signs in again at `/auth/login`.
- Clients that call `POST /auth/social/exchange` for a staff account now get `403 SOCIAL_SIGN_IN_NOT_ALLOWED`; staff sign in through the Studio.

### Migrations
- None

## [2.5.0] - 2026-12-13

### Version
- `v2.5.0`

### Date
- `2026-12-13`

### Highlights
- **Release flags (epic #869):** a registry of release flags with stages (`dark`, `beta`, `ga`), instance release by manifest or `LUMIBASE_RELEASE_FLAGS`, per-site and per-organization defaults, a Studio page (**Settings → Release flags**), scheduled manifest pulls and an in-app **Upgrade** button with preflight and audit.
- **Memberships, newsletters & audience (epic #672):** members on free/paid/comped tiers, the member Portal, newsletters to segments, sequences, sending domains with DKIM, reader comments and Fediverse publishing (ActivityPub). Everything is off per site until enabled.
- **Content Environments (epic #853, release flag `content-environments`, dark):** fork a site into an isolated environment, promote schema and content back, three-way merge with conflict resolution and undo; large applies run in the background.
- **Field co-editing (epic #854, release flag `co-editing`, dark):** two people edit the same rich-text field at once (Yjs), with remote cursors, offline edits that merge on reconnect and checkpoints that record every contributor.
- **Governed retrieval (epic #1027, off by default):** AI content assist works from the items most relevant to the instruction instead of the most recently edited ones. Every result is re-authorised through the same tenant, row and field rules as the items API, under a per-site policy for what may be indexed or sent to an external provider.
- **Hybrid post-quantum signatures for extension bundles (ADR-017):** Ed25519 + ML-DSA-65, valid only when both verify.
- **LumiBase Identity (A01–A05, #1202, #143, #145, #146):** identity pools keep end-user populations apart on one instance; opt-in asymmetric (ES256) session tokens with a JWKS endpoint; frontend MFA, site-bound passkeys and passwordless email codes and links; auth hooks, auth events and per-site user metadata; and an entitlement gate on giving a site its own pool. A site without a pool, hooks or `auth.frontendMfa` signs in as before.
- **Database resolver seam (#1110):** a deployment can route each site to its own PostgreSQL database; request paths, queue consumers, cron sweeps and system statements resolve the site's database and fail closed. With nothing registered nothing changes.
- **Bulk account-existence check (#1183):** the bootstrap admin can check up to 1000 addresses against the active site's members, optionally answered by a per-site Bloom filter (Redis or a Durable Object). Off by default.
- **Security fixes:** client IP on Docker/Node no longer collapses into one bucket for every per-IP limit; external-JWT and social sign-in no longer override an admin's removal of a member; MailChannels sends no longer show recipients to each other; key-rotation workers no longer overwrite concurrent edits; site invites now need the account owner's consent; production Node/Docker starts require a `JWT_SECRET` of at least 32 characters.
- The desktop/mobile app sources (`apps/shell`) and the `extensions/` submodule left this repository.
- Migrations `0058`–`0080`. All are additive except `0080_identity_pools`, which replaces the account-identity unique indexes and holds ACCESS EXCLUSIVE locks on the account tables while it runs; see Upgrade notes.

### Added

- **In-app Upgrade button** (#898, epic #869 part 2): **Settings → Updates → Upgrade this deployment** runs a preflight (`GET /api/v1/system/upgrade/preflight`: current vs target version from `releases.json`, minimum safe upgrade version, unapplied migrations, migration warning, who runs migrations, hook configuration), asks for a backup confirmation, then `POST /api/v1/system/upgrade` calls the operator-configured deploy hook — a signed webhook (`X-LumiBase-Signature`, HMAC-SHA256) to a CI relay, an updater service or the LumiBase control plane — once per target version, and Studio polls `/api/v1/system/version` until the target answers, with the rollback instruction after 30 minutes. Bootstrap admin only, never an API key, audited at instance scope. The CMS never holds a credential that can replace its code (no Docker socket, no Cloudflare deploy token); migrations run at start on Docker and in the pipeline on Workers. New env: `LUMIBASE_UPGRADE_PROVIDER`, `LUMIBASE_UPGRADE_WEBHOOK_URL`, `LUMIBASE_UPGRADE_WEBHOOK_SECRET`, `LUMIBASE_RELEASES_URL`, `LUMIBASE_UPGRADE_CHANNEL`, `LUMIBASE_MIGRATIONS_RUNNER`. Migration `0058_upgrade_requests` (new table, additive). See [Upgrade operations → In-app Upgrade button](docs/en/operations/upgrades.md#in-app-upgrade-button).
- **Release manifest operations** (#897): instances with `LUMIBASE_RELEASE_MANIFEST_URL` now also pull at start and on a one-minute schedule (Docker worker `node-cron`, Workers Cron Trigger), pulling only when `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` has passed since the last attempt by any replica — an idle instance no longer waits for a request to pick up a manifest. The pull history is shared through the runtime cache and reported in `GET /health` (`releaseManifest`, observability callers only; never degrades the status), in `GET /api/v1/release-flags/manifest` (`pullHistory`) and as metrics (`lumibase_release_manifest_pulls_total`, `…_consecutive_failures`, `…_last_success_timestamp_seconds`). LumiBase side: the **Release manifest** workflow (`.github/workflows/release-manifest.yml`) signs with a key held only in the reviewer-protected `release-manifest` environment (`manifest.mjs sign --key-env`), verifies with the new `manifest.mjs verify`, and publishes per channel; each LumiBase-operated environment has its own `LUMIBASE_INSTANCE_ID` audience in `wrangler.toml`. Key custody and rotation runbook: [Release flags → Operating the release channel](docs/en/features/release-flags.md#operating-the-release-channel-lumibase-side).
- **Existing switches under the release-flag registry** (#896): the Content OS switches (`contentOs.reconciler`, `vetoWindow`, `agentReview`, `mcp`) and the AI-decision rollout switches (`aiDecisions.flows`, `aiDecisions.drift`) are declared as `ga` release flags (`content-os.*`, `ai-decisions.flows`, `ai-decisions.drift`) that keep their stored values where they are. With no manifest and no override every site behaves as before; a signed manifest or `LUMIBASE_RELEASE_FLAGS` can now withdraw one of them on a whole deployment, never turn it on for a site. `PUT /api/v1/release-flags/site` writes these to their original settings object, and a generic `POST`/`DELETE /api/v1/settings` on a key that holds flag choices drops the cached copy. Configuration values (`files.dam`, `openapi`, `encryption.envelope`, `deployment.environments`, …) stay out of the registry; see [Release flags → Existing switches](docs/en/features/release-flags.md#existing-switches).
- **Organization defaults for release flags** (#869 task 13): an organization owner or admin sets what a released flag does on the organization's sites that never chose — `GET/PUT /api/v1/orgs/{orgId}/release-flags` and **Organization → Release flags** in Studio. Order within a site: the site's own choice → the organization default → the flag's `siteDefault`; nothing below the release gate can switch on an unreleased feature. Stored in `lumibase_organizations.settings.releaseFlags` (no migration); the switches that predate the registry (`content-os.*`, `ai-decisions.*`) take no organization default. Every registry flag is now exercised ON and OFF in CI (`every-flag.test.ts`).
- **Studio → Settings → Release flags** (#895): site admins see each release flag's stage, whether the deployment released it and why, its effective state for the site and why, owner and removal date, and switch released per-site flags or clear the choice back to the default; members see released flags read-only. Other screens can hide a feature's UI with `useReleaseFlag(key)` / `<ReleaseFlagGate>` (`apps/studio/src/lib/release-flags.tsx`), which reads `GET /api/v1/release-flags` once per session through the SDK client. Strings in English and Vietnamese.
- **Reader comments** (#725, epic #672 N09): comments on items for members, paid members or anyone with a name; the thread opens only to readers who may read the item (permission engine, `public` role for visitors). Screening holds blocked terms, link floods and repeats for review, a honeypot marks spam; staff moderate in **Audience → Comments** (`/api/v1/comments`). `<lumi-comments>` / `mountComments()` in `@lumibase/portal`. Migration `0060_comments`.
- **Fediverse publishing (ActivityPub)** (#724, epic #672 N08): the site is `@handle@host` on Mastodon & co. — WebFinger, actor, outbox, signed `Follow` / `Undo` handling with a signed `Accept`, and published items of the listed collections sent as `Article`s (`Create` / `Update` / `Delete`) with HTTP Signatures, retries and backoff. By default only title, summary and link go out (`mode: 'full'` opts into the content). **Audience → Fediverse** (`/api/v1/activitypub`); public endpoints `/.well-known/webfinger` and `/api/ap/*`. Migration `0061_activitypub`.
- **Memberships, newsletters & audience** (epic #672). Members per site with `free` / `paid` / `comped` status on a tier; each tier owns an ordinary `member-tier:<key>` policy attached to the member's subscriber account, so tier-gated reads use the permission engine (#717). Member Portal API `/api/v1/portal/*`: passwordless sign-up / sign-in by single-use hashed magic links to registered landing URLs, a `frontend` session for subscriber-only accounts (staff and MFA accounts are refused), profile, newsletter toggles, free-tier switch and a checkout hook for a future payment provider (#717). Saved segments over member attributes and activity with live counts (#723). Newsletters: compose from an item (HTML, text, translatable map or rich text), **Publish & send**, batched sends under a lease with exactly-once delivery rows, suppression, RFC 8058 one-click unsubscribe and opt-in open/click tracking (#719). Email sequences with welcome / onboarding / win-back templates, per-member enrolment that stops on unsubscribe, member events for event-triggered Flows and the `members:enroll` operation (#720). `signup_card` block template with per-card, per-locale copy overrides (#721). New package `@lumibase/portal` (script tag, `<lumi-portal>`, React) and SDK portal commands (#718). Custom sending domains with SPF / DKIM (2048-bit, sealed) / DMARC alignment checks, zero-downtime DKIM rotation, signing on SMTP and MailChannels (#722). Studio: **Settings → Audience**. Guide: [Memberships & newsletters](docs/en/features/memberships.md). Upgrade: run migrations (`0059_members`, additive) and re-apply `rls-policies.sql` on RLS-enabled instances; the Portal stays off until enabled.
- **Content Environments** (#853, Phases B–D; dark behind the `content-environments` release flag): fork a site into an isolated child site and promote its schema and content back. `POST /api/v1/environments` copies the schema, roles/policies/permissions, non-secret settings, webhooks and flows (inactive, without secrets), file metadata (same storage object) and the chosen collections' items with their ids; encrypted fields are re-encrypted for the child. The fork runs in resumable steps, resumed by the minute tick on Docker and Workers. `POST /:key/promote/schema` matches rows by lineage, promotes renames as renames (the origin's values move), needs `confirmRiskyChange` and a `migrationPlan` for risky changes and refuses until every conflict is resolved; it runs in one transaction and cannot be undone. `POST /:key/promote/content` is one-way: an item the origin changed after the fork is reported as a conflict and never overwritten, including a change that lands between plan and write (`If-Match`); new items keep their id and are created in dependency order. Writes go through the caller's own permissions, validation and editorial workflow; origin revisions name the environment and the run as their source. Environments never send webhooks, flows, Firebase sync, ISR revalidation or agent push, and their delivery answers `X-Robots-Tag: noindex`. Studio: **Settings → Environments** and a banner while working inside one. Staff users only (API keys refused). Settings: `environments.maxPerSite` (3), `environments.maxItemsPerFork` (50 000). See [Content Environments](docs/en/features/content-environments.md).
- **Content Environments: three-way merge and undo** (#853 Phase E, same flag): `POST /api/v1/environments/:key/merge` does what a content promote does and also merges the items both sides changed, field by field against the base (per locale for `translatable-text`, arrays as one value). Fields changed on one side merge on their own; each field changed on both sides, a field pinned in the origin, or any difference on an item with no base needs a resolution (`origin`, `environment` or `{ custom }`), and while one is missing the run answers `422 UNRESOLVED_CONFLICTS` and writes nothing. Values of encrypted fields and of fields the caller cannot read are never shown in the plan. `POST /:key/merge-runs/:id/revert` undoes a merge run item by item, restoring the replaced values (encrypted ones included) only while nobody edited the item since; created items are soft-deleted, deleted ones are reported. Studio: three-column Base / Origin / Environment conflict view and a run history with **Undo**. Audit: `environment_merged`, `environment_merge_reverted`.
- **Content Environments: large applies in the background, value conversion, organization fork rate** (#853, same flag). A content promote or merge with more than `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` writes (default 100) answers `202 { mergeRunId, async: true, status: "running", progress: { done, total } }` and continues in the background: the request runs the first ~20 s, then the minute tick resumes it under a lease, re-checking the creator's permissions at every step (a revoked principal fails the run and releases the lock). A worker that dies mid-chunk is resumed without writing an item twice or duplicating a revision; custom merge values are sealed with the key provider while they wait. `GET /:key/merge-runs[/:id]` adds `progress`, and Studio follows a background run to its end. Smaller applies answer `200` as before. A schema promote now executes a type change's `migrationPlan.strategy` (`cast`, `cast-integer`, `cast-float`, `cast-string`, `cast-boolean`, `keep`, `clear`) on every origin value, items created after the fork included; one value that does not convert fails the whole promote (`422 MIGRATION_FAILED`, nothing written), an unknown strategy is `422 MIGRATION_PLAN_UNSUPPORTED`. Merge dry runs read which fields the caller may see in one query per 500 items instead of one per conflict. New env `ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR` (30): forks of all sites of an organization per hour (`429 ENVIRONMENT_RATE_LIMITED`, `details.scope: "organization"`).
- **Field co-editing** (epic #854): two people can edit the same rich-text field at once and both edits survive — live merge (Yjs, one document per field), remote cursors, offline editing that merges on reconnect. Edits are stored by the CMS before they are acknowledged (`/api/v1/coedit`) and relayed by the realtime room (Cloudflare `SiteRoom` and the Docker hub); checkpoints write `items.data` with one revision listing every contributor (`lumibase_revisions.contributors`). Joining needs read access to the field and every update needs update access (same resolver as REST); API keys and agents cannot use it, and an outside write (API, import, agent, approved HITL change) starts a new document generation instead of being merged. Behind the release flag `co-editing` (stage `dark`, off by default): release it on the instance (manifest, or `LUMIBASE_RELEASE_FLAGS=co-editing=on`) and opt the site in with `PUT /api/v1/release-flags/site`. Migration `0074_coedit_documents` (additive; re-apply `rls-policies.sql`). Saving the other fields also folds in a collaborator's concurrent save of different fields and retries once, instead of showing the conflict banner. See [Field co-editing](docs/en/features/co-editing.md).
  - Hardening before release: an hourly sweep (Docker and the Workers hourly cron) deletes co-editing documents idle for 30 days whose version, field or trashed item is gone (`coedit.expired` in the activity log) and re-seeds idle documents whose history outgrew their content. A stored value over the co-editing structure limits answers `409 NOT_COEDITABLE` and Studio edits that field with the normal save. A delete is accepted in a value already over the size limit (`413 TOO_LARGE` only when the update grows the content), two updates racing for the last room no longer refuse the second, and the compaction that recovers a document the item refuses runs at most once a minute (`429` with `Retry-After`). Studio honours `Retry-After` while the editor keeps typing, keeps one request per field in flight, and calls the routes through the new typed SDK commands (`getCoEditState`, `postCoEditUpdate`, `checkpointCoEdit`, `resetCoEdit`). Two-browser e2e: `pnpm -F @lumibase/studio test:e2e:coedit`.
- **Governed retrieval engine** (epic #1027, #1099; off by default). `LUMIBASE_RETRIEVAL_INDEX=true` keeps a retrieval chunk index (MeiliSearch `__rag` index, or pgvector with `LUMIBASE_RETRIEVAL_ENGINE=pgvector`), and `aiContentAssist` samples the items most relevant to the instruction. Every hit is re-read through `ItemService`, so tenant, row and field permissions apply live. A per-site egress policy (`aiRetrieval` setting: index and transfer grants per data class) decides what is indexed and what may leave the instance; by default only `none`/`internal` fields are indexed and nothing is sent to an external provider. Optional Voyage embedding and reranking (`EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, `RERANK_PROVIDER`, `RERANK_MODEL`, `VOYAGE_API_KEY`) with hybrid search that falls back to lexical when a transfer is denied or the budget refuses. Embeddings are charged to a fail-closed per-site budget (`AI_SITE_EMBEDDING_REQUESTS_PER_HOUR`, default 2000; `AI_SITE_EMBEDDING_TOKENS_PER_DAY`, default 5,000,000; the `aiEmbedding` setting can only tighten them) and cached by chunk content hash. `lumibase reindex --retrieval` backfills existing items. New metrics `lumibase_ai_embedding_refusals_total` and `lumibase_retrieval_embedding_deferrals_total`; retrieval evaluation suite (`pnpm eval:retrieval`, `eval:retrieval:gate`). See [Governed retrieval](docs/en/features/governed-retrieval.md) and ADR-016.
- **One provider resolution path for AI calls** (#1099). Generation, decision, embedding and rerank calls resolve their provider through the `aiProviders` platform seam; generation stays charged to the per-site generation quota added in v2.4.0. Stock builds register no resolver, so nothing changes for them.
- **Hybrid post-quantum signatures for extension bundles (ADR-017).** New signature algorithm `ed25519+ml-dsa-65`: an Ed25519 and an ML-DSA-65 (FIPS 204) signature over the same bundle bytes, valid only when both verify. `lumibase-ext keygen --hybrid` writes a hybrid key pair and `lumibase-ext sign` signs with whatever the key file holds. A publisher key that carries an ML-DSA-65 half only verifies hybrid signatures, so the post-quantum half cannot be stripped. Accepted by `POST /extensions`, `PATCH /extensions/:id`, marketplace publish, the `publish_extension` MCP tool and the Studio publish form. No migration: the key and the signature fit the existing text columns. Existing Ed25519 keys and signatures are unaffected. `signature` on `POST /extensions` now allows 8192 characters (was 4096), and marketplace publish caps it at 8192.
- `scripts/migrate-kv-between-accounts.mjs` copies a Workers KV namespace from one Cloudflare account to another (#1093).
- **Auth hooks, auth events and user metadata** (LumiBase Identity A03): a deployment entry can register `authHooks` to refuse a sign-up or sign-in and to add claims to access tokens; each hook declares whether its own failure refuses (`onFailure: 'deny' | 'allow'`) and has a timeout. Typed events (`user.created`, `user.login`, `session.revoked`, …) trigger flows (`triggerOptions.authEvent`) and reach change-feed consumers that name them (`auth:user.created`). Per-site `publicMetadata` / `privateMetadata` on users: `GET /api/v1/me/metadata`, `GET`/`PATCH /api/v1/users/:id/metadata`. With nothing registered, sign-in behaves as before. Migration `0078_user_metadata` (additive).
- **Frontend MFA, passkeys and email codes** (LumiBase Identity A04): the site setting `auth.frontendMfa` (`mode`: `off` · `optional` · `required` · `risk`, plus `passkeys`, `emailOtp`, `passwordless`, `origins`, `rpId`) lets a site challenge subscriber (`frontend`) sign-ins with TOTP, a passkey or an emailed code (`POST /api/v1/auth/email-otp/send`, `POST /api/v1/auth/verify-email-otp`), using the same `mfa_required` response as the Studio; `required` never issues a frontend token from the password alone. Frontend passkeys run on the site's own relying party and are bound to the site that registered them (a site A passkey never works on site B, and never yields a Studio token). Passwordless email code and one-time link for the frontend realm (`/api/v1/auth/otp/*`, `/api/v1/auth/magic-link/*`, generic `202`, members only), behind its own `passwordless` switch and allowed with `mode: optional` only. Passwordless sign-in is offered only to an account of that site alone: an account that also belongs to another site, an organization or is the bootstrap account gets no code or link (`403 PASSWORDLESS_NOT_ALLOWED` at verify), and its `email_otp` second-factor code always uses the built-in message, never the site's `login_code` template. The emailed code is offered only to a user with no TOTP or site passkey. The setting is validated on write (`400 SETTING_INVALID`); a frontend sign-in that cannot read it answers `503 AUTH_POLICY_UNAVAILABLE`. Absent or `off`: sign-in behaves as before; Studio sign-ins never read it. Migration `0079_passkey_site_scope` (additive, nullable `site_id` on passkeys).
- **Identity pools** (LumiBase Identity A01, #1202): an instance can keep several end-user populations apart. An account belongs to one identity pool, and email, canonical email, `external_id` and a social identity's `(issuer, subject)` are unique per pool, so the same address registers independently on two sites. Staff always live in the default pool. A site opts in with `sites.end_user_pool_id`; on a pooled site the public auth routes resolve the realm first (`realm: "studio"` → staff, `"frontend"` or none → the site's pool), an end-user account only ever gets a `frontend` token, and verification, reset, MFA and passwordless-link tokens are bound to the pool. The database refuses a membership across pools, a change of an account's pool, and a site pool change while end users of another pool are members. A pool may set stricter (never looser) password, lockout and session rules. Bootstrap-admin API: `/api/v1/admin/identity-pools` (`409 POOL_IN_USE`, `409 DEFAULT_POOL_POLICY`, and `409 SITE_HAS_END_USERS` when a site that already has default-pool end users is given a pool — accounts never move between pools). Pooled accounts are never staff: public `/auth/register` ignores `realm` and always creates an end user, an external issuer of a pooled site provisions a Studio-role principal (or one with no role) as default-pool staff matched by `external_id`, and giving a pooled account a Studio role — or turning on Studio access for a role one holds — answers `409 POOLED_ACCOUNT_STUDIO_ROLE`. An invalid `realm` value answers `400`; Studio now sends `realm: "studio"`, and its passkey sign-in retries once without `realm` when an older CMS answers `400 VALIDATION`. `GET /auth/password-policy` is now `Cache-Control: private, max-age=60` with `Vary: X-Lumi-Site`. A site without a pool behaves as before. Migration `0080_identity_pools` creates the pool table and the default pool, adds `users.pool_id` with a default before making it NOT NULL, and swaps each global unique index for a per-pool one under the same name, so the previous version still answers `409` for a taken address. Upgrade notes: the migration takes ACCESS EXCLUSIVE on `lumibase_users` and `lumibase_user_identities` for the whole migration transaction (sign-ins wait; use a maintenance window on large instances); create pools only after every instance runs this version, since an older instance reads accounts without a pool; and during the rolling window the previous version's external-issuer JIT insert (`ON CONFLICT (external_id)`) and social identity link (`ON CONFLICT (issuer, subject)`) fail with `42P10` until it is replaced. Rollback steps are in the migration header. See [User management §2c](docs/en/security/user-management.md) and the ADR-011 amendment.
- **Identity entitlement gate** (LumiBase Identity A05, #146): giving a site its own identity pool asks the entitlement seam for `identity.enabled` (`ENTITLEMENT_DIMENSIONS.identityEnabled`) and answers `403 LIMIT_EXCEEDED` when refused. A core build with no entitlement resolver always allows; no sign-in path asks, so a lapsed entitlement never signs end users out.
- **Asymmetric session tokens (opt-in)** (LumiBase Identity A02, #143): Set `TOKEN_SIGNING_KEY_<id>` (EC P-256 JWK) and `TOKEN_SIGNING_ACTIVE_KEY_ID` to sign `studio` and `frontend` access tokens with ES256 and a `kid`. The public keys are served at `GET /.well-known/jwks.json`, so another service can verify a session without `JWT_SECRET`. Keys rotate without signing anyone out. Without these variables tokens stay HS256 and the endpoint answers `404`. See `docs/en/operations/token-signing-keys.md`.
- `@lumibase/runtime`: `SigningKeyProvider`, exposed as the optional `RuntimeContext.signingKeys`, on Cloudflare and Docker.
- **Bulk account-existence check** (#1183): `POST /api/v1/admin/account-existence/check` tells the bootstrap admin which of up to 1000 addresses belong to a member of the active site. With `LUMIBASE_ACCOUNT_FILTER=true` a per-site Bloom filter answers the misses without an account query (Redis 8 or Redis Stack on Docker, the new `MembershipFilter` Durable Object on Cloudflare); otherwise the database answers. Off by default.
- **Database resolver seam (#1110).** A deployment entry can register a `database` platform seam (`DatabaseResolver` in `@lumibase/contracts/platform`) that says, per site, which PostgreSQL database to use: `'default'` or a handle with an app and a system connection. `withDb()` and `scopedDbFor()` consult it on the request path, and the six queue consumers both runtimes run (`agent-runs`, `flow-runs`, `flow-events`, `content-indexing`, `revalidation-dispatch`, `encryption-envelope-migration`) consult it once per job; `app.site_id` is set on whichever connection is chosen. On those routed paths the seam fails closed: a resolver that throws or answers with anything else makes the site unavailable (HTTP 503 `DATABASE_UNAVAILABLE`, or a failed and retried job) and never falls back to the default database. Routes that learn the site in the handler now call `prepareSiteDatabase(c, siteId)` first. The Docker-only consumers, the cron sweeps and system-role statements on site data are covered by the next entry. With nothing registered no code path changes. See [Platform extension points](docs/en/architecture/platform-extension-points.md#database-resolver). No migration.
- **Database resolver seam: queue consumers, cron sweeps and system statements (#1110).** With a `database` seam registered, every cron sweep on both runtimes now runs once per database: sites are listed from the registry on the default database and grouped by resolver answer; each routed database gets a pass limited to its sites, and the default database a pass that excludes routed sites and sites whose resolution failed, so a routed site's rows left on the default database are never acted on. The Docker-only queue consumers (audit log, CDC dispatch, veto commit, scheduler, deployment poll) resolve per job or run per database; the audit log batches per database. System-role statements on one site's data (denied-API-key audit, session check, upload claims, account-wide security history, new-site extensions) use the new `systemDbForSite` / `systemDbsForSites`. Users, organizations, memberships, roles, API keys and the site registry stay on the default database (`CONTROL_PLANE_TABLES`); the startup notice lists them. A site whose database cannot be resolved is skipped for that pass, never run on the default database. With nothing registered every sweep is a single unscoped pass, as before. No migration.
- **Database resolver seam: public share links and cross-site backend templates (#1110, B250).** With a `database` seam registered, these two paths no longer answer 503: they resolve the owning site's database before their first statement and fail closed (503, never the default database). New share links carry their site (`<base64url(siteId)>.<64 hex>`), so the public read resolves the site from the token and runs the token lookup and the read on that site's database. Links issued before the resolver was registered are still looked up on the default database; for a site the resolver routes elsewhere that row is a stale copy and the read answers 404 (issue a new link). A cross-site backend template resolves its source site before reading its catalog or checking admin on it. With nothing registered, tokens and statements are unchanged. No migration.
- **Database resolver seam: the 2.5.0 features (#1110).** Members, ActivityPub, Content Environments and co-editing sweeps run once per database and act only on the sites it serves, so a stale copy of a routed site never sends mail or activities. Member unsubscribe, open and click links and the environment `noindex` check resolve the site's database first, and the governed retrieval indexer reads and writes on it. A password reset or change revokes sessions on every database the account can have one on. Content Environments are refused (409 `ENVIRONMENTS_UNAVAILABLE`) for a site on its own database.
- **Compose an intent on a site without collections:** the composer used to show an empty **Collection** picker and no explanation. It now opens the create-collection wizard in a side panel first, then returns to the composer with the new collection selected and the typed text kept. Closing the panel leaves a notice with a button to reopen it. Users without the `schema:create` grant get an explanation instead of the form, and loading and failed requests have their own states. Raw JSON mode shows the same notice and fills in a blank `collection`. Strings in English and Vietnamese.

### Changed

- Item `version` / `ETag` and Content Environments (#853): a content promote or merge writes each origin item with the version it planned from (`If-Match` semantics inside the run), so an edit that lands in the origin first turns the item into a `conflict` (or a `skipped ENVIRONMENT_CHANGED` when the environment item changed after the plan). A promote, merge, undo and a type-change value conversion each move the `version` of every item they write, so an `ETag` taken before them gets `412 PRECONDITION_FAILED` on the next `PATCH`/`PUT` with `If-Match` — reload the item. Writes without `If-Match` are unaffected.
- Ten tables that reference an item by `item_id` now have a same-site foreign key `(site_id, item_id) → lumibase_items (site_id, id)` (#868): a row can no longer point at another site's item or at no item. Hard-deleting an item (erasure) now also removes its shares, embeddings, content versions, preview tokens, drifts, translation suggestions and AI automation actions, and clears `item_id` on review runs, review sessions and git provenance. `POST /api/v1/ai/reviews/sessions` answers `404` for an `itemId` the site does not have instead of recording it.

### Changed (dependencies and build)

- Storybook 11.0.2 as one set (#1142); Tauri npm packages held at the Rust crate's minor so `tauri:check` keeps passing, with Dependabot told not to raise their minor (#1143); `glob` 15 (#1136); `distroless/nodejs22-debian13` digest (#1131); `softprops/action-gh-release` 3.0.5 (#1130); `actions/setup-node` 7.2.0 (#1129, #1145); `framer-motion` 15 on the landing site, `tldts` 7.6.4, `eslint` 10.16 (#1151).
- The root pnpm `overrides` now match the manifests (`vite ^8.4.1`, `ws ^8.23.1`, `postcss ^8.5.34`, `dompurify ^3.5.1`): their lower floors had kept the lockfile at vite 8.3.8 and ws 8.23.0 although the apps declared the newer versions (#1151).
- Studio initial JS budget raised to 205,500 B (release-flag routes in the boot route table, #869) and then to 206,000 B (the realtime protocol's `doc.*` co-editing messages, #854); the Content Environments banner loads lazily.

### Fixed

- **S3 storage on Docker outside `us-east-1` (#1163):** the Docker runtime signed every S3 request for `us-east-1` with path-style addressing, so OCI Object Storage and AWS buckets in other regions refused it. New `S3_REGION` (default `us-east-1`) and `S3_FORCE_PATH_STYLE` (default `true`) are read by the CMS and passed to imgproxy (`IMGPROXY_S3_REGION`); the Helm chart gains optional `s3.region` and `s3.forcePathStyle`. The defaults keep MinIO and R2 setups unchanged.
- **Installed UI extensions appear without opening an intent link first (#1192):** Studio now loads extensions at boot and reloads them after a marketplace install, enable, disable or delete, so a new panel shows in the dashboard widget picker at once. A bundle whose default export is a definition object (`{ component, … }`) no longer crashes, and the marketplace page lists the whole catalog instead of the first 12 listings.
- **No empty "Move to…" dropdown for sites (#1190):** on **Settings → Organization → Sites**, a single-organization instance shows a note instead of an empty transfer select, and when the caller owns no other organization the select is disabled with an explanation.
- **Why Delete organization is disabled (#1198):** the section names the sites that still block deletion, says what to do next, puts the reason on the disabled button and links to the Sites tab.
- **Follower domains stored under an older rule are re-derived (epic #672 N08 follow-up).** `actor_domain` of rows from before the PSL rule (`0063` backfilled the full host, `0064`/`0065` the two-label approximation) let those followers escape or skew the per-domain count. Each row now records the rule version it was derived with (`actor_domain_rule`), and the ActivityPub tick re-derives older or unknown rows with the current `followerDomain`, 1,000 per enabled site per minute; a re-Follow refreshes its row at once. Migration `0068_ap_follower_domain_rule`.
- **ActivityPub follower caps are set per site, and refusals are shown to admins (epic #672 N08 follow-up).** The per-domain cap (`LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST`, default 1,000) was deployment-wide, which blocked a site whose readers are mostly on one large instance (`mastodon.social`) or on a hosting suffix the Public Suffix List does not carry (`*.masto.host`, `*.wordpress.com`), and a refusal was visible only to the remote server as a `429`. A site admin now sets `maxFollowersPerDomain` (null = deployment default, `0` = none) and `uncappedFollowerDomains` in **Audience → Fediverse** / `PUT /api/v1/activitypub/settings`; the per-site cap still applies. Refused Follows are counted on the settings (`followerLimit`: count, latest time, domain and which cap), Studio shows a notice, and changing the caps resets the count. Migration `0067_ap_follower_cap_settings`.
- **ActivityPub per-domain follower cap counts registrable domains from the Public Suffix List (epic #672 N08 follow-up).** The domain was the last two labels of the host (three under a common second level such as `co.uk`), which put every customer of a shared-hosting suffix (`*.github.io`, `*.netlify.app`) into one bucket and missed other multi-label suffixes. `followerDomain` now uses `tldts` (PSL with its private section; already in the lockfile, now a direct CMS dependency). No migration.
- Files in a Content Environment (#853): deleting a file that came from the fork (`DELETE /api/v1/files/:id`) deleted the storage object its origin still uses, and replacing its content (`PUT /files/:id/content`) overwrote the origin's bytes. An environment now never deletes or overwrites an object outside its own `sites/<id>/` prefix; a replace writes the new bytes under the environment's own key.
- Field co-editing (epic #854): marks now converge however updates are delivered. Yjs's formatting cleanup after a remote update deleted format markers depending on the order updates arrived in, so two editors formatting and deleting around the same text could keep different marks; every replica (Studio and CMS) is now created by `createCoEditDoc`, which turns that cleanup off. The convergence property test is pinned on the failing seed. Studio's co-editing provider also called the browser's `setTimeout` as a method of another object, which a browser refuses ("Illegal invocation"), and stopped on the first cursor update.
- Item filters: `_in` / `_nin` work on PostgreSQL again and are capped at 1,000 values (#1099).
- Docs site: relative links on directory landing pages (Tutorials, Agent setup, MCP, …) resolve correctly, and links to repository files outside `docs/` point at GitHub instead of a 404 (#1122).
- Docs: migration numbers in the data model corrected after the v2.2.0 renumber — release manifest `0043`, passkeys `0032`, social login identities `0033`, dashboard layouts `0056` (#945).
- **Turning on TOTP in Studio (#1191):** the confirm step shows progress and accepts one submit; errors appear next to the code field; an expired or replaced setup returns to the password step; leaving the page while recovery codes are unsaved asks first. `POST /me/tfa/confirm` now checks the code against the pending secret it stores (a session alone could previously enable 2FA with a secret of its choosing), and answers `409 SETUP_SUPERSEDED` when another setup replaced this one (`410 SETUP_EXPIRED` and `400` otherwise, as before).
- **Email on Cloudflare Workers:** mail went to MailChannels without credentials, which MailChannels refuses, so password resets, invitations and security alerts were never delivered. With a `send_email` binding named `EMAIL`, the Worker now sends through Cloudflare Email Sending, one message per recipient. `LUMIBASE_MAIL_FROM` must use a domain onboarded to Email Sending. Without the binding it still falls back to MailChannels.
- **Reset links when the Studio has its own origin:** new optional `LUMIBASE_STUDIO_URL` gives the Studio origin for the reset links of accounts that reach beyond one site. `LUMIBASE_PUBLIC_URL` stays on the API origin and remains the fallback when one origin serves both.

### Security

- **Includes the v2.4.1 security release ([GHSA-2vp9-4v9v-fgqh](https://github.com/khuepm/lumibase/security/advisories/GHSA-2vp9-4v9v-fgqh)):** reset and verification links for accounts on multi-site instances, sign-out on every site after a password reset, and `/accept-invite` when the CMS serves the Studio. Upgrading from 2.4.0 brings these fixes; see [2.4.1] for its upgrade notes.
- **A follower's unfollow no longer depends on a fetch budget others can spend (epic #672 N08 follow-up).** An `Undo` / `Delete` from a known follower fetched the signer's key from "known follower" budgets (10 per actor, 300 per site and host a minute), which someone who knows a host's follower list could exhaust with forged requests under the followers' key ids (reproduced: the real `Undo` got `503`). The key that verified a follower's `Follow` is now pinned on the row, and a request signed with that key id is verified against it with no fetch; one that does not verify (forgery, key rotation) is charged as unverified traffic. Followers stored before this keep the old path until their next `Follow`. Migration `0069_ap_follower_key_pin`.
- **Magic-link sign-in budget can no longer be drained against real members (epic #672 follow-up).** All sign-ins of existing members shared one per-site hourly budget (`LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY`, 500), so someone holding ~500 member addresses could keep it empty and stop every other member from getting a sign-in link. A member's first sign-in link of the UTC day now comes from a separate budget (20 × the hourly cap, a cost ceiling), so repeat requests spend only the shared budget; per-address caps are unchanged. Same rule on the database fallback. No migration.
- **Anonymous comment caps hold under concurrency and are set per site (epic #672 N09 follow-up).** The per-item, per-site and pending-queue bounds on anonymous comments were constants checked before the insert, so simultaneous requests could pass a cap. They are now counted and the comment inserted in one transaction under a per-site advisory lock, and a site admin sets them in the comment settings (`anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap`; defaults 20, 200, 1,000; `0` = no cap; Studio **Audience → Comments**). Migration `0066_comment_anonymous_limits`.
- **Client IP on Docker/Node (B160, #1119).** The CMS takes the client IP from the TCP socket. Before, every request without `CF-Connecting-IP` resolved to `unknown`, so all clients shared one bucket in every per-IP rate limit (login, recovery, setup, Delivery API, webhooks, AI, ActivityPub). `X-Forwarded-For` is honoured only when the socket peer is listed in the new **`LUMIBASE_TRUSTED_PROXIES`** (IPs/CIDRs) and is read right to left. `CF-Connecting-IP` is no longer trusted on Node, and the setup wizard no longer trusts `X-Forwarded-For` from any client. Cloudflare Workers are unchanged.
- **External-JWT and social sign-in keep admin membership decisions (#1124).** A login with an external JWT no longer resets a member's role to the token's mapped role, and a member removed by an admin or SCIM can no longer come back with a valid IdP token: they get `403 MEMBERSHIP_REMOVED` until an admin adds them again. An existing account joins a new site only when the issuer has `jitProvisioning` on; otherwise `403 USER_NOT_PROVISIONED`. Migration `0075_user_site_removals`.
- **MailChannels: one copy per recipient (B244, #1158).** The MailChannels (Cloudflare) transport put every recipient in one personalization, so a multi-recipient or newsletter send showed every recipient's address to the others. Each recipient now gets a separate copy (batches of 1,000 per request; `cc` on the first copy only). SMTP already sent one message per recipient.
- **Key-rotation workers no longer overwrite concurrent edits (#1159).** The rewrap and envelope-migration workers wrote re-encrypted items back without checking they had not changed, so a `PATCH` landing between their read and write was lost. Writes are now conditional on the version read and retried on a fresh read; a row that keeps changing is left for the next run. The workers do not bump `version`.
- **Retrieval hardening found in the pre-merge review of epic #1027 (#1099):** the pgvector migration no longer fails the upgrade when the database role may not create the `vector` extension, and an exact pgvector scan restores the planner settings it changes instead of leaving index scans off for the rest of the request.
- **Minimum `JWT_SECRET` length in production (Node/Docker):** a production start now fails when `JWT_SECRET` is shorter than 32 characters, the floor HS256 needs (RFC 7518 §3.2) and the one `lumibase security check` already reports as `jwt-secret-short`. The Docker entrypoint applies the same rule before migrations run. **Upgrade note:** if your secret is shorter, set a new one (`openssl rand -base64 48`) before upgrading; this signs every user out. Cloudflare Workers and non-production starts are not checked.
- **Site invites need the account owner's consent** ([GHSA-hvhg-5rfv-j5f5](https://github.com/khuepm/LumiBase/security/advisories/GHSA-hvhg-5rfv-j5f5)): on a multi-site instance, a site administrator could add any existing account to their site. Inviting an existing account that is not in the site now emails its owner a join link (`/accept-invite?mode=join`, 7 days), and the account joins only when they confirm it (`POST /api/v1/auth/site-invite`). Until then the invite response carries no profile fields of the account. `POST /api/v1/roles/:id/users` and access imports only change the role of an existing member, and role assignment now refuses another site's role. The AI `inviteUser` skill refuses an existing account with `CONSENT_REQUIRED`. A pending invitation from another site is no longer re-bound by a second site. A set-password link goes through the site's own `teammate_invite` template only while the account belongs to that site alone; otherwise it is sent in the built-in message, and a template link is refused once the account reaches beyond the site. Invite mail goes to the account's stored address, not the alias typed. SCIM: `POST /Users` no longer binds an existing account (it answers `409 uniqueness`), `POST /Groups` accepts only the site's own users (`400 invalidValue` otherwise), and `PUT`/`PATCH`/`DELETE` leave untouched any account that reaches beyond the site, including organization members. The accept-invite page also calls the configured API origin on split-origin deployments.
- **Signed release assets:** the SBOMs attached to a GitHub Release now come with a Sigstore bundle each (`*.sigstore.json`, keyless cosign, same workflow identity as the image) and a SLSA build provenance file (`lumibase-<tag>.intoto.jsonl`). Verify with `cosign verify-blob --bundle` or `gh attestation verify <file> --repo khuepm/LumiBase`. Applies from the next release.
- **`minimatch` advisory (dev-only):** the `minimatch@10` override rises from `^11.0.9` to `^11.0.10`, which removes the `11.0.9` copies reached only through ESLint ([GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w)). No runtime change.

### Removed
- **Desktop and mobile app sources (`apps/shell`) and the `release-apps` workflow** (#1003). The Tauri app is built and released outside this repository. GitHub Releases no longer attach Android `.apk`/`.aab` files (no desktop installers or updater manifest were ever attached). The Studio, CMS, npm packages, API and Docker image are unchanged; the contract a native host relies on is in `apps/studio/NATIVE_HOST_CONTRACT.md`.
- **The `extensions/` submodule** (#1115, #654). To load local extension source in Studio dev, clone `lumibase-ai/extensions` to `../lumibase-extensions` or set `LUMIBASE_DEV_EXTENSIONS_ROOT`; without it Studio lists no dev extensions instead of failing.

### Docs
- **ADR-017 (Accepted): crypto-agility and post-quantum readiness.** Inventory of the cryptography in use, and the rules for moving it: every ciphertext and signature names its algorithm, a 256-bit floor for new symmetric keys, hybrid Ed25519 + ML-DSA signatures where LumiBase owns signer and verifier.
- **ADR-016: governed retrieval** — evidence-driven engine choice, PostgreSQL as the source of truth, MeiliSearch hybrid first (#1025), with follow-up records R01 and R06 (#1099).

### Migrations

- `0058_upgrade_requests` (`lumibase_upgrade_requests`): in-app upgrade requests (#898, epic #869).
- `0059_members`: members, tiers, portal, segments, newsletters, sequences and sending domains (epic #672 N01–N07); additive, new tables only.
- `0060_comments`: reader comments and comment settings (epic #672 N09, #725); additive.
- `0061_activitypub`: ActivityPub actor, followers, outbox and deliveries (epic #672 N08, #724); additive.
- `0062_sequence_attempts`: bounded retries of a failing sequence step (epic #672 N04 hardening).
- `0063_ap_follower_state`: follower bookkeeping for the ActivityPub abuse bounds (epic #672 N08 hardening).
- `0064_ap_follower_history`: conservative follower pruning and delivery history backfill (epic #672 N08 hardening).
- `0065_ap_drop_inbox_pending`: drops the deferred inbox queue of `0064` and finishes the `actor_domain` backfill (epic #672 N08 hardening).
- `0066_comment_anonymous_limits`: per-site anonymous comment caps on `lumibase_comment_settings` (epic #672).
- `0067_ap_follower_cap_settings`: per-site follower caps and refusal record on `lumibase_ap_settings` (epic #672).
- `0068_ap_follower_domain_rule`: `actor_domain_rule` on `lumibase_ap_followers`; the tick re-derives older follower domains (epic #672).
- `0069_ap_follower_key_pin`: `public_key_pem` on `lumibase_ap_followers` (epic #672).
- `0070_item_reference_fks`: same-site composite foreign keys `(site_id, item_id) → lumibase_items (site_id, id)` on ten tables that reference an item (#868, epic #853); added `NOT VALID`, then validated (see Upgrade notes).
- `0071_content_environments` (`lumibase_environments`, `lumibase_environment_lineage`, `lumibase_environment_merge_runs`): Content Environments (#853).
- `0072_environment_merge`: widens the `kind` (`merge`, `revert`) and `status` (`reverted`) checks of `lumibase_environment_merge_runs` (#853 Phase E); no data change.
- `0073_environment_apply_job`: adds `job`, `cursor`, `lock_token`, `lease_owner`, `lease_until`, `in_flight` and a partial index to `lumibase_environment_merge_runs` for background applies (#853); additive, no backfill, no new table.
- `0074_coedit_documents` (`lumibase_coedit_documents`, `lumibase_coedit_updates`, `lumibase_revisions.contributors`): field co-editing (epic #854); additive, both tables in the `site_isolation` list of `rls-policies.sql`.
- `0075_user_site_removals` (`lumibase_user_site_removals`): records an admin or SCIM removal so JIT and social sign-in cannot re-add the member (#1124); additive. It is read during authentication, so like `lumibase_user_sites` it stays outside `site_isolation`; every query filters by `site_id`.
- `0076_retrieval_vectors`: pgvector chunk table for governed retrieval (epic #1027). Skipped with a notice where pgvector is not installed or the role may not create the extension.
- `0077_retrieval_embedding_cache` (`lumibase_retrieval_embeddings`): embedding cache keyed by chunk content hash (epic #1027). Both retrieval tables are in the `site_isolation` list.
- `0078_user_metadata` (`lumibase_user_metadata`): per-site `publicMetadata` / `privateMetadata` of a user (LumiBase Identity A03); additive, in the `site_isolation` list of `rls-policies.sql`.
- `0079_passkey_site_scope`: nullable `site_id` on `lumibase_user_passkeys`, binding a frontend passkey to the site that registered it (LumiBase Identity A04); additive, no backfill (existing rows stay staff passkeys).
- `0080_identity_pools` (`lumibase_identity_pools`, `lumibase_users.pool_id`, `lumibase_user_identities.pool_id`, `lumibase_sites.end_user_pool_id`): identity pools (LumiBase Identity A01, #1202). Not additive: `pool_id` becomes NOT NULL, the global account-identity unique indexes are replaced by per-pool ones under the same names, and triggers enforce pool compatibility. Takes ACCESS EXCLUSIVE locks on `lumibase_users` and `lumibase_user_identities`; see Upgrade notes and the Identity pools entry under Added. Pools are instance-level and stay outside `site_isolation`.

### Upgrade notes

- Back up PostgreSQL, apply migrations `0058`–`0080` in order and re-apply `rls-policies.sql` before starting the new CMS. `0058`–`0079` are additive and their site-scoped tables are in the `site_isolation` list. `0080_identity_pools` is not additive: it makes `lumibase_users.pool_id` NOT NULL, swaps the account-identity unique indexes for per-pool ones and locks `lumibase_users` and `lumibase_user_identities` until the migration transaction commits, so sign-ins wait; plan a maintenance window on large instances and read the Identity pools entry under Added for the rolling-upgrade limits and the rollback steps.
- New features are off after the upgrade: Content Environments and co-editing are `dark` release flags (release them on the instance, then opt a site in with `PUT /api/v1/release-flags/site`); memberships, the Portal, comments and ActivityPub answer `404` until a site enables them. ActivityPub's public base URL is entered by hand.
- Migration `0070_item_reference_fks` adds the foreign keys above `NOT VALID` and then validates them. If old rows already point at a missing or other-site item, it logs a `WARNING` and leaves that key `NOT VALID` (new writes are still checked) instead of failing or deleting data; the header of the migration has the query to find those rows and the `VALIDATE CONSTRAINT` step. Requires PostgreSQL 15+, as since `0035`.
- Migration `0073_environment_apply_job` only adds nullable or defaulted columns to `lumibase_environment_merge_runs`; no RLS change. Optional new env: `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` (100), `ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR` (30).
- Migration `0071_content_environments` adds `lumibase_environments`, `lumibase_environment_lineage` and `lumibase_environment_merge_runs` (hand-written, additive, no backfill) and lists them in `rls-policies.sql`; re-apply that file on instances with RLS enabled. Nothing changes while the `content-environments` release flag is off.
- **Docker/Node behind a reverse proxy, `cloudflared` or an ingress:** set `LUMIBASE_TRUSTED_PROXIES` to the proxy's addresses, or every client counts as the proxy's IP and shares its rate limits. A proxy that only set `CF-Connecting-IP` must now append the client to `X-Forwarded-For`. `docker-compose.tls.yml` defaults the variable to Docker's private ranges; Helm users set it in `config`. Workers need nothing.
- **External JWT / social sign-in:** members removed before the upgrade have no removal record; remove them again to make the removal stick. Existing accounts are added to a new site by JIT only when the issuer has `jitProvisioning` on.
- **Governed retrieval** stays off until `LUMIBASE_RETRIEVAL_INDEX=true` (needs MeiliSearch, or `LUMIBASE_RETRIEVAL_ENGINE=pgvector` with the `vector` extension). Existing items are indexed on their next write, or at once with `lumibase reindex --retrieval`; the first reconcile embeds again and is charged to the embedding budget. To switch to pgvector later, install the extension and re-run `0076_retrieval_vectors.sql`.
- **Android app:** v2.5.0 Releases carry no `.apk`/`.aab`; get the app from its own distribution channel.
- **Contributors:** remove the old submodule with `git submodule deinit -f extensions && rm -rf .git/modules/extensions extensions` (or move it to `../lumibase-extensions`). `pnpm tauri:check`, `pnpm -F @lumibase/shell …` and the Shell check / Release Apps workflows no longer exist.
- Custom Worker entries that wrap `@lumibase/cms/cloudflare` must also re-export `MembershipFilter` when they adopt the new `wrangler.toml` bindings (Durable Object migration `v3`).

## [2.4.1] - 2026-12-13

### Version
- `v2.4.1`

### Date
- `2026-12-13`

### Highlights
- Security release for instances that host more than one site. Upgrade from any earlier version; there is no migration.

### Security
- **Cross-tenant account takeover through password reset ([GHSA-2vp9-4v9v-fgqh](https://github.com/khuepm/lumibase/security/advisories/GHSA-2vp9-4v9v-fgqh), High).** On an instance with several sites, a site's admin could have the reset link of an account from another site built from their own site URL and email template. Reset and verification links are now issued and accepted only for accounts with access to the requesting site. An account that reaches beyond that site gets a built-in email that links to the new Studio page `/reset-password`, never to a site's URL.
- A password reset or change now signs the account out on every site, not only the one it was made on.

### Fixed
- When the CMS serves the Studio (Docker), `/accept-invite` answered 404, so the link in an invitation email did not open.

### Upgrade notes
- **When the CMS serves the Studio itself (Docker image), set `LUMIBASE_PUBLIC_URL`** to that origin. Without it, accounts that belong to several sites, to an organization, or are the bootstrap admin get no reset email, and the server logs a warning.
- **When the Studio runs on a different origin from the API (for example Cloudflare Pages), do not point `LUMIBASE_PUBLIC_URL` at the Studio.** Unsubscribe and tracking links in member email, Git webhook URLs and the MCP OAuth resource URI are built from it and must stay on the API origin. In this setup 2.4.1 sends no reset email to those accounts; a later release adds `LUMIBASE_STUDIO_URL` for the Studio origin.
- **On Cloudflare Workers, 2.4.1 delivers no email.** It sends through MailChannels without credentials, and MailChannels refuses the request. A later release sends through Cloudflare Email Sending.
- Reset links sent to those accounts before the upgrade stop working; request a new one (links expire after one hour anyway).

### Migrations
- None

## [2.4.0] - 2026-12-05

### Version
- `v2.4.0`

### Date
- `2026-12-05`

### Highlights
- **Digital asset management (epic #670):** resumable TUS uploads on R2 and S3/MinIO, native ClamAV scanning with a pending-scan sweeper, a video pipeline (Cloudflare Stream / Mux) with HLS preview and caption tracks, and "Insert from library" in the rich-text and Markdown editors.
- **Backend templates (epic #900):** the `lumibase.template@v1` contract, a private per-site catalog with immutable revisions, install plans and atomic create-only installs, optional seed packs, governed MCP tools with plan-bound approval, the official `wordpress-alike` template and a Studio install review.
- **Editorial UX (epic #668):** presence, field focus and soft locks in the item editor, revision compare with per-field restore, bulk duplicate, a customisable home dashboard and navigation/resilience polish.
- **AI, agent skills & MCP (epic #671):** image and PDF input for the Copilot, a Content Agent in Slack and over a signed webhook, agent-proposed Site Skills, `ask_user` over stdio MCP and canonical MCP tool schemas.
- **Site-scoped admins and top-down delegation (#1067, epic #1038)**, and item writes now enforce `unique`, m2o targets and `defaultValue` on JSONB collections.

### Added
- **Site-scoped admins and top-down delegation (#1067, epic #1038).** Admin authority now follows the organization → site → member tiers. On `/api/v1/users` the `roleId` on invite and update must be one of the active site's roles (`400 ROLE_NOT_IN_SITE`). A site-scoped admin cannot update, remove or impersonate the bootstrap admin or an owner/admin of the site's organization (`403 OUTRANKS_SCOPE`), and can change the account-wide `status` only for someone who belongs to no other site (`403 STATUS_OUTSIDE_SCOPE`). `GET /api/v1/users` returns `organizationRole` and `manageable` for each member; Studio's **Users** page shows the organization role and hides edit and remove on members the caller cannot manage. See [User management](docs/en/security/user-management.md#admin-scope-and-delegation). No migration.
- Backend templates review hardening (epic #900, review P1). A plan and an installation baseline now keep the schema and only the chosen seed pack: the packs you did not choose, which can be another site's private sample data, are never copied into the target site, and schema-only keeps none. Reading another site's private catalog checks the caller's own membership in that site, both at plan time and again under the install lock; nothing resolved for the target site counts as access to the source. The success audit is written inside the install transaction. Cache invalidation and the CDC dispatch nudge are owed durably: an installation commits with `effectsCompletedAt: null`, and a retry of the same install or the five-minute `backend-template-effects-sweep` pays what a worker that died after commit left undone. Migration `0055_backend_template_review_hardening` strips unchosen packs from existing plans and installations and closes open plans, which must be planned again.
- Backend templates v1 acceptance (#909, epic #900 BT09). Adds a tutorial, *Create a blog backend from a template* (en+vi), covering REST, MCP and Studio. Adds a tenant-isolation test that installs under the RLS app role for two sites, an agent demo-install-then-populate journey, a fresh and upgrade migration rehearsal, and the acceptance matrix `.kiro/specs/backend-templates/evidence.md`.
- Studio backend templates page (#908, epic #900 BT08), at Data model → Backend templates. It shows the official and site catalog, imports a template from JSON, captures a site's collections, publishes and exports revisions. Installing goes through a review: exact revision, then an explicit target site (no default), an optional prefix, and a seed pack that is off by default. Changing any choice makes the preview stale and disables Install until you preview again. Each plan is installed once (`studio:<planId>` idempotency key), and errors say what to do next.
- Backend template tools on MCP (#906, epic #900 BT06): `listBackendTemplates`, `getBackendTemplate`, `validateBackendTemplate`, `createBackendTemplate`, `updateBackendTemplate`, `publishBackendTemplate`, `captureBackendTemplate`, `planBackendTemplate`, `instantiateBackendTemplate` and `getBackendTemplateInstallation`. They use the same services as REST and are for site admins only. `instantiateBackendTemplate` always waits for a human approval, which is bound to the plan (target site, template, version, digest, seed choice, namespace, target schema) and checked inside the install transaction. A missing destination site is `MISSING_INPUT`, never a default.
- Official backend template `wordpress-alike` 1.0.0 (#907, epic #900 BT07), bundled read-only with the CMS. It has author profiles (not login accounts), posts, hierarchical pages and categories, tags, explicit `post_categories` / `post_tags` junctions and threaded comments, with m2o relations aliased by field name and enforced status choices. It installs schema-only by default; the optional `demo` pack holds synthetic records across every collection and relation. It is a content model only: no PHP, no WordPress REST API compatibility, no plugins or themes.
- Backend template seed packs (#905, epic #900 BT05): installs are schema-only by default (`seedMode: none`, zero content even when packs exist). `seedMode: "pack"` with `seedPack` installs that pack inside the install transaction through the caller's own item service, so their permissions and validation apply and one denied record rolls back the whole install. Logical keys become fresh ids per site. Required references are created first and optional ones are set in a second pass. No users, credentials, files, fetches, flows or webhooks are involved, and retries never reseed. Contradictory seed input is refused before any write.
- Backend template installation (#904, epic #900 BT04): `POST /api/v1/backend-templates/installations` applies a plan in one database transaction. Schema, the optional seed and the installation provenance commit together, or nothing does, and there is no non-transactional fallback. A per-site lock re-checks plan state, expiry, the target schema fingerprint and the caller's admin rights before any write. Installs are create-only. The idempotency key is bound to the plan payload: a retry returns the committed installation, and another payload is `IDEMPOTENCY_CONFLICT`. Cache invalidation, CDC dispatch and the success audit run after commit only. Migration `0054_backend_template_installations`.
- Backend template plans (#903, epic #900 BT03): `POST /api/v1/backend-templates/plans` previews installing an exact template revision (catalog + slug + version, optionally pinned by digest) into the site of the request. The target is explicit (`MISSING_INPUT` / `SITE_MISMATCH`), and a private source catalog is authorized separately. An ambiguous display name is `AMBIGUOUS_TEMPLATE`. A namespace (`prefix` / `map`) rewrites only structural collection references. Installs are create-only: a same-name target collection is `NAME_CONFLICT`. Storage, CMS version range and transactional runtime are checked up front. The plan writes no schema or content, stores a 15-minute snapshot with the target schema fingerprint, and `verify` closes it as expired or invalidated (`STALE_PLAN`). Migration `0053_backend_template_plans`.
- Backend template catalog (#902, epic #900 BT02): each site keeps private templates under `/api/v1/backend-templates` (site admins). Drafts use optimistic `draftRevision` edits. Published revisions are immutable and content-addressed (`sha256` of the canonical document): an identical retry returns the existing revision, and different content under a published version is refused. Capture turns selected collections of the site into a draft, failing with `MISSING_DEPENDENCY` instead of widening; it is schema-only unless seed capture is asked for, which reads items with the caller's own permissions and drops secrets. Official templates are read-only bundle assets. Migration `0052_backend_templates` (site-isolated; re-apply `rls-policies.sql`).
- Backend template contract (#901, epic #900 BT01): `lumibase.template@v1`, a JSON document that embeds a `lumibase.config@v1` manifest (collections, fields, relations) with optional named seed packs that use logical record keys. `@lumibase/contracts/backend-templates` provides strict ingestion (duplicate JSON keys refused, never last-wins), structural and cross-reference validation with stable codes and JSON paths, limits (2 MiB, depth 32, 100 collections, 2000 fields, 500 relations, 1000 seed records, 1 MiB seed values), a generated JSON Schema, and a canonical SHA-256 digest that ignores key and list order. Templates cannot carry ids, site ids, SQL, webhooks, settings, permissions or secrets. Contract only: the catalog, plan, install, MCP tools and Studio come with #902–#909. See [Backend templates](docs/en/features/backend-templates.md).
- **Media picker API completed (#708, epic #670 D08).** The rich-text (`wysiwyg`) and `markdown` editors gain "Insert from library", backed by the same picker as file fields and extensions: images are embedded as `<img>` / `![alt](url)` at the caret, and other files as links. The markdown preview now renders images. Picked assets carry `url` (the version-pinned delivery URL) and `alt`. The picker gains type chips (Images / Video / Audio / Documents, never wider than `allowedMimeTypes`) and `kind` / `search` options in `@lumibase/extension-sdk`'s `openMediaPicker()`.
- **Resumable uploads (TUS 1.0) (#704, epic #670 D04).** `/api/v1/files/tus` implements TUS core plus `creation`, `termination` and `expiration`. Chunks stream into an R2 (Workers) or S3/MinIO (Docker) multipart upload through the runtime's new optional `MultipartStorage` port, committed all-or-nothing under a single-writer lease, so a dropped connection resumes from the last committed byte. The upload guard checks the creation declaration like a direct upload (public block, size cap, MIME allowlist, filename, extension ↔ MIME); `files:create` and folder placement are checked at creation and again at completion, the first chunk is content-sniffed and the assembled file gets the polyglot scan before the file row is created (`X-Lumi-File-Id`). Only the creator or a site admin can see an upload. Uploads expire 24 h after the last chunk; the `upload-expiry` sweep (hourly, Docker and Workers) aborts them. The Studio media library uploads files of 32 MiB and more this way and resumes after a reload. Migration `0051_upload_sessions` adds `lumibase_upload_sessions` (additive).
- **Malware scanning: native ClamAV + pending-scan sweeper (#707, epic #670 D07).** A clamd adapter streams uploads over TCP (`zINSTREAM`) when `CLAMD_HOST` / `CLAMD_PORT` are set. It is Docker-only, behind the runtime's new optional `clamd` client, and preferred over `MALWARE_SCAN_URL`; Workers keep the HTTP adapter. A sweep re-scans files left `pending` for more than ten minutes (at most 50 per pass). It runs as a leader-locked cron every five minutes on Docker and from the five-minute Cron Trigger on Workers, and skips sites that have switched scanning off. Migration `0050_malware_scan_pending_idx` adds the partial index it uses (additive).
- **Studio video preview, processing status and caption editor (#871 part 3, epic #670).** A video's asset drawer shows the processing state (polled while the provider works), the error with a **Retry processing** button, and a preview player. The player uses HLS through hls.js (`hls.js@1.7.4`), loaded only when a ready video is opened, and falls back to native HLS where Media Source is missing. The poster and WebVTT tracks are fetched and played from `blob:` URLs, so Studio's CSP stays unchanged. The **Captions & subtitles** section lists, adds (WebVTT from the media library, site locale, kind, label), sets the default for and removes tracks. `@lumibase/sdk` gains `files.video.{get,retry,playback}` and `files.captions.{list,add,update,remove}`, and `DamSettingsResource.video`.
- **Video captions and subtitles (#871 part 2, epic #670).** A video can link WebVTT files from the library as tracks, one per locale and kind (`subtitles`, `captions`, `descriptions`, `chapters`), with at most one default per kind. `GET /api/v1/files/:id/captions` returns what an HTML `<track>` needs, including a version-pinned `src`. `POST`, `PATCH` and `DELETE` attach, edit and detach tracks; they check the video type, the caption file's type and visibility, and that the locale is one of the site's locales. The caption file stays an ordinary asset with its own permissions, versions and replace in place. `text/vtt` (`.vtt`) joins the upload catalogue, off by default; the upload guard requires the `WEBVTT` signature, so HTML or SVG cannot pass as captions. Migration `0049_file_captions` adds `lumibase_file_captions` (additive).
- **Video pipeline, part 1 (#871, epic #670).** `video/*` uploads can be transcoded by an external provider behind a new port, with adapters for **Cloudflare Stream** and **Mux** (plain HTTP, so the same code runs on Workers and Docker). The provider is a deployment setting (`VIDEO_PROVIDER` plus `CF_STREAM_*` / `MUX_*`), and each site opts in with `files.dam.video.enabled`. A video moves `uploaded → processing → ready | failed`. It waits for the malware scan, then the provider pulls the original from a short-lived signed URL (`GET /api/v1/video/source/:token`) and reports back through a signature-verified webhook (`POST /api/v1/video/webhook/:provider`). Duration and dimensions are copied onto the file. `GET /api/v1/files/:id/video` reports the state, `POST …/video/retry` re-submits, and `GET …/video/playback` returns HLS and poster URLs that are provider-signed and expiring by default. A replace re-processes the file and a delete removes the provider asset. A five-minute `video-sweep` (Docker and Workers) submits queued videos, polls when a webhook was lost and times out stuck ones. Migration `0048_video_assets` adds `lumibase_video_assets` (additive). Captions and the Studio player come in follow-up PRs.
- **Customisable Studio home dashboard** (epic #668, #691): `/dashboard` is a 12-column widget grid with drag to move and resize, built-in widgets (collections, recent activity, an Insights chart, scheduled releases, agent runs, notes) and `panel` UI extensions as widgets (rendered through `ExtensionComponent`; `defineDashboardWidget` in `@lumibase/extension-sdk`). Each user saves their own layout; site admins can set a site default (audited). New endpoints `/api/v1/dashboard/layout` and `/api/v1/dashboard/layout/site-default`; new table `lumibase_dashboard_layouts` (migration `0056`, RLS by `site_id`). See [Studio home dashboard](docs/en/features/studio-dashboard.md).
- Studio navigation and resilience (epic #668, #694): collection lists keep their page, sort and filters in the URL (Back returns to the same view); breadcrumbs in the item editor and create form; singleton collections open straight in their form (`?list=1` shows the list); reads retry transient failures (offline, 429, 502–504, honouring `Retry-After`) and a **Try again** box re-runs failed reads or re-sends a failed save; a route that throws shows **Try again** / **Go to Content** instead of a blank page.
- Collaborative editing in the item editor (epic #668, #685): field focus badges and soft locks with **Take over** on the presence channel (`focus` / `lock`, server-stamped `lock.since`, `meta` capped at 2 KB, presence filtered to the collections each recipient may read); presence now also works on the Docker Node hub (per process); a banner offers to merge a newer version saved elsewhere, and a refused stale save (`412`) can **Merge with latest** (three-way, per field) or **Overwrite with my changes**.
- Revision comparison (epic #668, #686): `GET /items/:collection/:id/revisions/compare?from=&to=` diffs any two snapshots (a revision, the empty state or the live item), decrypted and field-masked like a normal read; `POST /items/:collection/:id/revisions/:revisionId/restore` restores some or all fields as a new revision. Studio's Revisions tab gains a Compare mode with field-aware, side-by-side diffs (word-level text, list members, JSON leaf paths) and per-field Restore; the Versions tab uses the same rendering. SDK `compareRevisions()` / `restoreRevisionFields()`.
- Bulk duplicate in the collection list: **Duplicate (n)** copies every selected item, one request each (#689).
- Copilot accepts images and PDFs as input (#709, epic #671 A01). `POST /api/v1/ai/chat` takes `attachments: [{ fileId }]`: up to 4 media-library files per turn (PNG/JPEG/GIF/WebP ≤ 5 MB, PDF ≤ 10 MB, 20 MB in total). Files are read with the caller's own `files::read` access and sent as native image/document blocks by the OpenAI, Anthropic, Gemini and Vertex adapters; Workers AI answers `422 LLM_ATTACHMENTS_UNSUPPORTED`. The conversation stores file ids and names, never bytes. New read-only skills `describeImage` (alt text) and `extractFieldsFromPdf` (proposed field values; creating the item stays a governed `createItem`). The Studio assistant gains Attach (media library) and Upload buttons and is now mounted in the app shell. Sending PDFs needs `LLM_CONTEXT_WINDOW_TOKENS` set to the model's real window. See [AI skills → Images and PDFs](docs/en/ai-skills.md#images-and-pdfs-as-input-709).
- Content Agent from chat (#711, epic #671 A03): mention the LumiBase app in Slack (or use a slash command) and it runs one Copilot turn **as the linked LumiBase user**, replying in the thread. Actions that need approval come back with Approve / Reject buttons, decided as the clicking user's linked account through the same approval endpoint as Studio. A signed generic webhook (`X-Lumibase-Signature: v1=…`) does the same for Teams, Discord or a custom bot, synchronously. Requests are HMAC-verified with a 5-minute window and are idempotent per event. Integrations are installed per site (`/api/v1/chat-agent/integrations`, site admin), with secrets encrypted by `ENCRYPTION_KEY` and never returned. Migration `0057_chat_agent` adds `lumibase_chat_integrations`, `lumibase_chat_user_links` and `lumibase_chat_events` (site-isolated; re-apply `rls-policies.sql`). See [Chat agent](docs/en/features/chat-agent.md).
- Site Skills reach stdio MCP clients and agents can propose them (#712, epic #671 A04). `@lumibase/mcp-server` forwards `prompts/list` / `prompts/get` to the governed HTTP endpoint, so the same admin-only access rules apply. New harness tool `proposeSiteSkill` (`config:write`, `dangerous`): below autopilot it always waits for a human's approval, and an approved proposal creates a **draft** skill (never active, never overwrites a slug) with the agent and its rationale on the version trail. See [Site Skills](docs/en/features/site-skills.md#agent-proposals).
- `askUser` completed (#710): the stdio `@lumibase/mcp-server` adds `ask_user` and `get_user_answer`, routed to the governed endpoint with no REST fallback (B208); `GET /api/v1/agent/approvals` now honours its documented `status` filter, default `pending` (`?status=all` for every status), so an old pending approval can no longer fall off the 100-row page (B209).
- MCP tool-schema fidelity completed (#716): the 25 HTTP skills that advertised `{type:"object"}` or an unenforced hand-written schema (`listItems`, `listCollections`, `getDeploymentStatus`, `listVersions`, …) now have canonical schemas, so `tools/list` says what they read and a call with an unknown or missing required key is refused with `VALIDATION` (B204). A per-site `agent_tools` schema override is advertised only when it is well formed and narrowing, and is then enforced (B205). An extension tool's `inputSchema` must be in the subset the harness enforces.

### Changed
- **Item writes enforce what the schema declares (B240–B242, epic #900 dependency).** Values of JSONB collections had no database constraint behind `unique`, `defaultValue` or an m2o relation. On every write path (REST, MCP, flows, imports, template seeds): a `unique` field refuses a value another live item of the site and collection holds (`409 RECORD_NOT_UNIQUE`; concurrent writers of one value: exactly one wins); an m2o value, and the foreign key on an o2m's many side, must name a live item of the related collection in the same site (`400 INVALID_FOREIGN_KEY`); a create fills absent keys from `defaultValue` before validation. Updates check only the values they change. Encrypted fields are not checked for uniqueness, and relations to system or external collections are not checked.

### Fixed
- **Desktop/mobile app: onboarding instead of jumping to the hosted Studio.** Release builds of `apps/shell` navigated the window to `https://studio.lumibase.dev` whenever it answered with anything below 500. That Studio is bound to its own CMS, can sit behind an access gateway, and keeps its private admin path off `/` (a deliberate "Not found"), so the app skipped the server screen and left users on a page they could not use. The remote upgrade is now opt-in (`LUMIBASE_STUDIO_URL` at build time, 2xx only, no redirects). The bundled Studio opens an onboarding flow: welcome → server (checked against `/health`, which must be a LumiBase health document; specific messages for unreachable/CORS with the origin to allow, timeout, access gateway, not-LumiBase and server errors; recent servers) → admin path for an initialized server (remembered per server, corrected after sign-in from `GET /api/v1/me/admin-path`; a fresh server goes to the setup wizard) → confirm. Sign-in and the root page show the connected server with **Change server**. Inside the shell, root-relative `fetch('/api/…')` calls (sign-in, MFA, recovery, some settings pages) are routed to the chosen server; before, they hit `tauri://localhost` and sign-in could not work. Offline: onboarding and the start screen say the device is offline instead of blaming the server, retry once when the network is back, and **Change server** is disabled until then so a dropped connection never clears the saved server or session. Security: the server must be `https://` (plain `http://` only for loopback; a plain-http server saved by an older build reopens onboarding), `LUMIBASE_STUDIO_URL` must be `https://`, and finishing onboarding clears any stored session so a token from another server is never sent to the new one. No CMS change, no migration.
- Deployment webhooks are rate-limited per client IP before the site's secret is read (#867, epic #675). `POST /api/v1/deployments/webhook/:provider[/:siteId]` is public and reads the webhook secret from the database before it can check the signature, so anyone could make the API run one settings query per request. A dedicated limiter keyed by IP only (`rl:deploy-webhook:${ip}`, no site id, separate from the Delivery API budget) now runs first: `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT`, default 600 req/min/IP, `0` disables. Over it → `429 RATE_LIMITED` with `Retry-After`; providers retry. Adds the missing negative tests (no signature, unconfigured vs unknown site answer the same `401`, Netlify JWS, trailing slash and `%2F` in `:siteId`) and a real-Postgres RLS case for the path tenant. No migration.
- Copilot: the tool catalogue no longer eats the default context budget. It was counted at one byte per token (31,133 of the default 32,768 tokens with system prompt and output reserve), leaving almost no room for history or files when `LLM_CONTEXT_WINDOW_TOKENS` is unset. The code-defined catalogue now counts at 3 bytes per token (measured ≈ 4.7); messages and the system prompt, which carry user and tenant text, still count one byte per token. A test fails if the catalogue grows past half the default window (epic #671).
- Studio backend templates: the private catalog and **Import as draft** called `/api/v1/backend-templates/` with a trailing slash, which the router answers with `404`, so the page showed "The template or revision no longer exists" and imports failed. Both now call `/api/v1/backend-templates` (epic #900).
- Item editor: restoring a field from **Revisions → Compare** (or reverting a revision) no longer reports the editor's own restore as "a newer version … saved by someone else". The draft now re-hydrates after the item refetch, not from the cached pre-restore copy (epic #668).
- TUS discovery: `OPTIONS /api/v1/files/tus` without `Access-Control-Request-Method` now reaches the files route and returns `Tus-Version`, `Tus-Extension` and `Tus-Max-Size`. The CORS middleware used to answer it as a preflight with none of them (epic #670).
- Copilot in Studio: replies show again on deployments with a queue (Docker with Redis, Workers with `FLOW_RUNS_QUEUE`). Studio sent `Prefer: respond-async`, got `202` + a run id, and printed "Request queued … Poll GET /api/v1/flows/runs/…" instead of the answer; that route is admin-only, so it could not poll either. Studio now calls `POST /api/v1/ai/chat` synchronously, the same path turns with attachments already took. API clients can still ask for `respond-async`.
- CORS: `Prefer` is an allowed request header, so the Copilot's `Prefer: respond-async` call to `POST /api/v1/ai/chat` passes the preflight when Studio is on another origin (the desktop shell, a split Studio/API domain).

### Security
- **`cross-spawn` raised to `^7.1.2` ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), critical on Windows).** Reached in production through `@modelcontextprotocol/sdk` (stdio transport of `@lumibase/mcp-server`); the override is scoped to `cross-spawn@7` and recorded in [Dependency overrides](docs/en/security/dependency-overrides.md) (#1100).
- **Public chat-agent routes: per-IP limit and bounded signature-rejection audit.** `/api/v1/chat-agent/slack/*` and `/api/v1/chat-agent/webhook/*` are public and loaded the integration and decrypted its signing secret, then wrote one `chat_agent_signature_rejected` audit row, for every request with a bad signature. They now run a per-client-IP limiter first (`LUMIBASE_CHAT_AGENT_RATE_LIMIT`, default 600 req/min, `0` disables; `429 RATE_LIMITED` with `Retry-After`; a limiter outage follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`), and rejection rows are aggregated per integration, reason and window (`LUMIBASE_CHAT_AGENT_AUDIT_WINDOW_SECONDS`, default 300 s: the first rejection, then every 10th/100th/… with `metadata.rejection.count`), so even rotating addresses write a bounded number of rows. New metric `lumibase_chat_agent_signature_rejections_total`. No migration.
- **Per-site budget for paid AI generation calls.** Only AI decisions had a quota; every other model call (the Copilot turn on `POST /api/v1/ai/chat` and its async worker, the harness generation skills from the Copilot, MCP and agent runs, intent compile, the constitution compiler and LLM judge) was bounded only by the general request limiter, which fails open. Any member with a single permission could keep the provider key busy. These calls are now charged to a per-site generation quota before the provider is called: `AI_SITE_REQUESTS_PER_HOUR` (default 300), `AI_SITE_MAX_CONCURRENT` (4), `AI_SITE_TOKENS_PER_DAY` (5,000,000 estimated tokens, settled with the provider-reported usage) and `AI_PRINCIPAL_REQUESTS_PER_HOUR` (120 per user or API key). A site may tighten them in its `aiGeneration` setting, never raise them. Over a limit → `429 AI_GENERATION_QUOTA_EXCEEDED` / `AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED` / `AI_GENERATION_CONCURRENCY_LIMITED` / `AI_GENERATION_BUDGET_EXCEEDED` with `Retry-After`. The quota uses the runtime counter directly and fails closed (`503 AI_GENERATION_QUOTA_UNAVAILABLE`), so model spend no longer depends on a rate limiter that fails open. Counters are separate from the decision quota, and decisions are not charged twice; no provider configured (`echo`) is free. A source-scan test fails when a new unbudgeted model call site appears. The decision quota's counter logic moved to the shared `services/quota-ledger.ts` without a behaviour change. No migration.
- **Content versions and revision history check item permissions (#1104).** `GET`/`PATCH`/`DELETE` on `/items/:collection/:id/versions/:key` filtered only by site, collection, item and key, so a member with limited or no access to an item in the same site could read, edit or delete its draft versions. `GET /items/:collection/:id/revisions` likewise returned every revision snapshot without checking the item. Version and revision reads now need `read` on the item (the same collection grant and item-level rule as a normal read, trashed items included for revisions) and their `data` / `before` / `after` are field-masked for the caller; version `update` needs `update` on the item and may write only fields the caller can write; `remove` and `create` need `update`. Calls without a principal (system callers) are unchanged.
- **Copilot chat authorizes the caller before the model call; chat-agent webhook replays are rejected (#1121).** `POST /api/v1/ai/chat` stored the user turn and called the provider before checking the caller, so a publishable API key or a `frontend` session, even with a role without permissions, bought one model call per request. It now returns `403 FORBIDDEN` before reading the body, writing anything or calling the provider when the caller is a publishable key or frontend session (or an unknown caller class), does not resolve for the site, or holds no capability at all. The async worker (`Prefer: respond-async`) applies the same check at pickup; a refused job ends `denied`. Refusals write no audit row, conversation or message. `POST /api/v1/chat-agent/webhook/:siteId/:integrationId/messages` deduplicated only on the unsigned `X-Lumibase-Delivery` header, so the same signed request could be replayed inside the 300 s signature window; every request now also records an event keyed by the hash of the signed timestamp and body, and a replay gets `409 DUPLICATE_DELIVERY`. No migration.
- **Rate limiter fallback is visible.** The Cloudflare rate limiter's per-isolate memory fallback (no counter binding, or a failing counter) is counted in the new metric `lumibase_rate_limiter_memory_fallback_total`; a non-zero value means limits are not shared across isolates. The fail-open default of `LUMIBASE_RATE_LIMIT_FAIL_CLOSED` is unchanged and now documented, with the production recommendation.
- **Dev image and RTL e2e tooling pinned by hash (OpenSSF Scorecard PinnedDependencies).** `docker/Dockerfile.dev` now uses the same `node:22-slim@sha256:…` digest as `docker/Dockerfile` (Dependabot already tracks `/docker`). The Studio RTL e2e installs Playwright with `npm ci` from `.github/e2e-tools/package-lock.json` instead of `npm install --global`, so the package is verified against its lockfile integrity hash; Dependabot watches the new directory.
- **Least-privilege `GITHUB_TOKEN` in every workflow (OpenSSF Scorecard TokenPermissions).** `codeql`, `docker`, `docker-publish`, `docs-i18n-sync` and `docs-self-heal` now declare `permissions: contents: read` at the top, and `sync-extensions-submodule` grants `contents: write` only to its one job instead of the whole workflow. The repository default is already `read` and every job declares its own permissions, so no job loses access. The remaining job-level `contents: write` grants (GitHub Release creation and asset upload in `release` / `release-apps`, the docs bot pushes) are required and stay.

### Migrations
- `0048_video_assets` (`lumibase_video_assets`) and `0049_file_captions` (`lumibase_file_captions`): video pipeline and caption tracks (#871, epic #670).
- `0050_malware_scan_pending_idx`: partial index for the pending-scan sweeper (#707, epic #670).
- `0051_upload_sessions` (`lumibase_upload_sessions`): TUS resumable uploads (#704, epic #670).
- `0052_backend_templates`, `0053_backend_template_plans`, `0054_backend_template_installations`: backend template catalog, plans and installations (#902–#904, epic #900).
- `0055_backend_template_review_hardening`: drops unchosen seed packs from plans and baselines and closes open plans (epic #900).
- `0056_dashboard_layouts` (`lumibase_dashboard_layouts`): Studio home dashboard layouts (#691, epic #668).
- `0057_chat_agent` (`lumibase_chat_integrations`, `lumibase_chat_user_links`, `lumibase_chat_events`): Content Agent from Slack and signed webhooks (#711, epic #671).
- All are additive and re-runnable; every new table is in the `site_isolation` list of `packages/database/migrations/rls-policies.sql`.

### Upgrade notes
- Back up PostgreSQL, apply migrations `0048`–`0057` and re-apply `rls-policies.sql` before starting the new CMS.
- Existing duplicates and dangling references are left as they are, and do not block edits of other fields. A client that wrote a duplicate `unique` value or a reference to a missing, deleted or other-site item now gets `409`/`400` instead of a stored row.
- Migration `0055_backend_template_review_hardening` closes open backend template plans; plan again after upgrading.
- Content versions: creating a version now needs `update` on the item (it needed `read`), and members without `read` on an item get `403`/`404` on its versions and revision history instead of the data (#1104).
- Copilot: publishable API keys, `frontend` sessions and roles with no permission at all now get `403 FORBIDDEN` on `POST /api/v1/ai/chat`. Call it with a staff session or a secret API key whose role has at least one permission. Two webhook chat-agent messages with an identical body signed in the same second are now treated as one delivery (`409 DUPLICATE_DELIVERY`) (#1121).
- AI generation calls now have per-site limits by default: 300 calls per site per hour, 120 per user or API key per hour, 4 in flight and 5,000,000 estimated tokens per UTC day. A site or member above those numbers gets `429` after the upgrade. If that is expected traffic, raise `AI_SITE_REQUESTS_PER_HOUR`, `AI_PRINCIPAL_REQUESTS_PER_HOUR`, `AI_SITE_MAX_CONCURRENT` or `AI_SITE_TOKENS_PER_DAY`. With a paid `LLM_PROVIDER`, the runtime cache must work (Redis on Docker, the counter Durable Object on Workers): without it, generation calls are refused with `503 AI_GENERATION_QUOTA_UNAVAILABLE`.

## [2.3.1] - 2026-11-29

### Version
- `v2.3.1`

### Date
- `2026-11-29`

### Highlights
- **Personalisation, A/B experiments and commerce adapters (epic #678):** edge-resolved audiences and content variants, A/B tests on pages and items with an Insights report and approval-gated winners, and Medusa/Shopify product and promotion sync.
- **Owner invites and self-service account deletion (epic #1038)**, and invited teammates can finally accept their invite and sign in.
- Copilot keeps its whole chat history again on the default models (128k default window).

### Added
- **Owner invites in the setup wizard (#1042, epic #1038).** A teammate invited as Owner during setup becomes an Owner of the organization the setup creates, with the Administrator role on the default site. Several Owners are allowed; the `LAST_OWNER` guard still applies.
- **Self-service account deletion (#1049, epic #1038).** `GET /me/delete`, `POST /me/delete/passkey-options` and `POST /me/delete` let a user delete their own account after re-authenticating with their password (plus their second factor when enrolled) or a passkey; an SSO account without a passkey gets `REAUTH_UNAVAILABLE`. It is refused for the last Owner, site admin or instance admin. Deletion is a soft delete (`status='deleted'`) that revokes sessions, passkeys, TOTP, recovery codes and the user's API keys, and every path that could revive a deleted account is blocked. Studio: **Settings → Security → Delete account**.
- **Cloudflare Web Analytics on the docs and landing sites (#1045).** With `VITE_CF_BEACON_TOKEN` (docs) or `NEXT_PUBLIC_CF_BEACON_TOKEN` (landing), a 32-hex-character token, the build adds the cookieless beacon; without a valid token there is none. The Studio never loads it.
- **Commerce content adapters: Medusa and Shopify (#764, epic #678).** A site admin connects a store with `PUT /api/v1/integrations/commerce/:provider`:
  - Medusa v2 Admin REST with a secret API key; Shopify Admin GraphQL `2026-10` (supported until 2027-10-16) with an app token. A response served by another version (Shopify's fall-forward from a retired version) is refused with `COMMERCE_API_VERSION_MISMATCH`, a unit test fails 90 days before the pin's end of support, and the weekly `commerce-contract` workflow introspects a real development store (`SHOPIFY_CONTRACT_SHOP` / `SHOPIFY_CONTRACT_TOKEN` secrets).
  - The credentials are checked first and stored as one encrypted site tool secret, never returned.
  - A Medusa URL that is private, loopback or a metadata address is refused (SSRF guard, also after DNS resolution); Shopify calls only go to `<store>.myshopify.com`.

  Products (variants, prices with quantity tiers, compare-at prices) and promotions sync into the ordinary collections `commerce_products` and `commerce_promotions`. Writes go through the item service, so revisions, CDC, search and delivery-cache invalidation apply. Signed webhooks make a store change appear within seconds:
  - `POST /api/v1/commerce-webhooks/:site_id/:provider`, verified with `X-Lumi-Signature` or `X-Shopify-Hmac-Sha256`, and rate-limited;
  - the event only names the product, which is re-read from the provider.

  `POST …/:provider/sync` runs a full sync and prunes what the store dropped. Two block templates, `block_product_card` and `block_promotion`, are created on connect, and `@lumibase/sdk` gains `priceTiers`, `unitPrice` and `formatPriceTiers` to render tiered prices. No cart or checkout. No migration. A Studio connect screen and a periodic background sync are not done yet (backlog B239).
- **A/B experiments with an Insights report and approval-gated winners (#763, epic #678).** An experiment splits a page's or an item's traffic between 2–4 arms. One arm is `control` (the published content); each other arm overrides content like a personalisation variant. `GET /api/v1/deliver/page/:site_id/:slug` assigns a visitor an arm deterministically from `X-Lumi-Visitor` (the site's own opaque id), and only with `X-Lumi-Consent: analytics`. Without consent, or without an id, the visitor gets the control content and is not counted. Every cache tier is keyed by the assigned arms (`__exp` edge key, app-cache key, `ETag`), never by the visitor; `Vary` adds `X-Lumi-Visitor`. The response lists `experiments: [{ key, arm }]` and `X-Lumi-Experiments`. The frontend reports exposures and conversions to the public, rate-limited beacon `POST /api/v1/experiment-events/:site_id`, which needs analytics consent and drops bots, DNT and GPC. It counts per visitor (the `X-Lumi-Visitor` stored only as a per-experiment SHA-256): one exposure, in the arm assignment gives the visitor, and at most one conversion after it, which must carry the experiment's goal. Replays therefore change nothing and conversions never exceed exposures. `@lumibase/analytics-consent` gains `sendExperimentEvents`. `GET /api/v1/experiments/:id/report` gives per-arm rates, uplift, a two-proportion z-test against control (Bonferroni-corrected) and a recommendation once every arm reaches `minSampleSize`. Studio shows it under **Insights → Experiments**. Promotion always goes through an approval: `POST /api/v1/experiments/:id/promote` and the agent skill `promoteExperimentWinner` (`dangerous`) both park an approval. Once approved, the arm becomes the published page or item through the page and item services, and the experiment completes. `analyzeExperiment` lets an agent read the report. Admin API `/api/v1/experiments` (site admin): at most 5 running per site, one per subject. Migration `0047_experiments`. Creating experiments in Studio is not done yet (backlog B238).
- **Personalisation: audiences and content variants resolved at the edge (#762, epic #678).** Sites can define audiences, which are prioritised rules over country (the CDN's geo header), locale, UTM parameters and custom attributes the site's server sends in `X-Lumi-Attrs` (for example a member tier). They can then give a page (title / layout) or an item (data fields) a published variant per audience. `GET /api/v1/deliver/page/:site_id/:slug` resolves the audience before any cache tier and keys every tier by it: an `__aud` edge key, the app-cache key and the `ETag`, plus `Vary` on the input headers. A site therefore keeps at most one cached copy per audience. The route returns `personalisation: { audience, variants }` and `X-Lumi-Variant`. UTM and custom attributes are only read with `X-Lumi-Consent: personalization`; `DNT` / `Sec-GPC` withdraw it. With analytics consent, a daily exposure is counted per page and audience, storing no visitor data; `@lumibase/analytics-consent` gains `trackVariantExposure` for a consent-gated GA4 event. Admin API: `/api/v1/personalisation/{audiences,variants,exposures}` (site admin). Migration `0046_personalisation`. Sites without audiences are delivered exactly as before. No Studio editor yet (backlog B236).

### Security
- **Extension loads no longer download the bundle on every request (#1008 follow-up).** Since the verified-bytes fix, each Node extension load (one per request with hooks) downloaded and hashed its bundle again. A pinned bundle (recorded `bundleSha256`) is now kept in memory under that digest (at most 64 bundles, 64 MB) and reused; the signature is still checked on every load, so revoking a publisher key takes effect at once. Unpinned bundles are downloaded each time, as before.
- **Dependency advisories (dev-only and examples).** `glob@13` is overridden to `^14.0.6` ([GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)) and `minimatch@10` to `^11.0.9` ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)); both are reached only by dev tooling (Storybook docgen, typescript-eslint), with no backport on those majors. `examples/hono-webhook` and `examples/extension-email-setup` move to `zod ^4.6.7` ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)). No runtime change to the CMS or Studio.

### Fixed
- **Invited teammates can accept their invite and sign in (#1070, epic #1038).** A teammate invited from the setup wizard or `POST /users/invite` was created `invited` with no password and had no way to sign in. The invite email now links to `<studio origin>/accept-invite?token=…` (a single-use, 7-day token with its own audience); `POST /api/v1/auth/accept-invite` sets the first password under the password policy and activates the account in one conditional update, and only a pending invite placeholder can be activated. The setup wizard now sends the invite emails after `POST /setup/complete`. Instances without email configured still cannot deliver the link.
- Copilot no longer silently drops the oldest chat history once the skill catalogue grows. The system prompt and the full tool catalogue count against the model window, and under the flat 32,768-token default the catalogue alone took about 28 KB, so even a short conversation lost its earliest turns. The default models now get a 128,000-token window (`gpt-4o-mini`, `gpt-4.1-nano`, the default Claude and Gemini models, Llama 3.1 8B on NVIDIA); Llama 3.1 8B on Workers AI and unknown models keep 32,768. `LLM_CONTEXT_WINDOW_TOKENS` still overrides it.

### Migrations
- `0046_personalisation`: audiences, content variants and the daily exposure rollup (#762); additive, no backfill.
- `0047_experiments`: experiments, arms and per-visitor participation (#763); additive, no backfill.
- Both are re-runnable, and their tables are in the `site_isolation` list of `packages/database/migrations/rls-policies.sql`: re-apply that file after migrating on instances with RLS enabled.

### Upgrade notes
- Back up PostgreSQL, apply migrations `0046`–`0047` and re-apply `rls-policies.sql` before starting the new CMS.
- Copilot's default context window: deployments on the known default models now send up to 128,000 tokens per request instead of 32,768 (more history reaches the model, and token usage per long conversation can grow). Set `LLM_CONTEXT_WINDOW_TOKENS` to keep a lower ceiling.
- Cloudflare Web Analytics: if automatic injection is enabled for the Studio's hostname in the Cloudflare dashboard, turn it off; the Studio's CSP blocks the injected script.

## [2.3.0] - 2026-11-29

### Version
- `v2.3.0`

### Date
- `2026-11-29`

### Highlights
- A small release on purpose: two epics, each complete, so the release could be tested end to end (#1058).
- **Visual page composer (epic #667, V06 #684):** compose a delivery page from registered blocks in the Studio, drag-and-drop by region, with server-side validation and page preview. Preview now also covers a whole release and a single content version (V04 #682). This finishes epic #667.
- **Figma import (epic #677, #758):** turn a Figma frame into a working block template and map its design tokens to the Studio theme. This finishes epic #677.

### Added
- **Page composer (#684).** Mark a collection as a page block (`meta.pageBlock: true`, or **Data model → Display → Use as a page block**); `GET /api/v1/pages/blocks` lists the palette. **Pages** in the Studio sidebar lists pages and opens the composer: blocks on the left, regions and their sections in the middle (drag by handle, keyboard included; move between regions, duplicate, remove), section settings on the right using the item form's field editors, so `blocks` fields nest. **Visible in** limits a section to some locales; **Data source** binds it to a collection's latest published items. The layout is stored as `layoutConfig` v1 (`version: 1`, `regions`, `sections[].styleConfig.region` / `locales`, optional `source`), so `GET /api/v1/deliver/page/:site_id/:slug` is unchanged. `selectPageSections()` in `@lumibase/contracts` picks a region's sections for a locale. See [Page composer](docs/en/features/page-composer.md).
- **Write-time page validation.** `POST`/`PATCH /api/v1/pages` reject a v1 layout with `400` and a `field` path per problem (`sections.1.data.title`) when a block is not registered, block data does not match its fields, a region is undeclared, a section id repeats, a `source` names a missing collection or asks for anything other than published items, or block data fills an encrypted or pii/phi field.
- **Page preview.** **Settings → Preview → Page URL** (`pageUrl`) opens the page beside the composer and reloads it after each save. Saving, creating or deleting a page purges the site's cached page payloads (app cache and edge). `GET /api/v1/deliver/preview/:site_id/page/:slug` reads a page through a preview token (`private, no-store`).
- **Preview a release or a content version (#682).** **Preview release** on the Releases screen mints a token per release and locale and links each member item through `meta.previewUrl`; the item preview pane can switch to a stored content version (`versionKey`), which turns off live patch streaming while a version is shown.
- **Figma import: one frame → a working block (#758, epic #677).** `POST /api/v1/integrations/figma/import` reads a frame through the Figma REST API with the site's token, which is stored as the encrypted tool secret `FIGMA_TOKEN` via `PUT …/token` and never returned. It creates a hidden block-template collection in one transaction:
  - text layers become `string`/`input` or `text`/`input-multiline` fields, image fills become `file` fields, and button / CTA / link layers also get a `_url` field;
  - layers named `#field` choose the fields explicitly;
  - the display template is `{{<first text field>}}`.

  `addToBlocksField` adds the new block to a `blocks` field's `allowedBlocks`, so editors can use it in Studio at once. `POST …/preview` shows the mapping, the design tokens (colours by use, fonts, radii) and a Studio theme suggestion without writing anything. Two new agent skills map tokens to the theme: `mapDesignTokens` (read-only) and `applyThemeOverrides` (governed, HITL). There is no Studio dialog yet (backlog B237).

### Fixed
- Creating or renaming a page to a slug that already exists on the site answers `409 CONFLICT` again instead of `500 INTERNAL`. drizzle wraps the Postgres error as `Failed query: …` with the unique violation (`23505`) as its cause, so the page service no longer recognised it; it now reads the SQLSTATE on the error and its cause chain.
- Apple social login: the client secret reads the clock once, so it can no longer live 301 s when a second boundary falls between `iat` and `exp`.
- API reference: fields are managed under `/api/v1/collections/:name/fields` (`GET`, `PUT /:field`, `DELETE /:field`), not `/api/v1/fields/:collection`, and relations have no `PATCH`; fixed in `hono-api-spec`, the agent setup prompt and `docs/openapi.yaml` (en, vi).

### Changed
- Release freeze: `.github/release-freeze.json` takes `allowedEpics`, the epics a release selected; the guard lets those epic branches and `release(epic #N)` PRs into `main` and keeps every other epic held (#1059).

### Upgrade notes
- No migrations and no `rls-policies.sql` change since v2.2.2.
- Public page delivery never returns draft content through a section `source`, whatever the layout says (since v2.2.0, #1006). `?preview=true` / `?draft=true` on public delivery only skip caches; draft preview goes through a preview token.
- The Figma token is stored per site as the encrypted tool secret `FIGMA_TOKEN`; nothing is sent to Figma until a site admin saves one.

### Migrations
- None.

## [2.2.2] - 2026-11-27

### Version
- `v2.2.2`

### Date
- `2026-11-27`

### Highlights
- Security close-out of epic #985: extensions run only verified bytes, opt-in egress restriction for extensions, private caching for access-restricted media, signed direct extension installs and scrypt password hashing on Node.
- 2FA: enrolling a first second factor under `enforceTfa` keeps the session usable, and TOTP setup shows a QR code.
- Fixes for auth error codes, stale Studio site ids, field renames, the setup wizard and AI embedding resolution.

### Security
- **Extensions run only the bytes that were verified (#1008, ADR-015).** On Node with `EXTENSION_RUNTIME=in-process`, an extension bundle was verified on one download and then imported from its URL with a second, unchecked one. It is now downloaded once, checked against the recorded SHA-256 and the signature on that buffer, and imported from a `data:` URL of those exact bytes, as the out-of-process host already did. The Studio loader likewise downloads a UI bundle once, checks its SHA-256 and imports a `blob:` URL of those bytes; the CMS and Studio Pages CSP `script-src` now allow `blob:` for that. On Cloudflare Workers, which cannot import `data:`/`blob:` modules, the two-fetch load is an accepted risk with an operator requirement (immutable, content-addressed bundle origins you control); `lumibase doctor --security` reports `extension-workers-bundle-origin`.
- **Media responses no longer publicly cacheable when access is restricted (#1012).** `GET`/`HEAD /api/v1/media/:key` checks `media:read` for every caller but sent `Cache-Control: public` (`immutable` for a year on a pinned `?v=`), so a shared cache or CDN could serve bytes an authorised user fetched to a caller without access, and, with the site picked by `X-Lumi-Site`, to another site. The response is now `public` (with `Vary: X-Lumi-Site`) only when the site's anonymous `public` role grants `media:read` with no row rule, and `private` otherwise; transformed derivatives and redirects follow the same rule.
- **Direct extension installs carry their signature (B228, epic #985).** `POST /api/v1/extensions` verified every install with empty signature metadata, so under the default `require` policy only marketplace installs could succeed, and a row stored without metadata could never be verified at load. The body now accepts `bundleSha256`, `signature`, `publisherKeyId` and `signatureAlg`; they are verified and stored, and an update re-verifies a new bundle against its new metadata (it used the old bundle's before, so every update failed).
- **scrypt password hashing; no Workers lockout (B230, epic #985).** New password hashes use scrypt (memory-hard, N=2^15 r=8 p=3, the OWASP minimum) by default on Node/Docker, computed natively; `PASSWORD_HASH_SCHEME` (`scrypt` | `pbkdf2`) overrides, and Cloudflare Workers keep `pbkdf2` by default because scrypt runs in JavaScript there. A successful login re-hashes a password stored with another scheme or a lower cost, so PBKDF2 hashes move to scrypt as users sign in. Workers now verify scrypt hashes and PBKDF2 hashes above 100,000 iterations in JavaScript, so a database hashed on Docker no longer locks its users out when served by Workers. Adds `@noble/hashes` (pure JavaScript, no install scripts).
- **Extension network egress (#1009, ADR-015).** Extension code can open connections outside the capability-checked `ctx.fetch`; Node's permission model has no network control. The Helm chart gains `networkPolicy.egress.restrict`: an egress policy for the CMS and worker pods that allows DNS, the release's bundled services, `networkPolicy.egress.allowTo` peers and public addresses, and blocks cloud metadata (`169.254.0.0/16`), private, CGNAT and loopback ranges. It is off by default and recommended in production. With extensions enabled in production, the CMS logs a startup warning and `lumibase doctor --security` reports `extension-egress-unrestricted` until `LUMIBASE_EGRESS_RESTRICTED=true` (set by the chart with the policy).

### Fixed
- Enrolling a first second factor (TOTP, or a first passkey) under an `enforceTfa` policy no longer locks the session out. `POST /me/tfa/confirm` and `POST /me/passkeys` upgrade the current session to TFA-verified (same `sid`) and return the new token pair as `session`; Studio stores it and never leaves the page while the recovery codes are shown (#1048).
- Studio Settings → Security shows "Sign in again with 2FA" for a `403 TFA_REQUIRED` instead of a generic load error (#1048).
- TOTP setup shows a QR code, drawn in the browser from the `otpauth://` URI (never sent to an outside service), with the secret as a copyable fallback (#1047).
- Auth routes answer `400 VALIDATION` instead of `500 INTERNAL` for an empty, invalid or non-JSON body (`POST /auth/login`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/resend-verification`, `/me/change-password`). The app error handler maps a `ZodError` or a request-body JSON `SyntaxError` to `400` and no longer reports it as an ops error (#1046).
- Studio recovers from a stale site id. A `404 TENANT_NOT_FOUND` clears the stored site (and the token, when it was issued for that site) and reloads or returns to login once; the setup pages no longer fetch `/site` or UI translations, and queries no longer retry `4xx` errors (#1044).
- Renaming a field moves each item's value to the new key, in the same transaction, including soft-deleted items, and bumps the item `version`. Renaming an encrypted field that holds data is refused with `409 ENCRYPTED_FIELD_RENAME_UNSUPPORTED`. `updateSchema` with `renameFrom` no longer deletes the field it renames.
- Setup: the "How to choose a preset" and invite docs links resolve (#1039); enabled buttons show the pointer cursor again (#1040); the Strict preset defaults to "One account per mailbox" (#1041); the advanced-settings notice has a "Switch to advanced setup" button (#1043).
- AI embeddings are resolved explicitly: missing credentials or an unknown configuration fail at provider resolution instead of silently falling back to the Echo provider, which now needs explicit selection (#1026).
- CDC: the keyset antisymmetry property test no longer fails on `-0` (#980).

### Changed
- Dependencies: 54 minor/patch updates (#1037), `actions/checkout` 7.0.1, `actions/upload-artifact` 7.0.2, `ossf/scorecard-action` 2.6.0 and the `distroless/nodejs22-debian13` base image digest.

### Upgrade notes
- **Passwords (B230).** On Node/Docker, new and re-hashed passwords are scrypt by default: each login of a user with a PBKDF2 hash re-hashes it once (about 200 ms of CPU, natively). To keep PBKDF2, set `PASSWORD_HASH_SCHEME=pbkdf2`. If the database may be served by Cloudflare Workers, note that Workers verify scrypt in JavaScript (about 300 ms of CPU per login); on a plan with a tight CPU limit, set `PASSWORD_HASH_SCHEME=pbkdf2` on Docker too.
- **Media caching (#1012).** On sites without anonymous `media:read`, `/api/v1/media` responses are now `private`: a CDN in front of the CMS stops caching them. Grant `media:read` to the `public` role (no row rule) for media that should be CDN-cached, or serve public assets from a dedicated public origin.
- **Studio extensions (#1008).** A Studio extension bundle with a recorded hash is imported from a `blob:` URL, so it must be a single file: relative imports (`./chunk.js`) do not resolve. A custom CSP in front of the Studio must allow `blob:` in `script-src`.
- **Node with `EXTENSION_RUNTIME=in-process` (#1008).** A remote `https` bundle now loads (the host downloads it); before, Node could not import it at all.
- **Egress (#1009).** Before enabling `networkPolicy.egress.restrict`, list in `networkPolicy.egress.allowTo` any private-address peer the CMS needs (an external database, SMTP relay or object store on a private network). Outside the chart, restrict egress yourself and set `LUMIBASE_EGRESS_RESTRICTED=true`.

### Migrations
- None. Re-applying `rls-policies.sql` is not required.

## [2.2.1] - 2026-11-25

### Version
- `v2.2.1`

### Date
- `2026-11-25`

### Highlights
- Production moves to a new Cloudflare account. The production CMS Worker, Pages apps, Hyperdrive, KV, R2 and queues now live in the new account, and the production database is a PostgreSQL instance reached through Hyperdrive.
- First published build of the 2.2.0 feature set. `v2.2.0` was versioned on `main` but never tagged, so its npm packages, Docker image and production deploy ship with this release. See the `2.2.0` section below for what it contains.

### Changed
- `apps/cms/wrangler.toml`: production Hyperdrive, KV and R2 bindings point at resources in the new Cloudflare account (#1020).
- Deployment docs (en, vi) no longer hard-code a Cloudflare account id (#1020).

### Notes
- Self-hosted and Docker installs are unaffected by the account move. Upgrading from 2.1.x follows the 2.2.0 notes: back up PostgreSQL, apply migrations `0035`–`0045` and re-apply `rls-policies.sql`.

### Migrations
- None beyond those listed for 2.2.0.

## [2.2.0] - 2026-11-21

### Version
- `v2.2.0` (never tagged: versioned on `main` on 2026-11-21 but not published. Its npm packages, Docker image and production deploy first shipped with [2.2.1](#221---2026-11-25).)

### Date
- `2026-11-21`

### Highlights
- **The new home page:** lumibase.dev becomes a storybook. Lumi, the mascot, rises from a lamp and travels through seven chapters in a three.js scene. Devices without a real GPU, or too slow to keep it moving, get a static night sky and an SVG Lumi instead (#885, #998).
- **Rich text (epic #669):** a `richtext` field with a block editor in Studio, sanitised HTML/Markdown codecs, semantic tables, footnotes, item references and plugin blocks.
- **Live preview & visual editing (epic #667)** and **editorial UX (epic #668):** a preview pane beside the item form, `@lumibase/visual-editing`, publication state, duplicate, manual ordering, revision retention and release validation.
- **Digital asset management (epic #670):** replace in place with versions, duplicates and safe delete, embedded metadata, folders, bulk upload, a shared media picker and optional malware scanning.
- **Agents and MCP (epic #671):** extension MCP tools/prompts/resources, the agent receipts dashboard and a one-shot translation generator for a new locale.
- **Release flags (#869, part 1):** ship features dark and release them per deployment with a signed manifest.
- Developer experience: typegen configs with Zod/GraphQL/OpenAPI targets, Vue/Svelte/Astro adapters, extension hot reload, Studio RTL layout, Studio intent links, a Studio bundle budget and Storybook for `@lumibase/ui`.
- **Content-integrity security hardening (epic #985):** page-builder permissions, `enforceTfa` on every route, an admin-change audit trail, a content-integrity monitor, out-of-process server extensions, never-autonomous control-plane skills, a setup token by default in production, site-scoped single-owner uploads, private file delivery and SHA-pinned CI actions.
- Liveness no longer depends on PostgreSQL, Redis, S3 or search (`GET /health/live`), and several SCIM, invite, import, search and cache fixes.

### Security
- SCIM provisioning no longer reveals accounts on other sites. `POST /scim/v2/Users` answered `409 uniqueness` for an address whose account belonged only to another site, so any site's SCIM token could probe whether an address existed on the instance. An account from another site is now linked (membership only, `201`) only when its mailbox is proven: a verified password account, a pending invitation or a social-login identity linked under that address. Any other match (SSO JIT or SCIM-created accounts, unverified self-registrations) binds nothing and gets the same `409` as an existing member. `userName` is trimmed and validated on `POST`, `PUT` and `PATCH` (`400 invalidValue`) (#862, #912).
- Invites bind only an account whose mailbox is proven. `POST /users/invite`, the `AccessService.inviteUser` skill and organization invites by email refuse SSO JIT/SCIM accounts and unverified self-registrations with `409 INVITEE_EMAIL_UNVERIFIED`; before, an SSO account carrying an IdP-asserted address could receive an invitation meant for someone else. Inviting an org member by explicit `userId` is unchanged (#856).
- Strict-site email identity also covers organization-inherited access: an org owner/admin no longer reaches a strict site when another alias of the same mailbox holds that site's seat. SCIM `POST /Groups`, site provisioning and setup no longer swallow a strict-site alias collision as success; they answer `409 uniqueness` (SCIM) or `409 EMAIL_IDENTITY_CONFLICT` (setup, previously the unrelated `PATH_TAKEN`) (#861).
- SSO JIT logins whose address collides with an existing account under `root` email identity mode, or is refused by a strict site, are answered `403 EMAIL_IDENTITY_CONFLICT` instead of a `500`, and the existing account is not linked: an IdP email claim is not proof of mailbox control (#861).
- Admin unlock (`POST /admin/security/unlock-user`) and bootstrap recovery resolve addresses under the email identity mode, so an alias under `root` mode no longer answers "not found" while login resolves it; the login-attempt counter is drained for both the typed and the stored address (#862).
- Exports check `read` on every collection a relation expansion reaches before the `200` is sent, so a missing grant is a `403` with no body. A failure after streaming starts ends a CSV with a `#lumibase-export-error,<CODE>` row, and `parseExport` refuses such a file (#855).
- Imports require `read` on the collection as well as `create` (and `update` for upsert); a write-only key used to get `202` and a job that failed on its first step (#860).
- CodeQL findings fixed: XMP values are stripped of markup with a linear character scan; `@lumibase/astro` escapes `<`, `>`, U+2028 and U+2029 in config values spliced into `virtual:lumibase`; docs drift summaries escape backslashes before pipes; `buildStudioIntentUrl` trims slashes without a backtracking regex; rich text trimming and comment-end scanning are linear.
- **Content-integrity hardening (epic #985, after FBI FLASH CC-111626-MW).** Three P0 gaps a stolen credential could use to inject content quietly:
  - **Page builder permissions (#986).** `/api/v1/pages` accepted create / update / delete from any Studio user, although pages are served publicly by the deliver API. Every route now needs `lumibase_pages::<action>` (site admins bypass); the grant's row rule scopes pages by `{ id, slug, title }`, a page out of scope answers `404`, and a create or rename that leaves the scope answers `403`. Each write records an `activity` row (collection `lumibase_pages`) with the actor and the slug, title and layout SHA-256 before and after. Studio offers the grant as **Delivery pages (page builder)** in the policy editor.
  - **`enforceTfa` on every route (#987).** The flag was checked only on requests that identified themselves as Studio or hit a Studio management prefix, so an un-enrolled user under an `enforceTfa` policy could write items, files, flows, AI and MCP from any other client. It now holds for every interactive user session (API keys and anonymous requests are unaffected; `appAccess` is still Studio-only). `/auth/refresh` also kept dropping `tfaVerified`, so an enrolled user was refused after the first renewal: the refresh family now records the login's `amr` (migration `0044_refresh_token_amr`) and renewal re-issues the claim.
  - **Admin-plane audit trail (#988).** Every successful mutation under an admin prefix (extensions, pages, flows, webhooks, settings, schema, roles / policies / permissions, users, domains, API keys, file-upload settings and signed-upload issuance, deployments, …) writes one `admin_change` audit row with the actor, IP, request id, resource and the **names** of the fields sent — never values or query strings. Agent-executed control-plane skills write the same event with `via: 'agent'` and the run id. A coverage test fails when a control-plane or Studio prefix is neither audited nor excluded with a reason. Filter the Studio security audit tab by `admin_change`.

- **Content-integrity hardening P1 (epic #985).**
  - **Content-integrity monitor (#989).** Every write that leaves an item `published`, and every delivery-page layout change, is scanned for links to archives or executables on another host (`download_link`) and canonical / OG URLs pointing elsewhere (`offsite_seo_url`); site-wide first-publish bursts are counted too. A hit writes a `content_integrity_alert` audit row (filterable in Studio). Under the site setting `contentIntegrity.action = "unpublish"` the item is returned to draft (revision kept, `integrity_unpublish` activity row); bursts only notify. Agent-authored hits record a `content_integrity` incident that demotes the role. See [Content integrity](docs/en/security/content-integrity.md).
  - **Extensions (#990).** Endpoint extension handlers no longer receive the CMS env bindings, the execution context or the caller's `Authorization` / `Cookie` / `X-Lumi-Api-Key` headers (the code passed them despite a comment saying it did not), and they now see their own sub-path. Changing an installed extension's `bundleUrl` or `version` re-verifies its signature first; under the default `require` policy an unverifiable bundle is refused and the old one stays active. Studio refuses a UI bundle whose bytes do not match its recorded SHA-256. [ADR-015](docs/en/architecture/decisions/adr-015-extension-isolation.md) records the isolation plan.
  - **Agent autonomy (#991).** Skills that extend the system's own privileges or code (`installExtension`, `updateExtension`, `uninstallExtension`, `createApiKey`, `rotateApiKey`, `createWebhook`, `updateWebhook`, `createFlow`, `upsertSetting`, `deleteSetting`, `createRole`, `createPolicy`, `inviteUser`, `updateUser`) now always wait for a human, at any autonomy level. An L4 publication must also pass the active constitution and stay within the role's hourly publish budget (`budget.maxPublishesPerHour`, default 30), or it parks for approval.
  - **Setup token on by default in production (#992).** With `LUMIBASE_ENV` or `NODE_ENV` set to `production`, completing setup requires the one-time token unless `LUMIBASE_REQUIRE_SETUP_TOKEN=false`. New `LUMIBASE_SETUP_TOKEN` lets the operator supply one — the only way on Cloudflare Workers. `lumibase doctor --security` follows the same rule.
- **Content-integrity hardening P2 (epic #985).**
  - **Cross-tenant file access via `filenameDisk` (#993).** `POST /api/v1/files` accepted any `filenameDisk`, and the storage bucket is shared between sites, so a member with `files:create` on one site could register another site's object key and then read, replace or delete those bytes through `/files/:id/content`. Registrations are now limited to the caller's own namespace (`400 FILENAME_DISK_OUT_OF_SCOPE`). Presigned keys are site-scoped (`sites/<siteId>/files/…`); the upload token's key must lie in its site's namespace, and the upload guard applies the issuing site's upload policy rather than the env default. `FILE_UPLOAD_ALLOWED_MIME_TYPES` entries outside the upload catalogue are dropped with a warning, unless `FILE_UPLOAD_ALLOW_UNCATALOGUED_MIME=true` (reported by `lumibase doctor --security`).
  - **Presigned keys: one owner, registered once (#993).** A key is an identifier, not a secret, so the site prefix alone still let a member with `files:create` register a key another file in a private folder already used and read, replace or delete its bytes through their own record, and the signed `PUT /files/upload/:key` could be replayed for 15 minutes to swap the bytes behind a file already registered and scanned clean. Each key `POST /files/presigned-url` issues now carries a random part (`sites/<siteId>/files/<ts>_<random>_<name>`) and a claim row (`lumibase_upload_claims`, migration `0045_upload_claims`) bound to its site and the requesting principal: one signed PUT at a time (`409 UPLOAD_IN_PROGRESS`; the token may PUT again until the key is registered), registration only by that principal, once, after the upload finished (`400 UPLOAD_CLAIM_INVALID`, `409 UPLOAD_NOT_COMPLETE`), and no signed PUT once registered (`409 UPLOAD_ALREADY_REGISTERED`; replace through `PUT /files/:id/content`, which re-runs the guard and the scan). `GET /files/:id/content` now answers `Cache-Control: private` (was `public`), so a shared cache or CDN can no longer serve authorization-bound bytes to another caller.
  - **Credential defaults (#994).** The site setting `auth.registration = { "enabled": false }` closes self-registration (`403 REGISTRATION_DISABLED`). New `PASSWORD_PBKDF2_ITERATIONS` raises the password work factor on Node/Docker, and logins re-hash older passwords; the unknown-email path keeps timing parity. Cloudflare Workers stay at 100,000, because Web Crypto refuses more. API keys created without `expiresAt` now expire after `API_KEY_DEFAULT_TTL_DAYS` (default 90); `"expiresAt": null` still creates a non-expiring key. New `GET /api/v1/api-keys/unused?days=N` lists live keys nobody has used.
  - **Supply chain (#995).** Every third-party GitHub Action is pinned to a commit SHA with a version comment, enforced by a tripwire in `check:all`. Dependency lifecycle scripts run only for an allowlist (`onlyBuiltDependencies`: `esbuild`, `msgpackr-extract`, `workerd`), kept equal in `package.json` and `pnpm-workspace.yaml` by `pnpm settings:check`. The Studio Cloudflare Pages deployment gets `_headers` with the same CSP and security headers the CMS sends when it serves the Studio, plus HSTS; a test keeps the two equal. The one difference: `img-src` and `media-src` also allow `https:`, because a Pages Studio loads file thumbnails and video from a CMS on another origin.
  - **Operator guide (#996).** [Content injection and SEO poisoning](docs/en/security/content-injection-defence.md): what LumiBase covers and what stays the frontend's job, a hardening checklist mapped to the FLASH controls, frontend/CDN checks, and an incident runbook.
- **Content-integrity hardening, follow-ups (epic #985).**
  - **Studio handles `TFA_REQUIRED` (#987).** Each `403 TFA_REQUIRED` now carries `details.reason`: `enrollment_required` or `verification_required`. The Studio reads it on every API response: an un-enrolled user is sent to **Settings → Security** with a banner, and an enrolled user whose session did not use the factor is signed out to the login screen with a notice. The Studio's boot reads (`GET /permissions/me`, `/me/preferences`, `/me/admin-path`) stay open to an un-enrolled user so the Studio can load. Before this, each screen just failed to load.
  - **Administrator MFA at setup (#987).** In production with an encryption key configured, the setup wizard binds an **Administrator MFA** policy (`administrator_mfa`, `enforceTfa: true`, no other access) to the Administrator role, so the first admin enrols a second factor before using the Studio. `LUMIBASE_ADMIN_REQUIRE_MFA` overrides (`true` / `false`). Already-initialised instances and sites created later from an organization are unchanged.
  - **Content integrity: settings page, digest, first-publish signal (#989).** **Settings → Content integrity** in the Studio edits the `contentIntegrity` policy and shows what went live in the last 7 days, by account, with the alerts by signal. `GET /api/v1/admin/security/content-integrity/digest?days=` (site admins, 1–31 days) serves the same data. Once every 7 days, each site administrator gets a "What went live this week" Studio notification, skipped when nothing went live and nothing alerted (`weeklyDigest: false` turns it off). A new signal, `first_publish_by_principal`, notifies when a user account publishes on a site for the first time (`firstPublishSignal: false` turns it off); like `publish_burst`, it never unpublishes.
  - **Out-of-process extension host (#990, ADR-015 accepted).** On Node / Docker in production, each server extension (hooks, endpoints, MCP tools, CDC subscribers) now runs in its own child process, one per site and extension, with an empty environment, Node's permission model (no file writes, no child processes, no workers, no native addons), a 128 MB heap cap and no database connection. Its `ctx` calls go over IPC and are checked by the CMS exactly as before. A call running past 10 s ends the child. `EXTENSION_RUNTIME=in-process` keeps the old behaviour; Cloudflare Workers are unchanged. Remote `https` bundles now load on Node: the host downloads each bundle once through the SSRF guard, checks its signature and recorded SHA-256 on that buffer, and gives the child exactly those bytes. CDC subscriber loads now go through the same signature gate as the other load paths.
  - **Orphaned upload sweep (#993).** An hourly job, on Node and on Workers, deletes objects under `sites/<siteId>/files/` that no file or file version references and that are more than 24 hours old, read from the `<ts>_` key prefix (at most 1,000 per run). A key without that prefix is never deleted.

### Added
- Conditional item writes (`ETag` / `If-Match`). `GET /api/v1/items/:collection/:id` returns the item's `version` as a strong `ETag`; sending it back as `If-Match` on `PATCH` or `PUT` makes the write fail with `412 PRECONDITION_FAILED`, writing nothing, if someone else changed the item first. The check runs inside the same `UPDATE`. Without `If-Match` writes overwrite as before. The SDK takes `items(name).patch(id, input, { ifMatch })` (also `replace`), and the Studio item editor now sends the version its draft was loaded from and, on a conflict, says so instead of overwriting the other person's edit. Migration `0036_items_version` adds `lumibase_items.version` (default 0, no table rewrite, no backfill). CORS now allows `If-Match` and exposes `ETag`. Phase A of [Content Environments](.kiro/specs/content-environments/).
- Content migration from Contentful (#728, epic #673): `lumibase migrate contentful --file space.json` reads a `contentful space export`, prints a dry-run plan (collections, field types and interfaces, relations, conflicts, warnings) and, with `--apply` plus a confirmation (`--yes` in CI), creates the schema, uploads assets and imports entries with their Contentful ids and statuses. Additive only: an existing collection only gains missing fields, and a clashing field goes to `<name>_contentful`. Re-runs update items in place and skip assets already uploaded (state file under `.lumibase/`). Sanity, WordPress and Strapi adapters follow on the same framework. See [Content migration](docs/en/features/content-migration.md).
- Portable rich-text model in `@lumibase/contracts/richtext` — a versioned JSON document (blocks, marks, links, item/file refs, embeds, tables) with escaping HTML, Markdown and plain-text serializers that only keep `http(s)`/`mailto`/`tel`/relative links — and the source-neutral migration framework in `@lumibase/contracts/migrate` (Contentful parser, planner, entry transform). Contentful rich text converts to this model; R01 (#695) builds the `richtext` field type on it.
- Agent skills `planContentMigration` (`schema:read`) and `applyContentMigrationSchema` (`schema:create` + `schema:update`; control-plane, always parks for approval) plan and create a migration's schema from the content types of a Contentful export.
- Studio: `richtext` interface for `json` fields — rendered preview with a locale switcher and a raw JSON toggle.
- **Rich text** (epic #669): a `richtext` field type storing a portable JSON document, edited in a block editor in Studio (TipTap, lazy-loaded: toolbar, `/` slash menu, keyboard shortcuts, tables, file embeds via the media picker, item references, footnotes, Markdown import/export). Field options (`headingLevels`, `marks`, `blocks`, `links`, `references`, `referenceCollections`, `customBlocks`, `maxLength`) limit the editor and are enforced by the API on write. Writes are validated with size limits and sanitised (URL scheme allowlist, control characters stripped); pasted HTML from Word / Google Docs is parsed into the model, never stored. GraphQL returns a shared `RichText { json html markdown text }` type; HTML is allowlist-sanitised and tables are semantic (`<caption>`, `<thead>`, `<th scope>`). Markdown import/export round-trips GFM tables and footnotes; extensions add custom blocks with `registerRichTextPlugin` (`@lumibase/extension-sdk`). Typegen emits `RichTextDocument`. Search indexes rich text as plain text. Deleting an item that rich text links to or embeds is refused (409 `DEPENDENT_RECORDS_EXIST`, dependents group `kind: "richtext"`) until the reference is removed; Studio's delete dialog links to the referencing items. See [Rich text](docs/en/features/rich-text.md). No migration.
- **Release flags** (#869, part 1): merge features to `main` dark and release them per deployment with a signed manifest, then let site admins choose per site. Flags are declared once in `apps/cms/src/modules/release-flags/registry.ts` (stage `dark` / `beta` / `ga`, owner issue, removal date — a test fails once the date passes). The release gate resolves `LUMIBASE_RELEASE_FLAGS` (operator override) → the accepted Ed25519-signed manifest → the stage default; a site can never enable a flag the gate keeps off. Manifests arrive by push (`PUT /api/v1/release-flags/manifest`, bootstrap admin only, never an API key) or by an opt-in pull from `LUMIBASE_RELEASE_MANIFEST_URL`; an older or replayed manifest is refused, and a failed pull keeps the last accepted manifest in force. `requireReleaseFlag(key)` answers `404 NOT_FOUND` while a flag is off, and members only see released flags. Removing a key from `LUMIBASE_RELEASE_PUBLIC_KEYS` withdraws the manifests it signed; every accepted or rejected manifest is audited at instance scope. `scripts/release-flags/manifest.mjs` generates the key pair and signs manifests. New env: `LUMIBASE_RELEASE_PUBLIC_KEYS`, `LUMIBASE_RELEASE_FLAGS`, `LUMIBASE_RELEASE_MANIFEST_URL`, `LUMIBASE_RELEASE_MANIFEST_REFRESH_S`, `LUMIBASE_INSTANCE_ID`. The in-app Upgrade button from #869 is not part of this change. See [Release flags](docs/en/features/release-flags.md).
- Extensions can register governed MCP tools, prompts and resources (#715, epic #671 A07). An `mcp` block in the extension manifest declares them; `defineTool` / `defineMcp` / `mcpManifest` in `@lumibase/extension-sdk` author them. Each block needs an admin grant on the installed row (`mcp:tools`, `mcp:prompts`, `mcp:resources`). Tools are advertised as `ext_<key>__<tool>` and run through the same harness path as external-action tools (capability, autonomy gradient, human-only approval); a `schema:write` or `delete*` tool always waits for a signed-in human. The HTTP MCP endpoint gains `resources/list` and `resources/read`; the stdio `@lumibase/mcp-server` discovers extension tools at startup and forwards every call to the governed endpoint. Example: `examples/extension-mcp-notes`.
- Agent receipts dashboard (#713, epic #671 A05): **Mission Control → Receipts** and `GET /api/v1/agent/receipts` report runs by agent and outcome, tool calls by skill × outcome, approval latency (p50/p90), veto and human-override rates, `askUser` questions, token/USD cost, drift, incidents, autonomy grants and promotions, and a daily series over a window of up to 180 days. Read-only from existing ledger and audit tables (no new writes on the agent hot path). Alert thresholds (`GET/PUT /api/v1/agent/receipts/alerts`) are evaluated at read time; `GET /api/v1/agent/receipts/export` returns CSV for runs, tool calls or approvals.
- One-shot translation generator for a new locale (#714, epic #671 A06): **Settings → Localization → Add a locale** and `/api/v1/locale-generation`. A job adds the locale to the `locales` setting and translates every missing `translatable-text` value of the chosen collections and the `ui` strings (translation memory → glossary → MT provider) into a review queue with provenance (`origin`, `provider`, `tmScore`). Nothing reaches content until a reviewer approves: approval writes through the reviewer's item service (RBAC, validation, revision) and refuses stale suggestions; approved values feed translation memory. Jobs run in chunks under a lease and resume from their cursor on Docker and Workers; cancel and resume are supported.
- Live preview & visual editing (epic #667). Site-scoped preview tokens (`POST /api/v1/preview/token`, HS256 signed with a per-site key derived from `JWT_SECRET`, revocable and rotatable, rate-limited; table `lumibase_preview_secrets`) and public preview reads under `/api/v1/deliver/preview/:site_id` that return one `401` for every token failure. A token can target an item, a content version (related items resolve to the same branch) or a release, plus a locale. Studio: a resizable live preview pane beside the item form (field-level patches, reload on save, click-to-focus), Settings → Preview (allowed origins, TTL, revoke, rotate) and a Preview URL field per collection. New package `@lumibase/visual-editing` (click-to-edit overlay, origin-validated `postMessage` bridge, ≤ 15 kB gzip). Studio HTML now carries `frame-src` (tighten with `LUMIBASE_STUDIO_FRAME_SRC`). Threat model: [ADR-014](docs/en/architecture/decisions/adr-014-preview-bridge-threat-model.md); guide: [Live preview & visual editing](docs/en/features/visual-editing.md) (#679, #680, #681, #683; #682 API only).
- **Self-healing docs** (#756): a PR check (`docs-self-heal.yml` → `pnpm docs:i18n:drift`) maps changed source files to the docs that cite them, verifies those docs at the PR head and base, and fails on newly stale claims with an annotation on the doc line naming the cause (file moved, route segment / env var / export renamed or removed). On pushes to `main`, `pnpm docs:i18n:heal` rewrites the mechanical cases in both locales identically, re-stamps provenance only when the pair verifies, and opens or updates one `docs/self-heal` PR listing every fix and every claim that needs a human. Deterministic: no model call, no API key, never auto-merged. See [Self-healing docs](docs/en/contributing/docs-self-heal.md).
- `lumibase types` reads `lumibase.typegen.config.{ts,mts,js,mjs,json}` exporting one config or an array: each config has its own source (a CMS, with URL / site / token taken from named environment variables, or a saved manifest file), `include` / `exclude`, and one or more targets — `ts`, `zod` (runtime validators), `graphql-sdl` (matches the `/graphql` schema), `openapi` (OpenAPI 3.1 `components/schemas`) and `manifest`. All targets run in one pass; `--check` fails CI when any output is stale; `--watch` regenerates on schema change. The generators are exported from `@lumibase/sdk` (`generateZod`, `generateGraphQLSdl`, `generateOpenApi`). See [Typegen configs and output targets](docs/en/cli/typegen-config.md) (#753).
- `GET /api/v1/typegen/schema` returns a weak `ETag` and answers `304` to a matching `If-None-Match`; the manifest adds each field's `interface` and each relation's stored `relationType` and GraphQL `alias`. The TS target now types `translatable-text` fields as `Partial<Record<Locale, string>>`, `file`/`files` fields as file ids, and `float`/`dateTime` fields — run `lumibase types` once if `--check` reports those files stale (#753).
- **Studio RTL layout (#761)**: Arabic, Hebrew and Farsi interface languages set `<html dir="rtl">` and mirror the Studio (logical CSS throughout `apps/studio`, directional icons flip, code editors and the flow canvas stay LTR). Content fields follow the content locale's direction independently (`dir`/`lang` per translation, `dir="auto"` otherwise). New **Interface language** selector in the top bar; new `pnpm logical-css:check` guard in `check:all`; Arabic Playwright layout check in the new `Studio RTL layout` workflow. Layout only: no Arabic/Hebrew/Farsi UI copy ships. See [RTL layout in Studio](docs/en/features/studio-rtl-layout.md).
- **Extension hot reload** (#754): `lumibase-ext dev` watches an extension, rebuilds it incrementally with esbuild and hot-swaps it without a restart. Studio's dev server swaps UI slots in place and keeps host state. A Node CMS started with `NODE_ENV=development LUMIBASE_EXTENSION_DEV=1` atomically swaps hook and endpoint modules, and in-flight requests finish on the old version. The feature is local-development only: the hub is loopback-bound and needs a per-session token, the CMS refuses it in production, and Workers does not support it. Measured edit-to-Studio latency is about 35 ms against a 2 s budget. See [Extension hot reload](docs/en/contributing/extension-hot-reload.md).
- Supported-runtime policy (#760): [Supported runtimes](docs/en/contributing/supported-runtimes.md) lists the support windows for Node.js, the Workers compatibility date, PostgreSQL, Redis, Next.js/React and Studio browsers, and explains how versions are dropped. A new `runtime-matrix` workflow runs typecheck and unit tests on Node.js 22 and 24, and builds the scaffolded Next.js template on Next.js 15 and 16. `pnpm runtime:check` (in `check:all`) fails when `.nvmrc`, `engines.node`, the Dockerfile Node majors, the CI matrix and the policy page disagree. Dependabot no longer proposes `node` image or `@types/node` majors and groups Next.js/React majors into one PR. The `lumibase` and `create-lumibase` CLIs now declare the root `engines.node`. They warn on a Node.js version outside it and still refuse to start below 22.
- **Studio intent links** (#759): stable URLs `/{adminPath}/intent/{open,create,edit}?collection=&id=&locale=&field=&site=` (versioned contract v1) open the item in the requested locale and focus the field, opening collapsed groups on the way. The link survives sign-in, a different `site` needs the user's access and an explicit switch confirmation, and invalid links get an error page; every target is internal. `@lumibase/contracts/intents` exports `buildStudioIntentPath` / `buildStudioIntentUrl` for CMS-side producers; extensions claim intents with `defineIntentHandler` (`@lumibase/extension-sdk`) under an `intents:claim:<action>:<collection>` capability. `lumibase://intent/...` deep links in the desktop shell open the same route. See [Studio intent links](docs/en/features/studio-intent-links.md).
- Framework adapters over `@lumibase/sdk`: `@lumibase/vue` (composables `useItems`/`useItem`/`useRealtime`/`usePresence` plus a Nuxt 3/4 module whose server token stays in private runtime config), `@lumibase/svelte` (stores, a `use:lumiPresence` action and SvelteKit `createLumiHandle`) and `@lumibase/astro` (an integration with a server-only `virtual:lumibase` client, a Content Layer loader and `watchCollection` for client scripts). They are SSR-safe, typed from `lumibase types` output through the new `SchemaOf`, and clean up realtime subscriptions on unmount or destroy. They share one connection per `RealtimeClient` through the new SDK `retainRealtime()`. Each adapter has a smoke example under `examples/` that CI type-checks. See [Framework adapters](docs/en/sdk/frameworks.md) (#752).
- SDK fix: `readItem()` now resolves with the row itself, as its type always declared. It used to return the `{ data }` response envelope.
- **Studio bundle budget (#757)**: CI fails when the Studio's initial JS/CSS (entry chunk + its static imports, gzip) exceeds `apps/studio/bundle-budget.json`; `pnpm studio:budget` prints the top chunks. Initial JS went from 258.1 kB to 178.2 kB gzip by keeping the setup wizard (Zod, React Hook Form), drag-and-drop, the command palette and the Monaco wrapper off the boot path. A Studio boot now makes at most two permission/identity requests, and Mission Control widgets load independently. See [Studio performance](docs/en/contributing/studio-performance.md).
- **Storybook** for `@lumibase/ui` and representative Studio components (field interfaces, displays, a data table, dialogs) in a new `apps/storybook` package, published with the docs at `/storybook/`. Every story's interaction test and axe scan run in Chromium in light and dark, and an a11y violation fails CI. Every `@lumibase/ui` export must have a story. Pull requests also get a base-vs-head visual diff. Issues the gate found are fixed in Studio: the light `--muted-foreground` and both `--destructive` tokens now meet WCAG AA contrast, and the rating display, the save-bookmark dialog and the slider, colour and tags inputs now have accessible names (#755).
- Editorial UX (epic #668). Items carry `firstPublishedAt`, `publishedAt` and `hasUnpublishedChanges`; list only modified items with `?modifiedSincePublish=true`, and Studio shows the publish dates and a "Modified since publish" badge and list toggle (#687).
- `publicationState=live|preview|all` on `GET /items/:collection` and `GET /items/:collection/:id`, and as a GraphQL argument. Nested relations follow the cohort; anonymous and frontend-realm callers are always served `live` (#688).
- `POST /items/:collection/:id/duplicate`: a draft copy with unique fields and `slug` suffixed (`-copy`, `-copy-2`, …), m2m links copied by reference or one level of o2m children copied (`relations: "deep"`), optional single-locale translations, and an `item_duplicated` audit entry. Studio has a **Duplicate** action; the SDK has `items(name).duplicate()` (#689).
- `PATCH`/`PUT /items/:collection/:id?saveRevision=false` skips the revision row for autosave and machine writes (agent writes always keep theirs); SDK `patchWithoutRevision()`. Collections can cap history with `meta.revisionRetention: { maxRevisions?, maxAgeDays? }`, pruned by an hourly `revision-retention` sweep (#693).
- Manual ordering: `meta.manualSort: true` lists a collection by `sort`, appends new items at the end and is the delivery default; `POST /items/:collection/:id/reorder` (`{ after }` / `{ before }`) moves an item with one write in the common case. Studio rows can be dragged; SDK `items(name).reorder()` (#690).
- Release validation summary: `GET /releases/:id/validate` lists every invalid item with field paths, and publishing blocks invalid items with reason `VALIDATION_FAILED`. Studio gains a **Releases** page whose issues link to the item editor at the field (`#field=<name>`) (#692).
- **Digital asset management (epic #670).** The files module becomes an asset library. See `docs/en/features/digital-asset-management.md`.
  - Replace in place (#703): `PUT /api/v1/files/:id/content` keeps the id, storage key, folder and every reference, bumps `version`, keeps the previous binary for `versionRetentionDays` (default 30) with `GET …/versions` + `POST …/versions/:versionId/restore`, and purges the file's edge copies plus the cache tags of every collection that references it. `GET /api/v1/files/:id/content` delivers by id (`?v=<version>` → immutable).
  - Duplicates, where used, safe delete (#706): SHA-256 `content_hash` on registration and replace, `GET /api/v1/files/duplicates?hash=`, `GET /api/v1/files/:id/usage` (items + pages), and `DELETE` answering `409 FILE_IN_USE` with the references unless `?confirm=true` (`deletePolicy: confirm`) — or never (`block`).
  - Embedded metadata (#705): EXIF/IPTC/XMP extracted from JPEG/PNG/WebP/TIFF into `files.metadata.embedded`, searchable through `GET /api/v1/files?search=`; optional `stripGpsOnPublic` removes GPS from delivered bytes.
  - Folders (#701): folder tree endpoint, rename/move with cycle guard, empty-only folder delete, Studio sidebar with drag-to-move; members get folder-scoped access through `files` policy rules on `folder` / `folder_path` / `uploaded_by` / `mime`.
  - Bulk upload (#702): Studio queue (3 concurrent, retry with backoff, per-file errors, duplicate prompt) and `POST /api/v1/files/bulk` for move + alt/caption/credit/tags.
  - Media picker (#708): one picker for the library, `file`/`files` fields and extensions (`getStudioHost().openMediaPicker({ initiallySelected, multiple, allowedMimeTypes, folder, max })` in `@lumibase/extension-sdk`); server-side `folder`/`subfolders`/`search`/`mime`/`ids`/`limit`/`offset` filters on `GET /api/v1/files`.
  - Malware scanning (#707), off by default: HTTP scanner adapter (`MALWARE_SCAN_URL`, `MALWARE_SCAN_TOKEN`, `MALWARE_SCAN_FIELD`), docker-compose profile `malware-scan` (ClamAV + REST front), `scanStatus` quarantine gate (`423`) on delivery, audit events `file_quarantined` / `file_scan_clean` / `file_scan_error`.
  - SDK: `files.list(query)`, `get`, `replaceContent`, `contentUrl`, `versions`, `restoreVersion`, `usage`, `duplicates`, `bulk`, `settings`, `delete(id, { confirm })`, `folders.tree()`.

### Changed
- **Release freeze (#1005).** While `.github/release-freeze.json` is active, a `release-freeze` check on every pull request into `main` refuses `feat`, `refactor`, breaking (`type!:`) and `epic/*` / `release(epic …)` pull requests; fixes, docs, tests, chore/ci/build and the release itself pass, and security fixes (`fix(security)`, `security(…)` or the `security` label) are always allowed. The config and script are read from the base branch, so a pull request cannot lift the freeze for itself. Policy: `.kiro/steering/release-freeze.md`. Contributor-facing only; no runtime change.
- Docs CI enforces EN/VI parity on every pull request (#852), and the k6 performance workflow installs k6 from its vendor repository pinned by key fingerprint (#847).
- Page delivery (`GET /api/v1/deliver/page/:site_id/:slug`): a section `source` now serves published items only (`source.status` is ignored) and leaves encrypted and `pii`/`phi` fields out of `data.items`. `POST`/`PATCH /api/v1/pages` refuse a new `source` on a collection the caller cannot read in full (every field, no row filter) with `403 SOURCE_FORBIDDEN`; sources a page already has are not re-checked. See [page hydration](docs/en/architecture/page-hydration.md).
- Landing page (`apps/landing`) rebuilt as a storybook in WebGL: a pinned three.js scene behind seven scroll-driven chapters, with a procedural 3D Lumi (soft velvet coat) rising from a lamp in the genie's place. Compared with the previous home page the detailed feature cards (collection builder, field-level permissions, realtime collaboration, typegen, CDC) are gone; the FAQ and its `FAQPage` structured data stay as an afterword below the story, and the starfield backdrop still renders on every other page. The scene is procedural (no models or textures), lazy-loaded after first paint, adapts quality to frame time, honours `prefers-reduced-motion`, and falls back to CSS and SVG without WebGL. The fallback also covers devices that cannot run the scene well: software WebGL (SwiftShader, llvmpipe) never loads it, and a device that stays under 15 fps on the lightest settings drops it after a few seconds. On phones the fallback Lumi keeps out of the copy, a chapter counts as reached when its heading sits just below the scene, and timed animation follows the wall clock below 20 fps instead of slowing down. Adds `three` to `@lumibase/landing`. No CMS, database, setup, auth or shell contract changes. Notes: `apps/landing/NOTES.md`.
- `/api/v1/files` is no longer site-admin only: members with a `files` policy permission are admitted, scoped per file by the permission's rule. Sites that never grant `files` see no change. Folder management, `PUT /api/v1/files/settings` and `POST /api/v1/files/:id/scan` stay site-admin only.
- `DELETE /api/v1/files/folders/:id` refuses a non-empty folder with `409 FOLDER_NOT_EMPTY` (it used to fail on the files' foreign key).
- The extension manifest accepted by `POST/PATCH /api/v1/extensions` may now carry the structured `mcp` block; it is validated at install time. Other manifest values must still be strings.
- `buildAuthorizedHarness` (approval decision routes) is now async, so the decision path knows the site's extension tools.

- Studio: the item editor sends the version it loaded as `If-Match` on save, and on `412` says the item was changed by someone else and offers to load the latest version instead of overwriting it.
- Studio: the import dialog follows `import.progress` events over realtime, polling only as a fallback (1 s while the socket is down, 10 s while it is up) (#726).
- Studio and SDK: a new **Indexes** tab under Data model → collection and `client.schema.indexAdvice(collection, path, cast?)` show the JSON path index advice and the DDL to copy. Advice only; nothing runs the DDL (#729).
- Deploy templates: `render.yaml` and `fly.toml` deploy the pinned release image instead of `:latest`, so a redeploy or machine restart no longer upgrades the database unattended (#866).
- Dependencies: `@simplewebauthn/server` and `@simplewebauthn/browser` move to v14 together (passkey ceremonies re-verified); `i18next` 27 with `react-i18next` 18; `js-yaml` 5 (the security override is scoped to `<4.3.2` so 4.x consumers such as `@redocly/openapi-core` keep 4.x); the distroless Node.js 22 runtime image is bumped by digest.
### Fixed
- `pnpm --filter @lumibase/database seed:content-os-demo` failed on a migrated database with `there is no unique or exclusion constraint matching the ON CONFLICT specification`: it still upserted items on `id` alone, but `0035` made the items key `(site_id, id)`. It now targets `(site_id, id)` and stays re-runnable.
- **Security — drafts on public pages (#1006):** a page section `source` cannot ask for unpublished items in any layout shape. `POST`/`PATCH /api/v1/pages` refuse a `source.status` other than `published` with `400 VALIDATION` and a `field` path per section (`sections.N.source.status`); public `GET /api/v1/deliver/page` keeps serving published items only, also for pages stored with another status and for anonymous `?preview=true` / `?draft=true` reads. Drafts on a page are previewed with a preview token through the new `GET /api/v1/deliver/preview/:site_id/page/:slug` (live items plus the token's draft, version or release, `private, no-store`). See [page hydration](docs/en/architecture/page-hydration.md).
- SCIM: `PUT`, `PATCH` and `DELETE /scim/v2/Users/:id` no longer change an account that is also a member of another site. A site's SCIM token could rename such an account's email or suspend it on every site. `userName` and name changes are now ignored for it, and `active: false` or `DELETE` remove only the membership of the token's site. Accounts that belong to one site behave as before.
- Rich text: `sanitizeHtml` no longer throws on an element named after an `Object.prototype` property with attributes (for example `<constructor a="b">`); such elements are unwrapped like any other unknown element.
- Schema: a risky field change (rename or type change on a populated field) is no longer confirmed by an empty `migrationPlan` such as `{}`; the plan must name a non-empty string `strategy`, or the request must send `confirmRiskyChange: true`. Otherwise `409 FIELD_MIGRATION_REQUIRED`. Applies to REST and the MCP `upsert_field` / `apply_schema` tools (#865).
- GraphQL: fields of the canonical type `datetime` are typed `DateTime`, like `dateTime`; they were `String`. Values are unchanged, but generated clients see the new type (#865).
- Background imports no longer hold the whole uploaded file in memory on every step (#859). The file is parsed once at upload and staged in chunks (`lumibase_import_chunks`); a step reads one chunk, and progress polls and job lists never load the file. The `IMPORT_MAX_BYTES` limit is enforced while the body streams in, so a chunked upload without `Content-Length` gets `413` without being buffered first. A site may have at most `IMPORT_MAX_PENDING_JOBS` (100) jobs and `IMPORT_MAX_PENDING_BYTES` (200 MiB) of files queued or running; past either, uploads get `429 LIMIT_EXCEEDED`. A job becomes visible to workers in the same commit as all of its chunks, and a finished, cancelled or timed-out job drops its remaining chunks in the same commit as its final status; creating a job (pending budget) and starting one (`IMPORT_MAX_CONCURRENCY`, #860) are serialised by the same per-site lock.
- **`pnpm registry:check` now checks every row in the file, not just the table under `## Registry`.** The scan stopped at the next `##` heading, and parallel PRs had been appending Setup Impact rows below `## Lưu ý backfill`, so 8 rows were never checked and duplicate ids (268 and 279, each used twice on 2026-11-15/16) merged without the check catching them. Any line shaped `| <id> | … |` now counts, wherever it sits. The out-of-scope backlog gets the same whole-file scan. A failure names each duplicated id, how many times it is used and every line number. Tested in `scripts/__tests__/check-registry-numbering.test.mjs`.
- Liveness no longer depends on PostgreSQL, Redis, S3 or search. New `GET /health/live` answers `200` in milliseconds without probing anything; the Docker image `HEALTHCHECK` (`docker/scripts/healthcheck.mjs`) and the Helm chart's startup and liveness probes now use it. `/health` waits up to 3 s on a down dependency, longer than those probes' timeouts, so a database outage restarted (Kubernetes) or marked unhealthy (Docker) a CMS that was serving fine, and the v2.1.0 release smoke test failed with the container stuck in `starting`. Readiness (`/health/ready`) still reports dependency state; the chart's readiness probe gets `timeoutSeconds: 5` so a down dependency yields a 503 rather than a probe timeout. The release smoke test now also asserts `/health/live` 200 and `/health/ready` 503 with every dependency down, and that a `LUMIBASE_PROCESS_ROLE=worker` container turns healthy.
- `GET /api/v1/collections/:name/index-advice` names the index after a hash of the collection id, the exact JSON path and the cast (`items_<collection>_<path>_<cast>_<hash12>_idx`, at most 63 bytes). The old name used only the collection name and the path joined by `_`, so two sites with a `products.price` field, the paths `a_b` and `a.b`, or two long names cut to the same 63 bytes got one name, and the second `CREATE INDEX CONCURRENTLY IF NOT EXISTS` did nothing (#858).

- Item ids are unique per site, not per instance. `lumibase_items` had `PRIMARY KEY (id)` while the create path only checked the caller's site, so a string id another site already used answered `500`, and one site could take an id another site could then never use. Migration `0035_items_site_scoped_pk` makes the key `(site_id, id)` and turns the foreign keys from revisions, release items and content reviews into same-site composite keys (content reviews keep `site_id` on item deletion via `ON DELETE SET NULL (item_id)`, PostgreSQL 15+). A reused id inside one site — now also across collections, or repeated in one bulk payload — is `409 ITEM_ID_EXISTS`. Scheduler publish/unpublish/retention updates and the automated-decisions report now match items by site as well as id. **Upgrade:** the migration rebuilds the items primary key under an exclusive lock; run it in a maintenance window on very large tables.
- Search indexing no longer resurrects deleted items or overwrites newer versions when a job is retried after a newer one. Each `search:index` job carries a `dataHash` of the stored row; the consumer re-reads the item, removes a deleted one from the index and skips a stale snapshot. Jobs queued before the upgrade (no hash) are applied only when their data still matches the item (#857).
- Edge cache purge by URL no longer loses URLs. URLs are recorded in a per-tag member set (memory, Redis and Workers KV: new `MemberSetProvider`) instead of a read-modify-write JSON list, and are acknowledged only after the purge succeeds; URLs the CDN refused (`EdgeCacheProvider.purgeWithOutcome`) stay indexed for the retry. Lists recorded before the upgrade are still purged (#864).
- Workers: the content-indexing consumer configures each search index once per isolate instead of once per batch, and the inline revalidation fallback (no dispatch queue binding) is awaited so Workers no longer drops it after the response (#863).
- Dev-auth mode: a dev-admin principal is bound to its seeded `users` row, so permission checks see that user's site role instead of denying every schema and item action.
- Studio: a draft review cancelled while its idempotency key is being hashed is no longer sent.
- Rich text: the Markdown importer no longer has quadratic paths on deeply nested or unclosed input (inline HTML, link destinations, list indentation) (#698, #700).

### Known limitations
These applied to the 2.2.0 code; [2.2.2](#222---2026-11-27) fixed the first and added a mitigation for the second:
- Server extensions on Cloudflare Workers, or on Node with `EXTENSION_RUNTIME=in-process`, verified a bundle's signature on one download and imported its URL separately, and so did the Studio extension loader. An origin that answered the two requests differently could run unverified code; only the Node out-of-process host verified the exact bytes it ran (#1008).
- Out-of-process extension children could open their own network connections outside `ctx.fetch` (no CMS credentials, but no capability check, SSRF guard or audit) (#1009). 2.2.2 adds an opt-in egress policy to the Helm chart (`networkPolicy.egress.restrict`); other deployments restrict egress at the container or network level.

### Migrations
- `0035_items_site_scoped_pk`: item ids become unique per site (primary key `(site_id, id)`, same-site composite foreign keys). **Rebuilds the items primary key under an ACCESS EXCLUSIVE lock: run it in a maintenance window on large tables.** This change and `0036` are described in the 2.1.0 notes but first ship in this release.
- `0036_items_version`: `version` column on items for `ETag` / `If-Match`; no rewrite, no backfill.
- `0037_item_publication_state`: publication columns and a partial index on items; backfills publish dates for published items.
- `0038_dam_assets`: asset hash/version/scan columns on files and `lumibase_file_versions`; no backfill.
- `0039_preview_secrets`: `lumibase_preview_secrets`; no backfill.
- `0040_locale_generation`: locale-generation jobs and translation suggestions; no backfill.
- `0041_email_normalize_parity`: one email normaliser shared by the SQL trigger and the TS lookups, with a backfill of the normalised keys (#862).
- `0042_import_chunks`: `lumibase_import_chunks` for staged import rows; no backfill.
- `0043_release_manifest`: `lumibase_release_manifests` (deployment-wide singleton); no backfill.
- `0044_refresh_token_amr`: nullable `amr` column on `lumibase_refresh_tokens`, so a second-factor session renews TFA-verified (#987); no backfill.
- `0045_upload_claims`: `lumibase_upload_claims` for principal-bound, register-once presigned upload keys (#993); no backfill. Upload URLs issued before the upgrade can no longer be registered.
- All are re-runnable. `packages/database/migrations/rls-policies.sql` changed in this release: re-apply it after migrating. `packages/database/migrations/rls-policies.sql` changed in this release: re-apply it after migrating.

### Upgrade notes
- Rolling upgrades: a worker running 2.1.0 cannot read an import job created by 2.2.0 (its rows are staged in `lumibase_import_chunks`, `source` is empty). Drain running imports or upgrade all replicas together. Search index jobs queued by 2.1.0 are still accepted, but only applied when the item has not changed since (#859, #857).
- Back up PostgreSQL before migrating. `0035_items_site_scoped_pk` rebuilds the items primary key under an exclusive lock; schedule it in a maintenance window on large tables.
- **`0035` is a one-way step.** There is no automatic rollback. Restoring v2.1.0 afterwards means restoring the pre-upgrade backup, or a manual rollback (drop the three `*_item_fk` constraints, restore `PRIMARY KEY (id)` and the single-column foreign keys), which only works while no item id is shared by two sites. After it, the v2.1.0 Content OS demo seed (`onConflictDoNothing` on `items.id`) no longer runs. Migrations `0036`–`0045` are additive: a v2.1.0 image ignores their columns and tables. `0041_email_normalize_parity` re-keys `email_canonical`/`email_root` for some users and is not reverted automatically either.
- Page sources (#1006): saving a page whose layout still sets `source.status` to anything but `published` now fails with `400 VALIDATION` (`field: sections.N.source.status`). Stored pages keep working and deliver published items as before; no migration. Remove the `status` key (or set it to `published`) the next time you save such a page, and preview drafts through `GET /api/v1/deliver/preview/:site_id/page/:slug` with a preview token.
- **Files (#993).** `POST /api/v1/files` now refuses a `filenameDisk` outside `sites/<siteId>/files/` or `sites/<siteId>/media/`. Clients that register keys they chose themselves must upload through `POST /api/v1/files/presigned-url` and register the key it returns. Existing file records are unchanged — check that none already points into another site: `SELECT id, site_id, filename_disk FROM lumibase_files WHERE filename_disk LIKE 'sites/%' AND filename_disk NOT LIKE 'sites/' || site_id || '/%';` should return no rows. If `FILE_UPLOAD_ALLOWED_MIME_TYPES` lists uncatalogued types or wildcards, check the startup warning; set `FILE_UPLOAD_ALLOW_UNCATALOGUED_MIME=true` only if you really need them.
- **Administrator MFA (#987).** A new production install with an encryption key now requires the first admin to enrol TOTP or a passkey, and to sign in again with it, before the Studio opens. Set `LUMIBASE_ADMIN_REQUIRE_MFA=false` before running setup if your provisioning signs in as that admin without a second factor. Existing installs are unchanged.
- **Extensions (#990).** On Node / Docker with `LUMIBASE_ENV` or `NODE_ENV` set to `production`, server extensions now run out of process. Inside an extension, `ctx.env.EXTENSION_X` must be awaited, `ctx.fetch` responses are capped at 5 MB, arguments and results must be structured-cloneable, and the factory runs once per child rather than once per request. Code that wrote files, read `process.env` or spawned processes stops working. That is the point. To defer the change, set `EXTENSION_RUNTIME=in-process`.
- **API keys (#994).** Scripts that create API keys without `expiresAt` now get keys that expire in 90 days. Pass `"expiresAt": null` for a non-expiring key, or set `API_KEY_DEFAULT_TTL_DAYS=0` to restore the old default.
- **Setup token (#992) — action needed for fresh production installs.** A production instance that has not finished setup now requires the setup token. Node/Docker prints it at startup (`[lumibase-cms] SETUP_TOKEN=…`). On Cloudflare Workers, set `wrangler secret put LUMIBASE_SETUP_TOKEN` (≥ 24 characters) before opening the wizard, or setup answers `503 SETUP_TOKEN_NOT_ISSUED`. Automated provisioning that completes setup itself sets `LUMIBASE_REQUIRE_SETUP_TOKEN=false`. Instances that already finished setup are unaffected.
- **Endpoint extensions (#990).** A handler that read secrets from its Hono `c.env`, or the caller's `Authorization` header, gets neither now: use `ctx.env` with `EXTENSION_*` keys (capability `env:read`) and the capability-checked `ctx` APIs. Handlers that worked around the always-`/` path can route on their real sub-path.
- **Agents (#991).** Intents whose agents installed extensions, created API keys, webhooks or flows, or changed settings on their own now see those calls wait in Mission Control for approval. Agents that publish more than 30 items an hour at L4 should set `budget.maxPublishesPerHour` on their intent.
- **Page builder (#986) — action needed if non-admins edit pages.** `/api/v1/pages` now requires a `lumibase_pages::<action>` permission; site admins are unaffected. Before upgrading, grant `lumibase_pages` (`read`, `create`, `update`, `delete` as needed) to the policies of non-admin users who edit pages, or they will get `403 FORBIDDEN`. Nothing is granted automatically: an automatic grant would keep the gap open.
- **`enforceTfa` (#987).** Policies with `enforceTfa: true` now apply to non-Studio clients too. Check scripts and integrations that sign in as such users: they need a TFA-verified session, or should move to an API key. Migration `0044_refresh_token_amr` adds the nullable column `lumibase_refresh_tokens.amr` (additive, re-runnable, no backfill); sessions started before it renew without `tfaVerified`, so users under `enforceTfa` sign in again once after the upgrade.
- **Upload claims (#993).** Migration `0045_upload_claims` adds `lumibase_upload_claims` (additive, re-runnable, no backfill) and lists it in `rls-policies.sql`; re-apply that file on instances with RLS enabled. An upload URL issued before the upgrade can no longer be registered: clients request a new one (Studio and the CLI already do this per file). Clients that registered a key with a different principal than the one that requested it (for example presigning with one API key and registering with another) must use the same principal for both. `GET /api/v1/files/:id/content` is now `private`: a CDN in front of the CMS stops caching it.
- Page sources: a page whose section `source` set `status` to anything but `published` now gets published items only, and frontends that read encrypted or `pii`/`phi` fields from `data.items` no longer receive them (they only ever got ciphertext). Review pages that bind sources before upgrading.
- Index advice (#858): indexes created from the 2.1.0 advice keep working, since Postgres matches an index by its expression and `WHERE`, not its name. No migration runs. Running the new advice for a collection that already has one creates a second, identical index under the new name: drop the old one first, after checking with `SELECT indexdef FROM pg_indexes WHERE indexname = '<old name>'` that its `collection_id` is the collection you mean, because a colliding name may belong to another site's collection. A site whose advice was a silent no-op has no index yet and gets one from the new DDL.
- Migration `0042_import_chunks` adds the table `lumibase_import_chunks` (additive, re-runnable, no backfill) and lists it in `rls-policies.sql`; re-apply that file on instances with RLS enabled. Imports queued before the upgrade keep their file in `lumibase_import_jobs.source` and are staged by their next step (#859).
- Migration `0037_item_publication_state` adds three columns and a partial index to `lumibase_items` and backfills `first_published_at`/`published_at` for items that are already `published` (from `publish_at`, else `updated_at`). It is additive and re-runnable.
- A release that contains an item failing full validation (for example a required field left empty by an import) is now blocked at publish. Run `GET /releases/:id/validate` on pending scheduled releases after upgrading.
- Migration `0038_dam_assets` is additive and idempotent (`lumibase_files.content_hash` / `version` / `scan_status` / `updated_at`, new `lumibase_file_versions`). No backfill is required: existing files keep `scan_status = skipped` (served as before) and a NULL hash, which only means they do not show up as duplicates until replaced. If you run with `LUMIBASE_DB_RLS=enforce`, re-apply `rls-policies.sql` so the new table gets the `site_isolation` policy pair.
- Migration `0043_release_manifest` adds one table, `lumibase_release_manifests` (a deployment-wide singleton; additive, idempotent, no backfill). Until a manifest is accepted every flag uses its stage default, so nothing changes on upgrade. An image running against the previous schema keeps working: flag evaluation falls back to stage defaults while the table is missing. To accept manifests, set `LUMIBASE_RELEASE_PUBLIC_KEYS`.
- Migration `0040_locale_generation` adds `lumibase_locale_generation_jobs` and `lumibase_translation_suggestions` (additive, no backfill) and both are added to `rls-policies.sql`.

## [2.1.0] - 2026-11-16

### Version
- `v2.1.0`

### Date
- `2026-11-16`

### Highlights
- Three epics complete. **Security hardening parity (#674):** active session and device management, passkeys (WebAuthn) for staff, social login (Google, Apple, GitHub) for members, a configurable password policy with an optional breach check, a self-service security history, filter and upload sanitisation, secure-by-default `create-lumibase` templates and `lumibase doctor --security`, a coordinated disclosure programme, and a hardened distroless image.
- **Deployment & hosting convenience (#675):** one-click Render deploy, an official Helm chart, role-based deploy permissions with environment promotion, Astro and SvelteKit starters, and a live per-site OpenAPI 3.1 document.
- **Content modeling parity (#676):** `geopoint` fields with a map input and map layout, timezone-aware datetimes, dynamic zones (`blocks`), hierarchical collections with folder-mode permissions, tabs/groups form layout with conditional visibility, and field option parity.
- Ops diagnostics plane: a read-only `/api/v1/ops/*` surface and MCP tools, gated by `LUMIBASE_OPS_TOKEN`, that report pending migrations, schema drift, RLS coherence and captured 5xx errors.
- Background jobs reach parity on Cloudflare Workers (B131): search indexing, revalidation, scheduled publish, veto commits, reconciler goals, deployment polling, Change Feed webhooks and envelope migration.
- Agents and MCP: OAuth 2.1 for hosted MCP connectors, Site Skills, the `askUser` clarification tool and governed external-action tools; background CSV/JSON import, collection export and typed JSON filters.

### Security
- Filter sanitisation (#738, epic #674): a filter, sort or search `filter`/`sort` that names a field the caller cannot read is refused with `403 FIELD_FORBIDDEN` before any query runs, so hidden fields can no longer be probed through `_eq`/`_starts_with`/`_null`, `_or` nesting, JSON paths, sort order or counts (REST, GraphQL, export, MCP). `%`, `_` and `\` in `_contains`/`_starts_with`/`_ends_with` values are matched literally (item filters, permission rules, SCIM). o2m expansion no longer groups by a hidden foreign key and m2m expansion requires `read` on the junction. Search drops hits whose `_title` comes from a hidden field and reports only visible `totalHits` to restricted callers. Filters nest at most 16 levels. Audit: [Filter sanitisation audit](docs/en/security/filter-sanitisation-audit.md).
- Bootstrap and single-use token race audit (#732, epic #674): parallel `POST /api/v1/setup/complete` requests yield exactly one admin, and requests that were in flight when another setup committed now get `409 SETUP_ALREADY_COMPLETED` instead of `404` (later requests still get `404`). `POST /api/v1/auth/verify-email` and `POST /api/v1/auth/reset-password` are single-winner under concurrency (conditional `UPDATE` / compare-and-swap on `token_version`) and get a per-IP brake (20 per 15 minutes). The public auth brakes now count with the runtime's atomic rate limiter, so a parallel burst can no longer slip past them. See [Bootstrap & single-use token audit](docs/en/security/bootstrap-and-token-race-audit.md).
- Upload hardening (#740, epic #674): raw-byte uploads are classified by magic bytes and must match the declared type (HTML/JS/SVG/PHP or executables disguised as images, PDFs or text are refused). A polyglot scan rejects ZIP/JAR archives appended to images or PDFs (GIFAR), markup or PHP inside images and video, PDF headers hidden in images, data after PNG `IEND` (`UPLOAD_EMBEDDED_PAYLOAD`), and PDFs with JavaScript, launch or rich-media actions, including inside compressed object streams (`UPLOAD_ACTIVE_PDF`). A Workers-safe SVG sanitiser backs the existing `UPLOAD_UNSAFE_SVG` check and strips external references when SVGs are served; clean SVGs are served byte-identical. Filenames with control characters, NUL, bidi overrides, traversal or a dangerous extension in any position (`shell.php.png`) get `400 UPLOAD_UNSAFE_FILENAME`, including at `POST /files/presigned-url`. `GET /media/:key` serves only PNG/JPEG/GIF/WebP/AVIF/MP4/WebM `inline` and everything else as an attachment, always with `nosniff` and a `sandbox` CSP. MP4 and WebM join the upload catalogue, off by default. See [Upload security](docs/en/security/upload-security.md).

- External-issuer JWTs can no longer set LumiBase's own principal markers. `withAuth` previously copied the verified payload onto `auth.raw` as-is, so a trusted issuer's `dev`, `isBootstrap` or `tfaVerified` claim reached the dev-admin bypass, bootstrap provenance and Studio 2FA guards. Those markers (and `anonymous`, `apiKey`, `mcpOAuth`) are now dropped; issuer claims such as `amr`/`acr` are kept.
- Hardened production image: both base images are pinned by digest (`node:22-slim@sha256:…`, `gcr.io/distroless/nodejs22-debian13:nonroot@sha256:…`; Dependabot bumps tag and digest); the runtime stage is distroless (no shell, no package manager), runs as UID/GID `65532`, keeps application files root-owned, and starts with a read-only root filesystem. The shell entrypoint is replaced by `docker/scripts/entrypoint.mjs` and the `HEALTHCHECK` by `docker/scripts/healthcheck.mjs`, which now probes the worker health port for `LUMIBASE_PROCESS_ROLE=worker` instead of always `1989`. `docker/docker-compose.prod.yml` and `docker/docker-compose.gcp.yml` set `read_only: true`, a `/tmp` tmpfs, `cap_drop: [ALL]`, `no-new-privileges` and `init: true` (#734).
- Release supply chain: `release.yml` builds the image and fails on any CRITICAL Trivy finding in the image or in `pnpm-lock.yaml` in a job that the GitHub Release — and through it every publish job (Docker image, Worker, Pages, npm) — depends on, so a failed gate stops the release as a whole rather than leaving one without its image; it then signs the pushed digest with keyless cosign (GitHub OIDC, no stored key), attests an SPDX SBOM, verifies both in the smoke job, and attaches image and dependency SBOMs to the GitHub Release. `docker.yml` builds once, locally, runs the same Trivy gate and a read-only, capability-free container health check on every PR and on `main`, and pushes that same image from `main` only after both pass. Trivy, Syft and cosign are installed by `scripts/install-image-tools.sh`, pinned by version and SHA-256 (#734).

### Added
- Field value options (#751): `allowClear: false` on `select-radio` / `select-dropdown` fields stops a set value from being cleared (Studio hides the clear control, the API rejects `null`/`""`); `minLength` / `maxLength` on `string` / `text` fields are enforced by the API, counted in Unicode code points; `options.slug` sets a slug charset policy (`ascii` with Vietnamese transliteration, `unicode`, or `custom` with a ReDoS-safe, linear-time pattern). Options are validated on schema write (`422 INVALID_FIELD_OPTIONS`) and enforced on every item write. Fields without these keys behave as before. See [Field value options](docs/en/features/field-value-options.md).
- Timezone-aware datetime fields (#747): `options.timezone: true` on a `datetime`/`timestamp` field stores `{ instant, tz, offset }` (IANA zone, validated with `Intl`). Writes accept `{ instant, tz }`, `{ local, tz }` or an ISO string; DST gaps and overlaps follow Temporal's `disambiguation` (`compatible` by default, `reject` available). Filters and sort compare the instant; GraphQL exposes `ZonedDateTime`, typegen and the SDK type the object. Fields without the option are unchanged. See [Timezone-aware datetime fields](docs/en/features/timezone-aware-datetime.md).
- Studio: Settings → Date & time sets a per-user display time zone (`users.preferences.timezone`, default: browser). Timezone-aware values are edited with a zone picker and listed in the user's zone with the original zone as a hint.
- Form layout for collections (#750): arrange the item form into tabs, groups (optionally collapsible) and dividers, and show any node only when sibling field values match a declarative condition (`eq`, `neq`, `in`, `nin`, `empty`, `nempty`, `gt`, `lt`, `gte`, `lte`, `contains` with `and`/`or`/`not`; no `eval`). Stored at `collection.meta.formLayout` (no migration), edited in Data model → Form layout or via `GET/PUT /api/v1/collections/:name/form-layout`. The Studio and the CMS share one condition engine: a field hidden by its condition skips required validation only when `skipRequiredWhenHidden: true`, and `hiddenValue: keep|clear` (default `keep`) decides what saving does to its stale value. Collections without a layout render as before. See [Form layout](docs/en/features/form-layout.md).
- Dynamic zones: a `blocks` field type holding an ordered list of `{ id, type, data }` blocks, where each `type` is a block template (a collection of the same site) listed in `options.allowedBlocks` (`min`/`max` optional). Every block is validated against its template with the collection field validator, recursively for nested zones (max depth 5), with path-precise errors; `null` is stored as `[]`. GraphQL exposes each zone as a list of a union of `<Template>Block` types, typegen emits a discriminated union on `type`, the SDK exports `LumibaseBlock`, and Studio gets a block editor (add, remove, drag/keyboard reorder, collapse). See [Dynamic zones](docs/en/features/dynamic-zones.md) (#748).
- `geopoint` field type (#746, epic #676): `{ lat, lng }` validated on write, with `_near` (`{ lat, lng, radius }` in metres) and `_within_bbox` (`[minLng, minLat, maxLng, maxLat]`) filters on REST and GraphQL. Plain Postgres computes them with a range prefilter plus haversine; with PostGIS installed (detected at runtime) the exact test is `ST_DWithin` on the same sphere, so both return the same rows. Antimeridian and poles are handled; no migration. Typed as `{ lat: number; lng: number }` by SDK typegen and as `GeoPoint` in GraphQL. See [Geopoint fields](docs/en/features/geopoint.md).
- Studio: geopoint input with a lazy-loaded MapLibre map (click or drag), typed coordinates and Use my location, plus a **Map** layout for collections with a geopoint field (markers open the item; Only this area filters by the visible bounds). Default tiles are OpenFreeMap (no API key); override with `VITE_MAP_STYLE_URL` or a field's `mapStyleUrl` option. The CMS `Permissions-Policy` now allows `geolocation=(self)`.
- Hierarchical collections (#749): a collection with `meta.tree = { enabled, maxDepth?, onDelete? }` stores items as a tree (`parentId` + materialised `path`, maintained server-side). Create under a parent with `parentId`, read with `?tree=children|subtree|ancestors`, and move a subtree with `POST /api/v1/items/:collection/:id/move` (cycles and depth overflow are `409`; concurrent moves are serialised per collection). Deleting a parent follows `onDelete`: `restrict` (default), `cascade` or `reparent`. Row rules apply to every tree query. Studio shows such collections as a tree with reorder / indent / outdent / add-child. Migration `0034_item_tree` adds two nullable columns and two indexes to `lumibase_items`; no backfill, existing items read as roots. `parent_id` has no foreign key: every tree lookup is by `site_id` + collection + id, so the tree is correct whether item ids are unique per instance or per site. See [Hierarchical collections](docs/en/features/hierarchical-collections.md).
- Folder-mode permissions (#749): a policy with `read` + `update` but no `create`/`delete` on a collection now hides **New item**, **Add child** and **Delete** in Studio while browsing and editing keep working (the API already refused those actions). The item editor's Delete button is hidden instead of shown disabled when `delete` is not granted.
- Coordinated vulnerability disclosure programme (#737, epic #674): `SECURITY.md` now lists the real supported lines (`2.0.x`; `1.0.x` security fixes until 2027-05-10), response targets by CVSS severity (acknowledge 3 business days, triage 7, fix 14/30/60/90 days for Critical/High/Medium/Low), GHSA + CVE flow, embargo, credit and safe harbour, and a triage policy for AI-generated and scanner reports (working PoC against a supported version required; how such reports are closed). New bilingual pages: [vulnerability disclosure policy](docs/en/security/vulnerability-disclosure.md), [security advisories](docs/en/security/advisories.md) (where advisories are published and the GitHub API / OSV feed), [advisory template](docs/en/security/advisory-template.md) and [advisory runbook](docs/en/security/advisory-runbook.md) with a dry run of the first advisory. The issue chooser links to private vulnerability reporting; release notes get a `Security` section and label category.
- Secure-by-default `create-lumibase` templates and `lumibase doctor --security` (#731, epic #674). No template ships a secret or a default admin any more: the committed `.env.example` / `.dev.vars.example` leaves secrets empty and the scaffolder writes a gitignored `0600` `.env` / `.dev.vars` with fresh `JWT_SECRET`, `ENCRYPTION_KEY` and (Next.js) first-admin password. The Next.js compose file reads its secrets as `${VAR:?…}` instead of `dev_secret_key`; the Docker and Cloudflare starters add CSP headers, an exact-origin CORS allowlist and a fail-closed `JWT_SECRET` check, and `wrangler.toml` no longer carries secrets in `[vars]`. `lumibase doctor --security [--production] [--json] [--env-file]` audits `.env`, `wrangler.toml` and compose files against the production checklist (secrets, CORS, refresh-cookie flags, setup-token gate, RLS, rate limits, Redis, database TLS, browser-exposed credentials) with a severity, rule and fix per finding, and exits 1 on any critical. A fresh scaffold of every template passes with zero criticals. See `docs/en/security/secure-defaults.md`.
- Password policy (#733, epic #674): one configurable policy — length, character classes, a zxcvbn-style strength score (in-house estimator shared by the CMS and Studio) and an optional Have I Been Pwned k-anonymity check, **off by default** — is enforced on registration, change password, reset password (incl. invite first password), the setup wizard and backup-code recovery. A rejected password returns `400 { errors: [{ code: 'PASSWORD_POLICY', message, rules: [{ rule, ok, … }] }] }` naming each failed rule. The default keeps the previous rules (12+ characters, four character classes) and adds a "fair" strength floor (`minStrength: 2`), so `Password1234!` is now refused; existing passwords keep working. `GET /api/v1/auth/password-policy` serves the public rule set; `GET/PUT /api/v1/admin/password-policy` reads and changes it (PUT: bootstrap admin, audited). Studio: strength meter + live checklist on Settings → Security → **Change password** (new) and the recovery reset. See [Password policy](docs/en/security/password-policy.md).
- Security history (#739, epic #674): `GET /api/v1/me/security-history` returns the caller's own sign-ins, failed attempts, new devices, password and two-factor changes and session sign-outs from the audit log, newest first with a cursor, for staff and members alike. Only an allow-list of events is shown, IPs are shortened (`203.0.113.x`), and an administrator's IP or browser is never shown. `?scope=account` adds the other sites the user belongs to. `GET /api/v1/me/security-history/export?format=csv|json` downloads up to 5,000 events (formula-safe CSV, 10 exports per 15 minutes). A sign-in (password or TOTP) from a device the account has not used before emails the owner after the response is sent: time, device, approximate IP and where to sign the session out (`LUMIBASE_SECURITY_SETTINGS_URL`, optional). At most 3 emails per user per hour; every new device is recorded as `new_device_login`. Devices are the anomaly detector's fingerprints in `login_baselines`, now learned even when the device check is off. TOTP sign-ins are now audited as `login_success`, and `refresh_token_reuse_detected` records the token owner. Studio: **Settings → Security → Security history** with CSV/JSON export. See [Security history](docs/en/security/security-history.md).
- Passkeys (WebAuthn) for staff (#735, epic #674): register under **Settings → Security → Passkeys** (password step-up), then sign in without a password ("Sign in with a passkey") or use the passkey as the second factor after the password. Both sessions are TFA-verified (`amr` `webauthn`, `tfaVerified`), so `enforceTfa` policies are satisfied, and both carry `sid` like any other login. `/auth/login` now lists the accepted second factors in `methods` on `mfa_required`. Challenges are single-use with a 5-minute TTL; a signature-counter regression is rejected and audited as `passkey_counter_regression`. Recovery codes are shared with TOTP, and a passkey-only user gets them with the first passkey. RP ID / origins come from `WEBAUTHN_ORIGINS` / `WEBAUTHN_RP_ID` or, unset, from an already-trusted Studio origin. A Studio user under `enforceTfa` with no second factor can now reach the TOTP and passkey enrollment endpoints (and only those) instead of being locked out. Passkey controls are hidden in the desktop app. New table `lumibase_user_passkeys` (migration `0032`). See [Passkeys](docs/en/security/passkeys.md).
- Social login for members (#736, epic #674): sign in with Google, Apple or GitHub on the subscriber (`frontend`) realm. Per-site provider settings in Studio (**Settings → Social login**, `/api/v1/admin/social-providers`) with the client secret / Apple `.p8` key encrypted under `ENCRYPTION_KEY`, an exact-match redirect allow-list, and authorization code + PKCE + `state` + `nonce` (Google/Apple ID tokens verified against the provider JWKS; GitHub via its API, primary verified email only; Apple `form_post` with a per-exchange ES256 client secret). The frontend redeems a one-time code with its own PKCE verifier at `POST /api/v1/auth/social/exchange` and gets the same session as password login (`aud: frontend`, `sid`). A new identity auto-links to an existing account only when the provider verified the email and the account verified its own, and never onto a Studio account; members list, link (`/me/identities`) and unlink identities but cannot remove their last login method. Apple's first-authorization name is stored and kept on later sign-ins. Migration `0033` adds `lumibase_user_identities` (the #794 link table, backfilled from `users.external_id`) and `lumibase_social_auth_providers`. Audited as `social_login`, `social_account_created`, `social_identity_linked`, `social_identity_unlinked`, `social_login_failed`, `social_provider_configured`. See [Social login](docs/en/security/social-login.md).
- Active session & device management (#730, epic #674): every login and refresh signs the session id (refresh-token family) into the access JWT as `sid`. `GET /api/v1/me/sessions` rows now carry a stable `sessionId`, `startedAt`, `lastSeenAt` and `current`; `DELETE /api/v1/me/sessions/:id` accepts the `sessionId`; `DELETE /api/v1/me/sessions?scope=others` signs out every other device. A revoked session's access token is rejected on the next request on both runtimes instead of living until it expires. Confirming TOTP enrolment signs out every other session. Revocations are audited as `session_revoked` / `sessions_revoked`. Studio: **Settings → Security → Active sessions** lists devices with per-device sign-out and "Sign out other sessions".
- Deployment environments, role-based deploy permissions and promotion (#743). A site maps deployment targets to environments (`preview`, `staging`, `production` by default, settings key `deployment.environments`) and grants `deploy:trigger:<env|target|*>` / `deploy:approve:<env|*>` through permission rows on `lumibase_deploy:<scope>`. Triggering or promoting into an environment with `requiresApproval` (production by default) parks a pending approval in `lumibase_ai_approvals` that another signed-in person holding `deploy:approve:<env>` must accept; the requester cannot approve their own request. `POST /environments/staging/promote` ships the same build (Vercel promote / Netlify restore) or re-triggers the same commit. New endpoints under `/api/v1/deployments`: `access`, `environments`, `environments/:key/deploy|promote`, `approvals`, `approvals/:id/decide`; the deployments page gains environments, promote and pending-approval panels. Non-admins with a deploy grant can now use the deployments API; target CRUD, the environment map and build logs stay admin-only. No migration. See [Deployment environments](docs/en/features/deployment-environments.md).
- `create-lumibase --template astro`: an Astro 7 static site that reads content through the `lumibase` client at build time and deploys `dist/` to Cloudflare Pages with `npm run deploy`. It accepts only a publishable key for normal builds; an opt-in draft preview build needs a separate secret token and fails closed without it. See [Astro starter](docs/en/tutorials/astro-starter.md) and [Static export to Cloudflare Pages](docs/en/deployment/static-export-cloudflare-pages.md) (#744).
- `create-lumibase --template sveltekit`: a SvelteKit 3 site on `@sveltejs/adapter-cloudflare` with server-side loads and draft preview behind an HMAC-signed, HttpOnly cookie (off unless `LUMIBASE_PREVIEW_SECRET` and `LUMIBASE_PREVIEW_TOKEN` are set). Both starters ship typed content, an `.env.example` with every secret empty, and a marked hook point for visual editing, which is not released yet. `create-lumibase --help` lists the templates. The CI scaffold smoke now also builds both starters and, on `main` with Cloudflare secrets configured, deploys the Astro build to Pages (#744).
- Live OpenAPI 3.1 document per site: `GET /api/v1/openapi.json` is generated from the site schema and filtered by the caller's permissions. It lists only readable collections, fields allowed by the field mask, and operations the caller holds; the `public` realm gets reads only. Off by default, and while off it answers with the unknown-route 404. A site admin enables it and picks realms (`studio`, `frontend`, `api_key`, `public`) with `PUT /api/v1/openapi/config` or in Studio → Settings → Developer → Types (setting key `openapi`, no migration). Documents are cached per schema version and permission fingerprint, and a schema change invalidates them. Field types map the same way `lumibase typegen` maps them. The docs site has an API explorer page (bundled Swagger UI) that loads a URL you enter. See [Live OpenAPI document](docs/en/api/live-openapi.md).
- Official Helm chart for Kubernetes (`deploy/helm/lumibase`, #742): the CMS API and Studio from the published image, migrations in init containers, a release Job or the image entrypoint, serialised by a PostgreSQL advisory lock in `migrate.cjs apply` so concurrent web pods apply once, with the worker held by a read-only `migrate.cjs wait` gate until the schema is current, probes on `/health` and `/health/ready`, non-root with a read-only root filesystem, bundled or external PostgreSQL and Redis, optional Meilisearch, ingress with optional TLS, HPA, PDB, NetworkPolicy and `helm test`. `JWT_SECRET` and `ENCRYPTION_KEY` are generated once and kept across upgrades, or read from `secrets.existingSecret`. CI lints and render-tests the chart and installs it on kind, including an N-1 to N schema upgrade with a worker and two web replicas; each release pushes it to `oci://ghcr.io/khuepm/charts/lumibase`. See [Kubernetes (Helm chart)](docs/en/deployment/kubernetes-helm.md).
- Usage emitter seam (`@lumibase/contracts/platform`, `registerPlatformSeams({ usage })`): the CMS reports API and delivery requests, storage writes, organization membership changes, agent runs, model tokens and outbound email as tenant-attributed `UsageEvent`s with a uuidv7 idempotency key. The built-in default is a no-op that builds no event and performs no I/O; with an emitter registered, attribution, `emit` and `flush` run after the response (`waitUntil` on Workers). `pnpm -F @lumibase/cms bench:usage-seam` measures the request-path cost. See `docs/en/architecture/platform-extension-points.md`.
- **Ops diagnostics plane**: a read-only operator surface under `/api/v1/ops/*`, gated by a new static secret `LUMIBASE_OPS_TOKEN` (at least 32 characters; unset → 404 everywhere). `diagnostics` reports the release, pending migrations against the deployed code, schema drift (tables and columns the code selects that the database lacks), RLS flag/role/policy coherence (the Docker startup checks, now also on Workers) and service health as typed findings with fixes. `sites/:siteId/probe` runs `GET /api/v1/site`'s statement on the request connection and says whether the row is missing, hidden by RLS or failing (with SQLSTATE). Responses carry no row data. See [Ops diagnostics](docs/en/features/ops-diagnostics.md).
- Every 5xx response is captured to `lumibase_ops_errors` by `requestId`, with the sanitized error chain including the Postgres SQLSTATE that Drizzle wraps (query params, Postgres `detail` and tokens are dropped). It is readable at `GET /api/v1/ops/errors[/:requestId]`, kept for 14 days, and written best-effort on the system connection. Migration `0031_ops_errors`; re-apply `rls-policies.sql`, which forces RLS on the table with no policy.
- MCP: `ops_diagnostics`, `ops_list_errors`, `ops_get_error` and `ops_probe_site` when the server's environment has `LUMIBASE_OPS_TOKEN`; with no `LUMIBASE_TOKEN` the server runs ops-only.
- External-action tools: a registry for agent tools whose effect lands outside the CMS. A tool declares `risk`, `reversibility`, `blastRadius`, the capability it needs and the names of its secrets, and the harness decides on that declaration. A high-risk or irreversible tool waits for an approval at every autonomy level; with no autonomy grant the level is L1. The same decision is returned through MCP `tools/call` and the Agent API. Each proposal, approval, rejection, refusal and execution writes an `agent.external_action.*` activity row. LumiBase registers no such tool itself; `createHttpEchoTool` is a reference for tests. See [External-action tools](docs/en/features/external-action-tools.md).
- Approvals for external-action tools are stored with `approvalPolicy: human_required` and are released only by a signed-in user. An API key, an OAuth connector token and the agent reviewer are refused with `HUMAN_APPROVAL_REQUIRED`.
- `GET/PUT/DELETE /api/v1/agent/tool-secrets[/:name]`: per-site secrets for external-action tools, encrypted with the runtime `KeyProvider` and never returned. Managed by a signed-in site administrator; API keys are refused. A tool reads a secret by the name it declared, only while its handler runs, and the resolved values are removed from whatever the handler returns or throws (migration `0030`, no backfill).
- Platform extension points for operators: a deployment entry can supply its own policy implementations with `registerPlatformSeams()` (`@lumibase/cms/platform`), with the contracts in `@lumibase/contracts/platform`. The first seam is an entitlement resolver (`resolve` / `authorize`); its built-in default is unlimited and performs no I/O, a resolver that throws is logged and the request proceeds, and a refusal is answered `429 LIMIT_EXCEEDED` on REST, GraphQL and MCP alike. The stock entry points register nothing, so existing behaviour is unchanged. See `docs/en/architecture/platform-extension-points.md`.
- `@lumibase/cms` now exports its entry points (`/app`, `/cloudflare`, `/node`, `/platform`) so a deployment can wrap them. `@lumibase/cms/node` provides `startNodeServer()`, which starts nothing on import; running `serve.ts` directly is unchanged.
- Cached site → organization lookup (`siteOrganizationId`) through the runtime cache, invalidated when a site is created, transferred or deleted.
- `pnpm imports:check` (part of `pnpm check:all`): every `@lumibase/*` import and dependency under `apps/` and `packages/` must resolve to a package in this workspace.
- Activation milestones: each site records the first time it reaches `site_created`, `item_published`, `delivery_request` and `agent_run`. `GET /api/v1/activation` (site admins) returns the funnel with timestamps. Milestones are write-once, site-scoped and stay in the install's own database (migration `0029`).
- Opt-in anonymous usage telemetry for self-hosted installs. Off by default, no built-in endpoint: it sends only when `LUMIBASE_TELEMETRY_ENABLED=true` and `LUMIBASE_TELEMETRY_ENDPOINT` are both set, and `LUMIBASE_TELEMETRY_DISABLED=true` or `DO_NOT_TRACK=1` turns it off. At most four events per install, each matching the published schema (`docs/schemas/telemetry-event.v1.schema.json`): a random install id, the event name, a UTC day, the version and the runtime. See [Activation milestones and usage telemetry](docs/en/operations/usage-telemetry.md).
- **Site Skills** (#712): playbooks a site writes for its agents — house style, translation rules, page structure — as Markdown with front matter. Active skills are added to the instructions of matching runs in the Copilot chat, the generation tools (`aiContentAssist`, `aiSuggestField`, `repairTranslation`, `generateAppSpec`, `generateSeedData`) and over MCP as `prompts/list` / `prompts/get`. Every content change is an immutable version with author, source and sha256 hash, and each run records the `slug@version` it used. A skill is instruction text only: it grants no tool or capability and does not bypass approvals, autonomy levels, the kill switch or the constitution.
- `/api/v1/agent/skills` API: CRUD, activate/archive, version trail and restore, Markdown import/export, and `/match` to preview what a run would receive. Reading and writing skills both need a control-plane admin — over MCP too, where `prompts/*` are empty for any other caller; non-admin skill authors are not supported yet, and `riskClass` is a review label, not a permission tier. Each write (skill, version, audit entry) is one transaction. `PATCH` takes `expectedVersion` and status actions take `version` (`409 VERSION_MISMATCH`); a skill that was ever active cannot be deleted, only archived (`409 SKILL_HAS_BEEN_ACTIVE`); an import that would change an active skill is refused per document unless it sets `updateActive`. A body is at most 12,000 characters — the per-run injection budget, so any active skill can be injected. Copilot triggers match the latest user turns of the conversation, not only the current message.
- `lumibase skills list | pull | push | install` in the CLI, for keeping skills in git and deploying them from CI (`push --check` fails when the site differs from the directory). `push` is the deploy path and updates active skills; `install` never changes a skill that is already active.
- Studio: Mission Control → Skills, with an editor, lifecycle actions, version history and a match preview. Saving and activating are guarded by the version on screen, and skills that were ever active offer Archive instead of Delete.
- MCP tool-schema fidelity suite. CI validates every stdio and HTTP tool `inputSchema` as JSON Schema (meta-schema and strict compilation in draft-07 and 2020-12) and fails when the `tools/list` output of either transport differs from its committed golden. What it proves about agreement with the server depends on the tool. HTTP tools and governed stdio tools are probed value by value against the canonical contract (`validateAgentToolInput`). The probes include every enum member and invalid array elements. The 33 ungoverned stdio mutations that send a JSON body, plus `diff_schema`, are compared with the Zod object their REST route parses with. The comparison covers key set at every depth, types, enums and required keys. It also checks that the handler forwards every advertised key to the bound route and that the route body schema accepts every probed value. That route body golden is generated in `apps/cms` and pinned against the live route schemas. A field-type × nullable × localized × repeatable matrix, including relations and files, checks that values pass through both transports unchanged. Not covered: rules that JSON Schema cannot state, such as cross-field refinements (`webhook_id` when `kind` is `"webhook"`), cursor decoding and transforms. Also not covered: query parameters of read tools, documents forwarded verbatim (`apply_access_import`, `restore_backup`), HTTP read skills without a canonical schema (B204), per-site schema overrides (B205) and the field `type` vocabulary (B206). Each accepted gap is listed in the suite and fails once it is stale (#716).
- One-click deploys of the CMS with its Studio (#741): a Render Blueprint (`render.yaml`, with a Deploy to Render button in the README) that provisions the published image, Render Postgres and a `noeviction` Key Value instance and generates `JWT_SECRET`/`ENCRYPTION_KEY`; a Fly.io `fly.toml` (one machine always on, `SIGTERM` shutdown, secrets set with one `fly secrets set`); and a Railway `railway.json` plus `docker/railway-template-variables.json`, the variable set for the Railway template. Every template gates setup with `LUMIBASE_REQUIRE_SETUP_TOKEN`. Cloudflare has no deploy button yet; [One-click deploys](docs/en/deployment/one-click.md) explains what is and is not one-click on each platform.
- The image entrypoint defaults `CORS_ALLOWED_ORIGINS` to the deployment's own origin when it is unset — from the new `LUMIBASE_PUBLIC_URL`, or the platform's `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN` or `FLY_APP_NAME` — and treats a value with no host (such as `https://` from an empty platform domain) as unset; prints the setup wizard URL while setup is pending; and in production, when the server is going to start, exits before touching the database when a required variable is missing or `ENCRYPTION_KEY` is one the server would reject, naming it. `ENCRYPTION_KEY` is passed to the server exactly as supplied — the CDC registry derives its key from the string, so re-encoding it would change the key. `MIGRATION_MODE=preflight|dry-run` still needs only `DATABASE_URL` (#741).
- Typed JSON filters (Cast_Rule): `_eq`/`_neq`/`_in`/`_nin`/`_gt`/`_gte`/`_lt`/`_lte` compare numeric, boolean and date fields by type instead of as text, so `filter={"price":{"_gt":9}}` matches `10`. Nested JSON paths infer the cast from a number/boolean value. A stored value of the wrong type drops out of the result instead of failing the query; a filter value that cannot be cast returns `400 INVALID_FILTER`. Sorting on numeric/boolean/date fields is typed too (#729, epic #673).
- `GET /api/v1/collections/:name/index-advice?path=&cast=` (read-only, `schema:read`) returns `CREATE INDEX CONCURRENTLY` DDL whose expression matches the typed filter, partial on the collection (#729).
- Collection export: `GET /api/v1/items/:collection/export` streams CSV or JSON with field selection, locale columns for translatable fields (`title.vi`), relation modes (`id`, `slug`, `embed`), the list filter/sort syntax and the caller's read permission. CSV neutralises spreadsheet formulas reversibly. Each export is audited as `items_exported`. Export → import → export round-trips losslessly, translations included (#727, epic #673).
- Studio: an **Export** button and dialog on the collection list (format, fields, locales, relations, current filters).
- SDK: `client.items(name).export(params)` returns the streaming `Response`; `client.rawFetch(path, init)` is the streaming counterpart of `rawRequest`.
- Extensions: `items.export.before` hook to transform or drop fields from each exported row.
- Background imports: `POST /api/v1/imports` takes a CSV or JSON export file, answers `202` and writes the rows in chunks under the uploader's permissions, re-checked every chunk. Progress at `GET /api/v1/imports/:id`, cancel at `POST …/cancel`, row-level error report at `GET …/errors` (`?format=csv`). `create` or `upsert` (by `id`). Jobs survive restarts: a one-minute tick resumes any job whose lease expired. Limits: `IMPORT_TIMEOUT`, `IMPORT_MAX_CONCURRENCY` (per site), `IMPORT_MAX_BYTES`, `IMPORT_CHUNK_SIZE` (#726, epic #673).
- Studio: **Import** button and dialog on the collection list with live progress, cancel and the error report download.
- SDK: `client.imports.create / list / get / errors / errorsCsv / cancel`.
- Database: migration `0028_import_jobs` adds `lumibase_import_jobs` (site-isolated under RLS).

### Changed
- A string filter value on a numeric/boolean/date field that is not a valid number/boolean/date now returns `400 INVALID_FILTER`; previously it was compared as text and silently matched nothing or the wrong rows.

- `GET /api/v1/agent/approvals` no longer lists `askUser` questions, and
  `POST /api/v1/agent/approvals/:id/decide` / `/reopen` refuse a question id with
  `409 NOT_AN_APPROVAL`.
- The `agent-runs` queue worker now passes a Web Push notifier to the harness, so
  approvals and questions parked by a queued run notify subscribed operators (realtime
  in-app delivery still needs a request context). It forwards only `approval` and
  `question`: queued runs still send no run succeeded/failed pushes. On Workers the send
  is kept alive with the queue consumer's `waitUntil` (the `queue()` dispatcher now
  forwards its `ExecutionContext`); on Docker the worker awaits it; a failed send never
  fails the run.
- Security: external-issuer JWTs on the MCP endpoint must carry the MCP resource URI in `aud` (token pass-through from other audiences is refused), and a token whose only audience is an MCP resource is refused on every other path. API keys and LumiBase session JWTs are unaffected. Set `LUMIBASE_PUBLIC_URL` behind a TLS-terminating proxy so the resource URI matches.

### Fixed
- SDK: `rawRequest` no longer forces `content-type: application/json` on a `FormData` body, which broke multipart uploads.
- Typed JSON timestamp filters (#729) accept the end-of-day time `24:00` (also `24:00:00`, `24:00:00.000`), which PostgreSQL casts to midnight of the next day. The guard rejected it while the cast accepts it; `24:01`, `24:00:01` and `24:00:00.5` stay rejected, as they are in PostgreSQL.

- **Agent harness: `askUser` clarification tool (#710).** An agent that cannot continue
  without a decision it may not make asks a human instead of guessing. The run parks in
  the new `waiting_user` status (no queue worker, no lock held), the question reaches the
  Mission Control inbox and a `question` notification, and an answer resumes the run: the
  `askUser` tool call completes with the answer (wrapped as untrusted data for the model)
  and the run settles `succeeded`. Stored as `agent_approvals` rows with
  `kind = 'question'` — **no migration**. New endpoints `GET /api/v1/agent/questions`,
  `GET /api/v1/agent/questions/:id` and `POST /api/v1/agent/questions/:id/answer`
  (signed-in users only — any API key, site- or organization-scoped, gets `403`; a holder
  of `approvals:decide`, or the requesting user once backlog B207 opens the route beyond
  site administrators; tenant-scoped,
  audited as `agent_question.*`, a second answer is `409`; the requester's rights are
  re-resolved before resuming). New read skill `getUserAnswer` returns the outcome to the
  requester only. Both skills are offered to governed agents (agent runs, the queue
  worker, MCP), not to the Copilot chat, which has no run to pause. Questions time out (default one day, max seven) through the 5-minute
  `agent-question-sweep` on both runtimes, failing the run with
  `stopReason: question_timeout`; freezing a role or the site, pausing an intent or
  cancelling the run ends waiting runs. MCP `tools/call` returns
  `status: "waiting_user"` with `questionId`. Metrics
  `lumibase_agent_questions_total{status}` and `lumibase_agent_question_wait_seconds`; the
  trust ledger shows question counts in promotion evidence.
- `POST /api/v1/deployments/webhook/:provider/:siteId` carries the tenant in the URL path so Vercel and Netlify outgoing deployment webhooks (which cannot send custom `X-Lumi-Site` headers) work on the shared API host (`api.lumibase.dev`) without a per-site host mapping. `POST /api/v1/deployments/webhook/:provider` remains supported via `withTenant` (#569, B163).
- MCP: OAuth 2.1 protected-resource support for hosted connectors (Claude, ChatGPT, IDE remote MCP) — #346. RFC 9728 metadata at `/.well-known/oauth-protected-resource[/api/v1/mcp[/sites/<siteId>]]` advertising the site's trusted external issuers as authorization servers; `WWW-Authenticate: Bearer resource_metadata=…` on MCP 401s; site-addressed endpoint `POST /api/v1/mcp/sites/<siteId>`; scopes `mcp:read`/`mcp:write`/`mcp:delete`/`mcp:admin` that only narrow the RBAC capability set, with `403 INSUFFICIENT_SCOPE` step-up challenges. No Dynamic Client Registration in LumiBase (use the IdP's, or register the client manually). Guide: `docs/en/agent-setup/oauth-connector.md`.
- MCP `tools/list`: each tool now carries `title` and `annotations` (`readOnlyHint`, `destructiveHint`) derived from the registry — client hints only (#346, consolidated from #805).

- `@lumibase/mcp-server` tools no longer drop or misdescribe keys that the server accepts. Collection and field tools accept `null` where REST clears a column, such as `note`, `sortField` or `length`. `upsert_field` no longer sends Zod defaults with every update; those defaults reset `required`, `hidden`, `encrypted`, `width` and other columns. New stdio fields therefore use database defaults, as REST does, so `searchable` defaults to `true`. `upsert_field` also forwards `classification`, `validation`, `rawEnabled` and `migrationPlan` instead of dropping them. As on REST, any `migrationPlan` object, even `{}`, now passes the risky-change guard like `confirmRiskyChange: true`, and the plan itself is not executed (B213). Translation keys, CDC targets and intent `rules` and `schedule` advertise the constraints that the governed contract enforces (#716).
- `apply_schema` and `diff_schema` take their `fields[]` entries from the `upsert_field` schema. They previously stripped 12 keys that REST accepts, so `encrypted: true, classification: "pii"` created a plaintext, unclassified field. Both tools now also advertise the collection metadata and the `relations[]` list that the schema endpoint applies. `fields` and `relations`, when given, are complete lists, and entries missing from them are deleted. `create_collection` and `update_collection` add `system`, `itemDuplicationFields`, `translations` and `meta`. `primaryKeyField` carries the REST name pattern (#716).
- `POST /collections/diff` (and so `diff_schema`) reports a field `classification` change, rated `medium` like `encrypted`. A preview that downgraded `pii` to `none` previously listed the field as unchanged. The requests the stdio `apply_schema`, `diff_schema`, `create_cdc_subscription` and `update_cdc_subscription` tools send are now pinned in a golden and replayed against the real routes over PostgreSQL (#716).
- `update_cdc_subscription` advertises exactly what `PATCH /cdc/subscriptions/:id` accepts. `status` (`active` or `paused`) is new, which is the only way to pause or resume a subscription. `kind`, `webhook_id` and `extension_name` are removed, because the PATCH ignored them. CDC `collections` entries must be non-empty, and `cdc_subscription_replay` requires an ISO `occurred_after` and a non-empty `cursor` (#716).
- `publish_extension` matches the route: `publisher` is a string, and `signature`, `publisherKeyId` and a hex `bundleSha256` are required. Every call that the previous shape described was refused. `create_release` and `update_release` forward `maintenanceWindow`. Flow nodes accept `branches` on `create_flow` and `update_flow`. The canonical `createFlow` contract, used by HTTP MCP and governed stdio, previously stripped `branches` from a branching node (#716).
- The `upsert_field` description lists the canonical `FieldType` spellings (`datetime`, not `dateTime`; no `float`) (#716).
- Organization MCP `tools/list` omits the `$schema` 2020-12 dialect URI, as site tools do. Draft-07 validators, including Ajv's default class, can now compile those schemas (#716).

- **Search indexing and ISR revalidation now run on Cloudflare Workers (B131,
  part 1).** The Worker had no `content-indexing` or `revalidation-dispatch`
  queue, so every item write logged `Queue binding not found` and on Workers the
  search index and the revalidation targets never saw a content change. Each
  queue now has a producer, consumer and dead-letter queue in every
  `wrangler.toml` profile, and the Worker's `queue()` runs the same handlers as
  Docker. Deploy and release workflows create the missing queues; manual
  deployments create them as in `DEPLOYMENT-CHECKLIST.md`. Until a queue is
  bound, `ItemService` indexes inline and revalidation is dispatched inline
  instead of being dropped. Existing Workers search indexes are not rebuilt
  automatically: run the reindex CLI.

- **Scheduled publish, veto-window commits, reconciler goals, deployment status,
  Change Feed webhooks and envelope migration now run on Cloudflare Workers
  (B131, parts 2-5).** Docker ran these on `node-cron` with a leader lock; the
  Worker had no counterpart, so on Workers scheduled items were never published
  or unpublished, veto-window stagings were never committed, reconciler goals
  never dispatched, deployments stayed `building` and webhook subscriptions
  received nothing. The Worker's Cron Trigger now runs the same sweeps
  (`cloudflare-cron-parity.ts`): every minute on local/production, every five
  minutes on staging, not at all on dev/demo (no crons there). Workers delivers
  Change Feed events to webhook subscriptions only (extension subscribers stay
  Docker/Node, B215), within about a minute. Envelope migrations continue on a
  new `encryption-envelope-migration` queue, created by the deploy workflows.
  Veto commits now claim the approval (`pending → deciding`) before applying
  the patch: with no leader lock, two overlapping sweeps applied it twice. A
  human veto that arrives while a commit holds the claim now returns `409
  ALREADY_DECIDED` instead of overwriting it.

- **Reopening a veto whose patch is already live is refused.** A veto commit
  that dies after applying its patch is quarantined `failed` by the claim sweep;
  `POST /agent/approvals/:id/reopen` used to put it back to `pending`, and the
  next sweep applied the same staging again. It now answers `409
  VETO_ALREADY_APPLIED` when a live revision carries this staging's commit
  marker (`{ kind: 'veto_staging', revisionId }` in its provenance `sources`,
  written in the same transaction as the item update). Commits made before the
  marker existed read as not applied.

### Migrations
- `0026_site_skills`: two new tables for Site Skills and their version trail; no backfill.
- `0027_email_identity_policy`: email identity mode (instance) and per-site strict mode; existing instances are backfilled to `exact` (no behaviour change).
- `0028_import_jobs`: `lumibase_import_jobs`; no backfill.
- `0029_activation_milestones`: activation milestones and the telemetry state singleton; no backfill.
- `0030_agent_tool_secrets`: per-site secrets for external-action tools; no backfill.
- `0031_ops_errors`: `lumibase_ops_errors` for captured 5xx errors; no backfill.
- `0032_user_passkeys`: WebAuthn passkeys; no backfill.
- `0033_social_login_identities`: social login providers and the `user_identities` link table, with a one-time backfill of existing `users.external_id`.
- `0034_item_tree`: optional `parent_id` and materialised `path` on items for hierarchical collections; existing rows stay roots.
- All are additive and re-runnable. `packages/database/migrations/rls-policies.sql` changed in this release: re-apply it after migrating.

### Upgrade notes
- Back up PostgreSQL, then apply migrations `0026`–`0034` before starting the new CMS, and re-apply `packages/database/migrations/rls-policies.sql` (`pnpm db:migrate` does not apply it). Neither the release nor the deploy workflows run migrations.
- Optional: set `LUMIBASE_OPS_TOKEN` (at least 32 characters) to enable the ops diagnostics plane; unset, its routes answer 404.
- MCP OAuth (#346): an external-issuer token sent to `/api/v1/mcp` must now carry the MCP resource URI in `aud`. A token minted for another API is refused (401), even from a trusted issuer. To keep using an issuer on MCP, add the resource URI (`https://<host>/api/v1/mcp` or `…/api/v1/mcp/sites/<siteId>`) to its `audience` and have the IdP issue tokens for it. Behind a TLS-terminating proxy, set `LUMIBASE_PUBLIC_URL` so the URI LumiBase computes matches the token's `aud`. API keys and LumiBase session tokens on MCP are unaffected.
- External issuers (#809): a `tfaVerified` claim from an IdP no longer satisfies the Studio 2FA gate (nor do `dev` / `isBootstrap` claims have any effect). Assert MFA with the OIDC `amr` (`mfa`, `otp`, `totp`, `webauthn`) or `acr` claims, or with `mfa`.
- One-click templates (#741): an explicitly set `CORS_ALLOWED_ORIGINS` that names a host is never changed; one with no host at all (`https://`) is ignored with a log line. A Docker deployment that sets none and runs where `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN` or `FLY_APP_NAME` is present now starts with that origin instead of failing production validation.
- Docker image (#734): the container runs as the fixed UID/GID `65532` instead of the `lumibase` system user (whose UID `adduser --system` assigned at build time; it was already non-root), and its filesystem is read-only under the production compose files. Make `*_FILE` secret files readable by UID `65532` — Compose `file:` secrets keep the host file's owner and mode, so a `0600` file must be re-moded or re-owned on the host; remove scratch bind mounts or volumes under `/app` (nothing in LumiBase writes there — use a `tmpfs` if your own tooling needs one); replace custom entrypoints or commands that call `/entrypoint.sh`, `bash` or `sh` (there is no shell — use `--entrypoint /nodejs/bin/node` with `dist/migrate.cjs preflight|apply` for one-off migration commands); replace in-container `curl` health probes with an HTTP probe on `/health` or `/nodejs/bin/node /app/bin/healthcheck.mjs`. `docker exec … sh` no longer works; use `docker debug` or an ephemeral debug container. Environment variables, migrations and ports are unchanged. See [Docker deployment → Hardened image](docs/en/deployment/docker.md#hardened-image).
- Migration `0026_site_skills` adds two tables and changes nothing existing; no backfill. Re-apply `packages/database/migrations/rls-policies.sql` after migrating, as after every upgrade. Sites start with no skills, so agent behaviour is unchanged until an admin activates one.

## [2.0.0] - 2026-11-10

### Version
- `v2.0.0`

### Date
- `2026-11-10`

### Highlights
- Organizations (ADR-013): manage sites, members, roles and credentials within an organization, with a Studio workspace switcher and human-approved organization MCP operations.
- Security hardening for cross-tenant site administration and queued agent execution, plus production setup fixes and copy-ready MCP starter prompts.

### Added
- Organization schema and fixed owner/admin/member/billing permissions; organization-scoped `lbo_` keys and `/api/v1/orgs` APIs for organizations, sites, members, keys and approvals. Organization owners/admins inherit administrator access to their sites; site credentials cannot administer an organization (#634, #637).
- Studio Settings → Organization with General, Sites, Members, Keys and Approvals. The Organization entry remains visible to owners/admins with one organization; the switcher appears when there are multiple organizations. Site switching clears cached content, and login/refresh use current organization authority (#639).
- Eight organization MCP tools, token-specific tool profiles, per-call site routing and read-only configuration. Organization writes require human approval, recheck the requester's current permissions and commit the operation with its receipt atomically. Keys cannot approve requests or read secret receipts (#638).
- Twelve copy-ready starter prompts on Studio's MCP setup page, grouped by Explore, Content, Schema and Operations, with access labels and checks against registered tool names (#631).
- Bilingual organization API, data-model, security, MCP and Studio guides; ADR-013 is Accepted. Organization environment defaults are included in local, Docker and scaffold examples (#640).

### Fixed
- Queued agent jobs bound to a user or API key fail with `PERMISSION_CONTEXT_MISSING` when permission resolution returns no context, instead of falling back to system privileges (#580, #632).
- Cross-tenant administration through the legacy `/api/v1/admin/sites` routes is eliminated by removing those routes; organization APIs enforce membership and ownership instead (#628, #637).
- Organization keys can no longer change members, create or revoke organization keys, or update organization settings; those operations require a live human owner/admin session. Minted organization-key plaintext is kept out of approval storage and appears only in the authorized human execution receipt (#775).
- `LUMIBASE_READ_ONLY=true` is enforced from the HTTP request method and an explicit query/preview allowlist, so a mutating request cannot bypass read-only mode through a misleading tool name (#775).
- Studio no longer displays the development badge in production. New setup derives the site URL from the Studio origin rather than saving a localhost default; CMS setup without a project URL stores no guessed URL. Existing site URLs are unchanged (#627).
- Organization Settings remain usable on narrow screens and retain the active navigation item under a custom admin path (#639).
- Pending transfer approvals can be rejected, and completed receipts replayed, after the destination organization is deleted. Executing a pending transfer still requires both organizations and the same human owner of each (#640).

### Changed
- Updated runtime, build and test dependencies, including jsdom 31 and `@hookform/resolvers` 7, and refreshed CodeQL tooling (#616, #619, #620, #626).

### Removed
- Legacy `POST /api/v1/admin/sites` and `DELETE /api/v1/admin/sites/:id`, and `LUMIBASE_ALLOW_ADMIN_SITE_MANAGEMENT`. Use `/api/v1/orgs/:orgId/sites` instead. k6 provisioning now uses `ORGANIZATION_ID` and `ORGANIZATION_TOKEN` (`lbo_`); destructive cleanup requires `ORGANIZATION_OWNER_TOKEN` (a Studio owner session).

### Migrations
- `0024_organizations`: backfills all existing sites into one organization with slug `default`, makes the bootstrap user its owner when present, and retains existing API keys in site scope. Fresh setup creates the parent organization before inserting site `__default__` (#634).
- `0025_organization_approvals`: preserves site approvals while adding organization-scoped approvals, requester attribution and human-only execution receipts. Every approval has exactly one site or organization parent (#638).

### Upgrade notes
- Compatibility: the removed admin-site endpoints and documented containment flag are breaking changes for integrations that used them. The [versioning policy](docs/en/contributing/versioning-policy.md) requires a major version for removed API or documented environment-variable contracts.
- Back up PostgreSQL before applying migrations `0024` and `0025`; run the database migrations before starting the new CMS. There is no automatic schema rollback: restore the pre-upgrade backup to revert. Reapply `packages/database/migrations/rls-policies.sql` when using RLS enforcement. Repair manually introduced orphan organization IDs or inconsistent API key scope targets before retrying a failed migration.
- Existing installations see their `default` organization in Settings → Organization. Owners may rename its slug. Site transfers require the same human to own both organizations; organization keys are never owners.
- `LUMIBASE_ALLOW_ORG_SIGNUP` defaults off; `true` allows Studio users to create organizations. Bootstrap operators do not need this flag. `LUMIBASE_MCP_ORG_TOOLS` defaults on as a global gate, but organization MCP stays disabled until its organization setting is enabled; set the environment flag to `off` to force it off. Organization MCP writes always require human approval.
- Replace legacy admin-site API calls and remove the retired containment flag from deployment configuration. Existing site API keys remain site-scoped; mint an organization key explicitly for organization API or MCP access.
- Password-only recovery still requires a live site. Before deleting the last site, retain a valid organization credential or Studio session to recreate a site; otherwise restore a backup (B196).

## [1.0.1] - 2026-11-09

### Fixed
- Studio admin detail routes and tab overflow, expanded/reorderable module navigation, serialized navigation preference saves, and guided IDE MCP setup with scoped API keys (#615).
- Tag-triggered Studio releases use the configured production CMS origin and reject an unset origin; production release metadata reports the production channel (#624).
- Delivery edge cache no longer stores `304 Not Modified` under the page URL, which could serve an empty 304 to a client with nothing cached; edge hits answer `If-None-Match` from the stored `ETag` (#622).
- Delivery edge key and tag→URL purge index use a canonical URL (`locale`, `lang`, `provenance`, `preview` only), so unrelated query parameters can no longer evict real pages from the 200-entry index (#622).

### Upgrade notes
- No new database migrations or environment variables. Includes the Studio production hotfix workflow (#621).

## [1.0.0] - 2026-11-09

### Version
- `v1.0.0`

### Date
- `2026-11-09`

### Highlights
- First stable Content OS release, with governed agent operations, multi-tenant content management, Studio, SDK and CLI on Cloudflare Workers and Docker.
- Public REST and SDK contracts follow the documented 1.0 semantic versioning policy. Jev decision, review and automation surfaces and the Studio M2A JSON helper remain experimental.
- Includes the changes from rc.1–rc.4 and the security, authorization and upgrade-path fixes listed below.

### Upgrade notes
- Read `docs/en/operations/upgrades.md` before upgrading a 0.x installation. Back up the database and run the migration 0017 preflight to settle duplicate active goal runs.
- Migrations 0001–0023 are applied from the 0.18.0 baseline. Migration 0013 relaxes nullability. Rollback must not cross below 0.26.0.
- Cloudflare installations must provision the documented flow queues before deployment. Backend M2A relation creation returns `501 RELATION_TYPE_NOT_IMPLEMENTED`.

### Migrations
- Includes the migration chain through 0023. The 0.18.0 → 1.0 schema and data upgrade is covered by the PostgreSQL upgrade-path E2E.


### Added
- **Flows run on Cloudflare Workers (B118).** The Worker `queue()` export is
  now a dispatcher (`processCloudflareQueue`) that routes by queue name to
  `agent-runs`, `flow-runs` and `flow-events`. The flow handlers run the same
  `registerFlowRunsWorker` / `registerFlowEventWorker` code as Docker, with the
  same cache, key provider and string-only provider env, so manual runs
  (including J10 `ai:decision` and the J11 Jev automation flows), async AI chat
  and event/schedule runs (including a scheduled J12 `drift-scan`) execute on
  Workers. A new `* * * * *` cron sweeps due schedule flows. `wrangler.toml`
  adds `FLOW_RUNS_QUEUE` / `FLOW_EVENTS_QUEUE` producers, consumers
  (`max_retries = 2`, same 3 deliveries as Docker) and `-dlq` dead-letter
  queues in all five profiles. A tripwire
  (`worker-queue-consumers.wiring.test.ts`) fails when a queue is consumed on
  only one entrypoint or with a different provider set; DoD §2b gains the
  matching checklist line. Verified by unit tests, `wrangler deploy --dry-run`
  for every profile, `verify:worker-bundle`, `verify:worker-startup` and a local
  `wrangler dev` run with a stub decision provider; not on a deployed Worker.
  **Upgrade note (Cloudflare only):** create the four Flows queues for each
  named profile **before** deploying this version — a consumer bound to a
  missing queue makes the deploy fail. From `apps/cms`:

  ```bash
  for profile in staging production dev demo; do
    for q in flow-runs flow-events; do
      pnpm exec wrangler queues create "lumibase-$q-$profile"
      pnpm exec wrangler queues create "lumibase-$q-$profile-dlq"
    done
  done
  ```

  Docker/Node needs no change. See `docs/{en,vi}/features/flows-automation.md`
  › Cloudflare Workers: Flows queues.
- **Request-path RLS scope, opt-in (B130).** `LUMIBASE_DB_RLS=enforce`
  (default `off`) makes the Postgres RLS backstop from `rls-policies.sql`
  enforce on the request path: every request statement runs as
  `BEGIN; set_config('app.site_id', $1, true); <query>; COMMIT` on one
  connection. New, additive configuration: `DATABASE_SYSTEM_URL` (+ `_FILE`,
  Docker) and the optional `HYPERDRIVE_SYSTEM` binding (Workers) for the
  BYPASSRLS system role used by workers, cron and system routes. Docker refuses
  to start when `enforce` lacks a BYPASSRLS system role; any value other than
  `off`/`enforce` fails closed. See `docs/en/features/rls-request-scope.md`.
- **Studio: Flows, semantic drift and automation status in Settings → AI
  decisions (#518, #519).** Site admins switch `aiDecisions.flows` and
  `aiDecisions.drift` there. Jev automation is shown read-only (configured
  mode, gate record present, thresholds per locale; an unreadable block shows
  as shadow) with a **Return to shadow** action that keeps the thresholds and
  gate. Studio still never turns automation live. Other `aiDecisions` keys are
  kept as stored; an absent `flows`/`drift` flag stays absent until set.
- **Draft review profiles and runs (#512).** Versioned review profiles
  (`/api/v1/ai/review-profiles`, admin-managed, immutable versions; presets
  `taxonomy`, `brand-voice`, `brief-alignment`) and item-bound review runs
  (`POST /api/v1/ai/reviews`) that read the item with the caller's own row and
  field permissions, or validate an unsaved snapshot field by field, then ask
  the governed decision model. Runs record provider, model, `calibrated`,
  profile version, revision and a content hash, report `stale` once the item
  changes, and are idempotent per `Idempotency-Key` and caller (keys never
  cross principals). A run that ended in `error`, or was left `running` for
  five minutes, is retried in place and rebound to the content, revision and
  profile version the retry reviewed. Editors record accept/edit/reject
  feedback (one row per question and editor; the first verdict is final and is
  what the response returns); accepting a stale run needs `acknowledgeStale`. Suggest-only: nothing writes to items.
  Runs and feedback are purged after `DECISION_REVIEW_RETENTION_DAYS`
  (default 180). **Migration** `0019_jev_review_profiles_runs` adds three
  tables (additive, no backfill).
- **SDK: typed draft review (#514).** `@lumibase/sdk` adds
  `listReviewProfiles`, `getReviewProfile`, `reviewDraft`, `getReview`,
  `listReviews` and `submitReviewFeedback`. Each takes `{ signal }` and has
  types for profiles, runs (`status`, `stale`/`staleReason`, `calibrated`,
  nullable `usage`) and feedback. `reviewContentHash(values)` computes the
  same `sha256:<hex>` content hash as the CMS (WebCrypto, no request), so a
  client can send the hash of the draft it shows now with snapshot feedback
  (a changed draft then gets 409 `REVIEW_STALE`) and derive idempotency keys
  that change with the content. A parity test checks it against the CMS
  implementation. The new `decisionErrorCode(err)` helper reads the typed code
  off a `LumiError`. `LumiError.retryAfter` exposes `Retry-After` in seconds,
  or `null` when the response has none. Existing exports and the
  `LumiError(status, body)` constructor are unchanged. The SDK keeps zero
  runtime dependencies. A type-equality test against `@lumibase/contracts`, a
  devDependency only, fails the SDK typecheck if the mirrored types drift.
  **Type-level note:** `DecisionErrorCode` gains 9 `REVIEW_*` members. Code
  that maps it exhaustively (a `Record<DecisionErrorCode, …>`, or a `switch`
  with a `never` check) stops compiling until it handles the new codes.
  Runtime behaviour is unchanged.
- **Studio: draft review in the editor (#515).** The item editor and the
  new-item form get a **Draft review** panel that runs a site review profile on
  the content being edited and lists one suggestion per question: the suggested
  category, each criterion level with its probability, "not enough
  information", and the provider/model with a calibrated badge. No rationale is
  shown (Jev returns none). Accept / Edit / Reject record feedback; for a
  `choice` question whose key is a collection field, Accept and Edit also set
  that field in the draft, only after the feedback is stored. Nothing is saved
  or published by the panel: the existing Save and editorial actions are
  unchanged. Pinned and non-writable fields are read-only. A change to the
  reviewed content after a review started makes the result stale (Accept/Edit
  disabled, "Run again"), as does a 409 `REVIEW_STALE`. Failures map to explicit
  states (turned off, not set up, no permission, budget used up with
  `Retry-After`, timed out, provider unavailable) and never read as a pass;
  Cancel and leaving the editor abort the request. Copy ships in EN and VI.
  Guide: `docs/{en,vi}/features/draft-review.md`. No migration, env or setup
  step.
- **Jev benchmark harness (#513).** `pnpm -F @lumibase/cms bench:jev` scores a
  decision provider (`typesafe`, `openrouter`, `llm`, or a seeded `mock`) on a
  versioned dataset of 200 hand-authored synthetic editorial samples (100 VI,
  100 EN; taxonomy, ambiguous, out-of-taxonomy, thin, prompt-injection and
  needs-review cases) using the shipped review presets. Reports keep VI and EN
  apart and give per-label precision/recall, coverage/abstention, Brier/ECE
  (not a correctness probability), p50/p95 latency, usage/cost when reported,
  failures/timeouts and Wilson 95% intervals. Thresholds are derived only on
  the tune split; a held-out run loads them frozen and cannot write them. Mock
  reports are flagged and cannot be merged with live ones. An opt-in live smoke
  test covers both Jev endpoints and is skipped without keys. Lives in
  `apps/cms/eval/`, outside the Worker bundle. **No measured results yet**: no
  live run has been recorded, so there is no automation go/no-go. Guide:
  `docs/{en,vi}/features/jev-benchmark.md`. No migration, env or setup step.
- **Draft-review pilot: rollout controls, timing and metrics (#516).** The
  `aiDecisions` setting gains `review: { enabled, pilotCollections, mode:
  'baseline' | 'assisted' }` (off when absent or malformed). Studio adds
  **Settings → AI decisions** with the opt-in, the pilot collections and mode,
  and a **Turn everything off** kill switch. Turning it off hides and blocks the
  entry points and deletes nothing: runs, feedback, sessions and history stay
  readable. Editors' sessions (open → first save) on pilot collections are
  timed in both modes through `POST /api/v1/ai/reviews/sessions`;
  `GET /api/v1/ai/reviews/rollout` reports a collection's mode. Site admins
  read `GET /api/v1/ai/reviews/metrics?from=&to=`: time per item (baseline vs
  assisted p50/p95), accept/edit/reject rates over viewed suggestions only,
  coverage, errors, latency, tokens per run, splits by locale, provider and
  profile version, and the pre-registered criteria of protocol `jev-pilot-v1`
  with `insufficientSample` flags and distinct editor/item counts. API calls
  are never counted as user value: only signed-in users record sessions (API
  keys and the dev principal get `403`), and metrics drop non-user sessions and
  verdicts. The page caps the pilot at 100 collections, the server limit.
  `pnpm -F @lumibase/cms pilot:report` turns the metrics into a versioned
  report. **No pilot data yet**: the committed report is an empty template and
  there is no go/no-go. Guide: `docs/{en,vi}/features/jev-draft-review-pilot.md`.
  **Migration** `0020_jev_review_sessions` adds one table (additive, no
  backfill); `lumibase_review_sessions` is added to `rls-policies.sql`.
- **Flows: explicit branches and the `ai:decision` operation (#517).** A flow
  node may declare `branches` (branch key → next node, `null` ends the run).
  The runner follows the branch the operation returned and never falls
  through to `next`; a returned branch with no mapping is a run error. Legacy
  `next`-only graphs run unchanged, and `condition` also returns
  `branch: 'true' | 'false'` next to `pass`. The new `ai:decision` operation
  runs one review with a pinned profile version on one item and returns
  `true`/`false`/`unknown` (noul threshold), a choice key or `unknown` (minimum
  confidence, abstention), or `error`. Forbidden, disabled, quota, timeout,
  cancel and provider failures take the `error` branch when mapped and fail the
  node otherwise; they are never `true`. At execution time the worker
  re-resolves the principal of the manual run, checks `ai:decide` and re-reads
  the site switches, so a revoked grant or a later kill switch stops queued
  runs. Re-executing a run replays the stored decision (key
  `flow:<runId>:<nodeId>`) with no second provider call; nodes after a decision
  must be idempotent, because the runner has no step-level resume. A cancelled
  or timed-out run now starts no further node. Studio adds an **AI Decision**
  palette block with true/false/unknown/error handles, and run history shows
  each decision, the branch taken and an explicit unknown state. **Off by
  default:** it needs the new `aiDecisions.flows: true` as well as
  `aiDecisions.enabled`. Event, schedule and webhook runs carry no principal
  and are refused. Verified on the Docker/Node worker path only: Cloudflare
  Workers has no `flow-runs` consumer. No migration.
- **Jev automation: shadow-first tagging and review-queue routing (#518).**
  New flow operations `ai:apply-tags` and `editorial:route` read an upstream
  `ai:decision` and record one action per flow run, node and item in
  `lumibase_ai_automation_actions` (unique, so a redelivered job proposes
  nothing twice). They are **shadow by default**: the proposal is recorded and
  nothing is written. A proposal goes live only when the admin-written
  `aiDecisions.automation` has `mode: 'live'`, a gate record (`approvedBy`,
  `approvedAt`, `evidenceRef`) and a per-locale, per-action threshold whose
  provider, model, profile key, profile version and question match the
  decision, and the confidence is in that zone; a malformed block or any
  mismatch forces shadow. The decision's value and confidence are read from
  the stored review run, which must be about the item the node acts on; a
  step output that disagrees with the run, a cut outside the `ai:decision`
  option range, or a run about another item, is skipped and recorded. A live
  proposal goes through `AISecureHarness` (`updateItem`, agent
  `jev-automation`, `autonomyCap: 1`, the run principal's RBAC, agent
  provenance, pinned fields, kill switch), so it always becomes an approval
  (or is refused at L0); automation never writes on its own authority. Only
  the target field is proposed: never `status`, deletes or schema, and the
  `submit_review` transition is proposed only. Stale decisions, editor
  overrides, pinned and unreadable fields are skipped and recorded. New
  control-plane routes under `/api/v1/ai/automation` (site admin): templates
  (`taxonomy-tagging`, `editorial-routing`) and a build endpoint that writes
  nothing, action history with the audit chain (revision → review run →
  action → feedback), accept/override/reject feedback (an override is stored
  as the decision's value, mapped back from the tag or queue), revert of an applied
  action (refused when the field changed since), and shadow metrics
  (precision and coverage in the auto-action zone, protocol
  `jev-automation-v1`, `insufficientSample`/`shadowRequired`). Studio adds
  **Flows → Create from template** (saves a draft manual flow) and
  **Automation suggestions** in the editorial review queue. No live
  configuration ships and no precision has been measured, so every site stays
  in shadow. **Migration** `0021_jev_automation_actions` adds one table
  (additive, idempotent, no backfill).
- **Content Intents: semantic drift rules (#519).** An intent rule of type
  `semantic` (`key`, `version`, `profileKey`, `profileVersion`, `questionKey`,
  `threshold`, optional `fields`, `contextSource` `intent` or `field:<name>`)
  is judged by one `noul` question of a pinned review profile version through
  the governed decision path. The drift scan runs these rules in a separate
  pass after the deterministic ones, with its own item budget
  (`maxSemanticItems`, default 25) and cursor, as the system principal: only
  the rule's fields minus pinned fields, plus the context field, are read and
  sent. The fingerprint includes the rule version, profile version and content
  hash, so a retry on unchanged content replays the stored run (no provider
  call, no duplicate drift or goal) and a rubric, intent or content change is
  re-evaluated. A provider outage, an answer between the thresholds or a
  missing profile records the new drift status `unevaluated`, which never
  resolves earlier drift and never creates a goal; the deterministic pass no
  longer touches semantic rows. Open semantic drift becomes a reconciler
  review goal carrying the run id, model and profile version, and the
  dispatcher blocks it as `HUMAN_REVIEW_REQUIRED` (no repair skill, nothing
  edited). Mission Control shows the rule and profile versions, model,
  revision and the uncertainty state. The SLO health ratio leaves unevaluated
  rows out and reads `unknown` (not 100 %) when nothing conclusive backs it
  (every row unevaluated, drifts failed to load, or a semantic intent with no
  row); the dashboard card averages only known health. Changing a stored
  semantic rule's profile, question, context or fields without a `version`
  bump returns `422 SEMANTIC_RULE_VERSION_REQUIRED`. Rows of removed semantic
  rules resolve on the next scan (`semanticOrphansResolved`), and switching
  `aiDecisions.drift` off stops a running pass at the next item. The benchmark gains `--task drift` with 40 synthetic
  VI/EN fixtures (true drift, false-positive traps, prompt injection); only
  mock runs exist. **Off by default:** it needs `aiDecisions.drift: true` as
  well as `aiDecisions.enabled`. **Migration** `0022_semantic_drift_cursor`
  adds one nullable column (additive, idempotent, no backfill). Event and
  schedule Flows runs report the semantic pass as `unavailable`.

### Changed
- **Agent item writes are classified by impact (#578).** `createItem` with
  `status: 'published'`, an `updateItem` that changes the item's status, and an
  `updateItem` on a published item now take the same approval and autonomy
  gradient as dangerous skills (default: pending approval; L3 stages data
  patches in the veto window; L4 executes). Draft writes are unchanged. The tool
  call output carries `riskReason` (`publication_change`, `live_content`,
  `unknown_state`). An intent capped at L0 now refuses dangerous skills with
  `AUTONOMY_SHADOW` instead of parking an approval. See
  `docs/en/mcp/governed-tool-contract.md` §3a.
- **Editorial gate on create (#578).** On a collection with
  `editorialWorkflow: true`, creating an item as `published` returns
  `409 EDITORIAL_GATE_REQUIRED`, the same as publishing a draft through PATCH.
  Applies to REST, GraphQL and agents. Create items as drafts and publish
  through the editorial workflow.
- **LLM calls outside the Copilot keep their own instructions (#579).**
  Generation skills, the constitution compiler and judge, and the intent
  compiler now send their instructions in the provider's system slot with tools
  disabled (`completeWithInstructions`). Before, they received the Copilot
  prompt and the full tool list, and Gemini/Anthropic demoted their rules to a
  user turn. The constitution judge sends the content under review as the only
  user turn, inside an `<untrusted>` block.
- **Draft review needs the pilot (#516).** The Studio draft review panel shows
  only while the collection is in the pilot in `assisted` mode, and
  `POST /api/v1/ai/reviews` plus new feedback return `403 DECISION_DISABLED`
  otherwise. **Upgrade step:** a site already using reviews adds
  `"review": { "enabled": true, "pilotCollections": ["<collection>"], "mode":
  "assisted" }` to its `aiDecisions` setting, or uses Settings → AI decisions.
- **Governed decisions (#511).** `POST /api/v1/ai/decisions` now requires the
  `ai:decide` capability (a policy permission `create` on
  `lumibase_ai_decisions`; site admins have it) and a per-site opt-in: decisions
  stay off until a site admin stores the `aiDecisions` setting with
  `enabled: true`, and turning it off is the site kill switch. An optional
  `allowedStateFields` list restricts what `state` may send. Hourly, in-flight
  and daily token budgets per site are reserved atomically before the provider
  is called (retries included, unknown usage charged at the estimate) and fail
  closed when the counter is down. Each call writes an `ai_decision` audit event
  without content, email or IP. **Upgrade:** sites that already call the
  endpoint get `403 DECISION_DISABLED` until they opt in. New optional env
  ceilings `DECISION_SITE_REQUESTS_PER_HOUR`, `DECISION_SITE_MAX_CONCURRENT`,
  `DECISION_SITE_TOKENS_PER_DAY`. No migration.
- **Shell: `tauri-plugin-updater` 2.13.1 → 2.14.1 in `Cargo.lock`, with
  `@tauri-apps/plugin-updater` `^2.14.1` (2.14.1 resolved).** The grouped
  Dependabot update #573 moves the npm package to 2.14, and `pnpm tauri:check`
  refuses a different minor on the crate side; Dependabot does not update
  `Cargo.lock`. Both sides now move together on `main`, so #573 passes the
  check after a rebase. The crate update also brings `zip` 4 → 9 and
  `minisign-verify` 0.2 → 0.3 (updater signature check), and Cargo re-resolves
  some Windows-only crates from `windows-sys` 0.61 to 0.60. Desktop
  `cargo check --locked` passes; the Android target is checked by
  `shell-check.yml`.

### Fixed
- **Tenant domain, site config, and delivery-page routes enforce Studio and
  admin guards (`v1.0.0` security review §1c).** `/api/v1/domains` is now in
  `CONTROL_PLANE_PATHS` and `STUDIO_ACCESS_PATH_PREFIXES` and enforces
  `requireSiteAdmin()` in-router; `PATCH /api/v1/site` now requires
  `requireSiteAdmin()` (`GET /api/v1/site` remains readable by authenticated
  site members); and `/api/v1/pages` is now in `STUDIO_ACCESS_PATH_PREFIXES` so
  `frontend`-audience subscriber sessions and API keys without Studio access are
  refused. `upgrade-path.e2e.test.ts` now also provisions an isolated
  `0000_lumibase_init` (`v0.18.0`) database, seeds `0.x` rows, runs the
  documented `0017` preflight, applies `0001`–`0023` via Drizzle's migrator, and
  verifies schema parity and RBAC backfill. Audit:
  `docs/review-agent/2026-11-08-v1-security-review-v0.18-to-rc.md`.
- **Model calls are bounded to 20 seconds, including the response body
  (#583).** The OpenAI, NVIDIA, Anthropic, Gemini, Vertex and Workers AI
  adapters used to wait on an unresponsive upstream with no limit outside the
  decision path. Each request now carries one 20-second deadline that stays
  active while the body streams; a shorter caller deadline still wins. A
  deadline hit, before or during the body, is a network failure
  (`DECISION_UNAVAILABLE` on decisions), not an unparseable response, and
  caller cancellation keeps its own error. An outage sends one attempt and runs
  no fallback tool. `apps/cms/eval/model-routing` adds a reproducible local
  overhead workload with p50/p95/p99, synthetic token counts and illustrative
  cost; it does not measure live provider latency or billing. Audit:
  `docs/review-agent/2026-11-01-ai-audit-583-model-routing-cache-isolation.md`.
- **Model calls fit a bounded context, and provider failures are actionable
  (#582).** Every network provider now counts the system prompt, tool
  definitions, history and output reserve against a context window before the
  request leaves, drops the oldest history first, and never drops policy, tools
  or the newest user turn. Workers AI now sends the same 1,024-token output cap
  as the other providers. A request that cannot fit returns `413
  LLM_CONTEXT_LIMIT`; rate limits, unreachable providers and unusable responses
  return `LLM_RATE_LIMIT`, `LLM_UNAVAILABLE`, `LLM_INVALID_RESPONSE` or
  `LLM_PROVIDER_ERROR` without the provider body and without running any
  proposed tool. `aiContentAssist` gains an opt-in `grounded: true` mode that
  only accepts exact quotes from the permitted samples, or an abstention.
  **Upgrade note:** provider defaults keep a 32,768-token ceiling. If
  `LLM_MODEL` names any other model, set `LLM_CONTEXT_WINDOW_TOKENS` to its
  window; until then every model call returns `LLM_CONTEXT_LIMIT` (routes that
  do not call a model are unaffected). Audit:
  `docs/review-agent/2026-11-01-ai-audit-582-token-budgets-grounding.md`.
- **`aiContentAssist` sends sample content only, and embedding primitives fail
  on mixed dimensions (#581).** The skill's context samples used to be whole
  item rows, so site and collection ids, user ids and the wrapped DEK went to
  the model provider. It now sends each sample's `status` and `data`, and it no
  longer runs a `count(*)` over the collection for a 3-row sample (at 100k
  items: 8.5 ms vs 0.15 ms per call, single client, local Postgres 17). In
  `embedding-service.ts`, `cosineSimilarity` throws
  `EMBEDDING_DIMENSION_MISMATCH` instead of scoring 0, providers reject a
  response with the wrong number or size of vectors, and the OpenAI provider
  reports the dimension of its configured model. Nothing calls the embedding
  service yet; the docs no longer say the skills run a vector search. Audit:
  `docs/review-agent/2026-11-01-ai-audit-581-embedding-retrieval-baseline.md`;
  baseline dataset `apps/cms/eval/retrieval/dataset.v1.json`.
- **Copilot sends the newest conversation history, not the oldest (#582).**
  `POST /api/v1/ai/chat` and its `Prefer: respond-async` worker loaded history
  with `ORDER BY created_at ASC LIMIT 20`, so from the 21st message of a
  conversation on, the turn the user had just sent was missing from the model
  request: the model answered the first ten turns again, and a tool call it
  returned ran with the user's rights. Both paths now share
  `loadCopilotHistory`: the newest 20 messages, oldest first, opening on a user
  turn. The 20-message limit and the system prompt are unchanged. No migration
  or configuration change. Audit report:
  `docs/review-agent/2026-11-01-ai-audit-582-token-budgets-grounding.md`.
- **Queued Agent API runs enforce the requester's row and field rules (#580).**
  The `agent-runs` worker re-resolved the job's principal at pickup (#472) but
  then executed the skill with a system `ItemService`, so a queued
  `POST /api/v1/agent/goals` (`execution: 'async'`) or `/runs/:id/retry` could
  write collections and fields the principal may not write, and read masked
  fields back, while the same call through Copilot or governed MCP was refused.
  The worker now binds `ItemService` to the principal's permission context for
  user and API-key principals. Reconciler (agent-role) jobs and legacy
  capability-snapshot jobs have no principal and keep the system posture, as do
  development (`dev`) principals: they exist only in the development runtime
  with the `admin` role and have no persisted role a permission context could
  resolve. A user or API-key job whose principal resolves without a permission
  context now fails (`stopReason: capabilities_denied`, code
  `PERMISSION_CONTEXT_MISSING`) instead of running with the system posture.
  Audit report:
  `docs/review-agent/2026-11-01-ai-audit-580-authz-parity.md`. No migration,
  env or setup step.
- **Agent runs: truthful terminal states, no replay of an executed write, and no
  query parameters in run errors (#584).** Four gaps in the run recovery path,
  each reproduced on Postgres (`agent-run-recovery.db.integration.test.ts`):
  - `cancelRun` re-checks the status in its UPDATE. A cancel that raced the
    run's completion used to rewrite `succeeded` as `cancelled`, which made the
    run retryable; it now answers `409 NOT_CANCELLABLE` and the outcome stays.
  - A run cancelled while the harness classifies a call that needs approval is
    no longer parked. The harness parks the run before creating the approval,
    and only if the run is still in flight; before, the cancelled run came back
    as `awaiting_approval` and its approval executed when approved.
  - `POST /api/v1/agent/runs/:id/retry` refuses a run whose tool call is
    recorded `executed` (the skill ran, saving the outcome failed) with
    `409 RUN_EFFECT_RECORDED`. It used to re-execute it: two items for one
    request. Other retry behaviour is unchanged.
  - Run and tool call errors no longer contain Drizzle's `params:` list. A
    failed statement is recorded as `Database query failed (SQLSTATE <code>):
    <driver message>`; before, item content and secret-keyed values that the
    tool call input masks reached `GET /api/v1/agent/runs` and run
    notifications.
  Operator guidance for reading a run's rows is in
  `docs/{en,vi}/features/async-agent-runs.md`. No migration, no new setting.
- **Staging deploy check now separates boot from readiness, and `/health/ready`
  reaches the Worker on dev/staging/demo (#461).** On the shared-domain
  hostnames only `/health` was routed to the CMS Worker. A Cloudflare route
  without a trailing `*` matches one path, so `/health/ready` fell through to
  Pages and answered 200 with Studio's `index.html`. `wrangler.toml` now routes
  `<env>.lumibase.dev/health/*` as well. The `Verify deployment health` step of
  `deploy-cms.yml` runs `scripts/verify-cms-deploy.mjs`. It fails when
  `/health` or `/health/ready` is not the Worker's JSON, or when the release
  channel is wrong. A `503` from `/health/ready` is a warning that lists each
  dependency, unless the GitHub environment variable `CMS_REQUIRE_READY=true`
  makes it fail the step. Before, the step passed on a staging Worker whose
  database, cache and storage were all unhealthy. The remaining staging 500s
  (`/api/v1/setup/*`) come from missing Hyperdrive/KV/R2 bindings, which need
  an owner with Cloudflare access. The runbook is in
  `docs/en/deployment/shared-domain-environments.md` (step 2b and
  "Troubleshooting"). **Upgrade note:** none for self-hosted installs. The next
  deploy of each shared-domain env adds the `/health/*` route.
- **Copilot conversations belong to their owner (#579).** The
  `/api/v1/ai/conversations/:id/messages` and `DELETE /api/v1/ai/conversations/:id`
  routes, and `POST /api/v1/ai/chat` with a `conversationId`, checked only the
  site. Another member who had a conversation id could read it, delete it, or
  append to it, and an append became part of the owner's next model turn. They
  now get `404`, a no-op delete, or a new conversation of their own. A
  conversation started by an API key records that key (`api_key_id`), and an
  API key owns only its own conversations, so keys of the same site no longer
  share them. **Migration** `0023_ai_conversation_api_key_owner` adds one
  nullable column with an FK (`ON DELETE SET NULL`) and an index (additive,
  idempotent, no backfill). **Upgrade note:** user-less conversations created
  before `0023` have no recorded key, so no API key can list, read, delete or
  append to them after the upgrade; they are removed with their site.
- **`listSettings` redacts secrets (#579).** The agent skill now applies the
  same secret-field redaction as `GET /api/v1/settings`. Before, governed MCP
  clients received raw values such as `media.signedTransform.secret`.
- **`GET /api/v1/deployments` returns the newest deployments first (#568,
  B162).** The list had no `ORDER BY`, so with `limit` Postgres could return
  any rows rather than the most recent ones. It is now ordered by `createdAt`
  descending, with `id` descending as tie-breaker. The same order applies to
  the `listDeployments` AI skill. An invalid `limit` now returns `400 VALIDATION`.
  Before, `?limit=abc` and `?limit=-5` returned every deployment of the site
  with no limit, and `?limit=1.5` failed with `500`. `0` still returns an
  empty list and values above 200 are still capped at 200. The `{ data }`
  response shape is unchanged. `apps/cms/openapi.yaml` now documents the
  `limit` parameter, the `400` response and the order as well (B164).
- **Deployments API documented in the API spec (B55).** `docs/{en,vi}/api/hono-api-spec.md`
  gains section 7c covering `/api/v1/deployments/*`: target CRUD, manual trigger,
  deployment list/detail/logs/refresh, the inbound webhook, the per-target
  trigger rate limit (`429 RATE_LIMITED` + `Retry-After`) and webhook signature
  verification (`401 INVALID_SIGNATURE`). Docs only; no API change.
- **Benchmark CLI: validated merges and frozen thresholds across runs (#513).**
  `bench:jev --merge` now validates each report file (schema, generator,
  `mode`, `split`, dataset, rubric, protocol, seed, sample counts, runs)
  before the mode check, so a hand-edited report without `mode` is refused.
  A tune run refuses (exit 2) to overwrite a `thresholds.json` that a
  held-out report in the same output was scored with. A `report.heldout*.json`
  that cannot be read also counts as frozen (exit 2), so a corrupted or
  hand-edited report no longer switches the guard off. A source-scan test
  keeps every module under `apps/cms/eval/` out of the CMS runtime.
- **Mission Control SLO card no longer reads a partly evaluated intent as
  healthy (#519).** An active intent with a resolved row and `unevaluated`
  rows showed 100 % with an ok tone. The card now counts such intents as
  "partly not evaluated" in its label and is flagged. Adds a DB integration
  test that the `aiDecisions.drift` switch is re-read at the provider call
  (switched off mid-pass: `DECISION_DISABLED`, recorded `unevaluated`,
  nothing resolved).
- **Scheduled and event Flows get the decision runtime (#519, B121).** The
  Docker/Node `flow-events` worker now passes the cache and process env to
  each run, like the manual-run worker, so a scheduled `drift-scan` runs its
  semantic pass instead of reporting `unavailable` (still gated by
  `aiDecisions.enabled` + `aiDecisions.drift`). `ai:decision` still refuses
  event/schedule runs (no principal). A source-scan tripwire requires every
  `registerFlow*Worker` in `serve.ts` to receive `cache`, `env` and `keys`.
  Cloudflare Workers still has no `flow-events` consumer (B118) — fixed, see
  Added.
- **Manual flow runs and async AI chat no longer fail on a Worker without the
  `flow-runs` binding (B118).** `POST /api/v1/flows/:id/run` used to enqueue,
  throw `Queue binding not found`, return 500 and leave its `pending` run row
  behind; it now runs inline (`LUMIBASE_FLOW_SYNC_TIMEOUT`), and AI chat
  `Prefer: respond-async` falls back to the sync path. Event dispatch and the
  schedule sweep skip when `flow-events` is not bound, without consuming
  schedule slots. Docker is unchanged (BullMQ accepts any queue name).
- **A due schedule flow is enqueued once per tick, not twice (B132).** Docker
  ran the schedule sweep from two leader-locked crons with different locks, and
  advanced `next_run_at` unconditionally. The advance is now conditional
  (still due → advance and enqueue; already advanced → skip).
- **A 50/50 noul is unknown, not `true` (#518, J10 follow-up).** With
  `noulThreshold: 0.5` (the lowest allowed), an answer of exactly 0.5 met
  both sides and took the `true` branch, which Jev automation then acted on.
  `ai:decision` now returns `unknown` (`between_thresholds`) and the J12
  semantic drift pass records `unevaluated` for the same tie. Stored flows
  with 0.5 stay valid. Also adds a DB integration test for the worker-path
  content access that decides which fields reach the provider.
- **Orphaned live automation claims are settled (#518, B120).** A live Jev
  automation row claimed `pending` by a process that died before the harness
  call linked an approval stayed `pending` forever. A redelivery more than
  five minutes later now settles it `denied` with reason `orphaned` (DB clock,
  conditional update) and still proposes nothing. No migration.
- **An approved Jev automation write re-checks the field (#518, B119).**
  `updateItem` accepts an optional `expect` precondition (field → value the
  item must still hold); the harness re-reads those fields when the update
  runs, including after an approval, and refuses with
  `ITEM_PRECONDITION_FAILED` before writing. Jev automation sends the value
  each proposal was computed from, so a human edit made while the proposal
  waited is kept: the approval is settled `failed` with that reason and the
  automation row reads `denied` / `stale_at_approval`. Additive for every
  other caller; no migration.
- **RLS backstop for draft review profiles, runs and feedback (#516, B114).**
  `lumibase_review_profiles`, `lumibase_review_runs` and
  `lumibase_review_feedback` are added to the `site_isolation` list in
  `packages/database/migrations/rls-policies.sql`, and the review-run
  retention purge now deletes site by site inside a transaction that sets
  `app.site_id`, so it keeps working where the policies are applied.
  Operators who applied `rls-policies.sql` re-run it (it is idempotent); no
  schema migration.
- **A late review completion no longer overwrites a reclaimed run (#515,
  #516).** A review call that outlived the five-minute orphan timeout could
  still complete the run after a retry had reclaimed it, writing answers about
  the old content over the retry's binding (draft staleness and pilot metrics
  read that run). `completeRun` now writes only while the attempt's claim
  holds (`status = 'running'` and the claim's `created_at`); the late call
  returns the run as stored. No migration.
- **Draft review keeps the stored verdict on a feedback retry (#515).** When a
  feedback request failed after the CMS had stored it, a retry with a
  different action applied the new value to the draft while the CMS kept the
  first verdict. The panel now reads the stored row, shows "Earlier feedback
  was already recorded" and does not change the field. Applying a choice that
  is also a reviewed field now says why the rest of the run went stale.
- **Studio renders in the user's or the site's language (#515, B112).** The
  Studio i18n instance started in English and never switched, so the
  Vietnamese draft review copy only rendered in tests. After sign-in the
  Studio now uses the user's `language` preference, else the site's default
  language (Settings → Site), else English; `vi-VN` selects `vi`, other
  languages fall back. The browser language is not used. No migration.
- **Cloudflare counters expire (#511).** The `PageviewCounter` Durable Object
  now honours the `increment` TTL (window armed on create, like Redis `EXPIRE NX`)
  and prunes expired rows, and the 5-minute pageview flush drains only `pv`
  keys. API rate-limit windows and decision quotas on Cloudflare now reset on
  their own window instead of every flush. Existing DOs add the `expires_at`
  column on wake; no wrangler migration.
- **LLM decision errors are classified like Jev's, and never leak upstream
  bodies (#510).** The LLM adapters now raise `LLMHttpError` (with the
  status), `LLMNetworkError` (fetch rejected without an abort) or
  `LLMResponseError` (2xx body unusable), keeping their original messages, so
  `/ai/chat` and the Copilot are unchanged. With `DECISION_PROVIDER=llm`,
  `POST /api/v1/ai/decisions` maps them to the same codes as Jev
  (`DECISION_AUTH`, `DECISION_VALIDATION`, `DECISION_RATE_LIMITED`,
  `DECISION_UNAVAILABLE`, `DECISION_PARSE_FAILED`, `DECISION_UPSTREAM`) instead
  of `500 INTERNAL`, with fixed messages; any other error (a custom provider's
  `TypeError` included) is `DECISION_UPSTREAM`, not a network failure. Jev error
  messages no longer carry the upstream body either, so it is never logged.
- **LLM decisions get a per-request output budget (#510).** The answer size is
  estimated from the questions and checked against
  `DECISION_LLM_MAX_OUTPUT_TOKENS` (default 4096) before the call (`413`, before
  any quota is reserved), so a schema-valid 32-question request is no longer
  truncated by the fixed 1024 cap into `502 DECISION_PARSE_FAILED`. Gemini/Vertex
  get `DECISION_LLM_THINKING_TOKENS` (default 1024) of headroom, and their usage
  now includes `thoughtsTokenCount`. Governance reserves the cap actually sent
  upstream. Copilot calls keep sending 1024. Both variables are optional.
- **LLM decisions reserve quota for one attempt, not for retries (#510).** The
  daily decision budget was reserved as `(input + output cap) ×
  (DECISION_MAX_RETRIES + 1)` for every provider, but `DECISION_PROVIDER=llm`
  sends exactly one request, so a site near its `budgetPerDay` got `429
  DECISION_QUOTA_EXCEEDED` early. `llm` now reserves `input + output cap`.
  Jev and OpenRouter, which do retry, reserve exactly as before. Charging and
  refunds are unchanged. No route, error code, setting or counter key changes.
- **Decision quota fails closed on non-finite counter values (#511).** A counter
  backend that answers without a numeric value (for example a Durable Object
  reply with no `value`) now returns `503 DECISION_QUOTA_UNAVAILABLE` instead of
  admitting the request.
- Synchronous audit-log inserts now use uuidv7 ids, like the queue path. Older
  rows keep their `nanoid` ids; audit cursors accept both.
- `Retry-After` is exposed through CORS (`Access-Control-Expose-Headers`), so
  cross-origin Studio, the desktop shell and browser SDK callers can read the
  decision `429` hint.
- The Studio policy editor lists the AI decision permission ("AI usage → AI
  decisions", `lumibase_ai_decisions` → `create`), so site admins can grant
  `ai:decide` without the API.
- The Definition of Done §2c gains a line: request/worker paths that call a
  paid AI decision provider go through `authorizeDecision` +
  `runGovernedDecision`, locked by `decision-governance.wiring.test.ts`.
  Principal-less system passes (the J12 semantic drift scan) are listed
  explicitly and must still go through `runGovernedDecision`. No
  migration and no upgrade step for any of the entries above.
- **P2 queue recovery and governed write parity (B93, B87).** Queue submission
  failures settle only unclaimed runs, preserve masked tasks for explicit retries,
  and expire stale queued runs across origins. Flow, extension and CDC skills now
  share REST validation, signature/permission checks, scheduling, cache invalidation
  and audit behavior. No migration. See `docs/en/features/governed-write-parity.md`
  and `docs/en/features/async-agent-runs.md`.

- **P1 governance and async execution (B85, B86, B92, B10).** PATCH validates only
  supplied fields without resetting intent autonomy/budgets, webhook configuration,
  flows or extensions. Async goals retain their budget through queue execution,
  including older jobs via the stored run budget. Cloudflare now binds and consumes
  `agent-runs` with provider parity, individual acknowledgement/retry, dead-letter
  queues and stale-run quarantine. Provision the environment-specific queue before
  deployment; see `docs/en/features/async-agent-runs.md`. No database migration.


- Desktop release workflow passes `uploadUpdaterJson` to `tauri-action@v1`.
  The old `includeUpdaterJson` input was reported as unsupported and ignored,
  so `latest.json` for the in-app updater depended on the action's default (#451).

- Raise the `sharp` override floor to 0.35.5 for GHSA-wq5f-xc86-pv6w (high), fixing the bundled librsvg dependency used by Next.js and Miniflare.

- Cloudflare Sentry upgrades to 11.x: remove the obsolete `enableLogs` option and explicitly retain the v10 data-collection baseline, so the upgrade does not enable user data, cookies, HTTP bodies, AI content, database query data, queue payloads, or GraphQL documents/variables. No environment changes are required.

- Dependency updates unblock the production audit gate and align the Tauri JavaScript packages with their Rust crates. Security overrides are declared in both pnpm settings files; Vite and ws overrides now match the grouped dependency updates.

- Decision providers reject missing, malformed or out-of-range answers and invalid
  probability distributions with `DECISION_PARSE_FAILED`, instead of turning them
  into zero-valued or clamped decisions. Choice/Score confidence is required.
  The Definition of Done now requires shared upstream AI-output validation and
  regression coverage for this failure class.
- CMS and Studio test suites cap isolated workers at four to prevent excessive
  concurrent imports from causing test timeouts and worker startup failures.

- Next.js starters carry PostCSS security overrides for both npm and pnpm;
  fresh-install smoke checks now include Next.js and audit its production dependencies.

- **Studio panels that sent the wrong tenant header (B103).** Eleven Studio
  request helpers sent `x-site-id` instead of `X-Lumi-Site`, so the CMS
  answered `400 TENANT_REQUIRED`. On the published Docker image this broke,
  for every user: the item Versions panel, list presets and bookmarks, role
  presets, Mission Control actions, AI approvals, Insights, email settings,
  materialisation, image-transform presets and push subscription. Found on
  `1.0.0-rc.4`. A source-scan tripwire
  (`apps/studio/src/lib/__tests__/tenant-header.wiring.test.ts`) now fails on
  any `x-…site…` header other than `X-Lumi-Site`.
- **Realtime in same-origin Studio (B104).** With the Studio served by the CMS
  (Docker image) the API base URL is `''`, and `RealtimeClient` threw
  `Invalid URL` building the socket URL, so Live Mode and notifications never
  connected. `@lumibase/sdk` now resolves a relative `baseUrl` against the
  page origin (new export `toWebSocketBase`); `AudienceClient` and the Studio
  notification and presence sockets use the same helper.
- **Presence never connected (B104).** `usePresence` read site and token from
  `localStorage` keys the Studio never writes, so every item page sent an
  empty ticket request (`400`). It now uses the shared accessors, which also
  honour the desktop shell's keychain. The tripwire above also forbids those
  raw keys.
- **Docker image reported `version: "unknown"` (B105).** The Node bundle read
  build metadata from runtime env, which never carries it, so
  `GET /api/v1/system/version` answered `unknown` on every published image
  and the upgrade runbook's "determine your current version" step could not
  work. The metadata is now baked into `dist/serve.cjs` at build time
  (runtime env still overrides it), and the release workflow passes the
  commit and channel as build args.
- **Studio footer said "Backend unavailable" (B105).** The footer read `.data`
  from `/api/v1/system/version`, which answers with the bare metadata object.
  It now reads both shapes. The endpoint's response shape is unchanged.
- **CDC feed cursors must be the exact token the server issued.** The decoder
  accepted the standard-base64 alphabet and read a blank or whitespace
  timestamp as `0`, so a malformed `cursor` such as `Czo+` was treated as a
  valid position near the start of the feed instead of being rejected with
  400. Found by the property test in the v1.0.0-rc.4 release run.
- **Onboarding commands install the 1.0 release candidate (#333).** README,
  Getting Started (EN/VI) and the `create-lumibase` README said
  `npm create lumibase@latest`, but npm's `latest` is still the 0.x scaffolder,
  which has no Next.js template. They now use `@next`, with a note that the
  commands return to `@latest` when 1.0.0 ships. The npm dist-tags are
  unchanged.
- **`lumibase init` suggests the release it pins.** When the package manager
  cannot be spawned, the hint now reads `npm create lumibase@<cli version>`
  instead of `@latest`, which pointed at a different major.
- **Six more documented commands that never ran (B69).** The guard written for
  the `pnpm -F @lumibase/database db:migrate` family found a second one on its
  first run: `pnpm lumibase typegen` (the root `lumibase` script is
  `turbo run dev`, so it started two dev servers and ignored the argument),
  `pnpm -F @lumibase/sdk typegen` (that package has build/test/typecheck/clean)
  and a CI snippet running `pnpm typegen`, which is not a root script either.
  All six now name what exists — `pnpm -F @lumibase/cms typegen` in the
  monorepo, `npx lumibase types --check` for a consumer's CI — including the
  docstring in `apps/cms/scripts/typegen.ts` the wrong form had spread from.
  `pnpm docs:cmd:check` (`scripts/check-docs-commands.mjs`, in `check:all`) now
  resolves every `pnpm` command in a docs code fence against the package it
  names, and fails when the script does not exist. It tokenises options
  (`--filter=`, `-C`, `-r`, `--if-present`, flags such as `--silent`), resolves
  the script after `pnpm run` instead of skipping it, and follows `cd` into a
  workspace package. On its first run it found two more commands that could not
  work as written: `pnpm landing:build` after a `cd apps/docs` in
  `deployment/cloudflare-pages-ci.md` (the docs deploy now uses
  `--cwd apps/docs`, as CI does), and `pnpm run deploy:production` in
  `features/async-agent-runs.md`, which only exists in `apps/cms` (the block now
  starts with `cd apps/cms`).
- **Three dead Vietnamese links, and the reason they were invisible (B67).**
  `docs/vi/README.md`, `docs/vi/agent-setup/index.md` and `docs/vi/mcp/index.md`
  linked `./llms.txt` and `../agent-setup/mcp-config.json`, which resolve under
  `docs/vi/` where neither file exists. The parity checker could not see it: it
  compared link *text*, so a VI link pointing at a missing file matched an EN
  link pointing at a real one perfectly. It now compares the file a link
  **resolves** to, collapsing the locale segment only for links inside the
  doc's own locale tree when both trees have that file — which also stops it flagging a legitimately different path for the same
  target. Repo-wide parity drops from 37 problems in 30 pairs to 35 in 29. A link
  that is dead in both locales still compares equal, as it did before: parity is
  not a dead-link check, and reporting it as a locale mismatch would mislead.
- **Docs command guard and parity follow-ups (B168).** `pnpm --filter
  @lumibase/cms deploy` in `deployment/overview.md` and the enterprise CI recipe
  in `enterprise/private-submodule.md` ran pnpm's builtin `deploy` (which fails
  with `ERR_PNPM_INVALID_DEPLOY_TARGET`), not the package's deploy script; both
  now say `run deploy`, and the guard reports a builtin that shadows a script of
  the target package. The guard also follows pnpm 9's fallback to a
  `node_modules/.bin` binary (root and directory form only — `--filter`/`-r`
  get an `exec` hint instead), resolves scope-less `--filter` names to their
  unique `@scope/<name>` (ambiguous names are reported), joins `\`-continued
  lines before parsing, tracks fence markers per CommonMark, and scans only
  shell-like fences, so a SQL `-- … pnpm …` comment is no longer a command. No
  documented command lost coverage: on the unchanged docs the guard checks the
  same 183 script commands as before. The parity checker no longer
  treats a link into the other locale's tree as equal to an own-locale link; on
  its first run that found `docs/vi/deployment/google-cloud-vm.md` sending
  readers to the English Devpost draft although a Vietnamese one exists, now
  fixed together with a drifted `git clone` line in the same pair.
- **Docs parity no longer reads a translated trailing comment as code drift
  (B111).** `check-parity` stripped only whole-line comments from code fences,
  so `gh secret set X  # paste the token` against its Vietnamese copy was
  reported as changed code. It now also strips a trailing `  # …` in shell and
  YAML-like fences (`bash`, `sh`, `yaml`, `toml`, `env`, …), only when the `#`
  has whitespace on both sides, sits outside quotes and does not follow an
  escaped space, so URL fragments, `"#fff"`, `${#arr}` and `foo\ # bar` stay
  code and a difference before the `#` is still reported. Dockerfile fences are
  deliberately excluded: there only a leading `#` is a comment (B139). The two blanket `allow code-fences` waivers this
  forced (`docs/vi/deployment/cloudflare-pages-ci.md`,
  `docs/vi/enterprise/private-submodule.md`) are removed, so code changes in
  those pairs are checked again. Repo-wide parity drops from 28 problems in 23
  pairs to 25 in 20: three more pairs whose only difference was translated
  trailing comments now pass, and no hidden drift surfaced.
- **The Docker production override is documented as the local trap it is
  (B47c).** `docs/{en,vi}/deployment/docker.md` now says to set
  `DATABASE_SSL_MODE=disable` when trying that stack locally: the override
  defaults to `require`, which is right for a managed database and cannot
  connect to the compose PostgreSQL, which serves no TLS — so the CMS fails with
  a connection error rather than a configuration one.
### Changed

- The release Docker smoke test now fails when the image reports a version
  other than its tag, or when `/setup` does not serve the Studio.

### Security

- **Desktop shell `rustls` 0.23.41 → 0.23.46, and the Pages deploy workflow
  token is read-only.** The Tauri shell lockfile picks up the patched `rustls`
  (with `rustls-webpki` 0.103.16 and `aws-lc-rs` 1.19.0) for the open
  Dependabot advisories, including Debug formatting that exposed TLS secrets
  and TLS 1.3 handshake messages accepted across encryption levels.
  `pages-deploy.yml` drops its top-level `contents: write` to `read`; it never
  wrote to the repository.
- **Permission bundle cache is keyed per principal and skips request-bound
  policies (#583).** The cache key of a compiled permission bundle named only
  the role when the context carried both a user and a role.
  `EffectiveCapabilityService`, which resolves capabilities for Copilot tool
  calls, MCP, the Agent API, the `agent-runs` worker, approvals and Flows
  `ai:decision`, passes both. Two members of one role therefore shared a bundle
  for up to 60 s, including policies granted to one of them directly (for
  example admin access), and a share link for that role read the same entry.
  The key now names the API key, the user and the role
  (`perm:{site}:v{n}:user:{id}|role:{id}`). Separately, a bundle compiled from
  a policy with an IP allow/deny list or a validity window was cached under a
  key without the ip, so a request from a denied address was granted the policy
  for up to 60 s. Such principals are now compiled per request; others keep the
  cache. No migration or configuration change. Old cache entries are no longer
  addressed and expire within 60 s. Test:
  `permission-cache-principal-scope.db.integration.test.ts`. Report:
  `docs/review-agent/2026-11-01-ai-audit-583-model-routing-cache-isolation.md`.
- **AI decisions refuse publishable API keys and frontend sessions (#562,
  B144).** `POST /api/v1/ai/decisions`, every `ai:decide` route under
  `/api/v1/ai/review-profiles` and `/api/v1/ai/reviews`, and Flows
  `ai:decision` nodes now return `403 FORBIDDEN` for publishable API keys
  (`lbk_pub_…`) and `frontend`-audience sessions, even when a role or policy
  grants `create` on `lumibase_ai_decisions` or admin access. These
  credentials live in browsers and apps, so anyone holding one could spend the
  site's paid decision budget. The check runs in the shared
  `authorizeDecision`, before the body is read, quota is reserved or the
  provider is called. The refusal writes the same single `ai_decision` audit
  event as other refusals. The error code is unchanged (`FORBIDDEN`); only the
  message names the caller type.
  **Upgrade note:** this narrows the #529 contract for misconfigured callers
  only. Move browser or app callers behind your own server with a secret API
  key, or use Studio. Secret keys and Studio users with the grant are
  unaffected. No migration. The Definition of Done §2c gains a line for this
  class: client-held credentials never use a paid capability, and the refusal
  lives in the shared authorization function, not per route.

- **Dependency advisories cleared; `pnpm audit --prod --audit-level high`
  passes again** (0 findings of any severity, from 22 plus 5 seroval findings
  published later). All fixes stay inside
  the major already in use:
  - `next` 16.3.8 → 16.4.3 (`apps/landing`, `apps/consumer`, with
    `eslint-config-next` in lockstep):
    [GHSA-2464-fhr4-w9xw](https://github.com/advisories/GHSA-2464-fhr4-w9xw)
    and [GHSA-673q-mjm6-r5xr](https://github.com/advisories/GHSA-673q-mjm6-r5xr)
    (critical, RCE),
    [GHSA-p3m5-59mp-jv5r](https://github.com/advisories/GHSA-p3m5-59mp-jv5r)
    (high, DoS).
  - `dompurify` 3.4.16 → 3.4.17 (`apps/docs`, `apps/studio` and the override):
    GHSA-cg2g-xh64-v4q7 (critical), GHSA-mrv2-3pqr-j5jr (high),
    GHSA-c6gr-qvv4-5v3f (low).
  - `zod` 4.6.5 → 4.6.7 (CMS validation, `@lumibase/contracts`,
    `@lumibase/ai-skills`, `@lumibase/extensions`, `@lumibase/mcp-server`,
    Studio): GHSA-mrhx-c7xc-m3w5 (high, memory exhaustion on oversized input).
    The published packages now declare `zod ^4.6.7`, so their consumers
    resolve the patched version.
  - `body-parser` 2.3.0 → 2.4.0 through a new `body-parser@2` override
    (`@lumibase/mcp-server` via `@modelcontextprotocol/sdk` → `express`):
    GHSA-27r3-jxmh-p828 (high, DoS).
  - `undici` 7.29.1 → 7.30.1 (override floor; `miniflare` pins `7.29.1`):
    GHSA-xjj6-f33q-929c (high), GHSA-4qv8-2p9j-2685, GHSA-f72v-6w45-q472
    (moderate).
  - `nodemailer` 10.0.14 → 10.1.7 (`apps/cms`): GHSA-8c8m-p3m8-cjg8,
    GHSA-m943-m63m-w62w, GHSA-85x2-q946-cp5h (moderate).
  - `fast-uri` 4.1.5 → 4.2.3 (override, now a floor instead of an exact pin):
    GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr (moderate), GHSA-xhq7-xmqj-769h,
    GHSA-333x-w4r6-6crp (low).
  - `ip-address` 10.7.3 → 10.7.5 (override floor `^10.7.4`):
    GHSA-rxp7-6hxx-x8q5 (moderate).
  - `seroval` 1.6.7 → 1.7.3 through a new `seroval` override (`apps/studio`
    via `@tanstack/react-router` → `@tanstack/router-core`, which still
    declares `^1.6.7`): GHSA-97r2-qh9m-474h, GHSA-wp97-x4hv-qvhp,
    GHSA-7rv5-mrxv-xcr9 (high), GHSA-9wx9-5pv9-3349, GHSA-f86p-h4j2-7qgj
    (moderate). Published after the first audit run on this change.
  - `qs` override floor `^6.16.0` → `^6.16.1` (6.16.1), the range
    `body-parser@2.4.0` declares. Not an advisory.

  No migration and no upgrade step. Rationale and removal conditions for each
  override: `docs/{en,vi}/security/dependency-overrides.md`.

- **Bounded audit volume for refused AI decisions (#564, B147).** Every
  refused `ai:decide` request used to write one `ai_decision` audit row, so a
  cheap or public credential (a publishable key, a frontend session, a member
  without the grant) could turn free requests into audit-table writes on the
  shared database and bury real events. Authorization refusals (`403
  FORBIDDEN`) are now aggregated per site, refusal reason and subject (the
  principal, or a keyed hash of the client IP when there is none): the first
  refusal in each window writes an event, later ones write again only at counts
  10, 100, 1000 …, and the first event of the next window carries the exact
  count of the previous one. Refusal events carry `metadata.refusal`
  (`reason`, `count`, `dedup`, `windowStart`, `windowSeconds`,
  `previousWindowCount`) and `clientIpHash` (HMAC-SHA256 keyed by
  `JWT_SECRET`), never the IP. If the counter store is down, every refusal
  still writes an event. Two new metrics give the exact totals:
  `lumibase_ai_decision_refusals_total{reason,principal,audit}` and
  `lumibase_ai_ip_rate_limited_total`. A per-client-IP, per-site limit on
  `/api/v1/ai/*` (default 300 requests per minute) runs before authentication
  and answers `429 RATE_LIMITED` with `Retry-After`. New optional env vars:
  `DECISION_REFUSAL_AUDIT_WINDOW_SECONDS` (default `300`, `0` = one event per
  refusal) and `LUMIBASE_AI_IP_RATE_LIMIT` (default `300`, `0` = off). The API
  spec recommends a Cloudflare WAF rate-limiting rule for `/api/v1/ai/*` as the
  outer defence.
  **Behaviour change:** refused-authorization `ai_decision` events are no
  longer one per request; read `refusal.count` (or the metric) for volume.
  Admitted calls and calls refused after authorization still write one event
  each. No migration, no backfill. Behind a reverse proxy on Docker, the proxy
  must overwrite `CF-Connecting-IP` with the real client IP for the IP limit to
  apply. The Definition of Done §2c gains a line for this class: an audited
  refusal path reachable by untrusted callers must be aggregated, counted in a
  metric and rate-limited before authentication.
- **RLS backstop no longer hides every row (B125).** Every `site_isolation`
  policy in `packages/database/migrations/rls-policies.sql` was RESTRICTIVE and
  the file created no PERMISSIVE policy. Postgres shows a role without
  BYPASSRLS no rows unless a permissive policy passes, so the non-superuser app
  role the file requires saw 0 rows and wrote 0 rows on every scoped table.
  Each table now gets a pair with the same predicate: `site_isolation`
  (RESTRICTIVE) and `site_isolation_permit` (PERMISSIVE). The permissive half
  is not `USING (true)`, and the restrictive half stops any other permissive
  policy from widening access. With `app.site_id` unset or empty, no row is
  visible and every write is refused. `lumibase_extensions` keeps its global
  rows (`site_id IS NULL`) visible, as before. `app_site_id()` is now
  `SECURITY INVOKER` with a pinned `search_path` (B128), and the
  `ALTER DATABASE` default uses `current_database()` instead of the hardcoded
  name `lumibase`. Tested as a NOSUPERUSER NOBYPASSRLS role in
  `apps/cms/src/__tests__/rls-policies.db.integration.test.ts`, plus a static
  tripwire in `rls-policies.wiring.test.ts`.

  **Upgrade:** operators who already applied the old `rls-policies.sql` MUST
  re-apply the new file, as the database owner:
  `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f packages/database/migrations/rls-policies.sql`.
  It is idempotent and converges from the restrictive-only version. Then check
  that `SELECT tablename, policyname, permissive FROM pg_policies WHERE policyname IN ('site_isolation', 'site_isolation_permit') ORDER BY 1, 2;`
  returns two rows per table. A `USING (true)` permissive policy added by hand
  as a workaround can be dropped afterwards (it is harmless if kept). No schema
  migration and no backfill. Deployments that never applied the file are not
  affected.

  **Fixed (B130):** `withRls` used to run `set_config` as a standalone
  autocommit statement, so the setting ended with that statement and no
  request query was scoped. With `LUMIBASE_DB_RLS=enforce` every request
  statement now runs in its own transaction with `app.site_id` set
  (`createSiteScopedSql`), routers that learn the site in the handler scope
  themselves, and workers, cron, queue consumers and system routes use a
  BYPASSRLS system connection (`DATABASE_SYSTEM_URL` / `HYPERDRIVE_SYSTEM`).
  `withRls` fails closed with `503 RLS_UNAVAILABLE` on an unscoped request db.
  Cost measured on a local Docker Postgres: 1000 sequential list requests p50
  2.11–2.31 ms with the flag off and 3.42–3.85 ms with it on (three runs;
  Hyperdrive not measured). With the flag off (default) the app still needs a
  role that bypasses RLS, and the table owner is not exempt (`FORCE ROW LEVEL
  SECURITY`).
  **Upgrade note:** nothing to do for default deployments; with the flag off
  `withRls` no longer runs its per-request `set_config` round trip. To turn the
  backstop on, follow `docs/en/features/rls-request-scope.md` (two roles, the
  new variables, no migration, no backfill; roll back with
  `LUMIBASE_DB_RLS=off`).


## [1.0.0-rc.4] - 2026-09-29

### Version
- `v1.0.0-rc.4`

### Date
- `2026-09-29`

### Highlights
- A fresh `create-lumibase` Next.js starter now runs the release it came from:
  the `lumibase` client and the CMS image are pinned to the scaffolder's own
  version, so a new install gets this release's Studio and API.
- Invited users can use Studio, and invited Administrators can administer the
  site — before this, only the bootstrap admin could.
- The Studio editor saves long-form text as text and clears its unsaved state
  after a save, so Submit for review and Publish are available right away.

### Fixed

- **A new Next.js starter now runs the release it came from (B95).**
  `create-lumibase` pinned an older `edge` CMS digest and `lumibase@^1.0.0-rc.1`,
  which npm resolved to rc.1 because that is the `latest` dist-tag, so a fresh
  scaffold ran none of the Studio fixes it shipped with. The client and the CMS
  image are now rendered from the scaffolder's own version: an exact `lumibase`
  pin and `ghcr.io/khuepm/lumibase-cms:<version>`. `cms:verify` also probes a
  made-up site id on every run (the pinned CMS answers `404 TENANT_NOT_FOUND`
  and stays up — #469) instead of behind `LUMIBASE_VERIFY_CROSS_TENANT`, and the
  generated README documents the working setup-token gate (#470).
- **Studio edits long-form text fields as text.** A `text` field whose interface
  Studio does not recognise fell back to the JSON editor and rejected prose as
  "not valid JSON" — the starter's `body` field (`textarea`) hit this. `text`
  now resolves to the multi-line editor, and the starter creates `body` with
  `input-multiline`; re-running `cms:bootstrap` repairs an existing project.
- **Saving an item clears its unsaved state.** The editor compared the draft
  with the saved row as JSON strings, so a field filled in after the others
  (JSONB returns keys in its own order) left the form "unsaved" after a
  successful save, and Submit for review / Publish stayed disabled until a
  reload.

- **Invited users can use Studio.** `GET /api/v1/permissions/me` sat behind
  the control-plane admin backstop, which recognises only the literal `admin`
  role, so every user other than the bootstrap admin got 403 and Studio showed
  "You do not have read permission" — including users holding the
  Administrator role. The caller's own bundle is now readable by any signed-in
  principal; the rest of `/permissions` stays admin-only.
- **Invited Administrators can administer the site.** The control-plane
  backstop recognised admins by role *name* only, while invited users carry
  their role *id*, so only the bootstrap admin could reach Users, Roles,
  Settings and the other control-plane routes. It now also admits a signed-in
  user whose role grants admin access in the active site — the same check
  `requireSiteAdmin` makes. API keys are unchanged.
- **A Studio served at the site root no longer reloads itself forever.**
  Anonymous requests made before sign-in answer 401, and the global handler
  answered each with `location.assign('/')` — the page it was on — until the
  API limiter returned 429. It now redirects only when a stale session token
  is present, so the reload that clears it cannot repeat.
- **`POST /api/v1/users/invite` validates its body.** An empty `roleId` was
  stored as the member's role id, and a malformed body answered 500; both now
  answer 400 before touching the database.
- **Desktop and Android release builds run again.** `release-apps.yml` had
  failed on every tag since v0.26.0. The `tauri-plugin-updater` crate is back in
  step with `@tauri-apps/plugin-updater` (2.12), the Android job points
  `NDK_HOME` at the NDK it installs, macOS no longer tries to import an empty
  Apple certificate, and Windows pre-releases build the NSIS installer only
  (WiX cannot version `-rc.N`). A missing updater signing key now fails fast
  with instructions instead of after a full compile.

### Added

- **`pnpm tauri:check`** (in `check:all`): fails a PR when an `@tauri-apps/*`
  package and its Rust crate drift to different major/minor releases.

### Migrations
- None

## [1.0.0-rc.3] - 2026-09-26

### Version
- `v1.0.0-rc.3`

### Date
- `2026-09-26`

### Highlights
- The editorial journey runs end to end in Studio: create an item, submit it for
  review, approve and publish it without touching the API.
- Studio behind a private admin path survives reloads on every content screen.
- Quick setup no longer fails at the last step on a fresh install.

### Added

- **Create items and drive the editorial workflow from Studio.** The collection
  list gains **New item** and **Reviews**; the editor shows the item's editorial
  state with **Submit for review**, **Approve**, **Reject**, **Publish** and
  **Unpublish**, backed by the existing `/api/v1/editorial/*` endpoints and item
  `PATCH`. Transitions are offered only with `update` permission and never while
  edits are unsaved; the CMS still enforces the `editorialWorkflow` gate and the
  separate-reviewer rule, and its error is shown inline. The previously broken
  **Save & create new** action now lands on the create form.

### Fixed

- **Studio keeps the private admin prefix while you navigate.** From
  `/{adminPath}`, content links such as the item list and editor breadcrumbs went
  to `/content/...`: client-side navigation worked, but a reload behind the CMS
  answered 404. A router output rewrite now re-applies the prefix to every module
  path in one place rather than per link, and the content screens read their
  params from either route shape. `/setup`, `/insights` and `/teams` are no longer
  mistaken for an admin prefix.
- **Quick setup completes on a fresh install.** The Studio wizard has no control
  for `loginStallMs` and omits it, while `POST /api/v1/setup/complete` required it,
  so the last step failed with `400 VALIDATION_ERROR`. The route now applies the
  codec default (500 ms).

- **Retrying an agent run now actually runs it.** `POST /api/v1/agent/runs/:id/retry`
  inserted a new run with `status: 'running'`, answered `201`, and enqueued nothing
  — and because the worker only claims `queued` runs, nothing could ever have picked
  it up. The row sat until the stale sweep failed it, and the goal read as having a
  run in flight in the meantime. A retry now inserts a `queued` run (`retryOfRunId`
  → the original) and enqueues it on `agent-runs`, so it goes through the same
  worker claim, harness, approvals and kill switch as any async run. The task is
  recovered from the original's recorded tool call and the governance envelope
  (role, intent, autonomy cap, budget) from its goal; it executes under the
  **requester's** re-resolved rights, never the original requester's. One request
  yields at most one new execution: only `failed`/`cancelled` runs, only the goal's
  latest attempt, only while nothing on the goal is in flight — decided under a lock
  on the goal row, with the one-active-run-per-goal index behind it — so a
  double-click or two operators produce one run and a `409`. Refusals are explicit:
  `409` (not retryable, in flight, superseded, goal closed or being dispatched,
  intent not active, or the input cannot be replayed because it was recorded with
  masked secrets), `423` frozen, `400` without a queue adapter, `503` when the
  enqueue fails (the retry row is then settled `failed`, so it can be retried). A
  blocked reconciler goal resumes when its run is retried, and every accepted retry
  is recorded as `agent_run.retried` in activity. This is the sanctioned way to
  re-run a `stale_unverified` run after inspecting it (#455) — nothing is replayed
  automatically. The `201` body gains `status` and `retryOfRunId`; no migration.
- **`LUMIBASE_REQUIRE_SETUP_TOKEN=true` no longer locks the instance out
  (#470).** `/setup/complete` demanded a token that nothing ever produced: the
  helper that mints it, stores its hash and prints it had no caller, so the only
  way out was turning the flag off and recreating the container. The Node/Docker
  entrypoint now mints the token in every HTTP process before it starts
  listening and prints one `[lumibase-cms] SETUP_TOKEN=<token>` line. Replicas
  booting together print exactly one token between them (the write is
  conditional, so the losers neither crash on the primary key nor print a token
  the last writer invalidates — measured on Postgres). A restart keeps the issued
  token instead of reprinting it and logs the SQL that clears it if the line was
  lost. The request path and startup now share one parser for the flag
  (`true`/`1`/`yes`, unchanged), so they cannot disagree on a value. Cloudflare
  Workers have no process start to mint in, so the flag is documented as
  Node/Docker-only and `/setup/complete` there answers
  `503 SETUP_TOKEN_NOT_ISSUED` with an explanation instead of a silent
  `SETUP_TOKEN_REQUIRED`. No migration; an instance stuck in the old state gets
  its token on the first start after upgrading.

### Security

- **Ten more agent skills validate their input before anything runs (#454
  follow-up).** `createRelation`, `createFlow`, `createIntent`, `updateTranslation`,
  `createWebhook`, `updateWebhook`, `installExtension`, `updateExtension`,
  `createCdcSubscription` and `deleteCdcSubscription` had a skill but no canonical
  schema, so the harness executed whatever it was handed and `tools/list` advertised
  `{type:'object'}` for them. They now have strict schemas in `@lumibase/contracts`,
  mirroring what the handler and its REST route accept. That closes a concrete hole
  on `POST /api/v1/mcp`: `updateWebhook`, `updateTranslation` and `updateExtension`
  hand their patch straight to `.set()`, so a key such as `siteId` — or
  `isOfficial`/`verifiedAt` on an extension — was passed through into the update
  statement. Reaching it needed an admin principal and, below autopilot, a human
  approval, since all ten skills are control-plane; it is now refused with
  `VALIDATION` before a run or approval is created. `installExtension` also gains the
  `bundleUrl` protocol gate `POST /extensions` applies.

### Changed

- **stdio routes 33 mutation tools through the governed harness, up from 27 (#454
  follow-up).** With the schemas above, `create_relation`, `create_intent`,
  `update_translation`, `create_webhook`, `update_webhook` and
  `delete_cdc_subscription` (`id` → `subscriptionId`) now go to `POST /api/v1/mcp`
  instead of REST. The other four of that group stay on REST with a sharper reason:
  `create_cdc_subscription` is `contract-narrower-than-tool` (the handler never
  forwards `payload_mode`), and `create_flow`, `install_extension` and
  `update_extension` are the new `skill-weaker-than-rest` — the skill accepts the
  arguments but skips checks its REST route applies (graph/cron gates and
  `nextRunAt`; bundle signature, reserved namespace and per-action permission
  probes), so routing would have traded one gate for another. Remaining gap: 55
  ungoverned mutations — 5 `contract-narrower-than-tool`, 3
  `skill-weaker-than-rest`, 47 `no-skill`; `no-canonical-contract` is empty.

  Upgrade notes:

  - **No migration, no backfill, no new environment variable.**
  - With `LUMIBASE_MCP_GOVERNED=auto` (the default) on a site with `contentOs.mcp`
    enabled, the six routed tools stop executing immediately: all six are
    control-plane, so a non-admin principal now gets `CONTROL_PLANE_FORBIDDEN` and an
    admin gets a pending approval below autopilot. With `on` they used to be refused
    and now run governed. `off` is unchanged.
  - On `POST /api/v1/mcp`, calls to the ten skills with an unknown or misspelled
    argument now fail with `VALIDATION` instead of being executed.

### Migrations
- None

## [1.0.0-rc.2] - 2026-09-23

### Fixed

- **Translation repair preserves a human translation entered during generation
  (#455).** Drafts retain the latest target-locale text instead of replacing it
  with the provider response. Approval resume also checks the requesting agent's
  freeze, including pending approvals with the old legacy agent name, and keeps
  frozen runs parked until the freeze is lifted.

- **An abandoned agent run is no longer replayed automatically (#455).** A run left
  `running` by a dead worker could be taken over after fifteen minutes and executed
  again. Age cannot support that: a process can die *after* the content write and
  *before* the terminal status is saved, at which point the row is
  indistinguishable from one that did nothing. Measured on Postgres with a fault
  injected in exactly that window — one item written, run stuck `running`, age
  pushed past the threshold, job redelivered: **two items**. The queue claim now
  accepts only `queued` runs (nothing has executed under one yet, so redelivering it
  cannot repeat a side effect), and abandoned runs are quarantined instead: a new
  `agent-run-stale-sweep` cron moves them to `failed` with
  `stopReason: 'stale_unverified'` and a message telling the operator it was
  deliberately not retried. Ambiguity becomes a visible state rather than a silent
  second execution.
- **Dispatch now fences at the storage boundary, not with a preceding check
  (#455).** The lease was verified by a `SELECT` and the run was inserted after it —
  check-then-write, one level below the race it was meant to fix. Measured: A passed
  the check, A's lease expired, B claimed the goal and dispatched, A resumed and
  inserted anyway → **two runs and two queue jobs for one goal and phase**. Every
  write a dispatch authorises now happens inside one transaction that holds the goal
  row (`SELECT … FOR UPDATE SKIP LOCKED`), with the lease token checked inside that
  lock; the enqueue stays outside, because a queue call cannot be rolled back. A
  contending caller skips instead of waiting, and every statement touching the goal
  row has a two-second `lock_timeout`, so one stuck dispatcher cannot stall later
  ticks. Underneath it, a partial unique index makes "one in-flight run per goal" a
  database rule rather than a convention any future call site could forget.
- **Goals and tenants waiting on something no longer starve the ones behind them
  (#455).** Filtering settled goals fixed one prefix; a goal whose intent is
  `paused` or `error` was another, and it came back on every tick with
  `INTENT_NOT_ACTIVE`. Measured with `limit = 1`: two consecutive passes reported
  that skip, enqueued nothing, and never reached the runnable goal behind it — and
  the same shape with `sitesLimit = 1` meant one tenant was visited twice while the
  other never ran. Unrunnable goals are now excluded in SQL, and selection rotates:
  `dispatch_attempted_at` records when a goal was last *considered*, so being looked
  at costs it its place in the queue. `sitesLimit` is a per-tick budget rather than a
  cutoff — tenants are visited least-recently-considered first, so a deployment with
  more sites than the limit reaches the rest on later ticks.
- **A site administrator can decide an agent-reviewer approval again (#453).** The
  capability resolver emits `admin` and deliberately never mints `*`, while
  `ReviewerService` accepted only `review:<domain>` or `*` — so a real administrator
  was refused with `Capability "review:items" is required`, and the agent-reviewer
  route had no reachable positive path. The existing tests passed `review:items`
  straight into the service, which proved it honoured a capability without proving
  anything could produce one. Both the harness and the reviewer now share a single
  `satisfiesCapability` predicate, so "what counts as admin" cannot drift apart
  again, and a new suite drives the decision with capabilities from the real
  resolver. Deciding remains admin-only on all three entry points, with regressions
  that refuse a non-admin — including a member holding exactly the write permission
  the parked action needs.
- **An approved action now runs under the requester's row and field rules, not
  only their capability tokens (#472).** The capability intersection shipped first
  and was not enough: `items:write` says nothing about which collection, which
  rows or which fields, so a restriction written in the policy DSL passed straight
  through it. Measured on Postgres with a real `ItemService` — an API key parked an
  update to `title`, its update permission was narrowed to `body` while the
  approval waited, a direct call was refused with
  `Permission does not allow writing field(s): title`, and the admin approving the
  parked action **wrote `title` anyway**, because the skill executed against the
  approver's ItemService. The executing service is now rebound to the requester's
  permission context for the duration of the decision. Two limits are stated
  explicitly in the governed-tool contract rather than left to be discovered: the
  decider's own mask is not applied (approving is not performing, and intersecting
  two policy contexts is not a defined operation), and an `agentRole` requester has
  no row/field context by construction.
- **An approval parked by the async chat path could not be approved by anyone
  (#472).** `POST /ai/chat` with `Prefer: respond-async` never passed the
  requesting principal into the harness, so the approval it created carried no
  provenance — indistinguishable from a row written before the column existed, and
  refused with `APPROVAL_PROVENANCE_MISSING` and an instruction to re-request.
  Re-requesting down the same path produced the same dead end. The worker now
  carries `job.principal` through, and a source-scan tripwire requires every
  production `harness.execute` call to pass provenance, since the argument is
  optional by necessity (a legacy queued job has no principal) and the type system
  therefore cannot catch the next omission.
- **Duplicate queue delivery no longer executes twice (#455).** `markRunning` read
  the run status and then wrote, and it accepted `running` as a startable state —
  so under at-least-once delivery it was not a guard at all. Measured: one job
  delivered twice concurrently created **two items**; delivered again while its run
  sat in `awaiting_approval` it created a **second pending approval** for the same
  run. It is replaced by two conditional UPDATEs with distinct owners:
  `claimQueuedRun` (the queue's, `queued → running`, with takeover of a `running`
  row older than 15 minutes so a crashed worker still recovers) and
  `resumeApprovedRun` (the approval's, `awaiting_approval → running`). A queue
  redelivery can no longer resume a parked run, which is how the duplicate approval
  appeared.
- **A dispatch lease could be released by the caller it replaced (#455).** The
  holder was recorded as `${HOSTNAME}:${pid}`, which is the same string for every
  acquisition in a process — so two overlapping ticks were indistinguishable: A's
  lease expired, B reclaimed it, A's `finally` released "its" lease by owner match
  and deleted B's, and a third caller walked in while B was still working. Each
  acquisition now carries its own token, release and the pre-write fence both check
  it, and a pass that outlived its lease stops with `LEASE_LOST` instead of
  enqueueing alongside the new holder.
- **Goals waiting on a human no longer starve the ones behind them (#455).**
  Filtering terminal goals in SQL fixed one starvation and left another:
  `in_progress` is exactly the status of a goal whose run is parked at
  `awaiting_approval`. With `limit = 1`, two consecutive passes each took the
  oldest such goal, skipped it with `RUN_ACTIVE`, enqueued nothing, and never
  looked at the actionable goal behind it — oldest-first had moved the starvation to
  the front of the queue. Goals with a run in flight are now excluded in SQL, so
  the limit counts goals that can actually move, and the same rule applies to
  multi-tenant site discovery. A goal returns the moment its run leaves the
  in-flight set, so nothing has to remember it.
- **`LUMIBASE_MCP_GOVERNED=on` no longer falls back to ungoverned REST (#454).**
  The mode that exists to guarantee governance quietly bypassed it: a mutation
  tool with no governed mapping fell through to a direct REST call, so autonomy
  level, HITL parking, the kill switch and run audit were all skipped — for the
  write, after the tool had already been declared governed. `on` now **refuses**
  such a tool before any REST call is made, naming the tool and the reason.
  `auto` (the default) and `off` are unchanged: `auto` still falls back with a
  one-time stderr warning, which is the documented "governance not available
  here" path. The classifier that decides what counts as a mutation moved into
  the source so the gate and the tripwire share one definition rather than two
  regexes that can drift — the drifting copy would have been the one deciding
  whether a write is allowed. 47 tools are currently ungoverned and enumerated in
  `UNGOVERNED_MUTATIONS` with a reason each; deployments pinned to `on` will see
  those refused instead of executed.
- **An approval no longer executes with only the decider's authority (#472).**
  `executeApproved` resolved capabilities for whoever pressed approve and never
  re-read the requester's, so an action parked by user A still executed after A
  was demoted, deactivated, or had their key revoked — the approval outlived the
  authority it was requested under. `agent_approvals` now records the requesting
  principal (`requested_by_principal`), and execution resolves **both** sides at
  decision time and uses the intersection: the requester must still be allowed to
  ask, and the decider must be allowed to approve. Pre-existing `pending`
  approvals carry no provenance and are refused with
  `APPROVAL_PROVENANCE_MISSING` rather than falling back to the decider — that
  fallback is the defect. They need re-requesting; the migration header carries
  the query that lists them. Deliberately not backfilled: nothing records who
  asked, and inventing an identity is the error being fixed.
- **Leader-locked cron jobs released the lock before their work finished
  (#455).** All nine registrations in `serve.ts` were shaped
  `() => { void work() }`. `void` discards the promise, so the callback returned
  immediately, `leaderLockedCallback` awaited `undefined`, and the lock was
  released while the work was still running — it guaranteed nothing for **any**
  of them: `audit-rotation`, `pageview-flush`, `veto-sweep`,
  `approval-claim-sweep`, `content-scheduler`, `retention-sweep`,
  `goal-dispatch`, `deployment-poll`, `flow-schedule`. Two replicas could run the
  same sweep concurrently. All nine now await, and both halves are locked down: a
  source scan rejects the old shape, and a behavioural test shows
  `withLeaderLock` releasing only after an awaited function settles.
- **Goal dispatch is now serialized, self-healing and fair (#455).** Three
  distinct defects in the dispatch loop added above:
  - **Two entry points could dispatch the same goal.** The cron tick and
    `POST /intents/:id/scan` both read-then-write, so both could see "no active
    run" and create one. A goal now carries a dispatch lease
    (`dispatch_lease_until` / `dispatch_lease_by`) taken with a single
    conditional `UPDATE`, so Postgres picks the winner and the loser reports
    `LEASE_HELD`. The lease is a timestamp, not a flag, so a process killed
    mid-dispatch costs one skipped tick instead of stranding the goal.
  - **A lost job stalled a goal forever.** The run row is inserted before the job
    is enqueued; a process dying in between left a `queued` run that nothing
    consumed, and every later pass skipped the goal on `RUN_ACTIVE`. A run
    `queued` longer than five minutes is now treated as lost: the goal is
    re-dispatched and the orphan is settled as `cancelled` with
    `stopReason: 'dispatch_lost'` — cancelled rather than failed, because a lost
    job is not a decision anyone made.
  - **An older goal could starve.** The query took the newest `limit * 4`
    reconciler goals and filtered for `open`/`in_progress` in memory, so enough
    newer terminal goals pushed an older pending one out of every pass, silently.
    Status is now filtered in SQL and goals are served oldest-first; site
    discovery likewise only visits sites that actually have a dispatchable goal.
- **One rejected audit row no longer discards the whole batch (#469, defence in
  depth).** A multi-row `INSERT` is atomic, so a row rejected by the
  `audit_log.site_id` foreign key discarded **every** row batched with it — up to
  99 records belonging to real tenants, and precisely the ones worth keeping:
  denied control-plane access, rejected uploads, failed authentication. The
  batcher now retries row by row **only** when the batched statement fails, so
  the offending row is dropped (logged with its site and event, never its
  metadata) while the rest are written. Each table is attempted independently so
  a failure in one cannot cause the other's rows to be written twice, and the
  error is still rethrown so a caller that awaits `flush()` observes it.
  To be precise about what this does and does not fix: the HTTP path can no
  longer produce such a row. `withTenantExists` rejects an unknown site with
  `404` before `withAuth` — the first middleware that writes audit — and that
  landed earlier. Measured against a live CMS: four probes with a forged
  `X-Lumi-Site` (three unauthenticated, one with a valid key from another site)
  all answered `404`, the process stayed up, and `audit_log` gained no rows. What
  remains reachable is the path *outside* a request: an audit job sitting in the
  queue when its site is deleted, or a cron/CDC/worker passing a site id that has
  since gone. Verified in `audit-batch-isolation.db.integration.test.ts`.

- **Reconciler goals now execute (#455).** A content intent's drift became an
  `agent_goals` row and stopped there. Nothing turned that goal into a run: no cron
  task, no queue consumer, no route. Measured on Postgres before the fix — one
  reconcile plus three further cycles left `agent_runs` empty, the drift `assigned`
  with its `goalId` set, and the content unchanged. That was worse than inaction,
  because goal assignment deliberately skips drift that already carries a `goalId`,
  so the unexecutable goal **locked** its drift out of every later cycle: a site
  accumulated assigned drift that no longer looked actionable and was never repaired.
  - **New `GoalDispatchService`** advances each reconciler goal by one step per pass:
    draft → promote → verify. The next step is derived from observable state (goal
    phase, latest run, whether the draft branch exists, drift status), so a pass is
    safe to repeat, safe to resume after a crash, and unaffected by duplicate queue
    delivery. Driven by a leader-locked `goal-dispatch` cron tick on Node/Docker, and
    by `POST /api/v1/intents/:id/scan`, whose response gains a `dispatch` section.
  - **New `repairTranslation` skill** fills one missing locale into a **version
    branch**, never live content. Publishing is a separate `promoteVersion` run, which
    is classified dangerous and therefore always parks for human approval (#453), so
    published content changes exactly once in the sequence, after a human approves.
  - **The goal completes only when a fresh scan can no longer find the violation.** A
    promote that publishes content which does not actually resolve the drift blocks the
    goal with `VERIFY_FAILED` instead of reporting success.
  - **Every dead end is named.** `metadata.blockedReason` records `RUN_FAILED`,
    `RUN_CANCELLED`, `NO_REPAIR_SKILL`, `DRAFT_MISSING`, `PROMOTE_INCOMPLETE`,
    `VERIFY_FAILED`, `ENQUEUE_FAILED` or `DRIFT_MISSING`, and Studio → Mission Control
    shows it. The loop never retries on its own: the most common cause of a failed
    phase is a human rejecting the approval, and re-dispatching would re-ask them.
  - **Governance survives the queue hop.** `AgentRunJobPayload` gains optional
    `origin`, `intentId`, `driftFingerprint`, `autonomyCap` and `agentRole`, and the
    worker forwards them into the harness envelope. Without that, the intent's autonomy
    ceiling was recorded on the payload and enforced nowhere at execution time.
    Capabilities are **not** snapshotted: the worker resolves them from the agent role
    at pickup, so disabling a role stops work already sitting in the queue.
  - **Also fixed: the agent role library seeded only when someone opened the Studio
    Roles page.** `agent_roles` is seeded lazily and nothing on the background path
    triggered it, so on a site where nobody had visited that page every reconciler run
    resolved to zero capabilities and failed `capabilities_denied`. The worker now
    seeds before resolving; the seed is idempotent and adds no new definitions.
  - **Runtime limits, stated rather than implied.** Dispatch runs on Node/Docker. On
    Cloudflare Workers the `agent-runs` queue still has no consumer export, so
    asynchronous runs — including this loop — do not execute there; a tripwire asserts
    that rather than leaving readers to infer it. Documented in
    `docs/{en,vi}/features/reconciler-repair-loop.md`.

### Changed

- **Onboarding docs: `lumibase init` is the same scaffold, and the version pin has
  a consequence.** Two gaps on the pages a newcomer actually reads. Getting started
  showed `npm create lumibase@latest` and never mentioned `lumibase init` outside a
  link at the very bottom, so nothing said the two entry points are one scaffold
  (`init` runs `create-lumibase` and forwards argv verbatim — they cannot offer
  different templates). And the CLI reference explained the version pin without
  stating what it costs: `init` resolves the scaffolder from the **registry**, so a
  template that exists in the source tree is unreachable through `lumibase init`
  until `create-lumibase` is published at that version. On releases up to
  `1.0.0-rc.1` it fails *inside* the scaffolder with a missing-template-directory
  error (those releases do not validate `--template`); later ones reject it as
  `Unknown template`. Either way the name is valid. That trap
  was known — it was recorded in a test comment and in the Setup Impact Registry —
  but had never been told to users. Docs only; no runtime change.
- **Corrected: `revalidate` is not an upper bound on stale content (#334).** The
  Next.js quickstart and the `nextjs-blog` example said the withdrawal window was
  "finite and bounded by `revalidate`". It is not. `revalidate` is the minimum age
  at which a page may look for fresh data; the first request after expiry is still
  answered from the stale cache while regeneration runs behind it, a page nobody
  requests is never regenerated, and a failed regeneration keeps the previous HTML.
  The measured 64 s is one path — traffic present, regeneration successful — not a
  ceiling. Both documents now state plainly that this setup has **no hard takedown
  guarantee** and that on-demand revalidation from a webhook is the only listed
  option that reacts to the change rather than to a clock.
- **API spec: the human approval endpoints were missing.** `POST
  /api/v1/agent/approvals/:id/decide` and `/reopen` existed in code and in tests
  but not in `hono-api-spec.md`, which is the document the v1 surface freeze points
  at. Both are now specified with their capability (`approvals:decide`), status
  codes, and — for `decide` — the requester ∩ decider rule and the
  `APPROVAL_PROVENANCE_MISSING` refusal.
- **MCP: one governed tool contract across both transports (#454, #472).** LumiBase
  exposes MCP twice — `POST /api/v1/mcp` and the `@lumibase/mcp-server` stdio
  package — and the two did not agree. The same logical operation was governed on one
  surface and ungoverned on the other, and the schema advertised to clients did not
  describe what the server accepted. Six changes, each closing a case that was
  reproduced first:
  - **One schema source.** `packages/contracts/src/agent-tools/` holds canonical Zod
    contracts; the harness validates against them and `tools/list` advertises the
    JSON Schema derived from the same definitions. Previously every skill without a
    hand-written schema advertised `{type:'object'}`, so a well-behaved client could
    send `{}` and be dispatched into a service. `.strict()` means unknown fields are
    rejected rather than dropped silently.
  - **Input is validated before any side effect,** and before `ensureRun` — placing
    the check later would leave a `running` run and tool call behind for input that
    can never execute. `createItem {}` used to reach
    `ItemService.create(undefined, …)` and surface a raw
    `TypeError: Cannot read properties of undefined` as the tool-result message;
    `deleteItem {}` used to park an approval a human could approve and which could
    then never succeed. Both now return `denied` with `code: 'VALIDATION'` naming the
    offending field.
  - **Writes are gated on the autonomy level, not on the `dangerous` flag.** The trust
    gradient was reachable only through the dangerous branch, so a plain content write
    executed at L0 and never asked for approval at L1 — contradicting
    `AutonomyService`'s own definitions of those levels. L0 now refuses
    (`code: 'AUTONOMY_SHADOW'`), L1 parks an approval through the same rows and ids a
    control-plane skill uses, L2+ executes. **No behaviour change without
    configuration:** the resolver defaults a safe capability to L2, so an install that
    never configured autonomy is unaffected.
  - **Capabilities are resolved from RBAC.** `auth.roles` holds a role *id* for a
    normal user, `[]` for an API key, and the literal `'admin'` only for
    bootstrap/dev — compared by exact string against `items:write`, the gate was
    admin-or-nothing, and a site admin holding a real `adminAccess` role was refused
    outright. Every transport and both queue workers now call one resolver backed by
    the compiled permission bundle. Queue payloads carry a principal *reference*
    instead of a capability snapshot, so a revoked key or a demoted user takes effect
    on work that was already accepted.
  - **The decision contract states which approval id you hold.** `approvalId` used to
    collapse two id spaces — `agent_approvals` and the legacy `ai_approvals`, decided
    at two different endpoints — so a client could hold a valid-looking id and call the
    wrong route. `approvalSpace`, `agentApprovalId` and `legacyApprovalId` are
    additive; `approvalId` keeps its meaning.
  - **stdio routes 27 mutation tools through the harness.** Destructive tools also stop
    asserting success: 22 call sites used to `await client.delete(...)` and then return
    a hardcoded "deleted" without reading the response, which reports a deletion that
    has not happened the moment a call can come back pending. The set of 27 was
    measured by comparing each tool's advertised properties against the canonical
    contract, not chosen by name; the remaining mutation tools stay on REST and are
    **enumerated** with their reason in `UNGOVERNED_MUTATIONS`, with a tripwire that
    fails when a mutation tool appears in neither table.

  Upgrade notes:

  - **No migration, no backfill, no new CMS environment variable.**
  - `@lumibase/mcp-server` gains `LUMIBASE_MCP_GOVERNED`: `auto` (default) uses
    governance when the site has `contentOs.mcp` enabled and otherwise falls back to
    REST with one stderr warning; `on` refuses instead of falling back — the correct
    setting for a deployment that requires governance, because a fallback that triggers
    exactly when governance is unavailable is a bypass of governance; `off` keeps the
    previous behaviour. The default is `auto` because `contentOs.mcp` also defaults
    off, and defaulting to `on` would break every existing install on upgrade.
  - Because only `items:*` and `schema:*` capabilities are derived for non-admins,
    control-plane skills are admin-only in practice. That is fail-closed by design;
    granting one to a non-admin means adding a pseudo-resource to the `permissions`
    table, not loosening the capability check.
  - Known limitation, stated rather than hidden: an approved action executes with the
    **decider's** capabilities. The approval tables do not persist a principal
    reference, so the requester's grant cannot be re-resolved at decision time.

  Full contract: `docs/{en,vi}/mcp/governed-tool-contract.md`.

- **Dependency batch: 27 minor/patch bumps, Vitest 5, Framer Motion 13.** The
  group bump carries `zod` 4.4→4.6, `next` 16.3.3→16.3.4, `hono` 4.13.5→4.13.7,
  `wrangler` 4.127→4.129, `bullmq` 6.3.1→6.3.4, `lucide-react` 1.34→1.41 and
  `@types/node` 26.4.0→26.4.1 among others. Vitest moves to `5.0.0` across all
  eleven packages that run it, and `apps/landing` to Framer Motion `13.2.0`.
  Nothing in the public surface changes.

  Two of the four upgrades needed a fix before they were honest, and both were
  the same shape — a declaration that read correctly while the thing it
  described did not happen:

  - `pnpm.overrides.@types/react-dom` was an exact pin at `19.2.5` while the
    bump raised `apps/{docs,landing,studio}` to `^19.2.7`. Overrides apply to
    direct dependencies too, so the pin won and every lockfile importer still
    recorded `specifier: 19.2.5` — the manifests claimed a version that was not
    installed. `pnpm drift:check` caught it, which is the second time that gate
    has paid for itself (the first was the `vite` 7-vs-8 incident it was built
    for). The pin now moves with the manifests.
  - `apps/docs` registered its Testing Library matchers through the bare
    `@testing-library/jest-dom` entry, which declares them on the global
    `jest.Matchers` interface. Vitest read that interface up to v4 and stopped
    in v5, so under `5.0.0` every `toBeInTheDocument` / `toHaveAttribute` /
    `toHaveClass` lost its type — fifteen `TS2339` errors that failed
    `typecheck` **and** `build` while the tests themselves kept passing at
    runtime. It now imports `@testing-library/jest-dom/vitest`, which is what
    `apps/studio` already did; that difference is the whole reason only one of
    the two apps broke.

  Framer Motion 13's only breaking change is dropping `@emotion/is-prop-valid`
  as an optional dependency, and this workspace has no CSS-in-JS at all, so it
  could not apply. Because `apps/landing` has no component tests, that was
  verified in a real browser rather than inferred: the page renders with 96
  elements carrying Framer Motion's inline transform/opacity styles, no console
  errors and no uncaught exceptions, against a 12.43 baseline of 95 on the same
  1053-element tree.

- **`baseUrl` removed from the `apps/docs` and `apps/studio` tsconfigs.** Both
  set it to `"."`, so dropping it changes nothing today: `paths` without
  `baseUrl` resolve relative to the tsconfig, which is the same directory, and
  Vite resolves `@/*` from its own `resolve.alias` regardless. TypeScript 7
  removed the option outright (`TS5102`), so this is groundwork rather than a
  fix — verified on 5.9.3 to keep `typecheck`, `build` and `lint` green.

  TypeScript 7 itself is **not** adopted. Its native compiler works here — the
  full workspace typechecks 18/18, and in 8.5s against 2m9s on 5.9.3 — but 7.0
  ships without the programmatic compiler API, and two tools the build depends
  on refuse to run: `typescript-eslint` throws `does not support TS 7.0` at
  require time, failing lint for `apps/{landing,consumer}`, and `tsup --dts`
  crashes inside `rollup-plugin-dts` reading `ts.sys.useCaseSensitiveFileNames`,
  which breaks the build of all six published packages including the
  semver-frozen `@lumibase/sdk` types. Tracked as `B63` in the out-of-scope
  backlog, pending the stable API in 7.1.

- **Onboarding docs now describe one story with three entry points, and the
  commands in them are the ones that exist.** `docs/{en,vi}/getting-started.md`
  opens with a decision table — a website with a CMS behind it, a starter app
  you own, the platform on its own, or no scaffold at all when you only need to
  read from a CMS that already runs — and says plainly that `lumibase` is a
  **runtime** dependency (`npm install lumibase`), not a `-D` dev tool, because
  the same package carries both the client you import and the CLI. The
  `nextjs` template that shipped with the scaffolder is documented for the
  first time: it was already the preselected choice in the prompt while every
  doc still listed only `default` and `cloudflare`, described the starter as
  having no Studio, and printed `--template <default|cloudflare>`. The real
  first-run sequence (`cms:up` → `cms:bootstrap` → `cms:seed` → `dev`, then
  `cms:verify`) replaces commands that never applied to it. The same
  correction lands on the surfaces people actually read first — the npm page
  for `create-lumibase`, the root `README.md` quick start, and both
  `docs/{en,vi}/README.md` — and `getting-started` now cross-links the CLI, the
  SDK and the Next.js quickstart in both locales.

### Fixed

- **Docs navigation no longer points at pages that do not exist.** The sidebar
  resolves each configured slug and drops the ones it cannot find *silently*,
  so a typo or an unwritten page cost a nav entry with no error and a green
  build: six entries were dead on `main` (three `architecture/*`, `api/openapi`
  and both `guides/*`, which left the whole **Guides** category rendering
  empty), and `tutorials/index` had been dead since the loader started
  collapsing `index.md` onto its parent slug. The navbar was not even filtered,
  because its targets are hrefs rather than slugs — `/docs/api` was a plain
  **404** on `docs.lumibase.dev` and `/docs/tutorials/index` survived only via
  a Cloudflare 308. Every target now resolves, and `pnpm docs:nav:check`
  (`scripts/check-docs-nav.mjs`, wired into `check:all`, so it runs in CI and
  in the pre-commit hook) fails the build when a sidebar item, a whole
  category, or a navbar/footer `/docs/…` link no longer has a page behind it.
  The pages that were declared but never written are tracked as `B68`.

- **The database commands printed all over the docs did not exist.**
  `packages/database` defines `migrate` / `generate` / `studio`; the `db:`
  prefix belongs to the **root** scripts only, so every
  `pnpm -F @lumibase/database db:migrate` in the docs failed with *"None of the
  selected packages has a db:migrate script"* — and `db:reset` was never a
  script anywhere. It appeared 22 times across twelve doc files and
  `AGENTS.md`, including **step 5 of Local Development** and **step 1 of the
  Next.js quickstart**, which is the first command a new user runs. `CLAUDE.md`
  had carried a warning that the form is invalid the whole time. All of them now
  call the root scripts (`pnpm db:migrate`, `pnpm db:generate`,
  `pnpm db:studio`); tracked as `B69`, whose remaining half is that nothing
  verifies the commands inside a docs code fence.

- **Local Development described services the compose file does not run.** Step 4
  and the service table listed **Logto** on `:3001`; `docker/docker-compose.yml`
  has no Logto service — `:3001` is Bull Board, and MinIO and imgproxy were
  missing from the table entirely. The port-conflict section told readers to
  override `STUDIO_PORT`, which nothing reads: Studio's dev port is hardcoded as
  `server.port: 2026` in `apps/studio/vite.config.ts`, so the fix is to pass
  `--port` to Vite. `pnpm -F @lumibase/cms wrangler:dev`, also gone — the `dev`
  script already runs under Wrangler. This closes part (b) of `B47`; the
  production-override SSL trap in part (c) is still open.

- **A DB integration suite pointed at a database that is not there no longer
  reports as passing.** All 20 `*.db.integration.test.ts` suites gated
  themselves with `if (!canConnect) return;` — and an early return is a
  *passing* test, so a run against a closed port produced `20 passed / 76
  passed / exit 0`, byte-for-byte indistinguishable from a real run. It had
  already misled: three consecutive "3/3 pass" runs during earlier work had
  executed nothing after the session's Postgres died. The two situations now
  differ in outcome, because they differ in intent: `DATABASE_URL` absent means
  nobody asked for DB tests, so the suite reports **skipped**; `DATABASE_URL`
  set but unreachable means someone asked and did not get them, so the suite
  **fails** loudly. A source-scan tripwire keeps the old shape from returning.
  Contributor-facing only — no runtime code changed.
- **Approving an agent action now executes it, exactly once.** Approving used to
  record a decision without running the stored action, and the decision path
  read-then-acted, so two concurrent approvals could both pass the read and
  both execute. Deciding is now `claim → execute → finalize`: a conditional
  update moves the row to `deciding` so exactly one decision executes, and only
  a completed execution records `approved`.
- **A failure that may already have taken effect is no longer re-offered as
  ordinary work.** If a skill touched a service and then failed, returning the
  approval to `pending` invited a second side effect. Those approvals now land
  in `failed` — quarantined, out of the inbox, re-runnable only through
  `POST /api/v1/agent/approvals/:id/reopen` with a stated reason. The
  transition and its `approval.reopened` audit record commit together, since
  the record of who authorized a possible second execution is part of the
  authorization.
- **A crashed execution no longer strands the approval, invisibly.** A process
  dying mid-execution (OOM kill, Worker eviction, a deploy rolling the pod)
  left the row in `deciding` forever, and because the inbox filters on pending
  it also stopped being visible — stuck *and* invisible. A 15-minute sweep now
  quarantines abandoned claims into `failed` (not `pending`: a crash says "no
  decision was recorded", never "nothing happened") together with an
  `approval.claim_quarantined` activity record explaining what to verify.
  Elapsed time is not treated as evidence the abandoned work stopped — a JS
  timeout rejects a promise without cancelling the handler behind it.
- **Every side-effecting skill is covered, not just the injected ones.** The
  touch tracker proxied the six injected services but missed three the harness
  builds itself (deployments, cdc-feed, content-versions) and `runFlow`, which
  writes straight through `db` — so a `triggerDeployment` could fire at an
  external provider, fail afterwards, and still be sent back to `pending` for a
  second deploy.
- **The Studio surfaces the recovery.** The Approvals tab now says how many
  approvals were interrupted, shows the reason recorded for each, and offers
  **Reopen** on exactly those rows, requiring the reason that is stored as the
  authorization to retry.

### Security

- **Inbound deployment webhooks now require a real provider signature.** The
  `POST /api/v1/deployments/webhook/:provider` receiver verifies HMAC/JWS over
  the raw request bytes using Web Crypto (so the same code runs on Workers and
  Node): **Vercel** HMAC-SHA1 hex in `x-vercel-signature`, **Netlify** a compact
  JWS/HS256 in `x-webhook-signature`. Comparison is constant-time and folds the
  length difference into the result, so a malformed or wrong-length signature
  returns `401 INVALID_SIGNATURE` rather than raising a `500`. The shared secret
  is read from the per-site setting `deployment.webhook.<provider>` (value
  `{ "secret": "…" }`) — never from a request header — and an unconfigured
  secret fails closed.
  For Netlify, verifying the signature was not sufficient on its own: the body
  is not part of a JWS signing input, so an authentic JWS captured from one
  notification could authenticate a **different** body. The payload must now
  also bind to the bytes on the wire — its `sha256` claim is compared against
  the digest of the raw body (a payload that is itself the raw body is also
  accepted, since that binds too). Rejected requests write nothing, so a forged
  webhook can no longer move a deployment's status.
  Response shapes are unchanged; status still converges through the 30s poller
  if webhooks are not configured at all.

  **Upgrade note.** This is a behaviour change for anyone who relied on the
  earlier presence-only guard, which accepted a request as long as *some*
  signature header was present. Configure the provider's webhook secret under
  the per-site setting `deployment.webhook.<provider>` and use the same value in
  the Vercel/Netlify notification config; until you do, inbound webhooks are
  rejected with `401` (deployment status keeps syncing via the poller, so
  nothing breaks silently).

- **Bumped `nodemailer` to `9.1.1` and the tree-wide `js-yaml` override to
  `^4.3.2`**, clearing the two high-severity advisories that began failing the
  dependency-audit gate. Both are denial-of-service issues reachable from
  attacker-shaped input: [GHSA-2x7j-588g-ccc2](https://github.com/advisories/GHSA-2x7j-588g-ccc2)
  (quadratic time in nodemailer's `addressparser` on a crafted address list)
  and [GHSA-2883-xcg3-v3hh](https://github.com/advisories/GHSA-2883-xcg3-v3hh)
  (`maxTotalMergeKeys` failing to bound CPU for empty YAML merge sources,
  reached via `gray-matter` in `apps/docs`). Both fixes stay inside the current
  major, so no API surface changes; the `gray-matter` patch still applies,
  since js-yaml 4.3.2 keeps the `load`/`dump` API it targets.

### Added

- **`npm create lumibase --template nextjs` scaffolds a working website, not a
  starting point.** The two existing templates give you a server to build on;
  this one gives you a site that already works: a Next.js front end, a CMS with
  Studio in one container, a `posts` collection with real fields, and seeded
  content you can edit and publish. The point of #332 was to make that loop
  provable end to end, so the generated project ships `cms:bootstrap`,
  `cms:seed` and `cms:verify` and all three are re-runnable.

  The browser never holds an admin credential, and two independent things keep
  that true. It gets a *publishable* key (`lbk_pub_…`), origin-locked and bound
  to one site, while the admin token stays in a variable with no `NEXT_PUBLIC_`
  prefix so Next.js cannot inline it. And the public read grant carries
  `publishedOnly`, which matters more than it sounds: `GET /api/v1/items`
  applies no published-only filter of its own, so a grant without it would serve
  drafts to every visitor. The seed deliberately leaves one post unpublished so
  `cms:verify` has a real draft to fail on, and it checks the list, the item by
  its own id, an explicit `status=draft` query, a write attempt, and — given a
  second site id — cross-tenant isolation.

  A refusal only counts when the server actually refused. An earlier version
  treated any failed request as proof of a working guard, so an HTTP 500 read as
  "denied" and a broken server produced a green run; it now requires 401/403
  (plus 404 where hiding a row *is* the refusal) and a well-formed response
  envelope, and reports checks it could not run as skipped rather than passed.

  The CMS image is pinned by digest rather than tag, because no semver tag
  contains Studio yet — the commit adding it postdates the last release build —
  and `edge`, which does, is rebuilt on every push to main. Every published port
  binds `127.0.0.1`: the stack ships development secrets, and the setup-token
  gate is deliberately left off because enabling it locks an instance out
  ([#470](https://github.com/khuepm/LumiBase/issues/470)).

  `lumibase init --template nextjs` resolves the scaffolder from the registry,
  so it reaches this template only after `create-lumibase` is published again.

- **Deploy triggers are now rate-limited per target.** `POST /api/v1/deployments/targets/:id/deploy`
  was gated on "site admin" and "target is active" — who may trigger, never how
  often — so anything holding admin credentials (a script, a stuck flow, an
  agent loop) could keep starting provider-billed builds until the tenant's
  Vercel/Netlify account throttled or its build minutes were gone. A two-tier
  fixed window now caps each target at 5 triggers / 60 s and 30 / 3600 s,
  keyed on `siteId` **and** target id so no two targets share a budget and no
  site can spend another's. Over the limit the request is rejected with `429`
  `{ "errors": [{ "code": "RATE_LIMITED", "retryAfterSeconds": n }] }` plus
  `Retry-After`; no `deployments` row is written and the attempt is audited as
  `deployment.trigger.rate_limited`.
  The check sits after the coalescing branch and before the outbound provider
  call, so budget is spent only by triggers that actually reach the provider —
  a coalesced flow deploy costs nothing. It applies to every trigger source
  rather than manual ones alone: the cap protects the tenant's provider account
  regardless of who asked, and flow auto-deploys already stay far below it via
  `coalesceWindowMs`. It runs on the runtime rate limiter (Redis `INCR` on
  Docker, cache/isolate on Workers) and **fails open** when that limiter is
  unreachable, since a limiter outage must not take deploys down.

- **The Docker image now serves the Studio.** Until this release no shipped
  artifact contained it: neither compose file referenced the Studio, the image
  copied only `apps/cms/dist`, and the CMS served no HTML — so a self-hoster
  following the docs reached `GET /setup` and got a `404`, while
  `docs/en/deployment/overview.md` claimed Docker served the Studio from the
  same origin. That sentence is now true rather than deleted.

  Where it answers: `/setup` and `/<adminPath>/…` return the SPA shell,
  `/assets/*` and `/sw.js` return the build output, and `/`, `/admin`, `/studio`
  and every other path still return the indistinguishable `404`. The Hide-Login
  guarantee (admin-setup-wizard Req 5.1/5.6) is unchanged: an admin path that
  differs by one character still 404s, and the bundle refuses to embed the admin
  path at build time. The Property 7 indistinguishability test was re-run and
  passes. What the change concedes is narrow — someone holding a valid
  content-hashed filename can tell a Studio is hosted on the origin, but not
  where the login is.

  Two optional variables: `LUMIBASE_STUDIO_DIST` overrides the bundle location
  (default `./studio`), and `LUMIBASE_SERVE_STUDIO=false` runs API-only. Turn it
  off when the Studio is also on Pages in front of this CMS, because two copies
  can drift to different versions. A missing bundle degrades to API-only with a
  log line, which is the previous behaviour; a *misconfigured*
  `LUMIBASE_STUDIO_DIST` warns loudly rather than degrading silently.

  Cloudflare is unaffected — Workers has no filesystem, so the Studio stays a
  Pages deployment there, and `serve-studio` is imported only by `serve.ts` so
  `@hono/node-server/serve-static` cannot reach the Workers bundle.

  Two notes for anyone extending this. Serving the SPA needs a catch-all, and a
  naive one also answers `/api/v1/nonexistent` with `index.html` and a `200`;
  mounting order does not prevent it, because Hono returns control to the
  catch-all after `app.route('/api/v1', api)` matches without finalizing. An
  explicit reserved-prefix list is the guard, and it is tested. Separately, a
  missing file under `/assets/` returns `404` rather than the shell — a
  deliberate divergence from Cloudflare Pages, which answers `200` with HTML and
  hands the browser markup where it expected JavaScript. That divergence found a
  real bug on its first run: `index.html` references a `favicon.svg` that does
  not exist in the repository, which Pages has been masking with a `200`.

- Root `.env.example`. The file was already anticipated — `.gitignore` carried
  `!.env.example` — but never existed, so both the README and
  `docs/en/deployment/local-development.md` instructed readers to copy a file
  that was not there. Documents all sixteen local-development variables and
  states plainly that nothing auto-loads them (`set -a && source .env`).
- `pnpm dist-tags:check` / `dist-tags:fix` (`scripts/check-npm-dist-tags.mjs`),
  reported by the release workflow after publishing. The publish step already
  chose `--tag next` for a prerelease, and that was not enough: npm assigns
  `latest` on a package's **first** publish regardless of `--tag`. `lumibase`
  and `@lumibase/contracts` were both born at `1.0.0-rc.1`, so `npm i lumibase`
  resolves to a release candidate while `npm i @lumibase/sdk` resolves to
  `0.26.0` — two generations of the same product. The check distinguishes drift
  that could be repaired (a stable version exists but `latest` points past it)
  from the state that cannot (no stable version exists at all), warning rather
  than failing on the latter. In CI it is **report-only**: epic #331 states
  dist-tags must not be moved automatically, and #448 records the owner's
  decision to keep `latest` on the RC for `lumibase`, so retagging stays a
  deliberate act via `pnpm dist-tags:fix`.

### Changed

- Rewrote the README quick start as three labelled paths — starter via
  `create-lumibase`, the full platform via Docker Compose, and a contributor
  checkout — replacing a monorepo-only snippet that could not work as written
  (no database step, no environment step, and a "Studio placeholder dashboard"
  claim several releases out of date).
- Condensed the README release-policy section: the current release plus the
  Docker command, with the version-by-version chain left to `CHANGELOG.md`. The
  `v0.5.0` Content OS foundation and its pillars stay named in the README as the
  baseline later releases build upon. Merged the duplicate "Core Features" list
  into "Key Features"; the two had drifted apart and read as two README halves.
- Clarified the npm front pages for the packages people reach for first:
  `create-lumibase` now opens by stating it scaffolds a **starter**, not the
  platform, with a table pointing at the CMS image and the client packages, and
  explains why the starter listens on `8787` rather than `1989`; `lumibase`
  states that it is the client for a CMS you already run.
- Updated the README's platform path to match the shipped Docker experience:
  the CMS image builds and serves the Studio SPA, including first-run setup,
  while Cloudflare deployments continue to host the Studio separately.
- The landing page's `SoftwareApplication` JSON-LD reads `softwareVersion` from
  `apps/landing/package.json` instead of a hardcoded string, so it tracks
  `pnpm version:sync` rather than drifting at the next bump.

- Removed page-level horizontal scrolling caused by full-bleed landing scenes,
  preserving vertical sticky scenes and scrolling inside code panels.
- **EN/VI documentation parity is now enforced on the pairs a PR changes.** The
  parity check already ran on pull requests but was report-only (`|| true`), so
  nothing stopped the backlog from growing. Enforcing it repo-wide is not an
  option either — 48 of 148 pairs still fail, mostly legacy machine-translated
  ones — so the gate is scoped to what the PR actually touched: a contributor
  answers for the pairs they edited, and the inherited backlog is retired on
  its own schedule.
  The changed-file list deliberately **includes deletions and renames**.
  Excluding them left a hole wide enough to bypass the gate entirely: a PR
  deleting only `docs/vi/x.md` orphaned the EN side, supplied no changed doc,
  and the gate exited 0. A pair is now checked whenever either locale appears
  in the diff — one surviving locale fails, both locales deleted passes, since
  retiring a doc in both languages is legitimate and must not need an override.
  Relative Markdown links compare their file path while allowing translated
  heading fragments, and in-page link counts still catch omitted references.
  Contributor-facing only; no runtime code changed.

- Redesigned the landing footer with a flower video, oversized LumiBase wordmark,
  responsive navigation, reduced-motion support, and an explicit video pause control.
- Extended the footer's Literata heading typography across the landing site while
  keeping Archivo for interface text and monospace for code. Included both font
  licenses and links from the license page; no paid font license is required.

### Fixed

- The scaffolded Cloudflare starter installs again (#450). The template declared
  `@cloudflare/workers-types@^4.0.0` while the `wrangler@^4` beside it had moved
  its peer to `^5`, so `npm install` in a freshly generated project failed with
  ERESOLVE; the template now tracks the same major as `apps/cms`. Projects
  scaffolded before this release keep the old range and will keep failing — there
  is no backfill path into someone else's repository, so either scaffold again or
  raise `@cloudflare/workers-types` to `^5` by hand.

  Two checks close the gap that let this ship. `pnpm --filter create-lumibase
  smoke` generates both templates, installs them with **npm and pnpm**, and
  typechecks the result; a new `scaffold-smoke` CI job runs it whenever
  `packages/create-lumibase/` changes. Exercising both package managers is the
  point: npm rejects an incompatible peer graph, while pnpm merely warns and
  installed the very same broken graph with exit 0, so a pnpm-only check would
  have reported this as fixed while it was not. A second, offline test pins the
  template's Workers Types major to the one `apps/cms` declares, so the drift is
  caught on every commit rather than only when the network smoke runs.

- Prerelease tags no longer fail the Pages deployment workflow (#451). The
  trigger glob `v*.*.*` matches `v1.0.0-rc.1`, but `pages-deploy.yml` validated
  tags against `vX.Y.Z` only, so every release candidate started the workflow
  and aborted at tag validation before building anything — a red run for a tag
  that was never meant to deploy to production. Prereleases now skip the job,
  using the same `!contains(github.ref_name, '-')` expression `release.yml`
  applies to `deploy-cloudflare-pages-apps`, so the two cannot disagree about
  what a prerelease is. Manual dispatch is exempt and its validator accepts
  prereleases, which makes redeploying a specific RC by hand possible; the `tag`
  input is now required, since omitting it fell back to the branch name and hit
  the same validation error despite the input describing that as supported.
- Corrected the README's link to the AI skills guide (`docs/ai-skills.md` →
  `docs/en/ai-skills.md`), the only broken internal link in the file.
- Aligned the version stated on the README, in `package.json`, and in the
  landing page's structured data. The three had been reporting `v0.26.0`,
  `1.0.0-rc.1`, and `1.0.0-rc.1` at the same time.

## [1.0.0-rc.1] - 2026-09-03

### Version

- `v1.0.0-rc.1`

### Date

- `2026-09-03`

### Highlights

- First release candidate for the stable LumiBase Content OS contract.
- Introduces the unified `lumibase` library + CLI package while preserving `@lumibase/sdk` and `create-lumibase` compatibility.

### Migrations

- Follow the existing `0.26.0` migration path; final 1.0 upgrade validation remains a release-candidate gate.

### Added

- **`@lumibase/contracts` is published, replacing the private
  `@lumibase/shared`.** The Zod schemas, shared types, policy DSL and field DSL
  were always the contract between the API, Studio, the SDK and any external
  tool — but they lived in a `private: true` package, so nobody outside the
  monorepo could depend on the same definitions and had to restate them. The
  package moves to `packages/contracts`, drops `private`, and ships a `tsup`
  build with subpath entries (`/schemas`, `/policy`, `/field`, `/extensions`,
  `/version`, `/utils`) so a consumer importing one schema does not pull the
  whole surface. As with `@lumibase/sdk`, `exports` points at `src` for the
  workspace and `publishConfig` redirects to `dist` at publish time.
  **No public contract changed** — `@lumibase/shared` was private, so it had no
  external consumers and nothing to break. In-repo imports move to
  `@lumibase/contracts`; there is no migration and no data change.
- **The existing public packages have a usable npm page.** `@lumibase/sdk`,
  `@lumibase/extension-sdk` and `@lumibase/mcp-server` gain a `README.md`,
  `homepage`, `bugs` and `keywords`, and `create-lumibase` gains the same links.
  An empty manifest renders an empty npm page, which is where installs are won
  or lost. `docs/{en,vi}/release/npm-publishing.md` now lists all six public
  packages: the allowlist had never mentioned `@lumibase/mcp-server`, which has
  been public since well before this change.
- **`lumibase` CLI (`packages/cli`).** The unscoped npm name now carries a real
  dev tool: `lumibase init` (delegates to `create-lumibase`, so the scaffold has
  one implementation), `lumibase types` (generates `.d.ts` from
  `GET /api/v1/typegen/schema` — closing the "there is no typegen CLI" gap in
  `docs/en/sdk/typegen.md`), and `lumibase doctor` (reports resolved config and
  probes connectivity). Settings resolve flag > env > `lumibase.config.json`;
  the token is never read from that file. Typegen output is deterministic, so
  `lumibase types --check` works as a CI gate. See `docs/en/cli/index.md`.
- **Native two-factor authentication (TOTP) for Studio logins.** Opt-in, per
  user, enrolled from **Settings → Security**. Until now `users.tfa` was a
  placeholder delegated to Logto and the `require_mfa` anomaly action had no
  module behind it; both are now real. A Studio login by an enrolled user
  returns `{ status: 'mfa_required', challengeToken, expiresIn }` instead of a
  session, and `POST /api/v1/auth/verify-totp` exchanges that token plus a
  6-digit code — or a recovery code — for the normal login payload
  (`amr: ["pwd", "totp"]`). The challenge is a 5-minute JWT on its own
  `mfa-challenge` audience, so `withAuth` cannot mistake it for a session, and
  its `jti` is single-use. Verification is rate-limited per user (10) and per
  IP (30) per 15 minutes. Self-service management lives under
  `/api/v1/me/tfa*`: `setup` (password step-up → one-time secret +
  `otpauthUrl`), `confirm` (proves possession, returns eight single-use
  recovery codes), `recovery-codes` (regenerate), and `DELETE` (disable, which
  bumps `tokenVersion` and revokes refresh tokens so a stolen session cannot
  silently remove the second factor). Subscriber (`frontend`) logins are
  untouched. Migration `0014_user_totp` adds
  `lumibase_user_totp_credentials` + `lumibase_user_totp_recovery_codes`
  (additive, idempotent, no backfill). The TOTP seed is stored only as a
  KeyProvider AEAD envelope, so **enrolling in production requires
  `ENCRYPTION_KEY`**; recovery codes are stored as PBKDF2 hashes. Optional
  `LUMIBASE_TOTP_ISSUER` sets the label authenticator apps display. Docs:
  `docs/en/security/user-management.md` §4f.
- **Google Analytics 4 on the public sites, behind an opt-in.** `lumibase.dev` and
  `docs.lumibase.dev` already reported traffic through Cloudflare Web Analytics,
  which is cookieless and needs no consent. GA4 answers a different question
  (campaign attribution, funnels) and does set cookies, so it ships gated: the tag
  is not rendered or injected at all until the visitor allows analytics — stricter
  than Consent Mode alone, which loads the tag and only withholds storage.
  Advertising signals are pinned to `denied` (`ad_storage`, `ad_user_data`,
  `ad_personalization`, plus `allow_google_signals: false`), and the measurement ID
  is validated against `G-XXXXXXX` before it is interpolated into an inline script.
  Enable per site with the `NEXT_PUBLIC_GA_ID` (landing) and `VITE_GA_ID` (docs)
  repo variables, which `release.yml` and `pages-deploy.yml` pass to the builds;
  leave one unset and that site's output contains no tag, no banner, and no cookies.
- **`@lumibase/analytics-consent`** — the consent rules as one package rather than a
  copy per site: storage semantics, measurement-ID validation, gating predicates,
  the Consent Mode snippet, and an idempotent imperative loader for apps without a
  declarative `<Script>`. The framework-free core is importable from a server
  component or a Node test; `@lumibase/analytics-consent/react` adds `useConsent()`.
  Its README documents the five invariants the test suite protects.
- **A working opt-out on both sites.** The policy already claimed the right to "opt
  out of analytics tracking" with nothing implementing it. There is now a control
  that clears the stored decision, flips Consent Mode back to `denied`, deletes the
  `_ga*` cookies, and re-opens the banner so the visitor chooses again — on the
  landing privacy page, and in the docs footer. Consent is per-origin because
  `localStorage` is, so each site asks and withdraws for itself.

### Changed

- **Landing privacy policy rewritten around what is actually collected.** It named
  no processor and said only "analytics services (if enabled)" — not enough once
  GA4 is in play. It now separates the always-on cookieless measurement from the
  consent-gated GA4 path, names the cookies, states that Google may process data
  outside your country, covers both public hostnames, spells out that a choice
  applies to one site at a time, and confirms no ads and no data sales.
- `turbo.json` adds `NEXT_PUBLIC_*` and `VITE_*` to the `build` task's cache key.
  Next.js and Vite both inline those at build time, so without it, flipping a
  measurement ID could replay a cached build that still has the old tag baked in.
- **Dependency majors: ioredis 6, BullMQ 6, nanoid 6, shiki 4, jsdom 30,
  `@vitejs/plugin-react` 6.** Two of these change behaviour rather than just
  version numbers.
  - **ioredis 6 negotiates RESP3 by default** (`protocol: 2` restores the v5
    wire protocol). This affects the Docker/Node runtime only — the Cloudflare
    path has no Redis. Verified against a live Redis 7.4: `HELLO` reports
    `proto: 3`, and the tag fan-out in `RedisCacheProvider` (`SMEMBERS`, where
    RESP3's set reply type would have broken it), `RedisRateLimiter`
    (`INCR`/`EXPIRE NX`/`TTL`), `withLeaderLock` (`EVAL`) and a full
    enqueue→process round-trip through `BullMQProvider` all behave as before.
    No configuration change is required on upgrade.
  - **nanoid 6 is ESM-only.** Both consumers (`apps/cms`, `packages/database`)
    already resolve it through a bundler or `tsx`, and it inlines into the
    Cloudflare Worker bundle with no `require()` shim. Only `nanoid()` and
    `nanoid(size)` are used, so there is no API change to absorb. Closes `B24`
    and retires the now-dead `nanoid@5` override; `nanoid@3` stays for the
    `next` → `postcss` branch.
  - **shiki 4 also removes a version skew that was already live.**
    `@shikijs/rehype` was at `^4.4.3` and depends on `shiki@4.4.3` exactly,
    while `apps/docs` declared `shiki@^1.22.0` — so `MarkdownRenderer` was
    handing a 1.x `Highlighter` to a 4.x rehype plugin. The docs test suite
    mocks shiki, so nothing caught it; the pair is now on one major.
- **`@types/react-dom` override raised `19.2.4` → `19.2.5`.** The pin is exact,
  so it wins over whatever the manifests declare — which is why the pending
  minor-and-patch group bump (manifests to `^19.2.5`) failed `drift:check`: the
  two ranges no longer intersected. Raising the override first clears that
  without the group PR having to touch it, and `19.2.5` still satisfies today's
  `^19.2.4` declarations, so this is a no-op for anyone not on the group bump.
- **`engines.node` raised to `^22.22.2 || ^24.15.0 || >=26.0.0`** (was
  `>=22.13.0`), the floor jsdom 30 requires. The previous range admitted Node
  22.13–22.22.1, 23.x and 24.0–24.14, all of which jsdom 30 rejects; nanoid 6
  additionally excludes odd majors. CI runs Node 24 so this was invisible there
  and would only have surfaced on a contributor's machine. `.nvmrc` (24) already
  satisfies it.
- **`graphql-yoga` 5.21.3 → 5.22.0 closes the `graphql` 17 peer violation.** Yoga
  now declares `graphql: ^15.2.0 || ^16.0.0 || ^17.0.0`, so the workspace's
  `graphql@17.0.2` is satisfied by declaration instead of by the install happening
  to work. The violation had been open since 2026-08-01 and survived #399, which
  bumped Yoga without the peer range moving. Verified in the lockfile per DoD §2e —
  the `apps/cms` importer resolves `17.0.2` and the `graphql-yoga@5.22.0` block
  lists `^17.0.0` — not from the manifest. `B14` in
  `.kiro/steering/out-of-scope-backlog.md` moves to `fixed`; pinning `graphql` back
  to `^16` is no longer on the table.

### Known gaps

- **`apps/marketplace` has no consent banner yet.** It is a private submodule that
  cannot be edited from this repository, and it sits outside the pnpm workspace, so
  it cannot consume `@lumibase/analytics-consent` through `workspace:*` either.
  Tracked as `B29` in `.kiro/steering/out-of-scope-backlog.md` with the two options
  (publish the package, or copy the logic with a pointer back to the source).

### Fixed

- **The production dependency audit is green against the latest `fast-uri` advisories.** The root override now pins `fast-uri 4.1.3`, closing four high-severity host-confusion and SSRF advisories that reached the production tree through AJV. Version 4.1.3 had been published for more than seven days before this RC update.
- **The setup wizard says when no encryption key is configured.**
  `GET /api/v1/setup/capabilities` gains `encryption.available`, and the
  wizard's Security step shows a non-dismissible notice when it is `false`:
  without a key, TOTP enrollment and encrypted item fields do not work.
  Production already refused to boot without `ENCRYPTION_KEY` and
  `pnpm release:check` already blocked deploys, but every other runtime —
  local, Docker staging, a Workers preview — booted happily and only revealed
  the gap when someone opened Settings → Security. The probe resolves keys
  through the runtime's own `collectKeys`, so versioned keys
  (`ENCRYPTION_KEY_v1`) count; `*_FILE` needs no special case because
  `loadSecretFiles` has already materialised it. Studio treats an **absent**
  field as available so an older CMS cannot make a healthy instance announce
  that 2FA is impossible — only an explicit `false` raises the notice.
- **A missing encryption key no longer reads as `500`, and no longer strands
  the user.** Every 2FA path failed with an opaque `500 INTERNAL` when the AEAD
  key it needed was unavailable. Fail-closed was correct — no seed is ever
  handled in plaintext — but nothing told the operator that `ENCRYPTION_KEY`
  was the problem. Enrollment now returns `503 ENCRYPTION_NOT_CONFIGURED` when
  the deployment has no active key, and verify/regenerate return
  `409 TFA_KEY_UNAVAILABLE`, naming the key id that is missing, when the key
  that wrapped *that* seed was retired by a rotation. The worse half was the
  dead end: recovery codes still worked (they are PBKDF2 hashes, not
  KEK-wrapped), so the user could sign in, but `DELETE /me/tfa` and
  `POST /me/tfa/recovery-codes` both demanded a live TOTP code that the missing
  key could never verify — so the broken factor could be neither removed nor
  replaced, and the account lost Studio access once the codes ran out.
  `DELETE /me/tfa` now accepts a recovery code in place of a TOTP code
  (password step-up unchanged, and it still bumps `tokenVersion` + revokes
  refresh tokens), and Studio's Settings → Security offers that path. Topping
  up recovery codes deliberately still requires a real TOTP code, since new
  codes for an unusable enrollment would only extend the outage. Runbook:
  `docs/en/operations/encryption-keys.md`.
- **Cloudflare Worker deploys were rejected outright, and no gate noticed.**
  Every deploy since BullMQ 6 landed failed with
  `Uncaught Error: Could not determine sql-loader directory path` (Cloudflare
  validation error 10021). `packages/runtime`'s barrel re-exported the Docker
  adapters, `createRuntime` (which statically imports both), and a leader lock
  that value-imports `ioredis` — so the Worker bundle contained `bullmq`, whose
  new Postgres `sql-loader` resolves its own directory at **module top level**
  and throws where there is no `__dirname` and no `file:///` stack frame. The
  Worker therefore threw before serving anything.

  It stayed invisible because `pnpm build` runs `wrangler deploy --dry-run`,
  which bundles **without instantiating**, so no CI job ever booted the Worker.
  `deploy-cms.yml` (dev/staging) had failed on every push since 2026-08-30 —
  six days, run 33953796948 being the last of them. Production is owned by
  `release.yml` and only runs on tags, so it had not broken yet, but it would
  have at the next release, `v1.0.0` included.

  Fixed by splitting the entry points: `@lumibase/runtime` is now
  Cloudflare-safe, with the Docker adapters behind `@lumibase/runtime/docker` and
  `createRuntime` plus the leader lock behind `@lumibase/runtime/node`. A dynamic
  import is still a static edge for the bundler (measured — the Docker tree was
  still inlined), so `wrangler.toml` additionally aliases the Docker subpath to a
  stub that throws a descriptive error if that unreachable branch ever runs.
  The Worker upload drops from **8848.98 KiB to 6085.28 KiB** — the former is
  the figure in the last failing deploy log, the latter this build — with no
  trace of `bullmq`, `ioredis`, `@aws-sdk/client-s3` or the `sql-loader` string
  in any of the three environments. Closes #459; tracked as `B40`.
- **New `worker-bundle` CI job so this class cannot pass `build` again.**
  `pnpm verify:worker-bundle` asserts the Worker bundle's composition across all
  three environments, and `pnpm verify:worker-startup` boots the Worker under
  workerd. Note which one is load-bearing: the bundle assertion is the real
  fence and was negative-tested (re-adding the Docker re-export turns it red).
  The startup probe demonstrably does **not** catch this particular bug — with
  the Docker adapters back in the bundle, `wrangler dev` still booted and served
  `/health`, because BullMQ's stack-scanning fallback finds a `file:///` frame
  locally and none in a deployed Worker. It is kept for eagerly-thrown top-level
  errors, not as evidence that a deploy will succeed.
- **Docker mode built two runtimes per process.** `serve.ts` injected its runtime
  with a second middleware registered *after* `withRuntime`, which had already
  constructed one — two Redis connections and two pg pools per process, one
  discarded on the first request. It now registers a factory via
  `setRuntimeFactory`, so there is exactly one.
- **`perf-k6.yml` was an invalid workflow file, failing on every push for
  weeks.** Its `on:` never declared `push` at all — the failures were not the
  load-test job running and breaking. The `perf-gate` job's `if:` referenced
  `env.PERF_K6_FULL_RUN`, and the `env` context does not exist in a job-level
  `if:` (only `github`, `inputs`, `needs`, `vars`). That does not evaluate to
  empty; it makes the whole file unparseable, so GitHub never resolved `name:`
  or any job and recorded a bare failed run against every event, `on:` filters
  included. The giveaway was the API reporting the run's `name` as the file path
  with an empty job list. Switched to `vars.PERF_K6_FULL_RUN`; the workflow now
  honours `on:` and no longer runs on push. Set the repo variable
  `PERF_K6_FULL_RUN=true` to let the nightly schedule run the full compose + k6
  job. Closes backlog `B31`.
- **`registry:check` now also guards the out-of-scope backlog's `ID` column,**
  not just the Setup Impact Registry's `#` column. Two PRs claimed `B30` for
  unrelated findings and the collision only surfaced as a rebase conflict, which
  is the same failure the `#` guard already existed to prevent — the backlog
  table had simply been left out. It matters more than it looks: backlog ids are
  cited by id from other rows ("Nối tiếp B13") and from CHANGELOG entries, so a
  silent renumber breaks references nothing tests. Closes `B34`.
- **CI now lints the workflow files themselves** (`workflow-lint` job running
  `actionlint`, pinned by version and SHA-256 rather than adding another
  third-party action to keep current). The reason a broken workflow could stay
  broken for weeks is that nothing checked this class at all: an unparseable
  workflow looks, from the outside, exactly like a workflow that ran and failed.
  `actionlint` reports zero findings across `.github/workflows`, shellcheck
  included over the `run:` blocks that drive Postgres, Redis and the deploy
  steps — which required fixing five pre-existing findings it surfaced on first
  run: two unquoted `${TARGET_ENV}` expansions in `deploy-cms.yml` (SC2086), two
  unused loop variables in `perf-k6.yml` (SC2034), and a run of individual
  redirects in `release.yml` (SC2129). The job also asserts shellcheck is on
  PATH, because actionlint skips it *silently* when it is absent.
- **The TOTP endpoints are actually reachable.** All six of them answered
  `404 NOT_FOUND` against a running server. `index.ts` attached the sub-routers
  *after* mounting their parents (`api.route('/auth', authRouter)` then
  `authRouter.route('/', tfaAuthRouter)`), and Hono's `route()` copies a child's
  routes at call time — so the handlers existed but nothing could reach them.
  326 CMS test files passed throughout, because none of them drove these paths
  through the composed app. Attachment now precedes mounting, and
  `router-mount-order.wiring.test.ts` fails on the old order: it scans
  `index.ts` for any sub-router attached after its parent was mounted, and pins
  the Hono semantics that make the rule necessary.
- **Enrollment no longer 500s at the confirm step.** `confirmTotpSetup` read the
  pending record with `JSON.parse(await cache.get(...))`, but `CacheProvider.get`
  already returns the value parsed (`set` takes a serialized string, `get` gives
  back an object) — so confirming raised
  `SyntaxError: "[object Object]" is not valid JSON` and no user could finish
  enrolling.
- **Settings → Security authenticates its requests.** The page fetched
  `/api/v1/me/tfa*` with `credentials: 'same-origin'` and no `Authorization`
  header, but `withAuth` only reads the bearer header — there is no cookie
  branch — so every call returned 401. Worse than a dead page: the failed status
  query fell through to `enabled = false`, so a user with 2FA **on** was shown
  `Status: Disabled` and invited to enroll again. Requests now carry
  `Authorization: Bearer` and resolve through `getApiBaseUrl()` (shell contract
  C2), and a failed load renders an explicit error instead of a confident
  security state. The same pattern elsewhere in Settings is logged as backlog
  B26.
- **`isTfaEnrolled` no longer treats a bare secret as proof of enrollment.**
  The helper accepted `tfa.secret` / `tfa.tfaSecret` as "enrolled", which was
  written for the Logto-delegated placeholder shape. With native TOTP a secret
  exists from the moment setup begins, so that reading would have counted a
  half-finished, never-verified enrollment as satisfying an `enforceTfa`
  policy. Enrollment is now decided only by the explicit
  `enabled`/`enrolled`/`verified` flags, which `confirm` sets.
- **Settings → Security resolves on custom admin paths.** The new page was
  added to the plain `/settings` route tree only, so on an instance running a
  custom admin path the sidebar item would have led nowhere — the same
  omission recorded as backlog B9 for `change-feed`/`encryption`. The
  `/$adminPath/settings/security` twin is wired in the same change.
- **Migration `0014_user_totp` is re-runnable.** Its two foreign keys were
  emitted as bare `ADD CONSTRAINT`, which fails with `duplicate_object` on a
  second apply; they now carry the repo's standard `DO $$ … EXCEPTION` guard.
- **Studio component tests no longer flake under load.** Testing Library's
  async timeout is separate from Vitest's `testTimeout` and defaults to
  1000ms, so `findBy*` on a query-driven page could give up while the
  component still showed "Loading…". The failing file moved between runs
  (backlog B13), turning the pre-commit gate red for reasons unrelated to the
  diff. The suite now configures `asyncUtilTimeout: 5000`; async utilities
  still resolve as soon as the assertion passes, so fast machines are
  unaffected.
- **The k6 `detail_throughput` error-rate threshold could not fail.** The
  scenario set `tags: { scenario: 'detail' }`, which overrides the tag k6
  applies automatically from the scenario name, so the
  `http_req_failed{scenario:detail_throughput}` sub-metric the threshold is
  written against collected no samples at all — the same shape as the
  `perf-k6.yml` breakage above, a guard that looks present and can never fire.
  Dropping the override restores it: the committed Phase 0 baseline, produced
  without the tag, records 1221 samples on that sub-metric. The `list` and
  `create` scenarios had the same override and were already corrected when
  their thresholds were renamed to the real scenario names.

## [0.26.0] - 2026-08-24

### Version

- `v0.26.0`

### Date

- `2026-08-24`

### Highlights

- The landing page ships its new eclipse identity — the reason `lumibase.dev` looked unchanged is that Pages only deploys on a tag.
- The EN/VI documentation backlog is closed: 146/146 pairs up-to-date, no single-sided pair left.
- `high-load-cache-readiness` P0-P2 code is complete; only the k6 re-measurements remain, and §7 does not gate the 1.0 tag on them.
- Five cache-stack correctness gaps closed, including an `immutable` media promise no purge channel could reach.
- The dependency-audit gate is green again, and pnpm 10 can no longer drop the overrides silently.

### Security

- **Closed two high-severity advisories that were live on `main`.** `nanoid`
  was pinned below 5.1.16 (GHSA-28wg-ghj8-5hjv — non-secure generators can loop
  indefinitely on a negative size) and `js-yaml` below 4.3.1
  (GHSA-5p4m-2wfm-xmqj — quadratic CPU consumption in `!!omap`). Both were held
  down by root `pnpm.overrides`, so the bump had to land there rather than in
  the individual manifests. `pnpm audit --prod --audit-level high` is clean
  again.
- **Closed the two dev-only `brace-expansion` advisories.** `brace-expansion@1`
  `->` `^1.1.16` ([GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp)
  — exponential-time expansion of consecutive non-expanding `{}` groups) and
  `brace-expansion@5` `->` `^5.0.8`
  ([GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg) —
  unbounded expansion length crashing the process on OOM). Both are **dev-only**
  — `brace-expansion` never enters the `pnpm audit --prod` tree — so the CI gate
  was already green and this closes the standing Dependabot alerts rather than
  unblocking a build. Natural drift had already lifted most of the tree to
  `1.1.18` / `5.0.9`; the straggler was a `5.0.7` copy held by `minimatch@10.2.5`.
  Keyed per-major, the same shape as the existing `nanoid@3` / `nanoid@5` pair,
  because `brace-expansion@1` exports the function itself while 5.x exports a
  namespace object — collapsing both onto 5.x makes `minimatch@3` (ESLint and its
  plugins) throw `TypeError: m is not a function`. A new "Known-unfixable alerts"
  section in
  [`docs/en/security/dependency-overrides.md`](docs/en/security/dependency-overrides.md)
  records the two advisories that cannot be closed at all: GHSA-mh99 also matches
  the 1.x line by range, and `glib@0.18.5` is pinned across the Tauri Linux GTK
  stack.

### Added

- **`pnpm drift:check` — a guard against overrides overruling manifests.**
  `scripts/check-override-drift.mjs` fails CI when an override range does not
  intersect a range some workspace package declares directly. The existing
  `settings:check` could not catch this class: the two override copies agreed
  with each other, they were only both wrong relative to the manifests.
  Dependency-free like the parity script — a check on install settings must not
  depend on a successful install — and covered by `pnpm scripts:test`
  (`node --test`), including the vite case, so it cannot degrade into a guard
  that always passes. See `docs/en/security/dependency-overrides.md`.

- **MCP path-traversal tripwire no longer blind to spliced path segments.**
  The registry scan in `path-hardening.wiring.test.ts` probed each argument
  with the literal `..` and then looked for `..` as a path segment of its own.
  When a call site splices the value into a *larger* segment
  (`` `/exports/report-${id}.json` ``), the probe produced
  `/exports/report-...json` — no `..` segment — so the field was treated as
  path-free and skipped before it ever reached the assertion. The source scan
  missed the same shape independently, because its regex only matches an
  interpolation directly preceded by `/`. Both halves of the guard were blind
  to the identical call-site shape. Detection now probes with an alphanumeric
  sentinel (unchanged by `encodePathSegment`) and checks the path portion of
  the recorded URL, so an argument is found wherever it is spliced. Guard-only
  change — no tool or runtime behaviour is affected, and no offender exists on
  `main` today (32/32 pass unchanged).

- **The landing page is a new visual identity.** `apps/landing` is restyled from
  the orbital-solar-system look into an editorial "eclipse" language: a warm-black
  ground, cream ink, a prismatic nebula palette, Archivo display / Literata serif /
  DM Mono labels, uppercase bracketed mono captions, dashed rules and numbered
  sections. The brand mark is a total solar eclipse with a small spaceship
  transiting the moon (`logo-mark.svg`, `EclipseMark` / `EclipsePhase`), and the OG
  image matches. The page is now scroll-driven rather than a stack of sections:
  `EclipseStage` is a fixed backdrop where scroll *is* the eclipse — totality fills
  the hero, the stage shrinks to the top-right as the moon slides off through the
  product sections (light returns), then returns to centre for a second totality
  behind the final CTA, with the spaceship transiting twice on scroll scrub.
  `Scene` / `WipeTitle` / `EclipsePhaseScrub` drive dashed-rule draw, clip-path
  title wipes and per-section eclipse-phase glyphs off a `--active-ratio` per-section
  progress value; feature grids get per-column parallax. Smooth scrolling is Lenis
  through a context (the header nav uses `lenis.scrollTo`), disabled under
  `prefers-reduced-motion`, which instead renders a dimmed static totality —
  hydration-safe via `useStaticMotion`. Implemented with framer-motion scrub rather
  than THREE/GSAP. Marketing surface only: no API, schema, env or CMS behaviour
  change.

- **`docs/en/roadmap/post-v1.md` — the post-1.0 roadmap, written down.** The
  narrative companion to the Post-v1 Roadmap board: it scores the four candidate
  themes against the actual code, records why they are ordered the way they are,
  and notes the positioning corrections found while reviewing MCP, GitOps, the
  Change Feed and the authorization realms. Pairs with the `post-v1`-labelled
  issues so "later" has a written definition instead of living in a project board.

- **A structural parity gate for translations — `scripts/docs-i18n/check-parity.mjs`.**
  The two existing checkers answer different questions: `sync.mjs` compares hashes
  ("same source revision?") and `verify-code-refs.mjs` compares claims against the
  source tree ("is it true?"). Neither can tell you the translation is *the same
  document*. This one does: target actually in the target language, same heading
  count and level sequence, same fenced-block count with byte-identical code
  (comment lines excluded — those are prose), same inline-code and link-target
  multisets, same table row counts, provenance front matter present, body length
  inside a truncation band. It is tuned against the real corpus: in-page anchors are
  compared by count rather than value, because a translated heading *must* produce a
  different slug, and prose-shaped fences (`text`, `tree`, `mermaid`, untagged) are
  compared by count only, because translating an ASCII diagram's labels is correct.
  Per-doc `<!-- check-parity: allow <check> -->` waivers keep a deliberate divergence
  visible next to the divergence. `stamp-pair.mjs` runs it and **refuses to stamp**
  on drift — that is the gate that bites, since stamping is what makes a pair read
  "up-to-date" to every other tool.

- **The EN/VI translation backlog is closed: 146/146 pairs up-to-date.** `detect`
  went from 87 up-to-date / 59 planned to 146 / 0; `check-parity` from 187 problems
  across 76 pairs with 3 single-sided pairs to 52 across 36 with **none**
  single-sided. Single-sided was the reader-facing failure: someone choosing
  Vietnamese and being served English. The 52 that remain are cosmetic — comment
  text inside code fences, anchor slugs that differ because the headings differ.
  `docs/.i18n/TASKS.md` keeps the task table as a record rather than a queue.

- **DoD §4a — EN/VI parity is a condition of the PR that breaks it.** Two failures
  drove this, both of which reached `main`: `docs/vi/agent-setup/prompt.md` never
  received the `withDeprecation` opt-in rule the EN side had carried since 0.24.x, so
  an agent reading the Vietnamese instructions was never told about it — on a file
  §4 lists as release surface; and the 60-pair backlog above accumulated to the point
  of needing its own translation campaign. §4a makes both locales a checklist item,
  states plainly that CI will *not* catch this (`docs-i18n-sync.yml` runs
  `check-parity` with `|| true`, so the human is the enforcement), and carries up the
  rules that were previously only visible to someone already mid-batch: establish the
  translation direction from `detect` rather than guessing (some pairs are
  VI-source), never edit the source side to make parity green, and do not translate a
  file whose EN source is sitting in an unmerged PR.

### Changed

- **The repo guards now run before the commit, not after the push.** `version:check`,
  `registry:check`, `settings:check`, `drift:check` and `scripts:test` existed only as
  CI steps, so the feedback loop for a mechanical mistake was commit → push → open PR →
  wait for CI → red, even though every one of them runs in well under a second against
  files already on disk. They are now a single `pnpm check:all`, invoked by
  `.husky/pre-commit` **before** `pnpm test` so a bad row number or a half-declared
  override fails immediately instead of after a full suite run. CI calls the same script
  rather than keeping its own list of five steps, so the local and CI guard sets cannot
  drift apart — adding a guard to `check:all` arms it in both places at once.
  Closes #406.

- **The landing page's "Set intent" control now does something.** The Content OS
  section's *Intent-driven, not click-driven* card was a static mock: a
  `btn-solid` span labelled "Set intent" with no handler, over a hardcoded
  "82% converged" bar. It is now a working composer
  (`apps/landing/src/components/IntentComposerViz.tsx`) — edit the sentence or
  pick a collection preset, and the card compiles it into the `intent-rule.v1`
  payload you would `POST /api/v1/agent/intents`, evaluates an eight-item sample
  against those rules, and runs the beats (compile → evaluate → incident →
  reconcile → converged), ending with a copyable payload. Compilation is
  deliberately local and labelled as such: the real endpoint is control-plane
  admin-only and `apps/landing` ships as a static export, so
  `apps/landing/src/lib/intent-compile.ts` implements a deterministic matcher
  over the same six rule shapes as `intent-service.ts`. It mirrors the shipped
  semantics rather than the marketing phrasing — `field_constraint` measures
  characters (`drift-service.ts` compares `value.length`), so "50–200 words"
  compiles to 300–1200 chars *with the conversion surfaced as a warning*, and
  each fix is attributed to the role `RULE_ROLE_ROUTING` would route that rule
  to. Landing-only: no API, schema, env or CMS behaviour changes.

- **Consolidated every open Dependabot upgrade into one lockfile-consistent
  change** rather than merging them serially, where each merge invalidated the
  next PR's lockfile. Majors taken: `uuid` 11→14, `vite` 7→8, `nanoid` 5.0→5.1,
  `@dnd-kit/sortable` 8→10, `lucide-react` 0.452→1.28, `fast-check` 3→4,
  `@testing-library/jest-dom` 6→7, `@cloudflare/workers-types` 4→5, `eslint`
  9→10, `next` 16.2→16.3. Three breaking changes needed source follow-up, all
  behaviour-preserving: `@cloudflare/workers-types` v5 declares its own
  `Buffer: any` and widened `ExecutionContext`; `lucide-react` v1 dropped brand
  marks (`Github` was the only removed export in use, across 121 import sites);
  and `fast-check` v4 replaced the per-unit string builders with
  `string({ unit })`. No runtime, schema, or setup behaviour changes — no
  migration or backfill is required on upgrade.

- **`high-load-cache-readiness` P0–P2 complete (tasks 0–21).** The programme's code
  is now in: `PageService` + `/api/v1/pages` with negative-cache forget on create and
  slug rename; `runtime.edgeCache` (Cloudflare `caches.default`, Docker no-op) behind
  the runtime abstraction on the deliver path; Cache Provider v2 with tags,
  `invalidateByTag`, `onEvent` and an LRU `MemoryCacheProvider` plus contract tests;
  `POST /api/v1/utils/cache/purge`; content invalidation and deliver app-cache;
  `createSwrCache` (single-flight / stale-while-revalidate); middleware consolidation;
  async audit; a `RateLimiterProvider`; cache observability; process roles with a
  leader lock; `flow_runs` async with `Prefer: respond-async`; `items` indexes and
  transactional writes; a `perf-k6` CI workflow; and ADR-012 removing the unused CDC
  `CacheInvalidator`. **The k6 re-measurements are still open** (tasks 7.1, 15.1,
  21.1) — the code landed, the numbers were not taken, and per Req 0.3 estimated
  figures are not allowed in the roadmap table. `v1-release-criteria.md` §7 classifies
  performance baselines as non-blocking for the 1.0 tag; the one real measurement is
  DB-query-per-404 = 0.0308.

- **Per-request identity lookups de-duplicated (Req 10).** `withAuth` now stashes
  the resolved `users` row and `user_sites` membership on the Hono context
  (`c.set('principal', …)`); `withSiteMembership` reads that bundle instead of
  re-issuing the same queries, and `withStudioAccess` reuses the `access` bundle
  `withSiteMembership` already computed rather than calling `PermissionService.bundle()`
  a second time. Each guard still falls back to querying when the bundle is absent, so
  the middleware stay independently correct and standalone-testable, and guard
  semantics are unchanged — a request rejected before is rejected with the same status
  now. `request-context-bundle.test.ts` asserts the principal × route matrix and the
  query-count reduction; the `security-guards.wiring` tripwire is preserved.

- **A high-load Phase 0 baseline exists.** k6 seed and run tooling under
  `apps/cms/k6/`, with reproducible measurement and runs that continue when a
  threshold is advisory. This is what makes the remaining re-measurement tasks
  possible at all: Req 0.3 forbids filling the roadmap table with estimates, so
  without a baseline no phase could be closed.

### Fixed

- **The test suite no longer fails because the machine was busy — and the ReDoS
  guard it contained now actually guards something.** Two separate time-based
  assertions were failing under parallel load on unmodified `main`, and the
  turbo cache was hiding it (`pnpm test` replayed a cache hit; only
  `turbo run test --force` exposed it). The `CloudflareSearchProvider` host
  normalization test asserted an absolute `< 100ms` that the correct linear scan
  itself can exceed (133ms observed in CI) — **and** it timed inputs ending in
  slashes, which `/\/+$/` matches greedily without backtracking, so the test
  would have passed with the vulnerable regex in place (measured 0.4ms). It now
  compares an adversarial slash run against a benign string of the same length
  and bounds the ratio, which load scales on both sides; the separation between
  implementations is ~4 orders of magnitude. Confirmed by reintroducing the
  regex: the new test fails at 35,699x. React Testing Library's
  `asyncUtilTimeout` in Studio is also raised from its 1000ms default, which was
  an implicit wall-clock budget causing "Unable to find role=..." failures in
  suites that pass standalone. The docs search smoke test keeps a ceiling but a
  generous one, with a note that it only catches catastrophic regressions.
  Closes #408.

- **`fc.date()` generators could emit `Invalid Date`.** `noInvalidDate`
  defaults to false, so bounded date arbitraries still produced NaN
  timestamps — the approvals-list ordering property compared them, and the
  Studio approval-card arbitrary would have thrown on
  `new Date(NaN).toISOString()`. A latent test bug, surfaced (not caused) by
  `fast-check` v4's different generation bias.

- **Vite 8 was never actually in effect.** `pnpm.overrides.vite` sat at `^7.3.5`
  while `apps/studio` and `apps/docs` both declared `^8.1.3`. pnpm overrides
  apply to direct dependencies too, so the override won and the lockfile
  importer read `specifier: ^7.3.5 → 7.3.6` — both apps were built with Vite 7
  for as long as their manifests claimed Vite 8. Raising the override in step
  with the manifests flips the toolchain for real (importers now resolve 8.2.2).

- **Node floor raised to `>=22.13.0`,** and `.nvmrc` pinned to `24` to match
  CI's `NODE_VERSION` instead of floating on `22`. The old `>=22` admitted
  22.0–22.12, a range that breaks both `vite` 8 (needs `>=22.12.0`) and `eslint`
  10 (needs `^22.13.0`). **Contributors on Node 22.0–22.12 must upgrade.**
  `packages/mcp-server` keeps `>=18`: its floor is a contract with consumers of
  a published package, not with this toolchain.

- **ESLint unified on 10** — `apps/landing` was still on 9 while `apps/consumer`
  already declared 10. `@dnd-kit/core` raised to `^6.3.0` so `@dnd-kit/sortable`
  10's peer is satisfied by declaration rather than by the lockfile happening to
  resolve 6.3.1. `apps/docs` moved to `@testing-library/jest-dom` 7 so the
  workspace no longer carries two majors of one test library.

- **The `immutable` media cache promise was not one.** `/api/v1/media/:key`
  transform URLs were served `Cache-Control: immutable, max-age=31536000`, but
  `POST /media/:key` overwrites in place under a caller-chosen key (`storage.put`,
  no existence check). The URL was therefore not a function of the content:
  re-uploading different bytes left every browser that had already fetched the old
  ones holding them for a year, with **no channel able to reach them** — neither tag
  purge nor CDN purge reaches the browser cache. Uploaded bytes are now fingerprinted
  into storage metadata (`contentHash`), returned as `version` and surfaced on reads
  as `X-Lumi-Media-Version`; `immutable` is served only for a URL pinned with
  `?v=<contentHash>`, and a pin that does not match the stored fingerprint is
  downgraded rather than freezing whatever bytes happen to be there. The
  original-bytes path, which previously carried no `Cache-Control` at all and left
  each cache to its own heuristic, now gets `must-revalidate` + a weak `ETag` + `304`
  on `If-None-Match`. Objects with no stored fingerprint — earlier uploads, and
  anything written through the streaming `PUT /files/upload/:key` receiver, which
  cannot hash a body it never buffers — degrade to revalidation and never to
  `immutable`. Refs #388.

- **`Vary` omitted `Host`.** It named only `X-Lumi-Site`, while
  `middleware/tenant.ts` resolves the site from that header, from `Host`, **and**
  from `?site=` in development. The query string is already part of the cache key,
  but `Host` was declared nowhere — leaving correctness on the delivery routes
  dependent on every CDN in front of the app keying on `Host` by convention. Also
  documents how far invalidation actually reaches, and adds an operational edge
  purge plus an in-process cache layer.

- **`fast-uri` and `hono` advisories in the production tree.** The dependency-audit
  gate had been red on every branch since
  [GHSA-7p8r-x3mc-p8w7](https://github.com/advisories/GHSA-7p8r-x3mc-p8w7) was
  published — **fast-uri host confusion via a backslash authority introducer**, high,
  `>=4.0.0 <4.1.2`. Nothing in the repo changed; the advisory did. The root override
  read `">=3.1.4"`, written for the earlier 3.x advisory, which resolved happily to
  the vulnerable 4.1.1; it now reads `">=4.1.2"`. `fast-uri` reaches the production
  tree through `ajv@8`. `hono` in `apps/cms` also goes `^4.12.32` → `^4.12.34` for
  [GHSA-8j4g-w8fx-2239](https://github.com/advisories/GHSA-8j4g-w8fx-2239) — **ReDoS
  in the CORS middleware via `Access-Control-Request-Headers`**. That one is only
  moderate, so `--audit-level high` would never have caught it, but this is the
  framework every request passes through and the CORS middleware is wired
  (`apps/cms/src/config/cors.ts`), so it takes a patch bump rather than a backlog row.

- **pnpm 10 would have silently dropped every override.** The `pnpm` field in
  `package.json` — overrides, `patchedDependencies`, `auditConfig` — is no longer read
  by pnpm 10, which reads `pnpm-workspace.yaml` instead and only warns once before
  ignoring the rest. Nothing was broken yet, because `packageManager` pins 9.12.0, but
  the first `packageManager` bump would have reverted every security pin and unapplied
  the `gray-matter` patch without a single error. All three keys are now declared in
  **both** files, and `pnpm settings:check` fails the build when the two drift apart.
  Refs #295.

- **`CHANGELOG.md` asserted a release that does not exist.** A
  `## [1.0.0] - 2026-07-11` section sat wedged between `[0.22.0]` and `[0.21.0]`,
  which read as 1.0.0 having shipped *before* 0.22.0, 0.23.0 and 0.24.x. It would also
  have broken this release: `/release` inserts the new section directly under
  `## [Unreleased]`, so cutting 1.0.0 would have produced two `## [1.0.0]` headings and
  the `awk` extractor stops at the first — the GitHub Release would have shipped the
  stale text. The prose is preserved in `.kiro/steering/v1-changelog-draft.md` with the
  list of what it still needs. Also stops CI from stamping translations it never made.

- **`stamp-pair.mjs` could not bootstrap an unstamped pair.** Its pre-write gate
  treated `check-parity`'s `front-matter` problems as "the two locales are not the same
  document" — but those fire precisely when the target side has no `translatedFrom` /
  `sourceHash`, and their printed remedy is to run `stamp-pair.mjs`. The gate was
  unsatisfiable: exit 6, pointing at itself. Found on
  `security/dependency-overrides.md`, whose VI side was a complete and current
  translation that merely predated the provenance stamps. `front-matter` is now
  excluded from that gate; every other check still blocks.

- **`docs/{en,vi}/cdc/architecture.md` documented a module ADR-012 deleted.** Both
  locales described `apps/cms/src/modules/cdc/cache-invalidator.ts` — its Redis key
  scheme, its dedup window, its outage buffer — for a file that no longer exists. The
  section now records what actually happened and why (keys omitted `siteId`; they never
  matched the tag-based keys the read paths use), and points at ADR-012 and the real
  invalidation path. This was the only `verify-code-refs` finding on `main`, and it was
  a reader-facing inaccuracy rather than a broken link.

### Migrations

- None.

## [0.25.0] - 2026-08-02

### Version

- `v0.25.0`

### Date

- `2026-08-02`

### Highlights

- **Public (anonymous) realm — the third authorization realm from ADR-011.**
  An unauthenticated request now resolves to the site's `public` role instead
  of a blanket 401, so content can be served publicly *through* the permission
  layer rather than around it. Opt-in per site, GET/HEAD on allow-listed
  content paths only, and structurally least-privilege (migration `0012`).

- **Cache penetration defence.** Public reads stack identifier shape guards,
  negative-cache tombstones, and a Delivery IP rate limiter in front of
  Postgres, so a flood of nonexistent slugs no longer becomes database load.

- **Dependency majors batched — this release requires Node 22+.** jose 6,
  zod 4, node-cron 4, execa 10, react 19 alignment, graphql 17 and others land
  together. Two breaking consequences for consumers: `create-lumibase` now
  requires Node 22+, and jose v6 removed the `KeyLike` export. See *Changed*.

### Added

- **High-load & cache readiness programme closeout (spec tasks 0–22).** P0: Delivery HTTP caching (ETag, `Cache-Control`, edge-cache adapter), permission-cache version bump at every grant mutation, API-key `lastUsedAt` debounce, setup-state process cache, list `meta=total_count|none` opt-in, Caddy/app body limits, identifier shape guards. P1: Cache Provider v2 (`tags`, `invalidateByTag`, `getEntry`/`setNegative`, admin purge), content tag invalidation + deliver app-cache + auto revalidation, SWR/single-flight for schema/permission, middleware query consolidation, async audit queue, distributed rate limiter, cache observability (metrics/health/Grafana), cache penetration defence (tombstones, deliver IP limiter, k6 `load-penetration.js` — measured DB-query-per-404 **0.0308**). P2: `LUMIBASE_PROCESS_ROLE` web/worker split + Redis leader lock, flow/AI async (`202` + poll; `Prefer: respond-async`), migration `0013` + items deliver indexes, transactional item writes, CDC `CacheInvalidator` removed (ADR-012), nightly k6 workflow. ADR-004 → Implemented. DoD §2b gains tag-purge + behavioural-test checklist line. Setup Impact Registry #95 (`n/a` + migration `0013`/index upgrade note). k6 baseline re-run for deliver/items/smoke/realtime: **pending_env** (see `baseline/2026-08-02-baseline-notes.json`).
- **High-load P2: flow/AI async + DB indexes (tasks 17–18).** `POST
  /flows/:id/run` returns 202 when a queue worker is available; poll
  `GET /flows/runs/:runId`. AI chat supports `Prefer: respond-async` (reuses
  `lumibase_flow_runs.run_type = ai_chat`). Migration `0013` adds flow-run
  history index + `items_site_coll_updated_idx` / `items_deliver_idx`.
  **Upgrade note:** on large Postgres instances, create the two `items_*`
  indexes with `CREATE INDEX CONCURRENTLY` outside the migration transaction
  (see `docs/en/deployment/performance.md`).
- **Cache Provider v2 (tags + purge).** `CacheSetOptions.tags`,
  `invalidateByTag`, optional `onEvent` on Redis / KV / `MemoryCacheProvider`
  (LRU); admin `POST /api/v1/utils/cache/purge` (control-plane,
  tenant-scoped). ADR-004 → Implemented.
- **Delivery edge cache adapter.** `runtime.edgeCache` — Cloudflare
  `caches.default` match/put; Docker no-op — wired on cacheable deliver
  page responses (task 1.3).
- **Public (anonymous) role and principal (ADR-011, migration `0012`).**
  `withAuth` previously returned an unconditional 401 for a caller with no
  credential, so there was no way to serve content publicly through the
  permission layer at all. An unauthenticated request now resolves to the
  site's `public` role, which keeps row filters and field masks in force. Two
  conditions gate it: the site has explicitly enabled public access (enabling
  is what creates the role, so existing deployments are unchanged until an
  operator turns it on), and the request is a GET/HEAD on an allow-listed
  content path. The role is least-privilege by construction —
  `admin_access`/`app_access` are pinned off by check constraints on
  `lumibase_roles` and `lumibase_policies`, with route guards refusing the same
  edits as a readable 4xx rather than a constraint violation, and hand-attached
  policies screened at the attach point (a table check cannot see across the
  `role_policies` join). Anonymous role lookups are cached per site, negative
  results included, since every visitor shares one compiled bundle under the
  `role:{id}` principal key. GraphQL is deliberately excluded: its operations
  arrive over POST, so the read-method rule cannot cover it.

- **Cache penetration defence (Delivery API + schema lookup).** Public reads
  now stack three cheap filters before Postgres: identifier shape guards
  (404, zero queries), short-lived negative-cache tombstones on
  `CacheProvider` (`getEntry` / `setNegative`, TTL
  `LUMIBASE_NEGATIVE_CACHE_TTL` with ±20% jitter), and a dedicated Delivery
  IP rate limiter (`LUMIBASE_DELIVER_RATE_LIMIT`, default 1200/min). See
  `docs/en/features/caching.md`. No schema or setup change.

- **Studio: edit a publishable key's origin allowlist.**
  `PATCH /api-keys/:id/allowed-origins` and the SDK's `setAllowedOrigins()`
  already existed — only the Studio affordance was missing, so an allowlist
  could be set at create time and never again. Tightening it, or fixing a
  mistyped origin, meant rotating the token and redeploying whatever ships the
  key, which defeats a control that exists precisely because the key is already
  out in clients. The API-key detail panel now has an *Allowed origins* box,
  shown only for publishable keys (the `Origin` check is browser-only; a secret
  key is used server-to-server where no `Origin` exists). Save stays disabled
  until the parsed list actually differs, and clearing the box — which widens
  access — is confirmed rather than silently accepted. No migration, no seed,
  no new endpoint.

- **OpenSSF Scorecard** workflow with published results, plus the badge in the
  README. Supply-chain posture is now measured on a schedule instead of
  assumed.

### Changed

- **Dependency majors batched ([#326](https://github.com/khuepm/LumiBase/pull/326),
  follow-ups in [#327](https://github.com/khuepm/LumiBase/pull/327)):** jose 6,
  zod 4, node-cron 4, execa 10, `@types/node` 26, react/react-dom 19 alignment,
  graphql 17, tailwind-merge 3, eslint-config-next 16. Two consequences worth
  knowing about when you upgrade:
  - **Node 22+ is now required** for `create-lumibase` (execa 10), enforced by
    an engines field plus a runtime guard.
  - **jose v6 removed the `KeyLike` export**; key typing moved to `CryptoKey`.
    Anything importing `KeyLike` from jose transitively through LumiBase needs
    the same change.

  After pulling this release, run `pnpm install` before `pnpm test` — a stale
  `node_modules` resolves zod 3 against zod-4 call sites and fails at import
  time, which looks like broken tests rather than a stale lockfile.

### Removed

- **`apps/enterprise` submodule.** Referenced only by `.gitmodules` and docs —
  no workflow, build, or workspace target depended on it, and it tracked a
  stale branch. `apps/marketplace` stays (it is built by `pages-deploy.yml`,
  `release.yml`, and `ci.yml`).

### Fixed

- **Security / marketplace:** `POST /api/v1/marketplace/publish` had no
  permission or ownership check, unlike every sibling write route. Any
  authenticated user with any site membership could publish or overwrite rows in
  the shared global catalog that every tenant reads, bypass community
  moderation, and spoof the `verified` badge by supplying `signature` /
  `publisherKeyId` / `bundleSha256` in the request body. The route is now gated
  on `extensions:configure` (the same moderator capability as
  `/submissions/review`), the supplied signature is verified against the
  **stored** bundle via `ExtensionVerifierService`, `isOfficial` / `verifiedAt`
  are server-derived, and publishing a community submission that is not
  `approved` returns `409`. Upgrade note: automation that published with an
  ordinary token now receives `403` and must use a principal holding
  `extensions:configure`.
- **Delivery API and pageview beacon were unreachable anonymously.** Both are
  anonymous-by-design (tenancy is in the URL) but were mounted *after*
  `app.route('/api/v1', api)`. The authenticated sub-app's `use('*')` chain
  flattens to `/api/v1/*` and Hono runs middleware registered before a handler,
  so every credential-less request died in `withTenant` / `withAuth` with
  `400 TENANT_REQUIRED` / `401 UNAUTHENTICATED` before reaching the handler. The
  public mounts now precede the `api` mount (the same disjoint-leaf mechanism
  the shares and email-unsubscribe mounts already relied on), and the beacon
  middleware is scoped to the `/pageviews/:site_id/hit` leaf so the
  authenticated `/pageviews/stats` no longer runs `withDb` / `withRateLimit`
  twice. The golden-path E2E gains the anonymous read leg that caught this.
- **Public access grants were inert on the content API.**
  `buildRequestPermissionContext` hardcoded `roleId: null` (two more call sites
  hand-rolled the same literal). `withAuth` does set `roleId` to the site's
  `public` role for an anonymous principal, but `PermissionService.compile()`
  resolves roles from `user_sites`, `user_roles`, `api_key_roles` and
  `ctx.roleId` — and for an anonymous principal the first three are empty by
  definition. The role never reached the bundle, so every public grant compiled
  to an empty policy set and the feature silently did nothing. `auth.roleId` is
  now forwarded everywhere a principal is in scope.

- **`/disable` for public access was not sticky.** A grant used to provision the
  anonymous realm as a side effect, and since "enabled" is not a flag here — it
  *is* the existence of the `public` role — that gave two independent ways to
  turn anonymous access on. An operator who deliberately closed anonymous access
  could have it silently reopened by any later grant call, leaving only
  `realm_access_granted` in the audit trail and no `public_access_enabled`.
  `POST /access/grants/public` now returns 409 `PUBLIC_ACCESS_DISABLED` while
  the site has public access off, naming `/access/grants/public/enable` as the
  way in. Only `public` is gated; `subscriber` is provisioned on first
  registration and is not operator-togglable.

- **Cache-penetration follow-ups (audit of the Req 19 implementation).** Five
  defects found reviewing what shipped above:
  - **The Delivery 404 was an oracle.** A shape-rejected identifier answered
    `{"error":"Not found."}` while a real miss answered
    `{"error":"Page not found."}`, so a prober could tell "malformed" from
    "well-formed but absent" — the one thing the guard is documented not to
    leak. Both paths now return the same body and headers, with a regression
    test that fails if they diverge again.
  - **`LUMIBASE_NEGATIVE_CACHE_TTL` was ignored on Cloudflare Workers.**
    `SchemaService` read `process.env`, which does not carry wrangler vars, so
    the TTL was always the 30s default and `0` could not disable tombstones on
    that runtime. The TTL is now resolved from the request env and threaded
    through `ItemServiceDeps` / `SchemaServiceDeps`.
  - **The tombstone sat in front of the hot path.** `getCompiled` probed the
    tombstone before the positive schema cache, so every lookup of a
    *real* collection paid a second cache round-trip — and that runs on every
    item list/detail/patch. Positive cache is checked first now; penetration
    traffic still never reaches Postgres.
  - **Half the tombstones were invisible in Prometheus.** Only the Delivery
    routes incremented `cache_negative_hits_total` /
    `cache_negative_writes_total`; collection-name tombstones did not, despite
    being wired. Both now report.
  - **Unbounded key material, plus a dead key.** Collection names bound the
    alphabet but not the length, so a long name minted a multi-KB Redis key —
    now clamped to 256 like slugs. The `neg:*:item:*` key and its `forget` call
    in `ItemService.create` are gone: nothing ever wrote that key (item-by-id
    reads are all authenticated, and tombstones are never served to credentialed
    requests), so each item create spent a Redis round-trip deleting something
    that never existed.

- **Studio flashed a full-page spinner when the API was down.** `GET
  /setup/state` kept auto-refetching on window focus/reconnect after a failure,
  and the error screen was not latched during manual retry, so an unreachable
  `api.lumibase.dev` looked like continuous refreshing.

- **Landing / sponsor rewards ([#296](https://github.com/khuepm/LumiBase/issues/296)):**
  `saveToDatabase()` in `apps/landing/src/lib/rewards.ts` was an exported no-op
  — its body held only a `// TODO: Implement database save` comment, so nothing
  a caller "saved" was ever written anywhere. The module also kept two
  independent in-memory `Map`s (one in the lib, one in the GitHub Sponsors
  webhook route), and `updateClaimStatus()` flipped `claimed` with no guard, so
  a token could be claimed twice. The module is now `src/lib/rewards/` behind a
  single `SponsorStore` interface: `InMemorySponsorStore` (default; dev/tests)
  and `D1SponsorStore` (Cloudflare D1, persistent). Claiming is atomic in both —
  D1 does it as one `UPDATE … WHERE reward_token = ? AND claimed = 0 RETURNING
  tier` compare-and-set — so N concurrent claims of a valid token yield exactly
  one success. The no-op `saveToDatabase()` and the unguarded
  `updateClaimStatus()` are gone; `createSponsor()` persists and `claimReward()`
  is the only claim path. The webhook's debug `GET` no longer lists reward
  tokens (they are credentials). No upgrade step: the landing app is a static
  export, the route handlers that use this live in `src/_api-routes-disabled/`,
  and persistence activates only when a `SPONSORS_DB` D1 binding is configured
  (see "Sponsor rewards store" in `apps/landing/README.md`). The `/rewards/claim`
  page that used to POST at this module was removed separately as dead,
  always-failing UI; the store now waits, correct, for the managed backend that
  removal note anticipated.

- **Deployment skills never had a KeyProvider.** The deployment skills
  (`triggerDeployment`, `listDeploymentTargets`, `listDeployments`,
  `getDeploymentStatus`) build a site-scoped `DeploymentService` from
  `db + siteId + keys`, but *no* `AISecureHarness` construction site passed
  `keys` — so every call failed closed with `DEPLOYMENTS_NOT_CONFIGURED`: the AI
  chat path and MCP endpoint (`routes/ai.ts`, `routes/mcp.ts`), the
  approval-execution path (an approved `triggerDeployment` resolved into a
  configuration error), and queued agent runs. All four now pass the runtime
  KeyProvider; `AgentRunWorkerDeps` gained an optional `keys: KeyProvider`,
  threaded from `runtime.keys` where the Node/Docker consumer is registered
  (`serve.ts`). Flow-driven deploys (`deploy:trigger`) were unaffected — the
  flow run environment already supplied `keys`.

- **Studio / Deployments page was unreachable.** `settings/deployments-page.tsx`
  shipped complete — targets list, deploy trigger, status polling, build logs,
  against the already-mounted `/api/v1/deployments` — but nothing linked to it:
  no route in `router.tsx` and no entry in the settings sidebar, so the whole
  feature was dead code from the client side. Registered
  `/settings/deployments` (plus the `/$adminPath/settings/deployments` variant)
  and added **Deployments** to the Integrations group of Settings. No API,
  schema, or setup change — the page is reachable as soon as Studio updates.

- **Security / mcp-server:** `cdc_subscription_replay` accepted its
  `subscription_id` as a bare `z.string()` and encoded it with
  `encodeURIComponent`, which leaves `..` intact — a crafted id reached
  `/cdc/subscriptions/../replay` and re-pointed the call at a sibling endpoint.
  The argument now uses `idPathSegmentSchema` + `encodePathSegment`. This is the
  same path-traversal / confused-deputy class closed in 0.13.x; the CDC tools
  landed afterwards and reintroduced it.

- **Shell version drift could recur — `version:sync` now covers `src-tauri`.**
  v0.24.1 existed only to hand-repair `apps/shell/src-tauri` metadata
  (`tauri.conf.json`, `Cargo.toml`, `Cargo.lock`) that v0.24.0 shipped stale,
  but the repair was a one-off edit: `scripts/sync-version.mjs` still swept
  `package.json` files exclusively, so the three Tauri files drifted again the
  moment the root version moved. They are now part of the sync (and of
  `version:check`, which gates the release), with the `Cargo.lock` rewrite
  pinned to the `lumibase-shell` entry so no third-party crate pin is touched.
  A file that stops exposing its version where expected is reported as a
  mismatch rather than skipped — silently syncing nothing is the failure mode
  this guards against. `tauri.conf.json` is what the desktop auto-updater
  compares against, so drift here ships a build that will not offer its own
  update.

- **CI: stale `apps/enterprise` gitlink broke the Scorecard workflow.** The
  submodule's `.gitmodules` entry was removed without removing the `160000`
  gitlink from the index, so `git submodule foreach` failed with `No url found
  for submodule path 'apps/enterprise'`. That aborted checkout in the one
  workflow using `persist-credentials: false` — Scorecard — which is why only
  that job was red. The orphaned gitlink is gone.

### Added — regression tripwires

- **Harness KeyProvider tripwire.** `ai-harness-keys-context.test.ts` locks the
  class rather than the four call sites: a source scan requires every
  `new AISecureHarness({…})` that wires real services to also pass `keys`
  (registry-only constructions, which never run a handler, are exempt), and a
  registry check asserts each deployment skill really does fail with
  `DEPLOYMENTS_NOT_CONFIGURED` without one — so the scan cannot pass vacuously
  if the guard moves. Companion behavioural test
  `agent-run-worker-keys.test.ts` drives a deployment skill through
  `processAgentRunJob` end to end. Same shape as the ItemService RBAC-context
  guard: a construction that silently degrades is caught at CI, not at runtime.
  DoD §2b gains a matching checklist line for background/queue workers.

- **Orphaned-page tripwire (Studio settings).** `settings/__tests__/deployments-page.test.tsx`
  locks the class behind the fix above rather than the single page: a source scan
  requires every `*-page.tsx` in `modules/settings/` to be referenced by
  `router.tsx`, and every sidebar `to:` target to have a matching route path.
  `deployments-route.test.tsx` complements it by driving the real route tree over
  a memory history, so "the URL resolves to the page and the nav link points at
  it" is asserted rather than assumed.

- **Path-traversal tripwire (mcp-server).** `path-hardening.wiring.test.ts`
  locks the class instead of the individual call sites: a source scan requires
  every `/${…}` path interpolation in `tools/*.ts` to go through
  `encodePathSegment`/`encodeMediaKey`, and a registry scan walks every
  registered tool and fails if an argument that reaches a path segment accepts
  `..`. Both halves are needed — encoding alone cannot neutralize `..`. The scan
  found the CDC gap above.

### Migrations

- **`0012_public_role_least_privilege`** — adds two `CHECK` constraints:
  `roles_public_least_privilege` on `lumibase_roles` and
  `policies_public_least_privilege` on `lumibase_policies`. Both pin
  `admin_access`/`app_access` (and `enforce_tfa` for policies) off for the
  `public` system key, so an elevation flag on the anonymous role cannot be set
  even by hand-written SQL or an import. The predicates use `is distinct from`
  rather than `<>` so they evaluate FALSE-or-TRUE — not NULL — for the many
  rows with a NULL `system_key`/`key`. Additive and non-destructive; no
  backfill. If an existing row already carries an elevated `public` role the
  `ALTER TABLE` will fail — clear those flags first, then re-run.

## [0.24.1] - 2026-07-21

### Version

- `v0.24.1`

### Date

- `2026-07-21`

### Highlights

- **Shell version alignment.** The Tauri desktop/mobile app (`@lumibase/shell`)
  `src-tauri` version metadata is brought in lockstep with the monorepo release,
  so the auto-updater compares against the correct version. (#287)

### Fixed

- **Shell version drift.** `apps/shell/src-tauri` (`tauri.conf.json`,
  `Cargo.toml`, `Cargo.lock`) lagged the `@lumibase/shell` package version; all
  are now synced to the monorepo release version. The `tauri.conf.json` version
  is the value the desktop auto-updater compares against, so keeping it in
  lockstep with the release avoids stale/incorrect update checks. (#287)

### Migrations

- None

## [0.24.0] - 2026-07-21

### Version

- `v0.24.0`

### Date

- `2026-07-21`

### Highlights

- **Unified Tauri 2 desktop + mobile app.** A native shell (`@lumibase/shell`)
  wraps the Studio SPA for desktop (signed auto-update) and mobile (Android/iOS),
  with hybrid bundled/remote asset delivery. (#171)
- **More LLM providers + read-only MCP insights.** NVIDIA and Vertex AI join the
  provider set, and the MCP server gains its first read-only insights tools. (#273, #274)
- **Security & abuse hardening.** GraphQL query cost limits, a per-IP brake on
  setup-complete, prototype-pollution blocking on `deep[]` query aliases, and a
  tighter AI-harness capability classification. (#278, #280, #276)

### Added

- **Unified Tauri 2 desktop + mobile shell** (`apps/shell`, `@lumibase/shell`).
  Thin native wrapper around the Studio SPA: desktop builds add signed
  auto-update; mobile builds target Android/iOS. Hybrid delivery bundles
  `apps/studio/dist` for instant/offline load and probes the remote Studio
  deployment on release builds. Adds `shell-check.yml` (Rust `cargo check`,
  desktop + Android) and `release-apps.yml` (multi-platform signed bundles via
  `tauri-action`). (#171)
- **GraphQL query cost limit + setup-complete per-IP rate brake** (`cms`). (#278)
- **Read-only insights tools for the MCP server** (Wave 1). (#274)
- **NVIDIA + Vertex AI LLM providers**, plus a MeiliSearch-on-AWS guide. (#273)
- **Idempotency-keys spec** (requirements, design, tasks). (#281)

### Fixed

- **`ci`:** Exclude `@lumibase/shell` from the root `turbo run build`. The
  shell's `build` script is `tauri build`, so `pnpm build` in the CI `checks`
  job attempted to bundle the Tauri desktop app on a runner without native GTK
  libraries (`glib-2.0` / `gobject-2.0`). The shell's native build stays covered
  by `shell-check.yml` and `release-apps.yml`; `pnpm -F @lumibase/shell build`
  remains available for local desktop builds. (#285)
- **`item-service`:** Block prototype-pollution via `deep[]` query aliases. (#280)
- **`ai-harness`:** Classify `createCdcSubscription` / `replayCdcSubscription`
  as control-plane capabilities. (#276)
- **`docs`:** Stop doc pages 404ing after hydration. (#282)

### Notes

- Ongoing en/vi documentation translation sync.

### Migrations

- None

## [0.23.0] - 2026-07-14

### Version

- `v0.23.0`

### Date

- `2026-07-14`

### Highlights

- **License changed to Apache License, Version 2.0.** `v0.22.0` remains the
  final MIT-licensed release; see Changed below.
- **Git integration (GitHub / GitLab).** Per-site repository connections with
  PR/CI tracking, GitOps reconcile, and opt-in preview environments.
- **Change Feed: schema-change capture + long-poll, plus a documented API/SDK
  surface.**
- **Visitor / pageview counting** and **extension signing + verify-everywhere**
  land as first-party modules.

### Added

- **Git integration (GitHub / GitLab).** Per-site repository connections with
  GitHub App / GitLab App or OAuth/PAT auth (tokens encrypted at rest). Tracks
  pull requests + CI, stores CI logs for replay, posts a
  `lumibase/content-validation` commit status, runs GitOps reconcile of
  `lumibase/intents.json` into content intents, records commit↔content
  provenance, and provisions opt-in ephemeral preview environments per PR. New
  `git-sync` agent role with conservative L1 autonomy. Studio: **Settings →
  Integrations → Git repositories**. Migration `0009_git_integration` is additive
  (`CREATE TABLE IF NOT EXISTS`, tables prefixed `lumibase_git_*` per ADR-010) —
  no backfill needed. Registry row #70.

  Optional env: `GITHUB_CLIENT_ID/SECRET`, `GITHUB_APP_ID/PRIVATE_KEY` (PKCS#8),
  `GITLAB_CLIENT_ID/SECRET`, `LUMIBASE_PUBLIC_URL`. Requires existing
  `ENCRYPTION_KEY` to manage integrations.
- **Change Feed API contract + SDK.** `apps/cms/openapi.yaml` now documents
  every `/cdc/events` and `/cdc/subscriptions/*` endpoint (schemas
  `EventEnvelope`, `ChangeFeedSubscription`, `ChangeFeedDelivery`, …), and
  `@lumibase/sdk` ships typed command resources — `readCdcEvents`,
  `listCdcSubscriptions`, `createCdcSubscription`, `updateCdcSubscription`,
  `deleteCdcSubscription`, `ackCdcSubscription`, `replayCdcSubscription`,
  `dispatchCdcSubscription`, `listCdcSubscriptionDeliveries` — with the
  matching `Cdc*` result/input types.
- **Change Feed captures schema changes + long-polls.** The outbox gained a
  `resource` discriminator (migration `0008_cdc_resource_column`, default
  `item`), so collection/field DDL now emits `collections.*` / `fields.*`
  events alongside `items.*` (envelope `type` is `<plural-resource>.<operation>`;
  schema payloads are stored verbatim — masking stays item-only). `GET
  /cdc/events` accepts `?wait=<seconds>` (≤25) to long-poll: the server holds an
  empty first read until an event arrives, cutting idle polls. `settings.*`
  capture, realtime WS fan-out, consumer-group parallelism, inbound/two-way
  sync, and outbox partitioning are specced in `.kiro/specs/cdc-feed-roadmap/`.
- **Visitor / pageview counting (`lumibase-pageview-counter`).** Built-in
  pageview module with four per-site strategies (`db-rollup` default,
  `hot-counter`, `cdc`, `hll`), selectable via the `pageviews` settings key. Adds
  an atomic counter to the runtime (`CacheProvider.increment`; Redis `INCRBY` on
  Docker, a new `PageviewCounter` Durable Object on Cloudflare) plus a public
  beacon `POST /api/v1/pageviews/:site_id/hit` and authenticated
  `GET /api/v1/pageviews/stats`. Attribution is consent-gated (`analytics`) and
  privacy-preserving (salted visitor hash, never a raw IP). Counters flush to
  `lumibase_pageview_daily` every 5 minutes.
- **Extension signing + verify-everywhere.** Detached Ed25519 signatures are now
  verified at every install/load path (marketplace install, generic CRUD, the
  dynamic endpoint mount, hook dispatch) — official `lumibase-*` extensions are
  fail-closed. New `lumibase_publisher_keys` registry (DB overrides env for
  `official`/`revoked`), server-derived `isOfficial`, and a signing CLI
  (`@lumibase/extension-cli`: `keygen`/`sign`/`verify`). Official extensions with
  `autoInstall`/`enabledByDefault` are installed during setup / on site-create.

### Changed

- **Project license updated to the Apache License, Version 2.0 (from MIT),
  effective this release.** `v0.22.0` is the final MIT-licensed release; no
  further `0.22.x` patch will be issued under MIT. `LICENSE` and the
  publishable packages' `package.json` (`create-lumibase`, `@lumibase/sdk`,
  `@lumibase/mcp-server`, `@lumibase/extension-sdk`) now declare
  `Apache-2.0`.

### Fixed

- **Release Docker image could lose its arm64 variant.** `release.yml`
  (amd64-only, no QEMU) and `docker-publish.yml` (multi-arch) raced to push
  the same semver tag; the amd64-only build could win and clobber the
  multi-arch manifest (forcing Rosetta on Apple Silicon). `release.yml` now
  builds `linux/amd64,linux/arm64` via QEMU; `docker-publish.yml` only
  publishes `edge` from `main`, so semver/`latest` tags come solely from
  `release.yml`.

### Notes

- Docs: anti-abuse mechanisms & best practices guide, OpenAPI setup-endpoint
  documentation, and a data-import guide.

### Migrations

- `0008_cdc_resource_column`, `0009_git_integration`, `0010_pageviews`,
  `0011_extension_signing` — all additive (`CREATE TABLE IF NOT EXISTS` /
  `ADD COLUMN IF NOT EXISTS`, all defaulted). No data backfill required.

### Upgrade steps

- **Cloudflare only:** deploy the new `PAGEVIEW_COUNTER` Durable Object binding +
  DO migration `tag="v2"` (`new_sqlite_classes`) and the added `*/5 * * * *` cron
  trigger (already in `wrangler.toml` for every env). Missing the DO binding
  degrades `hot-counter`/`hll` to `db-rollup` (fail-soft).
- **For official extensions to verify on an existing instance:** set
  `MARKETPLACE_PUBLIC_KEYS` to include the official key (`lumibase-official-v1`)
  and run setup key-seed / a one-time reconcile. `LUMIBASE_EXT_SIGNATURE_POLICY`
  defaults to `require` (set `warn` to soften third-party enforcement).
- **For Git integration:** set `ENCRYPTION_KEY` (if not already) plus the
  provider env vars above to enable connecting repositories.

## [0.22.0] - 2026-07-12

### Version

- `v0.22.0`

### Date

- `2026-07-12`

### Highlights

- **CDC Change Feed (Phases A–H).** Outbox capture, pull API, dispatcher,
  extension integration, retention, and Studio surface — plus skills/MCP
  coverage. The change-data-capture pipeline lands end to end (#244).
- **Realtime studio co-editing, hardened.** A read-gated, filterable realtime
  plane: subscribe is permission-scoped and fail-closed, broadcasts are
  signal-only (no row data on the wire), and the item editor shows a live
  co-editing warning (#249).
- **Security hardening pass.** Settings writes admin-gated with secret reads
  redacted, external-JWT DoS guards + denial/issuer auditing, scheduled-release
  publishes now audited, and an out-of-scope findings backlog wired into the
  Definition of Done (#251).
- **v1 readiness groundwork.** Golden-path E2E gate + dependency-audit in CI,
  "Upgrading to 1.0" runbook, SECURITY.md, and the versioning policy — staging
  the remaining work before the v1.0.0 tag (#243, #239).

### Security

- **Realtime subscribe is read-gated and filterable.** A studio session could
  previously subscribe to any collection name and receive change signals for
  collections it had no `read` grant on (metadata leak: which collections
  change, when, and which item ids). The studio realtime ticket now embeds the
  collections the principal can `read` (computed by PermissionService at ticket
  issuance — admin bypass gets `*`), and the hub rejects any other `subscribe`
  with `SUBSCRIBE_FORBIDDEN`, fail-closed on a missing/empty allowlist. The
  `subscribe` message also accepts an optional Directus-style `filter`,
  evaluated server-side per subscription over the event envelope
  (`collection`/`action`/`itemId` — the wire is signal-only, so row data is
  never filterable or leakable).
- **Scheduled release publishes are now audited.** The scheduler sweep
  published due releases without writing any audit row — only manual publishes
  were recorded. The sweep now writes the same `release_published` /
  `release_partially_published` / `release_publish_failed` vocabulary
  (shared helpers, counts-only metadata) with `trigger: 'scheduled'`.

- **Realtime studio broadcasts are signal-only.** An item mutation used to
  fan out the full `row.data` to every studio session subscribed to the
  collection, without re-checking that session's read grant or field mask —
  a client could read row content (including masked fields) straight off the
  WebSocket. The broadcast now carries only the change signal
  (`collection`/`action`/`itemId`, `payload: null`); the Studio client
  re-fetches through the permission-enforced `/items` API, so field masking and
  row RBAC apply by construction and no row content crosses the wire.
- **External JWT auth: DoS guards + denial/issuer auditing.** The verifier now
  rejects an oversized bearer (`> 8192` chars) before parsing it and caps the
  role-claim list it resolves (`≤ 50`), bounding attacker-controlled parse/query
  work. Denied external authentications now write an `external_auth_denied`
  audit row (classification code only — never the token, claims, or reason), and
  issuer create/update/delete write `external_issuer_*` audit rows.

- **FK dependent-records now enforce the caller's RBAC.** The
  `POST /api/v1/items/:collection/:id/resolve-dependents` and
  `GET …/dependents` endpoints previously ran the batch `set_null` / `reassign`
  / `delete` and the preflight report without the caller's permission context —
  any authenticated tenant member could clear, reassign, or delete records in a
  collection they had no `update`/`delete` grant on, and read dependent ids they
  could not otherwise see. The resolve path now gates each action against
  `update`/`delete` on the dependent collection (403 `FORBIDDEN`), scopes batch
  writes to the caller's row-level grant, delegates deletes through a
  permission-carrying `ItemService`, and the preflight requires `read` on the
  target and only samples rows the caller may read. A source-independent
  tripwire (`dependents-service-rbac.test.ts`) locks the gate, and Definition of
  Done §2c gains a rule for request-path services that delegate to `ItemService`
  or write content tables directly. No schema or setup change.

- **`/api/v1/settings` writes are now admin-only.** `POST /api/v1/settings` and
  `DELETE /api/v1/settings/:key` were open to any authenticated site member,
  letting a non-admin overwrite arbitrary settings keys (including
  `upload_policy` and `media.signedTransform`) and bypass the admin gates on
  dedicated config endpoints. Both now require `requireSiteAdmin`; reads stay
  open because non-admin editors legitimately read keys like `locales`.
- **Settings reads redact secret-bearing fields.** `GET /api/v1/settings` and
  `/:key` previously returned raw values including secrets such as
  `media.signedTransform.secret`. Secret-named fields (secret/token/password/
  apiKey/…) are now redacted (`[redacted]`) on read for every caller; code that
  needs the real value reads it directly from the DB, not this HTTP endpoint.

### Performance

- **Trusted external-JWT issuers are cached.** `getTrustedIssuers` queried the
  DB on every bearer-token request; it now reads through `runtime.cache`
  (`auth:issuers:<siteId>`, TTL 60s) and issuer create/update/delete drop the
  key, so config changes apply within the TTL bound.

### Added

- **Change Feed (CDC Extension Integration).** First-party transactional
  outbox + relay over content mutations: `lumibase_cdc_change_events` /
  `_subscriptions` / `_deliveries` (migration `0007_cdc_change_feed`, RLS
  site-isolated), cursor-paginated `GET /api/v1/cdc/events`, HMAC-signed
  webhook dispatcher with retry/dead handling, sandboxed extension
  subscribers (`defineCdcSubscriber`, manifest capability
  `cdc:subscribe:<collection>`), retention + replay, Studio → Settings →
  Change Feed panel, five governed AI skills and MCP tools.
  **Upgrade note:** two new capability strings exist — `cdc:subscribe`
  (read the feed / ack) and `cdc:manage` (AI-skill subscription
  management). Admin roles satisfy them implicitly (`adminAccess`
  wildcard); grant them explicitly only for narrow integration tokens.
  `deleteCdcSubscription` is control-plane → HITL below autopilot.
  Feed is off-by-default per site (`cdc_feed.enabled` or first active
  subscription turns it on). No backfill: three new empty tables.
- **Registry-numbering tripwire (`pnpm registry:check`).** A CI check
  (`scripts/check-registry-numbering.mjs`, wired into the CI `checks` job) fails
  the build when the Setup Impact Registry `#` column contains a duplicate —
  mechanizing the Definition of Done §2 uniqueness rule per §6 ("cơ giới hóa"),
  replacing the manual `grep`.
- **Out-of-scope findings backlog + Definition of Done §7.** A single place
  (`.kiro/steering/out-of-scope-backlog.md`) to log vulnerabilities, bugs, and
  follow-up tasks discovered while working a PR but outside its scope, so they
  are not lost after merge. DoD §7 makes logging them a required review step.

### Fixed

- **`build-release-manifest.mjs` is now idempotent.** Regenerating
  `apps/docs/public/releases.json` on a plain `docs:build` no longer dirties the
  working tree: editorial fields (`migrationWarning`, `minimumSafeUpgradeVersion`)
  and `releaseDate` are preserved from the committed manifest unless explicitly
  overridden (env var, or a matching CHANGELOG heading for the date). This also
  fixes a latent bug where a deploy build could clobber a hand-set editorial
  value back to its default.

### Changed

- **Setup Impact Registry `#` column deduplicated.** Parallel branches had kept
  picking "the next number" independently, leaving many collisions (#16/#20/#21
  through #38). Colliding rows were renumbered to fresh ids (45–68), keeping the
  occurrence that other rows cite by number so cross-references stay valid.

### Migrations

- `0007_cdc_change_feed` — Change Feed outbox/capture tables (additive,
  idempotent). No destructive changes.

## [0.21.0] - 2026-07-08

### Version

- `v0.21.0`

### Date

- `2026-07-08`

### Highlights

- **Self-service auth realms (PR #130).** Subscriber registration, email
  verification, password recovery, rotating refresh tokens, per-realm session
  TTLs, and SDK silent auto-refresh — with server-side role resolution and
  audience-pinned tokens. See ADR-011 and the Security section below.
- **Cloudflare Pages deploys repaired.** The Pages pipeline had been failing
  since v0.18.0. The `apps/marketplace` submodule is now decoupled from the
  pnpm workspace and built standalone (authenticated with a PAT), the docs
  deploy verification matches the current prerendered-404 SPA design, and the
  release checkout no longer aborts on private sibling submodules. See Fixed.

### Added

- **Self-service auth realms.** Subscriber registration (`/auth/register`) with email verification (`/auth/verify-email`, `/auth/resend-verification`), password recovery (`/auth/forgot-password`, `/auth/reset-password`), and an admin primitive to grant subscribers `read` on collections (`/api/v1/users/subscriber-access`). Tokens carry a per-realm `aud` (`studio`/`frontend`); `withStudioAccess` hard-rejects frontend tokens. See ADR-011.
- **Per-realm session TTLs.** Separate access-token lifetimes for staff vs subscribers (`STUDIO_SESSION_TTL` `12h` / `FRONTEND_SESSION_TTL` `30d`).
- **Rotating refresh tokens** (new table `lumibase_refresh_tokens`, migration `0005`). Silent renewal via `/auth/refresh`, `/auth/logout`; one-time-use rotation with family-wide reuse detection; tokens stored only as sha256. Per-realm refresh TTL (`STUDIO_REFRESH_TTL` `30d` / `FRONTEND_REFRESH_TTL` `90d`). Delivered as an `httpOnly` cookie **and** in the body.
- **Cross-domain refresh cookie** config (`REFRESH_COOKIE_SAMESITE`/`REFRESH_COOKIE_DOMAIN`/`REFRESH_COOKIE_SECURE`) with a CSRF brake (`X-LumiBase-Refresh` header required for cookie-sourced refresh/logout).
- **Authenticated account self-service:** `POST /api/v1/me/change-password` and session management (`GET`/`DELETE /api/v1/me/sessions[/:id]`).
- **Hourly prune** of expired refresh tokens on the existing audit-rotation cron (Workers `scheduled` + Node `node-cron`).
- **SDK silent auto-refresh.** `createLumiClient` accepts `refreshToken` + `onTokensRefreshed`; a 401 transparently refreshes and retries once (parallel 401s coalesce into one refresh). Studio wires this end to end (login persists the refresh token, logout revokes it server-side).

### Security

- **Public `/auth/register` is safe by construction** (supersedes the admin-only stopgap from #190): the endpoint is intentionally unauthenticated self-service, but the role is resolved **server-side** to a zero-privilege `subscriber` (`appAccess=false`, `adminAccess=false`) — the request body can never choose a role — and the account starts `invited` until email verification. Per-IP rate-limited and anti-enumeration (uniform `202`).
- **Password change/reset kills every outstanding session:** both handlers stamp `users.password_changed_at` (migration `0006`), bump `tokenVersion` (so all prior access JWTs die immediately, CWE-613/620), and revoke all refresh tokens. A reset token whose `iat` predates `password_changed_at` is rejected → single-use reset links (review finding H1).
- **Global unique email** (review finding H3): unique index on `lower(email)` (migration `0006`) closes the check-then-insert registration race that could create duplicate accounts for one email; registration maps the constraint violation to the same generic `202`.
- **Atomic refresh-token rotation** (review finding M1): rotation claims the row with a conditional `UPDATE ... WHERE revoked_at IS NULL`, so two concurrent `/refresh` calls can no longer both succeed — the loser is treated as reuse and the family is revoked.
- **Session Bearer verifier pins audience** (review finding M5): `verifyCustomJwt` requires `aud ∈ {studio, frontend}`, so a single-purpose `email-verify`/`password-reset` JWT can never be replayed as a session token even if its claim shape changes.
- **`/auth/refresh` re-checks tenant membership + recomputes realm** (review finding M4): a user removed from the site, or whose role lost `appAccess`, no longer keeps minting stale-audience access tokens. Renewed access JWTs embed the current `tokenVersion`.
- **`lumibase_refresh_tokens` under RLS** (review finding M6): added to `rls-policies.sql` `site_isolation` alongside the other tenant tables.

### Notes

- Run `pnpm -F @lumibase/database migrate` to apply migrations `0005` (adds `lumibase_refresh_tokens`) and `0006` (adds `users.password_changed_at` **and** the unique `lower(email)` index). Migration `0006` fails if the `users` table already contains case-insensitive duplicate emails — de-duplicate first; see the migration header. No other backfill required.
- **Known limitations (tracked follow-ups, not fixed here):** per-IP rate limiting relies on `LUMIBASE_TRUSTED_PROXIES` being configured (and, off Cloudflare, a wired remote-address resolver) — the same limitation the login-guard already carries (review finding H2); refresh rotation grants a fresh TTL per hop with no absolute session cap (M2); the refresh cookie is one host-scoped name across tenants on a shared host (L2). See `docs/en/security/user-management.md`.

### Fixed

- **Cloudflare Pages deploys (broken since v0.18.0).** Four defects kept the
  Pages pipeline red:
  - `apps/marketplace` (a private `lumibase-ai/marketplace` submodule) is now
    **decoupled from the pnpm workspace** (`!apps/marketplace`) and built
    standalone (`pnpm install --no-frozen-lockfile --ignore-workspace`), so the
    root `--frozen-lockfile` install no longer breaks when the submodule is
    present. It is versioned/released independently and dropped from
    `version:sync`.
  - The submodule clone now authenticates with the `MARKETPLACE_SUBMODULE_TOKEN`
    PAT (the runner's `GITHUB_TOKEN` cannot read another org's repo).
  - `release.yml` no longer uses a blanket `submodules: true` checkout, which
    aborted on the private `enterprise`/`extensions` submodules; it inits only
    the marketplace path.
  - The docs deploy verification now asserts the current design — an unmatched
    deep-link serves the prerendered `404.html` SPA shell (HTTP 404 + shell
    body) — instead of the removed `/* /index.html 200` catch-all.

### Migrations

- `0005_refresh_tokens.sql` — adds `lumibase_refresh_tokens` (rotating refresh
  tokens, under RLS).
- `0006_password_changed_at_and_email_unique.sql` — adds
  `users.password_changed_at` and a unique index on `lower(email)`. **Fails if
  the `users` table already contains case-insensitive duplicate emails —
  de-duplicate first** (see the migration header). Apply with
  `pnpm -F @lumibase/database migrate`.

## [0.20.0] - 2026-07-08

### Version

- `v0.20.0`

### Date

- `2026-07-08`

### Highlights

- **Backend + SDK gap-closing across 7 specs.** Content-versioning,
  presets, Visual Flow Builder operations/triggers, translation-memory,
  image-transform, realtime, and insights now have matching HTTP routes and
  `@lumibase/sdk` client methods (see Added).
- **High-load & cache readiness.** Delivery API HTTP caching, opt-in list
  totals, request body-size limits, immediate permission-cache invalidation,
  debounced API-key `lastUsedAt`, and a process-cached setup-complete check.
- **Marketplace deploy fix.** The `apps/marketplace` submodule URL was
  rewritten from SSH to HTTPS so CI can clone it, unblocking the Cloudflare
  Pages `lumibase-marketplace` deploy that failed during the `v0.19.0` run.

### Added

- **Delivery API HTTP caching.** `GET /api/v1/deliver/page/:site_id/:slug`
  now emits `Cache-Control: public, s-maxage=…, stale-while-revalidate=…`,
  a weak `ETag`, and `Vary: X-Lumi-Site` for credential-less requests, and
  answers `If-None-Match` with `304` from a single content-fingerprint query
  (no section hydration). Requests carrying `Authorization` get
  `private, no-store`. Tunable via `LUMIBASE_DELIVER_SMAXAGE` (default 60)
  and `LUMIBASE_DELIVER_SWR` (default 300).
- **Opt-in list totals.** `GET /api/v1/items/:collection?meta=none` skips the
  `count(*)` aggregate and omits `meta.total` for cheaper feed/infinite-scroll
  reads. Default (`meta=total_count`) is unchanged; the `@lumibase/sdk`
  `readItems` gains a matching `meta` option.
- **Request body-size limits.** Caddy caps request bodies (10 MB API, 50 MB
  media uploads); the app also rejects oversized JSON bodies with `413`
  (`LUMIBASE_MAX_JSON_BODY`, default 1 MiB) as defense-in-depth.
- **Image-transform presets.** Shared `TransformDsl` contract in
  `@lumibase/shared`, a `lumibase_transform_presets` table, site-scoped
  `/api/v1/transform-presets` CRUD (media-permission gated), on-the-fly
  delivery transform via `GET /media/:key?preset=|?width=&…` (302 to the
  runtime image URL; no-param path unchanged), and an SDK `mediaUrl` builder.
- **Content-version, preset, and translation-memory SDK methods.** `versions`
  (list/create/get/update/delete/compare/promote), `presets`
  (getEffectivePreset/listBookmarks/saveUserView/create/update/deleteBookmark),
  and `tm` (listTm/upsertTm/updateTm/deleteTm/lookupTm/translate) matching the
  route contracts.
- **Preset resolution service.** `PresetService` with role-chain resolution
  (precedence user > role-chain > global, cycle-guarded) plus
  `GET /api/v1/presets/effective` and `/bookmarks`, with scope-ownership RBAC
  on write.
- **Flows operations registry & triggers.** `GET /api/v1/flows/operations`
  feeds the editor palette and graph validation; `validateGraph` is enforced
  on `POST`/`PATCH`; webhook trigger (`POST /:id/trigger`, constant-time
  token) with run detail (`GET /:id/runs/:runId`); and event-trigger dispatch
  matching item mutations to active event flows.
- **High-Load & Cache Readiness specification** (Phase 0–P2) added to the
  docs.

### Changed

- **Permission cache invalidation now takes effect immediately.** Compiled
  permission bundles are keyed by a per-site version pointer
  (`perm:{site}:v{n}:{principal}`); role/policy/permission/API-key/membership
  mutations bump the pointer so a revoked grant stops applying at once instead
  of lingering for the 60s TTL (which remains as a safety net). Fixes the
  previously dead `PermissionService.invalidate()`.
- **API-key `lastUsedAt` writes are debounced.** An API-key-authenticated
  request refreshes the last-used timestamp at most once per
  `LUMIBASE_APIKEY_TOUCH_INTERVAL` seconds (default 60), off the response path,
  instead of issuing an `UPDATE` on every request.
- **Setup-complete check is process-cached.** The per-request bootstrap-admin
  lookup in `requireSetupComplete` is cached (permanently once initialized,
  5s TTL while uninitialized), removing a DB round-trip from every
  authenticated request.

### Fixed

- **Marketplace Pages deploy.** Rewrote the `apps/marketplace` submodule URL
  from `git@github.com:` to `https://github.com/` so the release workflow can
  clone it on CI, and enabled submodule checkout for the Pages-apps job. This
  fixes the `ENOENT apps/marketplace/out` failure from the `v0.19.0` release
  run.

### Notes

- Added the `v1.0.0` release-criteria checklist under `.kiro/steering/`.
- Documentation index and English/Vietnamese i18n translations synced.

### Migrations

- `packages/database/drizzle/0004_transform_presets.sql` — creates the
  additive `lumibase_transform_presets` table (site-scoped, unique
  `(site_id, key)`). Backward-compatible; no data migration required.

## [0.19.0] - 2026-07-07

### Version

- `v0.19.0`

### Date

- `2026-07-07`

### Highlights

- **CWE Top 100 audit closed out.** The remaining 12 CWEs (of 78 applicable
  weaknesses) are now mitigated: credentialed CORS can no longer reflect a
  wildcard/arbitrary origin, the CDC fallback encryption key is gone (fails
  closed instead), AI-approval decide/reject is race-free, password strength
  is enforced uniformly, JWTs carry a revocable `token_version`, Cloudflare
  Access roles resolve from real site membership, a general per-principal API
  rate limiter is in place, and audit metadata redacts payload fields.
- **Visual Flow Builder triggers.** The flows engine now supports event
  (on content create/update/delete), schedule (5-field cron), and webhook
  triggers end to end, with a shared graph validator enforced on both the
  editor and the API; the Studio flow editor now persists the canonical graph
  (not raw ReactFlow shape) and drives its palette from the operation
  registry.
- **Marketplace community features.** Verified/trusted install badges,
  package download counting, idempotent upvotes, and a community submission +
  moderation flow.
- **Production routing fix.** The `v0.18.0` wildcard tenant route
  (`*.lumibase.dev/*`) was outranking Pages custom domains, breaking
  `docs.`, `studio.`, and `marketplace.lumibase.dev`; narrowed to
  `*.lumibase.dev/api/*` so Pages resolves everything else again.

### Added

- **Marketplace.** `feat(marketplace)` adds a `verified` badge (signature +
  publisher key + integrity hash, re-verified on install), download
  tracking (`GET /extensions/:slug/download`), idempotent upvoting
  (`POST`/`DELETE /extensions/:slug/vote`), and community submission +
  moderation (`POST /submit`, `GET /submissions`,
  `POST /submissions/:id/review`, gated by `extensions:configure`). The
  marketplace app has moved to a separate `lumibase-ai/marketplace` repo,
  mounted back in as a git submodule.
- **Visual Flow Builder — triggers (backend).** `feat(cms)` adds
  `GET /flows/operations` (operation registry as the palette/validation
  source of truth), a shared `validateGraph` gate on activate/patch
  (`GRAPH_DANGLING_EDGE` / `GRAPH_CYCLE` / `GRAPH_NO_ENTRY` /
  `GRAPH_UNKNOWN_OPERATION`), an event trigger fanned out from `ItemService`
  through a new `flow-events` queue, a dependency-free 5-field cron
  scheduler, and a webhook trigger authenticated by a per-flow token
  (constant-time comparison, credentials stripped from run input).
- **Visual Flow Builder — editor.** `feat(studio)` switches the flow editor
  to save/load the canonical graph shape (legacy ReactFlow graphs still
  load), drives the node palette from the operation registry (extension ops
  now appear automatically, via a new generic op node for undecorated
  operations), and surfaces `GRAPH_*` validation errors inline on the
  canvas.
- **Auto-deploy coalescing.** `feat(cms)` lets `DeploymentService.trigger`
  reuse an in-flight, same-target deployment within a configurable window
  instead of spawning one build per content event (manual triggers never
  coalesce); exposed as a `coalesceWindowMs` option on the `deploy:trigger`
  flow node.
- **Content-version SDK.** `feat(sdk)` adds
  `items(collection).versions.{list,create,get,update,delete,compare,promote}`
  with `ContentVersion`/`VersionCompare` types.
- **Dependency security gate.** Weekly Dependabot (npm + GitHub Actions,
  grouped minor/patch) and a CI `pnpm audit` job that fails the build on
  high/critical advisories.

### Changed

- **Enterprise app scaffold.** `apps/enterprise` is a standalone Hono Worker
  that depends on `@lumibase/*` packages as a one-way consumer (enterprise →
  core); it now lives in the private `lumibase-ai/enterprise-core` repo,
  mounted back in as a git submodule so its source is excluded from the
  public repo.

### Fixed

- **Production routing.** Scoped the tenant wildcard route from
  `*.lumibase.dev/*` to `*.lumibase.dev/api/*` — the broader pattern
  (shipped in v0.18.0 for free tenant subdomains) outranked every Pages
  custom domain on the zone and broke `docs.`/`studio.`/`marketplace.lumibase.dev`.
- **Security — SQL injection in materialize service (CWE-89).** Replaced
  `sql.raw()` string interpolation with Drizzle bind parameters and
  `sql.identifier()` for validated table names; the PL/pgSQL trigger body
  now fail-closes on embedded IDs that don't match a URL-safe pattern.
- **Security — observability disclosure (CWE-284/668).** `/health` now
  returns only overall status to anonymous callers (per-subsystem detail
  requires a valid `METRICS_TOKEN`), and `/metrics` enforces the token in
  every environment when configured (previously bypassed outside
  production).
- **Security — CORS (CWE-942).** `resolveCorsOrigin` no longer returns `*`
  or reflects an arbitrary origin with credentials; only an explicit
  `CORS_ALLOWED_ORIGINS` allowlist (or loopback outside production) is
  honored.
- **Security — CDC encryption key (CWE-321).** Removed the in-repo fallback
  encryption key; the CDC route factory now fails closed
  (`503 ENCRYPTION_KEY_MISSING`) when `ENCRYPTION_KEY` is unset.
- **Security — AI approval race (CWE-362/367).** Approval decide/reject is
  now atomic (conditional update + `.returning()`); a lost race surfaces as
  `409` instead of silently overwriting a concurrent decision.
- **Security — password policy (CWE-521).** A shared `PasswordSchema`
  (minimum 12 characters + complexity) is enforced uniformly at register,
  setup, and recovery, replacing an inconsistent `min(6)` at register.
- **Security — token revocation & Access roles (CWE-613/620/302).** JWTs now
  embed `token_version`; stale-versioned tokens are rejected, and the
  version bumps on password change/reset. Cloudflare Access identities now
  resolve to a real user + site-membership role instead of a hardcoded
  `admin` role.
- **Security — API rate limiting (CWE-400).** Added a general
  per-principal (user/API-key) or per-IP rate limiter on top of the
  existing auth/recovery limiters, configurable via `LUMIBASE_RATE_LIMIT_*`.
- **Security — audit log redaction (CWE-359).** The audit masker now
  redacts raw payload/content/body fields and truncates long free-form
  strings so item PII cannot land verbatim in the audit trail.
- **Security — dependency (GHSA-96hv-2xvq-fx4p).** Pinned `ws` to `>=8.21.0`
  via `pnpm.overrides` to close a high-severity DoS (memory exhaustion from
  tiny fragments), caught by the new audit gate on its first run.

### Notes

- A design spec for a Directus-style **Collection Preview** (iframe in the
  record editor, origin-allowlisted) was added under
  `.kiro/specs/` — no code shipped yet in this release.
- Routine dependency bumps: `react-dom`/`@types/react-dom`, `vitest` 3→4,
  `jsdom` 25→29, `tailwindcss` 3→4, `next` 15→16, `react-markdown` 9→10,
  `vite` 7→8, `@hono/node-server` 1→2, `eslint` 8→10, and several
  `actions/*` GitHub Actions version bumps.

### Migrations

- `0002_add_user_token_version.sql` — adds `lumibase_users.token_version`
  (default `0`, not null) for JWT revocation. Additive, idempotent.
- `0003_marketplace_votes_downloads.sql` — adds `lumibase_extension_votes`
  and three columns on `lumibase_extensions`
  (`download_count`/`submission_status`/`submitted_by`). Additive,
  idempotent; no RLS on the votes table by design (global, not site-scoped).

## [0.18.0] - 2026-07-06

### Version

- `v0.18.0`

### Date

- `2026-07-06`

### Highlights

- **Custom domains.** Sites can now provision their own custom domain via
  Cloudflare for SaaS — a new `site_domains` table, `client.domains` SDK
  resource, and a Studio Settings → Domains page cover request/verify/status
  end to end.
- **Translation Memory (TM).** The Studio content editor gains a translation
  mode with a TM suggest popover, backed by a new `tm.*` SDK namespace
  (`TmEntry`/`TmSuggestion`) for reusing prior translations across items.
- **Upload allowlist hardening.** Uploads are now governed by an
  admin-configurable, DB-backed allowlist with a picker UI, and the upload
  policy was extended to `/media` with tightened image/SVG validation.

### Added

- **Custom domain provisioning.** `feat(database)` adds `site_domains`;
  `feat(cms)` adds Cloudflare for SaaS-backed provisioning; `feat(shared,sdk)`
  adds domain schemas and the `client.domains` resource; `feat(studio)` adds
  the Domains settings page. Registered in the Setup Impact Registry (row 29).
- **Translation Memory UI.** `feat(sdk)` adds the `tm.*` namespace
  (`TmEntry`/`TmSuggestion` types); `feat(studio)` adds the suggest popover,
  translation mode, and a TM manager to the content editor.
- **AI crawler discoverability for docs.** Prerendered docs pages are now
  discoverable by AI crawlers.

### Changed

- **`/release` runbook.** Added Step 0 preflight & resume detection so a
  partially-completed release (version bumped but untagged, tag pushed but
  workflow incomplete, etc.) can be resumed from the correct step instead of
  re-run from scratch; the tag step now pins to the resolved release commit
  rather than assuming `HEAD`.

### Fixed

- **Docs hard-navigation.** Prerendered docs pages are now served directly on
  hard navigation instead of falling through the SPA catch-all rewrite.
- **Upload security.** Extended the upload policy to `/media` and hardened
  image/SVG upload validation.
- **Landing page.** Fixed a black square artifact around the section-header
  planet graphic on mobile.

### Migrations

- `0001_site_custom_domains.sql` — adds the `site_domains` table (additive,
  no breaking changes).

## [0.17.0] - 2026-07-03

### Version

- `v0.17.0`

### Date

- `2026-07-03`

### Highlights

- **`lumibase_` table namespace (breaking, fresh-install only).** Every system
  table is physically renamed to `lumibase_<name>` and the whole migration
  history is squashed into a single `0000_lumibase_init` — any table without
  the prefix is unambiguously user-created. The migrate runner refuses to run
  on a database carrying the pre-squash history, and collection names starting
  with `lumibase_`/`mat_` are rejected at the API.
- **Content Releases, external JWT auth, FK dependent-records, JSON field
  search, configurable save action** — the v0.14–v0.16 feature train lands on
  the new schema (their tables are prefixed and folded into the init).

### Changed

- **All system tables now carry a `lumibase_` prefix.** Every built-in table is
  named `lumibase_<name>` (e.g. `lumibase_users`, `lumibase_agent_runs`,
  `lumibase_releases`, `lumibase_push_subscriptions`) so the `lumibase_` namespace
  is reserved for the platform and any table without it is unambiguously
  user-created. Drizzle ORM code is unaffected (table `const` exports keep their
  names). See [ADR-010](docs/en/architecture/decisions/adr-010-lumibase-table-prefix.md).
- **Migration history squashed.** All legacy migrations (including the v0.14–v0.16
  additions: push subscriptions, content releases, save-default-preference,
  external-auth issuers) were collapsed into a single `0000_lumibase_init`
  generated from the schema; the schema now fully expresses the `shares` CHECK
  constraints and the `agent_approvals_veto_due_idx` partial index, and the
  Drizzle snapshots were regenerated clean (no drift).

### Fixed

- `rls-policies.sql`: fixed a pre-existing nested `$$` dollar-quote bug in the RLS
  `DO` block (the inner `CREATE POLICY` string now uses a `$pol$` tag) so the script
  applies via `psql` without a syntax error.

### Added

- **Content Releases.** Collate specific item revisions across collections into
  a named **Release** and publish them all at once — manually or scheduled for a
  date/time (à la Directus Releases). New `releases` + `release_items` tables and
  a `ReleaseService` exposed at `/api/v1/releases` (create / list / detail /
  patch / `:id/publish` / delete). Publish delegates to the item update path, so
  the editorial gate, validation, permissions and hooks all apply.
  `atomicityMode` is `all_or_nothing` (pre-flight all items, publish none if any
  is blocked) or `best_effort` (per-item outcomes). Scheduled releases publish
  via the shared `content-scheduler` tick (`sweepDueReleases`) — idempotent and
  `maintenanceWindow`-aware. Each `release_item` can pin a specific revision.
- **Configurable default save action.** The Studio content editor's post-save
  behavior is now configurable — `stay` (remain on the form), `return` (back to
  the list), or `create_new` — as a **per-user preference**
  (`users.preferences.saveAction`, set via the editor's split-button or
  `PATCH /api/v1/me/preferences`) that overrides a **site-wide default**
  (`sites.default_save_action`, set in Settings → Site). The hardcoded fallback
  is `stay`, matching the editor's previous behavior, so existing instances are
  unchanged until someone opts into another action.

- **External JWT authentication.** A site can trust JWTs issued by an external
  IdP (Okta, Entra, Auth0, Logto, Keycloak, Cloudflare Access…), verified against
  the issuer's public JWKS. New `auth_external_issuers` table + admin CRUD at
  `/api/v1/admin/auth/issuers`. The auth chain matches the token's `iss` to a
  trusted issuer for the site, verifies the signature + standard claims with the
  issuer's asymmetric-only algorithm allowlist, maps role claims to LumiBase
  roles (**default-deny** — never implicit admin), enforces a `siteId`-claim ==
  request-site gate, and optionally JIT-provisions the user. Fail-closed once an
  issuer matches; a token for an unknown issuer falls through to internal auth.

- **Foreign-key dependent-records handling.** Deleting an item that other records
  still reference (via a `restrict` relation) is now blocked with a structured
  **409 `DEPENDENT_RECORDS_EXIST`** instead of orphaning references. New
  `GET /api/v1/items/:collection/:id/dependents` (what references this item) and
  `POST …/resolve-dependents` (batch `set_null` / `delete` / `reassign`,
  transactional). The Studio editor shows a dialog to resolve each dependency
  group, then retries the delete. References live in JSONB so `onDelete` is
  enforced in the application layer — only `restrict` blocks; `set null`/`cascade`
  are never auto-applied on soft-delete. No schema migration (reuses `relations`).

- **Search inside JSON fields.** Item filters can now query **into** nested
  JSON/JSONB content. A dotted field key (`metadata.author.country`) addresses a
  nested path (compiled to `data #>> '{…}'`), and new operators `_json_contains`
  (`@>`), `_has_key`, `_has_any_keys`, `_has_all_keys` test JSON containment /
  key existence against the existing GIN index. Path segments are allow-listed
  (`[A-Za-z0-9_]`) and parameter-bound (injection-safe), with depth/clause
  limits. Purely additive — top-level keys and structural fields are unchanged;
  no schema migration. SDK `ItemFilterOp` exposes the new operators.

### Migrations

- **Breaking, fresh-install only — no upgrade path from a pre-prefix database.**
  The whole migration history — including this release's additions
  (`lumibase_releases` + `lumibase_release_items`, `lumibase_push_subscriptions`,
  `sites.default_save_action`, `lumibase_auth_external_issuers`) — is consolidated
  into the single `0000_lumibase_init`. Create the schema from scratch:
  `pnpm -F @lumibase/database migrate`, then apply
  `packages/database/migrations/rls-policies.sql`. An existing pre-prefix database
  must be dropped and recreated; for the Docker dev stack destroy the `pgdata`
  volume first:
  `docker compose -f docker/docker-compose.yml down -v && docker compose -f docker/docker-compose.yml up -d`.
  The migrate runner detects a database carrying the pre-squash migration history
  and refuses to apply (bypass with `FORCE_MIGRATE=true` at your own risk;
  `SKIP_MIGRATIONS=true` skips the boot-time migrate in Docker).

### Security

- **External JWT hardening:** see
  [docs/en/security/external-jwt-auth.md](docs/en/security/external-jwt-auth.md)
  for the threat model. `HS*`/`none` algorithms are rejected for external issuers
  (alg-confusion); raw tokens are never logged.

## [0.16.0] - 2026-07-03

### Version

- `v0.16.0`

### Date

- `2026-07-03`

### Highlights

- **Code-First Configuration (Config Manifest).** A site's schema configuration — collections, fields, relations, settings and webhooks — can now be exported, diffed and applied as a single declarative, version-controllable JSON manifest (`lumibase.config@v1`), enabling CI/CD and environment sync.
- **Auto-deploy from Flows.** New flow operations `deploy:trigger` and `deploy:status` complete the auto-deploy-on-content-change path promised by deployment integrations: an `event`-triggered Flow can deploy a target and branch on its status, with full provenance.
- **Security hardening.** Tenant membership is now enforced by middleware for user principals, dynamic extension dispatch is admin-gated again, `POST /auth/register` is fixed and fail-closed, and `/api/v1/flows` joins the control-plane backstop — all locked by a source-level tripwire suite.

### Breaking changes

- None. Collection names starting with `lumibase_` are now reserved (see Added), which only affects new create/rename attempts.

### Added

- **CMS / deployments:** Flow operations `deploy:trigger` and `deploy:status`,
  completing the auto-deploy-on-content-change path promised by deployment
  integrations (Req 5). A Flow with an `event` trigger can now deploy a target
  via `deploy:trigger` (`triggerSource='auto'`, linked to the flow run for
  provenance) and branch on `deploy:status`. Both reuse the shared
  `DeploymentService` — same encrypted-token, SSRF and audit guards as the
  manual API — and receive `db`/`siteId`/`keys`/`runId` from the flow run
  environment.
- **Code-First Configuration (Config Manifest).** Export / diff / apply a site's
  schema configuration — collections, fields, relations, settings and webhooks —
  as a single declarative, version-controllable JSON manifest
  (`lumibase.config@v1`) for CI/CD and environment sync. New admin-only endpoints
  `GET /api/v1/config/export` and `POST /api/v1/config/import` (with `dryRun`,
  `mode=merge|replace-managed|replace-all`, and an `allowDestructive` guard), plus
  a reworked `pnpm --filter @lumibase/cms config export|diff|apply` CLI (`diff`
  exits 1 when changes are pending, for use as a PR gate). Apply is transactional
  (all-or-nothing) and delegates schema mutation to the existing `SchemaService`;
  merge never deletes, replace-all is a full sync. Manifests carry no
  id/siteId/timestamps/secrets and round-trip losslessly. No schema migration —
  reuses existing tables. See
  [`docs/en/contributing/code-first-config.md`](docs/en/contributing/code-first-config.md).
- **CMS / schema:** the `lumibase_` collection name prefix is reserved for
  platform-owned tables (CDC/Firebase sync, internal config). Creating or
  renaming a collection to a `lumibase_*` name is rejected with `RESERVED_NAME`
  (HTTP 422). The guard lives in `SchemaService.ensureName`, so it applies
  uniformly to the schema builder routes and the AI harness `createCollection`
  skill; the collections route also validates early via Zod for client feedback.

### Changed

- **Definition of Done gains section 6 (DoD evolution):** a mandatory
  retrospective step — a bug fix must ask whether it should lock the whole error
  *class* with a tripwire, and a feature must ask whether it opens a new
  failure-mode/attack-surface warranting a new DoD rule; DoD changes land in the
  same PR. Makes the "learn from a bug, add a guard" loop (which produced 2b/2c)
  explicit instead of relying on reviewer memory.

### Security

- **Tenant membership enforcement** (ports open PR #184): new `withSiteMembership` middleware between `withAuth` and route handlers — a user principal must hold a `user_sites` membership for the site selected via `X-Lumi-Site`, closing cross-tenant access for authenticated principals. API keys stay site-matched by `withAuth`; local dev tokens, bootstrap users, and the Cloudflare Access admin flow keep their existing carve-outs.
- **Dynamic extension dispatch is admin-gated again** (ports open PR #152): restores the `adminOnly` guard on `extensionsRouter.all('/:name/*')` that a refactor had dropped, so non-admin principals can no longer execute endpoint extension bundles.
- **`POST /auth/register` fixed and fail-closed** (bug portion of open PR #130): the path was on the `withAuth` bypass list while the handler read the principal, so the route always crashed with 500; it now runs through the full auth chain, requires an admin principal (403 otherwise, even with no principal), and binds new users to the site's seeded `member` role id instead of the invalid literal `'member'` (an FK violation).
- **Flows are control-plane again:** `/api/v1/flows` is now in `CONTROL_PLANE_PATHS`
  so the admin-only backstop runs even if a flows route forgets its own guard —
  the same gap class as the historical `/api/v1/agent` omission, now that flow
  operations (`deploy:trigger`/`deploy:status`) mutate external deploy state. A
  tripwire assertion in `security-guards.wiring.test.ts` locks it.
- **Recurrence prevention:** source-level tripwire suite `apps/cms/src/__tests__/security-guards.wiring.test.ts` locks the guard-chain wiring, bypass lists, extension admin gate, and control-plane path coverage; new guide `docs/en/security/route-guards.md`; Definition of Done gains section 2c (route-guard security checklist).

### Notes

- **CI:** the Docker workflow now uses `env.NODE_VERSION` for `setup-node`, keeping the Node version consistent across CI workflows.

### Migrations

- None

## [0.15.0] - 2026-07-02

### Version

- `v0.15.0`

### Date

- `2026-07-02`

### Highlights

- **Realtime audience plane.** Realtime is now split into two planes: the existing admin/Studio plane and a new **audience plane** for end-user frontends. Frontends connect with short-lived audience tickets over a plane-aware WebSocket upgrade, subscribe to subject/channel addresses, and receive targeted fan-out from a plane-aware `SiteRoom`. A per-subject connection cap and audience shard resolver keep tenants isolated under load. A new `@lumibase/sdk` `AudienceClient` gives frontend apps a typed entry point, and a Node WebSocket hub backs the audience plane under the Docker dual deployment.
- **Cosmic design system.** The landing, marketplace, and docs surfaces adopt a shared cosmic design system — an orbital hero and product sections on landing, refreshed browse/detail pages on marketplace, and a cosmic dark theme for the docs viewer.
- **Security hardening.** `ItemService` construction is now funnelled through an RBAC-explicit factory so no call site can bypass permission context, and schema-admin routes are guarded against missing permission checks.

### Breaking changes

- None. All capabilities are additive.

### Added

- **Realtime / audience plane:** shared `audience-channels` protocol; runtime realtime provider abstraction (ADR-002); plane-aware `SiteRoom` with targeted fan-out; audience tickets + plane-aware WS upgrade; targeted publish via provider + notification inbox; Node WebSocket hub for the Docker dual deployment; per-subject connection cap + audience shard resolver.
- **SDK:** `AudienceClient` for frontend end-user realtime.
- **CMS:** admin backstop for control-plane skills on the MCP endpoint.

### Changed

- **Landing / marketplace / docs:** applied the cosmic design system — orbital hero and product sections (landing), browse and detail pages (marketplace), cosmic dark theme (docs viewer).
- **CMS:** `ItemService` construction routed through an RBAC-explicit factory.

### Fixed

- **CMS:** schema-admin routes now guarded against a missing permission check (regression test added).
- **Marketplace:** removed a no-op SEO self-replacement in `categoryLabel`.
- **SDK:** fixed strict-null handling in the `AudienceClient` test helper.

### Notes

- **Docs:** documented the audience plane and logged it in the Setup Impact registry; added English + Vietnamese runtime security guards reference docs (EN/VI parity); logged the `ItemService` RBAC guard as reviewed (n/a) in the Setup Impact registry.

### Migrations

- None

## [0.14.0] - 2026-07-02

### Version

- `v0.14.0`

### Date

- `2026-07-02`

### Highlights

- **Push notifications.** Operational agent events (HITL approvals, L3 veto-window stagings, agent incidents, run/goal status changes) now reach Studio operators over two transports: in-app realtime via the per-site `SiteRoom` Durable Object, and Web Push (VAPID, RFC 8291/8292) so operators are reached even with the tab closed. Both are best-effort and non-blocking; the Mission Control inbox poll remains the fallback. Includes a Settings → Notifications page (status, per-browser enable/disable, send-test) and a CLI connection tester.
- **Docs version badge.** The docs site header now shows the current release version, linking to that release's GitHub notes.
- **Path-traversal hardening.** Extends the prior items/collections/fields path-segment validation to every MCP tool that interpolates a dynamic segment into an API path — closing the same path-traversal / confused-deputy class across the shared CRUD factory, users/teams, API keys, access, agent, admin, relations, extensions, and settings tools.

### Breaking changes

- None. All capabilities are additive.

### Added

- **CMS / push notifications:** runtime-agnostic Web Push crypto (Web Crypto, no Node-only `web-push` dep); central `agent-notifications` broadcaster (in-app DO + Web Push fanout, prunes 404/410 endpoints); `SiteRoom` `notification` frame + publish path; `GET /api/v1/push/vapid-public-key`, `POST`/`DELETE /api/v1/push/subscriptions`, `GET /api/v1/push/status`, `POST /api/v1/push/test`; `push_subscriptions` table (migration `0039`) with RLS.
- **Studio:** push service worker + enrollment lib; notifications panel with realtime updates and enable/disable toggle; Settings → Notifications page (server status, per-browser controls, connect guide, send-test).
- **Tooling:** `apps/cms/scripts/push-test.mjs` CLI to verify a tenant's push connectivity without opening Studio; VAPID key generator script.
- **Docs:** version badge in the docs header (`__APP_VERSION__` build-time define); `features/push-notifications.md` guide with a Multi-tenancy section; `definition-of-done.md` gained a mandatory multi-tenant isolation checklist for new features.

### Changed

- **MCP server:** `registerCrud` and explicit endpoints across users-teams, api-keys, access, agent, admin, relations, extensions, and settings tools now validate ids/keys with `idPathSegmentSchema` and encode path segments; added `mediaKeySchema`/`encodeMediaKey` for multi-segment storage keys.

### Fixed

- **Security / mcp-server:** hardened tool path parameters and extended path hardening from items/collections/fields to all CRUD and explicit-endpoint tools (path-traversal / confused-deputy).
- **Security / mcp-server:** settings tools (`get_setting`, `upsert_setting`, `delete_setting`) switched from `encodeURIComponent` to `idPathSegmentSchema`, closing a residual traversal gap where `.`/`..` were not neutralized.

### Migrations

- **1 new schema migration (additive, idempotent):** `0039_push_subscriptions.sql` adds the site-isolated `push_subscriptions` table, guarded with `CREATE TABLE IF NOT EXISTS` so it re-runs safely and leaves existing installs untouched. RLS is applied via `packages/database/migrations/rls-policies.sql`. No data migration.
- Apply with `pnpm -F @lumibase/database db:migrate`.

## [0.13.0] - 2026-06-30

### Version

- `v0.13.0`

### Date

- `2026-06-30`

### Highlights

- **Deployment integrations.** Connect a site to Vercel, Netlify, or any HTTP deploy hook, then trigger and monitor deploys from Studio. Provider tokens are stored encrypted via the runtime `KeyProvider` (never plaintext), deploy targets and deployments are site-isolated with RLS, and incoming provider webhooks are signature-verified. Reuses the Flows/queue infrastructure with a status poller for in-flight deploys.
- **Cross-collection search.** Search now spans collections in a single query, with a reindex CLI, an SDK `search()` command (`SearchHit` / `SearchResponse` types), and a Vietnamese-aware analyzer. Studio gains a global command palette (Cmd/Ctrl+K).
- **Bracket-form filter params.** The items list route accepts bracket-form filter query params (e.g. `filter[field][_eq]=...`) end-to-end.

### Breaking changes

- None. All capabilities are additive.

### Added

- **CMS / deployments:** deployment-integrations service with Vercel, Netlify, and HTTP providers; encrypted token vault; status poller; webhook signature verification; two site-isolated tables with RLS.
- **CMS / search:** cross-collection search and a reindex CLI.
- **CMS / items:** accept bracket-form filter query params on the items list route.
- **SDK:** `search()` command plus `SearchHit` / `SearchResponse` types.
- **Studio:** Deployments settings page and a global command palette (Cmd/Ctrl+K) search.
- **AI skills:** deployment skills registered in the skill registry.
- **Docs:** deployment endpoints added to the OpenAPI spec; deployment-integrations feature guide; Next.js quickstart tutorial; EN/VI i18n CI workflow, contributing guide, and translation via Claude.

### Changed

- **Docs i18n:** translate with Claude instead of a third-party MT engine; sync EN/VI sources with version front matter.

### Fixed

- **Security / deployments:** verify provider webhook signatures and enable RLS on deployment tables.
- **Security / CMS:** guard agent-harness control-plane endpoints.
- **Security / Studio:** assert the studio client signal on agent API calls.

### Migrations

- **1 new schema migration (additive, idempotent):** `0038_deployment_integrations.sql` adds two site-isolated tables — `deployment_targets` and `deployments` — guarded with `CREATE TABLE IF NOT EXISTS` so it re-runs safely and leaves existing installs untouched. RLS for both tables is applied via `packages/database/migrations/rls-policies.sql`. No data migration. Back up your database before upgrading as a precaution.
- Apply with `pnpm -F @lumibase/database db:migrate`.

## [0.12.0] - 2026-06-28

### Version

- `v0.12.0`

### Date

- `2026-06-28`

### Highlights

- **Privacy & compliance suite.** A new data-rights toolkit covering consent management (GDPR Art. 7 / PDPD), a CCPA "Do-Not-Sell" `sale_share` consent type, personal-data export (GDPR Art. 15/20), account erasure / right-to-be-forgotten (GDPR Art. 17), data-retention pruning, restriction of processing (GDPR Art. 18), field-level data classification + redaction, and automated-decision transparency (GDPR Art. 22).
- **Email compliance.** One-click unsubscribe + a site-scoped suppression list (CAN-SPAM / ePrivacy) so suppressed recipients never receive commercial mail.
- **Directus-style Studio interfaces.** A broad set of new field interfaces — selection, hash, API autocomplete, presentation, relational drawer (create-new / add-existing), M2A builder, collection-item, field grouping with width layout, and map + tree-view interfaces.
- **Keyboard shortcuts.** A cross-platform keyboard-shortcuts system in Studio, plus Cmd/Ctrl+S save-and-stay in the webhook, email-template, and layout editors.
- **Tenant isolation hardening.** Media storage, search, and audit logs are now strictly scoped per tenant, closing cross-tenant exposure paths.
- **RBAC & security hardening.** Hardened permission evaluator, site-scoped CDC admin access, and secured CDC compose port bindings.

### Breaking changes

- None. All capabilities are additive.

### Added

- **CMS / data-rights:** consent management, `sale_share` (CCPA Do-Not-Sell) consent type, personal-data export, account erasure, data-retention pruning, restriction of processing, field data classification + redaction, and automated-decision transparency.
- **CMS / email:** unsubscribe endpoint + suppression list.
- **Studio:** Directus-style selection/hash/API-autocomplete/presentation interfaces, relational drawer, M2A builder, collection-item, field grouping + width layout + group interfaces, map and tree-view interfaces, API keys access page, cross-platform keyboard shortcuts, and Cmd/Ctrl+S save-and-stay editors.
- **Docs:** bilingual (EN/VI) user-rights & compliance documentation; data-map, data-residency, and DPA template; EN/VI i18n sync.

### Changed

- **RBAC:** hardened permission evaluator (added access-conflict property tests).
- **CI:** SPA deep-link 404 regressions are now caught at the Pages deploy gate.

### Fixed

- **Multi-tenancy:** scope media storage, search, and audit logs by tenant (cross-tenant exposure).
- **CDC:** bind CDC admin access to the selected site; secure CDC compose port bindings.
- **Auth:** initialize lazy GeoIP lookup before availability degradation in login anomaly checks.

### Migrations

- **3 new schema migrations (additive, idempotent):** `0035_user_consents.sql` (`user_consents`), `0036_email_suppressions.sql` (`email_suppressions`), and `0037_processing_restrictions.sql` (`processing_restrictions`), plus RLS policies for the new tables. New tables only — no data migration; `CREATE TABLE IF NOT EXISTS` lets them re-run safely. Back up your database before upgrading as a precaution.
- Apply with `pnpm -F @lumibase/database db:migrate`.

### Upgrade steps

1. Review the migrations above and back up your database.
2. Apply migrations: `pnpm -F @lumibase/database db:migrate`.
3. Deploy the `v0.12.0` image or Cloudflare Worker release.
4. Verify `/health`, the new data-rights/consent endpoints, the email unsubscribe flow, and that media, search, and audit logs return only the active site's data.

## [0.11.0] - 2026-06-22

### Version

- `v0.11.0`

### Date

- `2026-06-22`

### Highlights

- **Insights dashboards.** New `dashboards` + `panels` model and `/api/v1/insights` API with a Studio UI to compose metric/query panels per site.
- **Content versioning.** Named, parallel draft branches of an item (`content_versions`) with a content-version service and Studio management UI — diff/compare and promote without touching the live record.
- **Translation Memory management.** Backend + shared schemas + Studio UI to curate TM entries (review/edit/lookup) on top of the existing `/api/v1/tm` pipeline.
- **Tenant-scoped search.** Search is now isolated per tenant (per-site index names), the indexing queue is processed by a dedicated worker, and runtime exposes an index-settings API — closing cross-tenant search leakage.
- **Visual flow builder groundwork.** Shared `flow-graph` schema for the upcoming Studio flow builder.
- **Docs i18n.** EN/VI documentation sync tooling + CI workflow and MT engine.

### Breaking changes

- None. All capabilities are additive.

### Migrations

- **2 new schema migrations (additive, idempotent):** `0033_insights_dashboards.sql` (`dashboards`, `panels`) and `0034_content_versions.sql` (`content_versions`). New tables only — no data migration; `CREATE TABLE IF NOT EXISTS` + duplicate-object guards let them re-run safely. Back up your database before upgrading as a precaution.
- Apply with `pnpm -F @lumibase/database db:migrate`.

### Added

- **CMS:** `/api/v1/insights` (dashboards + panels), insights service; content-version service; tenant-scoped search (`search-document`, `content-indexing-worker`) + index settings API in `@lumibase/runtime`.
- **Shared:** `insights`, `translation`, `flow-graph`, and `diff` Zod schemas.
- **Studio:** UI for insights dashboards, content versions, and Translation Memory management.
- **Tooling:** EN/VI docs sync (`scripts/docs-i18n/*`) + `docs-i18n-sync` workflow; npm-publish enabled for `@lumibase/mcp-server`, `@lumibase/sdk`, `@lumibase/extension-sdk`.

### Changed

- Search index names are tenant-scoped; the indexing queue is drained by a worker rather than inline.

### Upgrade steps

1. Review the migrations above and back up your database.
2. Apply migrations: `pnpm -F @lumibase/database db:migrate`.
3. Deploy the `v0.11.0` image or Cloudflare Worker release.
4. Verify `/health`, the new `/api/v1/insights` endpoint, content-version + TM Studio pages, and that search returns only the active site's results.

### Rollback notes

- Roll back the application by redeploying the previously known-good CMS image tag (`v0.10.0`).
- The new tables are additive; rolling back the app does not require dropping them. Restore from the pre-migration backup only if you must reverse the schema.

## [0.10.0] - 2026-06-22

### Version

- `v0.10.0`

### Date

- `2026-06-22`

### Highlights

- **MCP is now the base surface for every feature.** Model Context Protocol coverage was expanded from collections/fields/items to the **entire** LumiBase Content OS, across both MCP surfaces:
  - **Standalone server (`@lumibase/mcp-server`)** — the published `lumibase-mcp` stdio server now exposes ~80 tools spanning relations, RBAC (roles, policies, permissions, API keys, bulk access export/import), users & teams, content intents, flows, webhooks, presets, settings, translations + translation memory, search, media (metadata), site activity/health/metrics, backup/restore, materialized collections, extensions, and the marketplace. Every destructive tool (`delete_*`, `revoke_*`, `remove_*`, `detach_*`, `restore_backup`, `rotate_api_key`, `apply_access_import`) requires an explicit `confirm: true`.
  - **Governed endpoint (`/api/v1/mcp`)** — new HITL/autonomy-gated skills for relations, RBAC roles/policies, content intents, flows, plus identity & config (API keys, users, teams, settings/translations/webhooks, extensions), executed through the existing `AISecureHarness` (kill switch → capability → autonomy L0–L4 → veto window → approval). Writes/deletes are forced dangerous; `deleteRole`, `deletePolicy`, `deleteRelation`, `revokeApiKey`, and `removeUser` are hard-capped at L2 (never autopilot).

### Added

- **MCP (standalone):** new tool modules — `relations`, `access` (roles/policies + bulk export/import/conflict checks), `api-keys`, `users-teams`, `content-config` (presets/settings/translations), `translation-memory`, `webhooks`, `agent` (intents/flows), `search-media`, `ops`, `admin` (backup/restore + materialize), `extensions` (+ marketplace). Shared `crudModule` factory + helpers; `tools/index.ts` aggregator; client gained generic `delete<T>`, root-text (`/health`, `/metrics`) and raw NDJSON (`backup`/`restore`) helpers; vitest test suite.
- **MCP (governed):** governed skills for relations, RBAC roles/policies, content intents and flows, plus identity & config — API keys (`listApiKeys`/`createApiKey`/`rotateApiKey`/`revokeApiKey`), users (`listUsers`/`inviteUser`/`updateUser`/`removeUser`), teams (`listTeams`/`createTeam`/`deleteTeam`/`addTeamMember`/`removeTeamMember`), config (settings/translations/webhooks list+CRUD), and extensions (`listExtensions`/`installExtension`/`updateExtension`/`uninstallExtension`). New thin `AccessService`/`ConfigService`/`ExtensionsService` and an extracted `api-key-token` util (reused by the REST route); `AISecureHarness` accepts `accessService`/`intentService`/`configService`/`extensionsService`/`db`/`siteId`; per-skill `dangerous` risk flag honoured by `evaluateRisk` + `ToolRegistryService`. Skill metadata mirrored in `@lumibase/ai-skills` with a registry-sync test.

- **npm distribution:** `@lumibase/sdk`, `@lumibase/extension-sdk`, `@lumibase/mcp-server`, and `create-lumibase` are now published to the public npm registry by the release pipeline (gated by the `PUBLISH_NPM_PACKAGES` repository variable and `NPM_TOKEN`). The `lumibase-mcp` CLI ships a `#!/usr/bin/env node` shebang so it runs via `npx`.

### Changed

- `SkillDefinition` gained an optional `dangerous` flag and `service` now includes `access`/`intents`/`flows`. `IRREVERSIBLE_SKILLS` extended with `deleteRole`/`deletePolicy`/`deleteRelation`/`revokeApiKey`/`removeUser`.
- Trimmed published package tarballs: `@lumibase/mcp-server` no longer ships source maps, and `create-lumibase` no longer ships a duplicate top-level `templates/` copy (templates resolve from `dist/templates/`).

### Notes

- NDJSON backup/restore, marketplace install/publish, and binary media remain **standalone-server-only** (`@lumibase/mcp-server`) — their bespoke crypto/SSRF/NDJSON logic is not duplicated into the governed harness. They are still fully usable via the standalone surface (RBAC enforced server-side).
- No schema migrations. Builds on `v0.9.0` (regulated/sensitive content readiness) and the `v0.5.0` Content OS foundation.

## [0.9.0] - 2026-06-21

### Version

- `v0.9.0`

### Date

- `2026-06-21`

### Highlights

- **Regulated / sensitive content readiness.** A generic, opt-in capability set
  for serving regulated/sensitive content (PHI/PII) on the existing CMS —
  defaults off, so Tier 1 behavior is unchanged. Field encryption is now
  **fail-closed** with AAD-bound, key-versioned ciphertext and a resumable rewrap
  worker; optional **envelope (per-record DEK) mode** enables crypto-shredding
  for GDPR erasure; new **field data classification** masks/gates `pii`/`phi`;
  plus **content scheduling**, an **editorial review → publish** workflow, **GDPR
  erasure / retention / SAR**, and **structured SEO/AIO delivery**.
- **Cloudflare production hardening.** The production CMS Worker now binds its
  real bindings (Hyperdrive, KV, R2, Queue); health probes are corrected for
  Cloudflare KV and cold connections; and the runtime tolerates missing search
  config and flat queue bindings on CF.
- **Security dependency bumps.** `@babel/core`, `dompurify`, `undici`, and
  `form-data` are pinned/overridden to resolve published GHSA advisories.

### Breaking changes

- None. New capabilities are additive and default off.

### Migrations

- **1 new schema migration (`0031_regulated_content_readiness.sql`)**: new tables
  `encryption_keys`, `field_access_log`, `content_reviews`, `erasure_requests`;
  new columns `items.publish_at`/`unpublish_at`/`editorial_state`/`dek_wrapped`
  and `fields.classification`.
- Additive and idempotent: new columns are nullable or defaulted and the
  migration is `IF NOT EXISTS`/duplicate-object guarded, so it re-runs safely and
  needs **no backfill**. Existing ciphertext reads unchanged via the `v0` path.
- Compatible DB/schema: `v0.8.0` schema state upgraded through
  `0031_regulated_content_readiness.sql`.
- Apply with `pnpm -F @lumibase/database db:migrate`.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists: `ghcr.io/khuepm/lumibase-cms:0.9.0`.
3. Take a backup (see Backup guidance — required for this schema migration).
4. Apply migrations: `pnpm -F @lumibase/database db:migrate`.
5. Deploy the `v0.9.0` image or Cloudflare Worker release.
6. Verify `/health` and `/ready`, the new `/api/v1/admin/encryption`,
   `/api/v1/editorial`, `/api/v1/admin/erasure`, `/api/v1/admin/field-access-log`,
   and `/api/v1/admin/sar/export` endpoints, the Studio **Settings → Encryption**
   page, and critical CMS workflows after deployment.
7. Regulated-content features ship **off**. Opt in per site by setting field
   `classification`, toggling `encryption.envelope` (step-up password), and
   enabling the editorial review workflow per collection.

### Rollback notes

- Roll back the application by redeploying the previously known-good CMS image
  tag (`v0.8.0`).
- The new tables/columns are additive; rolling back the app does not require
  dropping them. Records written under envelope mode remain decryptable as long
  as the KEK is retained. If you must reverse the schema, restore from the
  pre-migration backup.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.9.0`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.9.0` schema state (migration `0031` applied).
- Minimum supported database engine/version: use the version supported by the
  target deployment environment.

### Backup guidance

- **Backup required: Yes.** This release applies 1 additive schema migration and
  introduces field encryption / crypto-shred capabilities.
- Backup scope: database.
- Reason: new regulated-content tables and columns are added; a pre-migration
  backup is the supported rollback path, and the supported recovery path for
  envelope-mode key material.

### Added

- **Regulated / sensitive content readiness.** A generic, opt-in capability set
  for serving regulated/sensitive content (PHI/PII) on the existing CMS —
  defaults off, so Tier 1 behavior is unchanged. Spec:
  `.kiro/specs/regulated-content-readiness`.
  - **Field encryption hardening.** `decrypt` is now **fail-closed** (throws +
    audits `decryption_failed`, never a placeholder); AES-GCM ciphertext is
    AAD-bound to `siteId|collection|field|recordId`; ciphertext is key-versioned
    (`{keyId}:{body}`) with rotation + a resumable **rewrap worker**; a
    `KeyProvider`/KMS abstraction in `@lumibase/runtime` (Cloudflare Secrets/KV
    + Docker env/`*_FILE`) keeps key material out of business logic. Legacy
    unprefixed ciphertext still decrypts as `v0` (no-AAD).
  - **Envelope (per-record DEK) mode.** Optional per-record Data Encryption Key
    wrapped by the KEK (`items.dek_wrapped`), enabling **crypto-shredding** for
    GDPR erasure. Controlled by an operator **setting** (`encryption.envelope`),
    not a raw env var; changing it requires **step-up password auth** and runs a
    batched, resumable, idempotent **background migration**. Reads are
    self-describing from `dek_wrapped`, so records keep decrypting after the
    mode toggles (as long as the KEK remains).
  - **Field data classification.** New `fields.classification`
    (`none`/`internal`/`pii`/`phi`); `pii`/`phi` must be encrypted and are
    masked + gated by `read_decrypted`, with every decrypted read recorded in
    `field_access_log`.
  - **Content scheduling.** `items.publish_at`/`unpublish_at` + an idempotent
    reconcile worker; the delivery API respects the publish window.
  - **Editorial review → publish.** A human `content_reviews` workflow
    (`draft → in_review → approved → published`/`rejected`) with separate-reviewer
    sign-off, per-collection toggle, and audit — distinct from the AI veto-window.
  - **GDPR erasure / retention / SAR.** `erasure_requests` with dual-control and
    crypto-shred/hard-delete that **preserves** the tamper-evident `data_erased`
    audit (no cascade); a retention sweep; and a Subject Access Request export.
  - **Structured SEO/AIO delivery.** A `_seo` block (OpenGraph + JSON-LD), an SDK
    helper for Next.js `generateMetadata`, and a Tier 2 reference example.
  - **Studio.** Scheduling controls + a review queue, and a **Settings →
    Encryption** page to toggle envelope mode (step-up password + live migration
    status).
- New endpoints under `/api/v1/admin/encryption` (keys + envelope),
  `/api/v1/editorial`, `/api/v1/admin/erasure`, `/api/v1/admin/field-access-log`,
  and `/api/v1/admin/sar/export`. See `docs/en/api/hono-api-spec.md` §10b.

### Changed

- Envelope mode is governed by the `encryption.envelope` setting; the
  `LUMIBASE_ENVELOPE_ENCRYPTION` env var is no longer the hot-path control.
- **CMS:** wire production Cloudflare bindings (Hyperdrive, KV, R2, Queue) on the
  production Worker.
- Bumped all workspace package versions `0.8.0` → `0.9.0`.

### Fixed

- **CMS:** correct health probes for Cloudflare KV and cold connections.
- **Runtime:** tolerate missing search config and flat queue bindings on
  Cloudflare.
- **Landing:** inline CSS to remove a render-blocking stylesheet (`perf`); serve
  the static export preview via `python http.server`.

### Security

- **Dependency advisories resolved.** `@babel/core` bumped to `7.29.7`,
  `dompurify` to `>=3.4.11` (GHSA `ALLOWED_ATTR` prototype pollution), `undici`
  overridden to `^7.28.0`, and `form-data` pinned to `^4.0.6`.

### CI

- `ci(release)`: install with `--ignore-scripts` to avoid a native-build hang.

## [0.8.0] - 2026-06-18

### Version

- `v0.8.0`

### Date

- `2026-06-18`

### Highlights

- **GraphQL API surface.** New GraphQL Yoga endpoint for content items with nested m2o/o2m relation fields, subscriptions over the SiteRoom realtime channel, and production hardening (query depth limit + introspection guard).
- **Email module.** Generic `EmailService` with a render engine and template store, an email module API, a Studio settings UI, and teammate-invite emails.
- **Firebase sync module.** `lumibase-firebase-sync` mirrors item create/update/delete to Firestore + RTDB (new tables via migration `0029`).
- **Sentry error monitoring** wired into the Workers build.
- **Shared-domain environments.** New dev/staging/demo Worker environments, with branch/dispatch deploys routed to the matching env.
- **Production API reachable at `api.lumibase.dev`.** The production CMS Worker now binds the hostname via `custom_domain = true`, so `wrangler deploy --env production` creates and manages the proxied DNS record automatically — fixing the `v0.7.0` deploy that left `api.lumibase.dev` unresolvable (`NXDOMAIN`).

### Added

- **GraphQL:** Yoga surface for content items, nested m2o/o2m relations, subscriptions, depth limit + introspection guard.
- **Email:** `EmailService`, render engine, template store, module API, Studio settings UI, invite email.
- **Firebase sync:** `lumibase-firebase-sync` module + dispatch on item mutations; migration `0029`.
- **CMS:** Sentry error monitoring; dev/staging/demo shared-domain environments.
- **Studio:** auto-detect source extensions in dev; GitHub bug report template + Studio link.

### Fixed

- **CMS production routing.** Bind the production Worker to `api.lumibase.dev` via `custom_domain` so the API is served on its own origin, split from `studio.lumibase.dev`.
- **Pages custom domains** are now auto-attached by the deploy workflow.
- **GraphQL/types:** resolve TS lib-skew typecheck errors; loosen mock typing in schema-builder test.
- **Studio:** unbreak the production build of the dev-extensions vite plugin.
- **Email:** harden `htmlToText` against incomplete strip + double-unescape (char scanner instead of regex, per CodeQL).

## [0.7.0] - 2026-06-16

### Version

- `v0.7.0`

### Date

- `2026-06-16`

### Highlights

- **Site configuration surface.** Sites gain identity/branding/theme configuration end-to-end: new nullable/defaulted columns on `sites` (migration `0028`), `SiteConfig` Zod schemas, a `GET`/`PATCH /api/v1/site` endpoint, an SDK `site` namespace (`get`/`update`), and a Studio **Settings → Site** page with runtime theming.
- **Simple-setup step 2 redesign with teammate invites.** The simple-wizard step 2 replaces the 3-card role radio with a security-preset dropdown plus a docs link and a teammate-invite section; the final step gains a docs link.
- **Login-stall parity.** A `LOGIN_STALL_TIME` delay is applied to login failures, and `loginStallMs` is declared in the lockout-policy form schema (registered in the Setup Impact Registry).
- **Security hardening.** Extension execution is hardened (bundle-URL scheme validation, a 5s per-hook timeout, and render isolation via an error boundary), and Studio rich-text is sanitized to close stored/reflected XSS.

### Breaking changes

- None. New capabilities are additive.

### Migrations

- **1 new schema migration (`0028_site_configuration.sql`)** adding identity/branding/theme columns to `sites` (`display_title`, `site_url`, `descriptor`, `default_language`, `default_appearance`, `branding`, `theme_overrides`, `custom_css`, `updated_at`).
- Migration is additive and idempotent: every column is nullable or carries a default, existing rows backfill automatically, and `ADD COLUMN IF NOT EXISTS` guards let it re-run safely. No data migration is required.
- Compatible DB/schema: `v0.6.0` schema state upgraded through `0028_site_configuration.sql`.
- Apply with `pnpm -F @lumibase/database db:migrate`.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists: `ghcr.io/khuepm/lumibase-cms:0.7.0`.
3. Apply migrations: `pnpm -F @lumibase/database db:migrate`.
4. Deploy the `v0.7.0` image or Cloudflare Worker release.
5. Verify `/health` and `/ready`, the new `GET`/`PATCH /api/v1/site` endpoint, the Studio **Settings → Site** page, and critical CMS workflows after deployment.

### Rollback notes

- Roll back the application by redeploying the previously known-good CMS image tag (`v0.6.0`).
- The new `sites` columns are additive; rolling back the app does not require dropping them. If you must reverse the schema, restore from the pre-migration backup.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.7.0`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.7.0` schema state (migration `0028` applied).
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- **Backup required: Yes.** This release applies 1 additive schema migration.
- Backup scope: database.
- Reason: new columns are added to the `sites` table; a pre-migration backup is the supported rollback path if a reverse is needed.

### Added

- **Site configuration** across the stack:
  - `feat(database)`: site configuration columns on the `sites` table (migration `0028_site_configuration.sql`).
  - `feat(shared)`: `SiteConfig` Zod schemas.
  - `feat(cms)`: `GET`/`PATCH /api/v1/site` endpoint.
  - `feat(sdk)`: `site` namespace (`get`/`update`).
  - `feat(studio)`: **Settings → Site** page with runtime theming.
- **Simple-setup teammate invites.** `POST /api/v1/setup/complete` accepts an optional `invites[]` field (`{ email, role: 'admin' | 'member' }`, max 20) and returns `invitedCount`. Each invite becomes a `status='invited'` user bound to the default site via `user_sites` in the same transaction as the bootstrap admin (an invite failure rolls back the admin too). The RBAC Member role (`systemKey='member'`) is seeded idempotently only when a member invite is present, and each invite emits a best-effort `user_invited` audit event post-commit. Existing instances are unaffected.
- **Login-stall parity.** `LOGIN_STALL_TIME` delay applied to login failures, with `loginStallMs` declared in the Studio lockout-policy form schema.

### Security

- **Extension execution hardened** (`fix(extensions)`). The extensions route constrains `type` to a fixed enum and validates `bundleUrl` schemes (https/http/`data:text/javascript` only, rejecting `javascript:`/`file:`/`blob:`) at the API boundary; the hook dispatcher caps each handler at a 5s wall-clock budget (a before-hook timeout aborts the mutation; an after-hook timeout is logged); and the Studio extension loader wraps components in an error boundary so a crashing or hostile extension cannot take down the admin shell. The runtime `EXTENSION_BUNDLE_ORIGINS` allowlist remains the authoritative SSRF gate.
- **Rich-text XSS closed** (`fix(studio)`). Studio rich-text HTML is sanitized to close a stored/reflected XSS path.

### Fixed

- **Standalone Studio setup gate** (`fix(studio)`). Studio reaches the CMS cross-origin so a standalone deploy passes the setup gate.
- **Docs footer scroll** (`fix(docs)`). The footer scrolls with content on long pages instead of staying pinned to the viewport.

### Changed

- Bumped all workspace package versions `0.6.0` → `0.7.0`.
- `chore(create-lumibase)`: removed the `private` flag to allow npm publish.
- `chore(ci)`: bumped GitHub Actions to Node 24 runtime majors.

## [0.6.0] - 2026-06-13

### Version

- `v0.6.0`

### Date

- `2026-06-13`

### Added

- **Mission Control phase 3** (content-os-ui Req 16–20). Five Content OS endpoints that previously had no UI are now operable from Studio: an **Agents** sub-route managing the agent role library (CRUD, enabled toggle, two-step delete); intent detail gains **Scan now** (manual reconciliation cycle), inline **Edit** and two-step **Delete**; the goal tree gains planner **Decompose**/**Settle** actions; the Artifacts tab gains an **Evaluate** action with inline verdict; the trust ledger gains a **promotion eligibility check**.
- **Studio ops surfaces** (studio-ops-ui Req 1–3). Three more backend-without-UI gaps closed: **Settings → Materialized views** (create with auto/cron/manual strategy, per-row refresh, two-step drop), **Settings → Translation memory** (entry management plus fuzzy-lookup and translate-pipeline try-out panels), and a **Publish extension** dialog on the Marketplace page.
- **Mission Control rollout switchboard** (content-os-ui Req 15). The dashboard gains a "Rollout" panel to toggle the four per-site Content OS flags (`reconciler`, `vetoWindow`, `agentReview`, `mcp`) — previously only flippable by hand-crafting a `POST /api/v1/settings` call. Enabling a subsystem takes a two-step confirm (consistent with the kill-switch freeze confirm); disabling applies on the first click. Saves merge over the existing `contentOs` settings row so non-flag keys (e.g. `agentReviewMinConfidence`) survive a toggle.
- **Setup seeds Content OS state** (Setup Impact Registry G.1–G.3, G.5). The setup transaction now additionally:
  - seeds the 7-role agent library for the default site (previously lazy-seeded on first `GET /agent/roles`);
  - materialises the `contentOs` feature-flags settings row with every flag OFF;
  - creates explicit L1 (PROPOSE) autonomy grants for every seed (role, capability), attributed to the bootstrap admin with `evidence.source = 'setup_bootstrap'`;
  - persists the lockout policy to `settings.login_security_policy` under the `__default__` site (resolves open-question-8; the login guard already reads the row by key alone);
  - seeds "Baseline Constitution v1" as a **draft** (3 schema-safe rules, all report-only) so the publish-gate feature is discoverable in Mission Control — drafts have zero runtime effect until a human activates them.

### Security

- **esbuild bumped to 0.28.1** (Dependabot alert #46, high — missing binary integrity verification enabling RCE via `NPM_CONFIG_REGISTRY`). The pnpm override moves from `^0.25.12` to `^0.28.1`; vite is unified on `^7.3.5` across the workspace (studio, docs, and a matching override for vitest's internal copy) because vite 6 cannot drive esbuild 0.28's syntax lowering.
- **Flow execution SSRF hardened** (#104). The authenticated `http` flow operation now applies the SSRF guard (private/loopback/link-local ranges blocked, redirect re-validation), closing a server-side request forgery path through user-defined flows.
- **Signed file uploads hardened** (#103). Upload endpoints now verify the request is authenticated and the uploaded bytes match the declared type via magic-byte signature checks, closing an unauthenticated/spoofed-upload path.
- **AI approval authorization** (#101, #102). Executing a staged AI approval and the AI-approval management endpoints are now restricted to admins, preventing a lower-privileged caller from executing or mutating pending approvals.
- **Setup CPU-exhaustion guard** (#100, #105). Setup completion is gated before the expensive password-hashing step, so unauthenticated callers can no longer drive CPU exhaustion against the setup route.
- **Marketplace update feed constrained** (#99). Marketplace update checks are now scoped to global extensions, preventing a tenant from probing or pulling another tenant's extension state through the update feed.
- **Policy IP-guard evaluation preserved** (#96). Legacy RBAC policy IP guards are evaluated again after the policy rewrite, restoring IP-allowlist enforcement that had regressed.
- **Tenant-isolation hardening.** Studio access is enforced on management routes, share links are constrained to the creator's read access, extension item-access capabilities are gated, dev-only auth is restricted to development runtimes, and the backup-code redemption race is closed. The TLS Docker Compose overlay keeps the CMS private (not published on the host).
- **IDOR coverage.** Added the 8 cross-tenant IDOR isolation tests asserting that one site cannot read or mutate another site's resources.

### Fixed

- **SDK typegen docs** use a workspace-scoped command instead of an unscoped `npx` invocation.

### Upgrade steps

- **No new schema migrations in this release.** `0.6.0` is additive UI/ops surfaces over the `0.5.0` Content OS schema plus security hardening; existing `0.5.0` databases need no migration.
- **Existing (already-initialized) instances need no action.** Agent roles continue to lazy-seed on first list; an absent `contentOs` row still reads as all-OFF; autonomy resolution keeps its code fallbacks (safe→L2, dangerous→L1). Baseline L1 grants are intentionally **not** backfilled — doing so would tighten safe-capability autonomy from L2 to L1 on live sites. Opt in by creating grants via the trust ledger UI/API.

## [0.5.0] - 2026-06-12

### Version

- `v0.5.0`

### Date

- `2026-06-12`

### Highlights

- **Content OS — the AI-native redefinition of LumiBase.** This release reframes LumiBase from a *Content Management System* (a tool humans operate on content) to a *Content Operating System* (a runtime where agents operate content while humans set intent, taste, and accountability). See `docs/en/ai-native-vision.md`.
- **Intent-driven operation.** Content intents (declarative SLOs) describe the desired state of content — e.g. "every published `product` has ≥1 image, a 50–200 word description, and `vi`+`en` translations" — expressed via a rule schema with a backing service and API.
- **Reconciliation control loop.** Drift detection plus a reconciler continuously compares content against its declared SLOs, raises goals on drift, and lets agents converge content toward the desired state within a write budget — the Content OS control loop.
- **Earned-autonomy trust ledger (L0–L4).** Autonomy is earned, not granted: per (site, agent, capability) levels from Shadow → Propose → Co-sign → Veto-window → Autopilot, with data-driven promotion, automatic demotion on incidents, and a human-gated promotion engine. Includes the **L3 veto window** (staged commits auto-commit after T hours unless a human vetoes) and a **four-scope kill switch** with boundary enforcement.
- **Tenant Constitution.** Versioned, hashed publish-gate evaluators (rule DSL + LLM-judge) that every agent run pins to; artifacts that fail the constitution cannot publish regardless of autonomy level.
- **Provenance-first revisions.** Every revision records the agent/run/model that produced it, references, constitution hash, evaluation result, and approver. Item provenance is exposed on the Delivery API via `?provenance=true`.
- **Multi-agent newsroom organization.** A role library with planner delegation and narrow per-role capability grants (role ∩ grant), plus **agent-as-reviewer** — gated approvals with a self-review ban.
- **Studio Mission Control.** Exception inbox, trust ledger view, and kill-switch UI; per-field pin badges with a release action in the item editor.
- **Operational hardening.** Queue-backed async agent runs with cancel/resume, load-aware autonomy (coalescing, write budgets, backpressure), the MCP server adapter, and a public `llms.txt` per site.

### Breaking changes

- None at the API envelope level. New capabilities are additive. However, this release introduces new database tables and columns (see Migrations) and new feature flags governing Content OS behavior.

### Migrations

- **9 new schema migrations (`0019`–`0027`)** introducing Content OS tables and columns:
  - `0019_content_os_provenance_pins` — revision provenance + item pinned fields.
  - `0020_content_os_intents` — content intents (SLO) tables.
  - `0021_content_os_trust_ledger` — earned-autonomy trust ledger (L0–L4).
  - `0022_content_os_drifts` — drift records for the reconciliation loop.
  - `0023_content_os_veto_window` — staged-commit veto window.
  - `0024_content_os_kill_switch` — four-scope kill switch.
  - `0025_content_os_agent_org` — multi-agent role library / org.
  - `0026_content_os_agent_reviewer` — agent-as-reviewer approvals.
  - `0027_content_os_constitutions` — versioned tenant constitution evaluators.
- Apply with `pnpm -F @lumibase/database db:migrate`.
- Migrations are additive (new tables/columns); no destructive changes to existing tables.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. **Back up your database before migrating** (this release adds schema; see Backup guidance).
3. Apply migrations: `pnpm -F @lumibase/database db:migrate`.
4. Confirm the target Docker image tag exists: `ghcr.io/khuepm/lumibase-cms:0.5.0`.
5. Deploy the `v0.5.0` image or Cloudflare Worker release.
6. Verify `/health` and `/ready` plus critical CMS workflows after deployment.
7. Content OS features ship behind flags. Roll out gradually: start agents at **L0 (Shadow)** / **L1 (Propose)** per (site, capability) and promote via the trust ledger only after evaluation data supports it.

### Rollback notes

- Roll back the application by redeploying the previously known-good CMS image tag (`v0.4.7`).
- The new tables are additive; rolling back the app does not require dropping them. If you must reverse the schema, restore from the pre-migration backup.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.5.0`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.5.0` schema state (migrations `0019`–`0027` applied).
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- **Backup required: Yes.** This release applies 9 schema migrations.
- Backup scope: full database (all tenant data).
- Reason: new Content OS tables and columns are added; a pre-migration backup is the supported rollback path if a reverse is needed.

### Added

- **Content OS schema** (`packages/database/src/schema/content-os.ts`): intents, trust ledger, drifts, veto window, kill switch, agent org/roles, agent-reviewer, and constitutions; revision provenance + item pinned columns in `cms.ts`/`ai.ts`.
- **Content intents (SLO):** rule schema, service, and API for declaring desired content state.
- **Reconciliation loop:** drift detection and a reconciler that raises goals on drift and converges content within a write budget.
- **Trust ledger (L0–L4):** earned-autonomy levels per (site, agent, capability), a human-gated promotion engine, and automatic demotion on incidents.
- **L3 veto window:** dangerous actions execute into revision staging and commit after T hours unless vetoed (human-on-the-loop).
- **Kill switch:** four-scope stop with boundary enforcement.
- **Tenant constitution:** versioned, hashed publish-gate evaluators; agent runs pin to `constitutionHash`.
- **Provenance:** agent provenance stamped on revisions written via the harness; exposed on the Delivery API via `?provenance=true`; provenance round-trip property test.
- **Multi-agent organization:** role library, planner delegation, narrow per-role capability grants (role ∩ grant), and agent-as-reviewer gated approvals with a self-review ban.
- **Studio Mission Control:** exception inbox, trust ledger, and kill-switch UI; per-field pin badge with release action in the item editor.
- **Async agent runs:** queue-backed runs with cancel and resume.
- **Load-aware autonomy:** coalescing, write budgets, and backpressure.
- **MCP server adapter** and a public `llms.txt` per site.
- **Docs:** AI-native Content OS vision (`docs/en/ai-native-vision.md`), human control plane / two-plane mapping, and Content OS requirements/design/tasks spec.
- **Content OS rollout:** feature flags, metrics, and integration flows wiring the above together.

### Changed

- Refined Law Zero enforcement: human pins block agent writes.
- Bumped all workspace package versions `0.4.7` → `0.5.0`.

### Tested

- Security & tenancy invariants for Content OS services.
- DB-backed reconciliation cycle integration tests.
- Studio component tests for Mission Control panels.
- Provenance round-trip property test for revisions.

## [0.4.7] - 2026-06-11

### Version

- `v0.4.7`

### Date

- `2026-06-11`

### Highlights

- Prerendered `docs.lumibase.dev` to static HTML (SSG) at build time so AI crawlers and search engines receive real content instead of an empty SPA shell. The full React viewer (i18n, search, link-rewriting) is preserved via client hydration; 140 HTML pages (en + vi) are emitted with per-page title, meta description, canonical URL, and `TechArticle` JSON-LD.
- Added an optional Apache SkyWalking observability stack with a Node.js tracing bootstrap, metrics normalization, and refined health/ready checks.
- Completed AIO (AI Overviews Optimization) phase 1 on the landing site: `Organization` + `SoftwareApplication` + `FAQPage` + `BreadcrumbList` JSON-LD, canonical URLs, dynamic `og:image`, and a `/llms.txt` for AI crawler discovery.
- Added an MIT `LICENSE` file so the GitHub repository correctly reports `license: MIT`.

### Breaking changes

- None.

### Migrations

- No new database schema migrations.
- Compatible DB/schema: `v0.4.4` schema state.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists:
   `ghcr.io/khuepm/lumibase-cms:0.4.7`.
3. Deploy the `v0.4.7` image or Cloudflare Worker release.
4. Verify `/health` and `/ready` plus critical CMS workflows after deployment.
5. (Optional) To enable distributed tracing, start the SkyWalking stack with
   `docker compose -f docker/docker-compose.skywalking.yml up -d` and set the
   tracing env vars documented in `docker/.env.example`.

### Rollback notes

- Roll back by redeploying the previously known-good CMS image tag (`v0.4.6`).
- No database/schema restore is required.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.4.7`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.4.4` schema state.
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- Backup required: No.
- Backup scope: none.
- Reason: this release adds documentation prerendering, optional observability tooling, AIO metadata, and a license file; it does not modify runtime data or schema state.

### Added

- Prerender pipeline for `apps/docs`: `scripts/prerender.mjs` emits static HTML for every doc route (en + vi), `entry-server.tsx` renders via the static router with `getAllPaths()`, and shared `routes.tsx` is consumed by both `createBrowserRouter` (client) and `createStaticHandler` (prerender).
- Client hydration in `apps/docs/src/main.tsx`: `hydrateRoot` over prerendered markup with a `createRoot` SPA fallback.
- Optional SkyWalking observability stack: `docker/docker-compose.skywalking.yml`, Node tracing bootstrap (`apps/cms/src/observability/node.ts`, `config.ts`), tracing middleware (`apps/cms/src/middleware/tracing.ts`), and related env vars in `docker/.env.example`.
- MIT `LICENSE` file at the repository root.
- AIO assets on the landing site: JSON-LD schema (`Organization`, `SoftwareApplication`, `FAQPage`, `BreadcrumbList`), canonical URLs + `metadataBase`, dynamic `opengraph-image` (1200×630), and `public/llms.txt`.
- `docs/en/aio/AIO-AUDIT-REPORT.md` and `docs/en/aio/README.md` documenting the AIO findings and roadmap.

### Changed

- Normalized CMS metrics output and refined the `/health` and `/ready` route behavior.
- Renamed GEO → AIO (AI Overviews Optimization) across the documentation.
- Updated the landing sitemap to include `/pricing` with realistic `lastmod` dates and removed an unverified social-proof claim.
- Bumped all workspace package versions `0.4.6` → `0.4.7`.

## [0.4.6] - 2026-06-10

### Version

- `v0.4.6`

### Date

- `2026-06-10`

### Highlights

- Introduced `create-lumibase` — a new publishable npm package that scaffolds a brand-new LumiBase project with a single command (`npm create lumibase@latest my-project`), the same way `create-next-app` or `create-vite` bootstrap their stacks.
- Ships two bundled, ready-to-run templates: `default` (Hono + Node.js + PostgreSQL + Redis via Docker Compose) and `cloudflare` (Hono + Cloudflare Workers + D1).
- The `default` template includes a working `posts` resource demonstrating LumiBase conventions (`nanoid()` IDs, `site_id` multi-tenancy, `{ data }` / `{ errors }` envelope, Zod validation) and a full Drizzle ORM layer with generate/migrate scripts.
- Added a Getting Started guide and a package README documenting the full scaffold flow from an empty directory to a running server.

### Breaking changes

- None.

### Migrations

- No new database schema migrations.
- Compatible DB/schema: `v0.4.4` schema state.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists:
   `ghcr.io/khuepm/lumibase-cms:0.4.6`.
3. Deploy the `v0.4.6` image or Cloudflare Worker release.
4. Verify `/health` and critical CMS workflows after deployment.
5. To scaffold a new project, run `npm create lumibase@latest <name>` (no global install required).

### Rollback notes

- Roll back by redeploying the previously known-good CMS image tag (`v0.4.5`).
- No database/schema restore is required.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.4.6`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.4.4` schema state.
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- Backup required: No.
- Backup scope: none.
- Reason: this release adds a standalone project scaffolder and does not modify runtime data or schema state.

### Added

- Added `create-lumibase` package (`packages/create-lumibase/`) — a Node.js ESM CLI publishable as `create-lumibase` on npm. Invoke via `npm create lumibase@latest <name>`, `npx create-lumibase@latest <name>`, or `pnpm create lumibase <name>`.
- Added an interactive prompt flow: project name (validated against npm package-name rules), deployment target, package manager, install dependencies, and git init.
- Added two bundled templates: `default` (Hono + `@hono/node-server`, Drizzle ORM, PostgreSQL, Redis, `docker-compose.yml`) and `cloudflare` (Hono, Drizzle ORM, D1, `wrangler.toml`).
- Added a Handlebars-based scaffold engine that renders `.hbs` template files and applies a rename map for dotfiles (`_gitignore` → `.gitignore`, `_env.example` → `.env.example`, `_npmrc` → `.npmrc`).
- Added a Drizzle DB layer to the `default` template: `src/db/schema.ts` (a `posts` table using `nanoid()` IDs, a `site_id` column, and timestamps), `src/db/client.ts`, `src/db/migrate.ts`, and `drizzle.config.ts`.
- Added a demo `posts` resource (`GET`/`POST /posts`) to the `default` server template using the `{ data }` / `{ errors }` response format and Zod request validation.
- Added non-interactive flags for CI/scripting: `--template`, `--pm`, `--install` / `--no-install`, `--git` / `--no-git`, and `DEBUG=1` for verbose output.
- Added package-manager auto-detection from the `npm_config_user_agent` environment variable (pnpm / npm / yarn / bun), a TTY-aware spinner, and a zero-dependency argument parser.
- Added Vitest unit tests for `validateProjectName` and `parseArgs` (14 tests).
- Added `docs/en/getting-started.md` and `packages/create-lumibase/README.md` documenting the scaffold flow, templates, flags, and troubleshooting; linked both from the docs index (`docs/en/README.md`).

### Fixed

- Fixed environment loading in the `default` template: the `dev`, `start`, and `db:migrate` scripts now pass `--env-file=.env` so `tsx`/`node` load environment variables (`drizzle-kit` already auto-loads `.env`).

### Changed

- Added `packages/create-lumibase` to the npm publish allowlist (`scripts/publish-npm.mjs`) and to the CI typecheck/build steps in `.github/workflows/publish-npm.yml`.

## [0.4.5] - 2026-06-10

### Version

- `v0.4.5`

### Date

- `2026-06-10`

### Highlights

- Introduced `@lumibase/mcp-server` — a new publishable npm package that exposes 15 MCP (Model Context Protocol) tools so AI assistants (Claude Code, Cursor, Windsurf, Copilot) can create and manage collections, fields, and items directly via natural language.
- Completed the AI Copilot harness with `updateItem`, `createField`, and `deleteField` skill handlers, giving the harness full CRUD coverage for schema and content operations.
- Synced `generateAppSpec`, `generateApiDocs`, and `generateSeedData` AI skills to the `@lumibase/ai-skills` package.

### Breaking changes

- None.

### Migrations

- No new database schema migrations.
- Compatible DB/schema: `v0.4.4` schema state.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists:
   `ghcr.io/khuepm/lumibase-cms:0.4.5`.
3. Deploy the `v0.4.5` image or Cloudflare Worker release.
4. Verify `/health` and critical CMS workflows after deployment.
5. To enable MCP integration, add `@lumibase/mcp-server` to your AI assistant's MCP config (see `docs/en/agent-setup/mcp-config.json`).

### Rollback notes

- Roll back by redeploying the previously known-good CMS image tag (`v0.4.4`).
- No database/schema restore is required.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.4.5`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.4.4` schema state.
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- Backup required: No.
- Backup scope: none.
- Reason: this release does not modify runtime data or schema state.

### Added

- Added `@lumibase/mcp-server` package (`packages/mcp-server/`) — a Node.js stdio MCP server publishable as `@lumibase/mcp-server` on npm. Run via `npx --package @lumibase/mcp-server lumibase-mcp` with `LUMIBASE_URL`, `LUMIBASE_SITE_ID`, `LUMIBASE_TOKEN` env vars.
- Added 7 MCP collection tools: `list_collections`, `get_collection`, `create_collection`, `update_collection`, `delete_collection`, `diff_schema`, `apply_schema`.
- Added 3 MCP field tools: `list_fields`, `upsert_field`, `delete_field`. Field type and interface hints are embedded in tool descriptions for accurate AI code generation.
- Added 5 MCP item tools: `list_items`, `get_item`, `create_item`, `update_item`, `delete_item`. `delete_item` performs a soft-delete (sets `deleted_at`, recoverable).
- Added `updateItem` skill handler to the AI Copilot harness (`apps/cms/src/services/`).
- Synced `generateAppSpec`, `generateApiDocs`, and `generateSeedData` skill definitions to `packages/ai-skills/`.
- Added Core Skills Registry documentation table and auto-doc hook (`docs/`).

### Fixed

- Fixed missing `createField` and `deleteField` handlers in the AI Copilot harness, restoring full schema mutation coverage.

### Changed

- Updated `docs/en/agent-setup/mcp-config.json` to use the named bin `lumibase-mcp` from the published package.
- Updated README with latest project overview.

## [0.4.4] - 2026-06-10

### Version

- `v0.4.4`

### Date

- `2026-06-10`

### Highlights

- Implemented core security hardening measures, including restricting management and backup/restore APIs to site administrators, tenant isolation for materialized physical tables, and strict JWT verification algorithm enforcement.
- Hardened extension execution environments, restricted extension creation privileges, and sanitized error logs to prevent API key leaks.
- Implemented a secure short-lived ticket authentication system for WebSocket/realtime connections.
- Introduced three new standard interface extensions for Studio: SEO, Files, and AIO (All-in-One), along with `@lumibase/extension-sdk` improvements.
- Added database migration preflight checks, dry-run commands, and a Docker request pressure-limiting middleware.
- Resolved N+1 query bottlenecks in marketplace publishing and item detail share role fetching.

### Breaking changes

- None.

### Migrations

- No new schema migration is included in this change. The migration runner now reports the current Drizzle schema version, verifies database connectivity, and lists pending migrations before applying DDL.
- Migration policy now requires backward-compatible migrations for at least one release window: add nullable/defaulted fields first, backfill separately when needed, and defer destructive drops to a later cleanup release.
- Compatible DB/schema: `v0.4.3` schema state.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists:
   `ghcr.io/khuepm/lumibase-cms:0.4.4`.
3. Deploy the `v0.4.4` image or Cloudflare Worker release.
4. Verify `/health`, and critical CMS workflows after deployment.

### Rollback notes

- Roll back by redeploying the previously known-good CMS image tag (`v0.4.3`).
- No database/schema restore is required.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.4.4`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.4.3` schema state.
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- Backup required: No.
- Backup scope: none.
- Reason: this release does not modify runtime data or schema state.

### Added

- Added Docker request pressure-limiting middleware (`apps/cms/src/pressure-limiter.ts`) to prevent service exhaustion.
- Added CodeQL analysis workflow (`.github/workflows/codeql-analysis.yml`) for continuous security scanning.
- Introduced standard interface extensions in Studio: SEO (`apps/studio/src/modules/content/interfaces/seo.tsx`), Files (`apps/studio/src/modules/content/interfaces/files.tsx`), and AIO (`apps/studio/src/modules/content/interfaces/aio.tsx`), integrated with the new interface catalogue plumbing.
- Added the `defineInterface` helper in `@lumibase/extension-sdk` for custom UI interface development.
- Added `llms.txt` and sitemap references in `robots.txt` for AI crawler discovery.
- Added database migration preflight/dry-run checks to verify DB schema versions and connectivity before executing DDL.
- Made the setup progress indicator clickable in Studio for easier step navigation.
- Added override for admin redirection in setup.

### Changed

- Upgraded the CI/CD build environments to Node 24 and fixed script runner shell execution settings.
- Enforced a strict list of permitted signature algorithms in JWT verification (`jwtVerify`).
- Refactored landing page rewards claims to transition claim status.

### Fixed

- Fixed an XSS (Cross-Site Scripting) vulnerability in the docs app search dialog by sanitizing search snippets.
- Fixed an N+1 query performance bottleneck in the marketplace publishing route.
- Fixed an N+1 query in item details share role fetching.
- Hardened tenant isolation by securing and isolating materialized physical tables (`apps/cms/src/routes/materialize.ts`).
- Gated extension creation privileges to authorized users only.
- Gated administrative backup/restore endpoints and management APIs to site administrators only.
- Hardened sandbox execution of custom interface extensions to prevent breakouts.
- Sanitized CMS error logs to filter out potential API key leaks.
- Mitigated potential SQL injection vectors in Drizzle materialize-service triggers.
- Fixed setup redirections in production in Studio.
- Highlighted met password rules in the setup page.
- Fixed delivery section page hydration source hydration in CMS.

## Required release notes format

Every `vX.Y.Z` release must include the following sections in both this
changelog and the published GitHub Release notes:

### Version

- `vX.Y.Z`

### Date

- `YYYY-MM-DD`

### Highlights

- Summarize the most important user-facing changes.
- Include notable fixes, performance improvements, and security updates.

### Breaking changes

- List incompatible API, configuration, runtime, or behavior changes.
- Use `None` when the release has no breaking changes.

### Migrations

- State whether database or schema migrations are included.
- Document the compatible DB/schema version or migration range.
- Call out long-running, destructive, or manual migration steps.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists:
   `ghcr.io/.../lumibase-cms:X.Y.Z`.
3. Take a backup when the backup guidance below says it is required.
4. Deploy the image tag listed in Docker image tags.
5. Run the required database/schema migrations, if any.
6. Verify health checks and critical CMS workflows.

### Rollback notes

- State whether rollback to the previous release is safe without restoring data.
- Document the previous image tag to redeploy.
- Explain when a database/schema restore is required.

### Docker image tags

- CMS: `ghcr.io/.../lumibase-cms:X.Y.Z`
- Optional immutable digest: `ghcr.io/.../lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `<schema-version-or-migration-range>`
- Minimum supported database engine/version: `<database-version>`

### Backup guidance

- Backup required: `<Yes|No>`
- Backup scope: `<database|object storage|search index|configuration|none>`
- Reason: `<why backup is or is not required>`

## [0.4.3] - 2026-06-07

### Version

- `v0.4.3`

### Date

- `2026-06-07`

### Highlights

- Added the Agent Harness Layer foundation, including agent goals, runs, plans, tool calls, approvals, artifacts, evaluations, memory, and tool registry services.
- Expanded AI provider support for LumiBase Copilot with model overrides, Gemini function calling, Claude/Anthropic aliases, OpenAI model selection, Workers AI model selection, and echo fallback tests.
- Introduced opt-in release update checks in Studio and a version footer in settings.
- Hardened CI and release workflows for pnpm setup, cache behavior, build metadata, Docker publishing, and Pages deployment.
- Added verification of uploaded extensions and file signatures.
- Scoped SCIM tenant authorization to prevent cross-tenant token vulnerabilities.
- Added comprehensive developer integration examples and machine-readable specs (OpenAPI, JSON Schemas, MCP configurations).

### Breaking changes

- None.

### Migrations

- Includes database migration `0018_agent_harness.sql`.
- The migration adds Agent Harness tables and indexes for goals, runs, plans, tool registry, permissions, tool calls, approvals, artifacts, evaluations, and memory.
- Compatible DB/schema: `v0.4.2` schema upgraded through `0018_agent_harness.sql`.
- No destructive schema changes are included.

### Upgrade steps

1. Review the breaking changes and migrations above.
2. Confirm the target Docker image tag exists:
   `ghcr.io/khuepm/lumibase-cms:0.4.3`.
3. Take a database backup before applying the Agent Harness migration.
4. Deploy the `v0.4.3` image or Cloudflare Worker release.
5. Run database migrations through `0018_agent_harness.sql`.
6. Verify `/api/v1/agent/*`, `/api/v1/ai/chat`, `/health`, Studio settings, and critical CMS workflows.

### Rollback notes

- Application rollback to `v0.4.2` is safe if the new Agent Harness tables are unused.
- If production data has been written to Agent Harness tables and must be preserved exactly, take a database backup before rollback and avoid dropping the new tables.
- No destructive rollback migration is provided for `0018_agent_harness.sql`.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.4.3`
- Optional immutable digest: `ghcr.io/khuepm/lumibase-cms@sha256:<digest>`

### Compatibility DB/schema

- Compatible DB/schema: `v0.4.2` plus `0018_agent_harness.sql`.
- Minimum supported database engine/version: PostgreSQL 16 or the version supported by the target deployment environment.

### Backup guidance

- Backup required: Yes.
- Backup scope: database.
- Reason: this release introduces new Agent Harness database tables and indexes.

### Added

- Added Agent Harness database schema, runtime services, Studio settings page, SDK types, OpenAPI routes, and English/Vietnamese feature documentation.
- Added Gemini provider support for AI Copilot through REST `generateContent` function declarations.
- Added provider-level model override support via `LLM_MODEL` for OpenAI, Anthropic/Claude, Gemini, and Workers AI.
- Added provider factory and tool-call parsing tests for OpenAI, Claude, Gemini, and echo fallback.
- Added developer integration examples (Next.js, Hono webhooks, and Studio extensions).
- Added machine-readable specs (OpenAPI spec `docs/openapi.yaml`, JSON Schemas, MCP configurations).
- Added opt-in release update checks in Studio settings.
- Added Studio version footer displaying build metadata.
- Added tag-driven npm publishing for the public package allowlist, with OIDC trusted publishing and provenance.
- Added deployment CI/CD workflows: CMS deployment to GHCR, Cloudflare Pages deploy for docs app, and automated release creations.
- Added verification of uploaded extensions and file signatures for security.
- Added database migration preflight checks to dry-run and verify connectivity/schema version.

### Changed

- Refined release and deploy workflow cache settings, aligned workflow Node versions to Node 24, and fixed metadata setup.
- Version synchronization script updated to automate Turborepo and package version management.

### Fixed

- Fixed SCIM tenant authorization scoping to prevent cross-tenant access.
- Fixed CI pnpm cache handling for Node setup (`actions/setup-node@v5`).

## [0.4.2] - 2026-06-07

### Version

- `v0.4.2`

### Date

- `2026-06-07`

### Highlights

- Added backup and disaster recovery validation runbooks, restore drill automation, scheduler guidance, and Cloudflare Pages deployment configuration.

### Breaking changes

- None.

### Migrations

- No application database/schema migration is introduced by this documentation and deployment-process release.
- Compatible DB/schema: existing `v0.4.2` schema state.

### Upgrade steps

1. Confirm the target Docker image tag exists:
   `ghcr.io/khuepm/lumibase-cms:0.4.2`.
2. Review the compatibility and backup guidance in these notes.
3. Deploy the `v0.4.2` image when available for the target environment.
4. Verify restore drill automation, `/health`, and critical CMS workflows after deployment.

### Rollback notes

- Roll back by redeploying the previously known-good CMS image tag.
- No database/schema restore is required for this documentation and deployment-process release.

### Docker image tags

- CMS: `ghcr.io/khuepm/lumibase-cms:0.4.2`

### Compatibility DB/schema

- Compatible DB/schema: existing `v0.4.2` schema state.
- Minimum supported database engine/version: use the version supported by the target deployment environment.

### Backup guidance

- Backup required: No.
- Backup scope: none.
- Reason: this release-process update does not modify runtime data or schema state.

### Added

- Added a backup and disaster recovery validation runbook covering restore drills, row-count verification, app health checks, media/search rebuilds, RTO/RPO evidence, and Cloudflare-specific recovery checks.
- Added restore drill automation for database restore validation, row-count checks, app health checks, media checks, reindex triggers, and search result verification.
- Added Linux, macOS, and Windows scheduler setup guidance for recurring restore drills.
- Added Cloudflare Pages deployment configuration for the docs app, including SPA deep-link fallback support for `docs.lumibase.dev`.

### Changed

- Updated restore drill scheduling docs and examples to cover systemd timers, cron, launchd, and Windows Task Scheduler.
- Updated docs deployment commands to run Wrangler from the docs app directory and to pass the Cloudflare account through `CLOUDFLARE_ACCOUNT_ID` instead of unsupported Pages config fields.
- Updated the repository remote/deploy documentation for the new GitHub repository location.

### Fixed

- Hardened restore drill reruns by resetting the Drizzle schema during restore cleanup and by supporting authenticated app, media, reindex, and search checks.
- Fixed Cloudflare Pages deploy configuration after Wrangler validation rejected `account_id` in a Pages `wrangler.toml`.

## [0.4.1] - 2026-06-06

### Added

- Added public marketplace catalog and launch documentation refinements.

### Changed

- Hardened Docker production deployment with startup validation for required
  production secrets, database TLS settings, CORS allowlists, and AES
  encryption key format.
- Added Docker secret-file support via `*_FILE` variables before migrations and
  server startup.
- Updated production Docker Compose to keep stateful services on the private
  Compose network while only publishing the CMS ingress port.
- Updated deployment docs and roadmap task tracking for Docker production
  hardening.

### Fixed

- Added timeout protection for dependency health probes.

## [0.4.0] - 2026-06-06

### Added

#### Directus Data Model Parity

- Added first-class collection metadata contract for labels, hidden/system
  flags, primary key strategy, storage mode, archive behavior, duplication
  fields, translations, and top-level Studio wizard payloads.
- Added JSONB primary key strategy handling for `nanoid`, `uuid`, and
  user-provided string IDs, with unsupported integer strategies blocked until
  materialized or physical storage support exists.
- Added schema-visible system fields in compiled schemas, Studio locked-field
  rendering, and typegen coverage for primary keys, system metadata,
  nullable/required fields, readonly/generated fields, and expanded relation
  response types.
- Added Directus-style field metadata for labels, notes, defaults, nullable,
  unique/index/search hints, numeric precision, special flags, translations,
  and advanced FieldInspector tabs.
- Added relation parity metadata for relation type, alias fields, related
  display templates, junction fields, and relation validation.
- Added M2O/O2M/M2M item relation expansion with batching and related-item
  permission masking.
- Added schema diff/apply support for collection, field, and relation changes,
  risk classification, runtime impact reporting, transactional apply,
  cache/typegen invalidation, and `schema.changed` events.
- Added complete SDK schema resources for collections, fields, relations,
  field rename/delete options, schema diff/apply, and legacy wrappers.

### Changed

- Studio collection creation now uses a multi-step Directus parity flow with
  identity, storage, system field, permission-default, and JSON review steps.
- Studio Raw JSON schema editing now previews diff risk/runtime impact before
  apply and requires confirmation for high-risk schema changes.
- Storage mode docs now explicitly position `jsonb`, `materialized`,
  `physical`, and `external` modes and describe current limitations.

### Fixed

- Fixed schema correctness checks for relation dependencies, field deletion
  dependencies, invalid relation references, schema permission enforcement, and
  destructive field mutation handling.
- Fixed populated-field deletion so destructive deletes require
  `force=true` plus `backupToRevisions=true`, preserving removed field values
  in revisions before deleting field metadata.
- Fixed Docker CI health checks by reducing Docker context noise, increasing
  Docker job timeout, adding a bounded health-check step, and always collecting
  container logs on failure.

### Documentation

- Added the Directus Data Model Parity task plan and marked the Phase POST-GA8
  roadmap complete in English and Vietnamese.
- Updated collection builder, field type/config, data model, physical
  collection architecture, OpenAPI, SDK/typegen, and Vietnamese mirror docs for
  the finalized parity contract.

## [0.3.0] - 2026-06-05

### Added

#### Advanced Permission Builder & RBAC

- Added policy-level access flags foundation for app/admin access, TFA
  enforcement, IP allow/deny guards, validity windows, and future role-flag
  migration.
- Added access conflict detection APIs, SDK methods, and Studio previews so
  role-policy attachment can surface overlapping collection/action policies
  before they silently broaden access.
- Added permission source tracing in effective-permission responses so Studio
  can explain which role/policy grants a field, collection, or action.
- Added CIDR-aware policy IP guards and extended permission DSL magic variables,
  with evaluator hardening for fail-closed access checks.
- Added share-link permission targets and grouped system/sensitive permission
  targets in Studio.

#### API Keys

- Added API key database schema, bearer-token authentication for API key
  principals, key lifecycle routes, rotation/revocation support, and audited
  create/rotate/revoke flows.
- Added role/policy attachment support for API keys and SDK client methods for
  API key CRUD, role/policy assignment, and access conflict preview.
- Added Studio API Keys management page and backend tests for revoked/expired
  keys, Studio access denial, and policy-scoped row/field access.

#### Access Import / Export

- Added access manifest export, dry-run import, apply import, idempotent import
  tests, and a CMS CLI for access manifests.
- Added typed SDK support for access import/export and a Studio access import
  dialog.
- Added baseline access policy seed data for system policies and Studio self
  access.

#### Extension Permissions

- Added extension permission targets plus enforcement for extension management,
  extension endpoint execution, and extension data access.
- Documented LumiBase extension access behavior against Directus and recorded
  product-differentiating permission controls for future marketing.

#### Admin Setup & Recovery

- Added quick admin setup as the default setup experience at `/setup/account`,
  with the full advanced wizard moved to `/setup/advance`.
- Added same-tab draft handoff between quick and advanced setup so users can
  switch modes without re-entering completed account/path/security data.
- Added editable completed setup steps before setup is submitted, allowing users
  to click previous progress markers and revise entered values.
- Added project configuration setup step, admin-login routing after setup,
  recovery-code login flow, recovery password reset flow, and polished recovery
  navigation controls.
- Added debounced admin-path validation so server/path errors clear while the
  operator edits.

#### Realtime & Tooling

- Added realtime WebSocket implementation guide and a Next.js realtime client
  tester.
- Added combined Studio/CMS dev scripts, default CMS dev port `1989`, Studio dev
  port `2026`, interactive Turbo dev tasks, and CMS proxy target override.
- Added OpenAPI coverage for access conflict checks.

### Changed

- Renamed the combined local runner to `pnpm lumibase`.
- Changed setup completion to always return `setupToken: null`.
- Updated Docker/Wrangler tooling to use Node 22 for Wrangler builds and
  preflight `process.cpuUsage` to avoid noisy local Wrangler metrics warnings.
- Scoped CDC admin access to the selected site and documented secure CDC compose
  port bindings.

### Fixed

- Fixed realtime WebSocket client-message handling.
- Fixed security setup default validation and admin access gating before setup
  completion.
- Fixed RBAC write enforcement in item create/update/delete paths, including
  field whitelist and permission validation hardening.
- Fixed RBAC typecheck regressions after conflict-target and permission-source
  changes.
- Fixed lazy GeoIP availability degradation initialization.
- Fixed audit log tenant scoping.
- Fixed Docker health smoke behavior for runtime checks.

### Documentation

- Added deep Directus/RBAC investigation notes, PermissionService composition
  audit, extension access control plan, Directus comparison table, marketing
  comparison ledger, system/sensitive collection classification, access manifest
  `lumibase.access@v1` contract, and role flag migration strategy.
- Updated access PR documentation and merge-readiness notes.

## [0.2.1] - 2026-06-02

### Documentation

- Added comprehensive deployment documentation for Cloudflare and Docker in
  English and Vietnamese.

## [0.2.0] - 2026-05-30

### Added

#### Admin Setup Wizard

- First-time configuration wizard in Studio (`/setup`) that runs only while the
  instance is `uninitialized` and returns 404 once a Bootstrap Admin exists.
- Instance state detection via `GET /api/v1/setup/state` plus an atomic
  `SetupService.complete` transaction that creates the Bootstrap Admin and stores
  the admin path together, leaving state untouched on any failure.
- One-time setup token generator with startup hook, gated by
  `LUMIBASE_REQUIRE_SETUP_TOKEN`.
- Studio wizard steps: account creation (react-hook-form + zod + zxcvbn strength
  meter), custom admin path (wordlist generator with confirm gate), recovery
  backup codes, lockout/security presets, and a done step. State persists in a
  zustand store backed by sessionStorage, with deep-link guards on all routes.
- EN + VI i18n keys for the full wizard.
- Database: `system_state` singleton, `audit_log`, `login_attempts`,
  `login_baselines`, and `admin_backup_codes` tables, with bootstrap + lockout
  fields added to `users` (migrations 0005–0008).

#### Custom Admin Path Guard

- Constant-time admin path comparison and guard middleware that returns an
  indistinguishable 404 for default/unknown paths, mounted in the global
  middleware chain.
- `GET /api/v1/me/admin-path` endpoint and an admin-path masking helper for
  audit/log lines. Build assertion ensures the admin path never leaks into the
  client bundle.

#### Login Guard — Lockout & IP Rate Limiting

- Sliding-window counter store with per-user lockout and per-IP rate limiting,
  client IP resolver with trusted-proxy support, and a precheck middleware wired
  into the login route via onFailure/onSuccess hooks.
- Admin endpoints to unlock a user and unblock an IP.
- Studio security step with preset chooser, failed-attempt thresholds, and
  notification configuration.

#### Anomaly Detection

- Geo, time, and device sub-scores (lazy MMDB GeoIP lookup, histogram-derived
  time score, User-Agent device fingerprinting) combined by a policy-gated
  aggregator with a baseline writer (cap/LRU merge).
- Integrated into the login success path with `lock` / `notify_only` / warmup
  flows and a Studio anomaly review group with GeoIP warnings.

#### Security Notifications

- Channel, event, and payload type definitions with email (nodemailer +
  MailChannels) and HMAC-SHA256-signed webhook channels.
- In-process notification dispatcher with a retry queue and rate limiting, wired
  into Login Guard security events and drained via `ctx.waitUntil` on Workers.

#### Account Recovery

- Backup-code redemption (`RecoveryService.recover`) and admin-path recovery
  (`RecoveryService.forgotPath`) with single-use, time-bound recovery tokens and
  a shared 3/IP/hour rate limiter.
- Public `/recover` and `/forgot-path` routes plus Studio recovery pages.

#### Security Audit Log

- `AuditLogger` with sensitive-field masking and a fallback write path, wired
  into all 15 security events through an audit-context middleware.
- Audit rotator with retention pruning and count-triggered throttling, scheduled
  hourly via node-cron (Node) and Cron Triggers (Workers).
- Cursor-paginated audit query API with filters, NDJSON export (streaming, 100k
  cap), mounted under authenticated `/admin/security`, and a Studio Security
  audit tab with filters, pagination, and export.

#### Tooling

- Config export/import CLI for site schema management.
- Automated code review workflow configuration.

### Fixed

- Resolved `Cannot find module 'cloudflare:workers'` crash in the Node.js build.

## [0.1.0] - Prior release

Initial tagged release.

[0.9.0]: https://github.com/khuepm/lumibase/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/khuepm/lumibase/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/khuepm/lumibase/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/khuepm/lumibase/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/khuepm/lumibase/compare/v0.4.7...v0.5.0
[0.4.7]: https://github.com/khuepm/lumibase/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/khuepm/lumibase/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/khuepm/lumibase/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/khuepm/lumibase/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/khuepm/lumibase/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/khuepm/lumibase/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/khuepm/lumibase/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/khuepm/lumibase/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/khuepm/lumibase/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/khuepm/lumibase/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/khuepm/lumibase/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/khuepm/lumibase/releases/tag/v0.1.0
