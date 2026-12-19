---
title: Git Integration (GitHub / GitLab)
version: 8
lastUpdated: 2026-12-19T02:57:21.021Z
sourceLang: en
contentHash: 5a49287ccc647a5b
codeVerified: 2026-12-19T02:57:21.021Z
codeVerifiedHash: 5a49287ccc647a5b
codeVerifiedClaims: 10
---

# Git Integration (GitHub / GitLab)

Connect GitHub or GitLab repositories to a LumiBase site to track pull requests
and CI, view/store CI logs, post a content-validation status back, reconcile
declarative content intents (GitOps), and run opt-in ephemeral preview
environments per PR. Spec: `.kiro/specs/git-integration/`.

## 1. Goal & model

- **Per-tenant:** a site connects one or more repos; every row carries `site_id`.
- **Provider-agnostic:** business logic depends on the `GitProvider` interface;
  `GitHubProvider` / `GitLabProvider` adapters use only `fetch` (REST), so they
  run on both Cloudflare Workers and Docker via the shared runtime.
- **Earned autonomy:** a `git-sync` agent role is seeded at conservative L1
  (PROPOSE) on first connect; goal creation stays planner-only.

## 2. Auth

- **App install** (`authMethod: 'app'`) — GitHub App / GitLab App; installation
  tokens are minted on demand (GitHub App JWT is RS256 over a PKCS#8 key).
- **OAuth / PAT** (`authMethod: 'pat'`) — user pastes a token, or authorizes via
  the OAuth flow (`GET /:id/oauth/authorize` returns a URL; the public callback
  is bound to a single-use cache `state`).

## 3. Token security

- Access tokens and webhook secrets are encrypted at rest via `CryptoService`
  (AES-GCM), AAD-bound to `{ siteId, integrationId, field }` — a ciphertext
  cannot be replayed across sites or fields. Requires `ENCRYPTION_KEY`.
- Tokens are never returned by the API (`hasToken` boolean only) and never
  logged (`maskToken` fingerprint).

## 4. Webhooks & CI

- Public receiver `POST /api/v1/integrations/git/webhook/:provider/:siteId/:integrationId`.
  GitHub is verified by HMAC-SHA256 (`X-Hub-Signature-256`), GitLab by shared
  token (`X-Gitlab-Token`), compared in constant time. Unverified requests get
  `401 INVALID_SIGNATURE` before any state is touched. Events are logged
  idempotently by `(provider, delivery_id)` and processed async into the PR/CI
  cache. A failed CI run records an `agent_incident` + `git_ci_failed` audit.
- CI logs are fetched through the provider and cached in runtime blob storage so
  they remain viewable after the provider expires the originals.

## 5. GitOps

`POST /:id/gitops/sync` reads `lumibase/intents.json` from the repo, upserts each
definition into `content_intents` (via `IntentService`), then runs a drift scan +
reconcile so out-of-policy items become agent goals; provenance is recorded per
intent.

**JSON or YAML.** Each config file the sync reads may be written as `.json`,
`.yaml` or `.yml` (`lumibase/intents.yaml`, `lumibase/schema.yml`, …); both parse
to the same definitions. YAML is read with the JSON schema only: no anchors or
aliases, no custom tags, and `yes`/`no` stay strings. Files over 1 MiB are
refused. Keep exactly one variant per file — a repo with both `intents.json` and
`intents.yaml` is reported as an error instead of silently picking one.

### 5a. Schema from the repo (HITL-gated)

The same sync also reads `lumibase/schema.json` — the config manifest format
(`version`, `collections`, `fields`, `relations`, optional `managedScopes`). It
is **never applied directly**:

1. The file is dry-run against the site in schema scope (collections, fields and
   relations only). `webhooks` and `settings` in the file are ignored and listed
   under `ignored`, so the schema gate cannot change a webhook URL or a setting.
2. A non-empty diff becomes a pending row in the site's approval table
   (`lumibase_ai_approvals`, `agentName = lumibase-gitops`,
   `skillName = gitops:schema-apply`) holding the manifest, the diff and its
   hash. A clean diff is a no-op; re-syncing the same content while an approval
   is pending returns that approval; a newer repo state supersedes it.
3. A signed-in person decides it in Studio (Settings → Git repositories →
   GitOps sync) or with `POST /:id/gitops/approvals/:approvalId/decide`. API keys
   and agents cannot decide. Approval re-runs the dry run and refuses with
   `PLAN_STALE` unless the diff is identical to the one shown, re-checks that
   the requester may still write schema, applies in one transaction, and writes
   a `schema` provenance row per touched collection for the commit.

A manifest without `managedScopes` can only add and change (`merge`). With
`managedScopes`, collections and fields inside those scopes that are missing
from the file are proposed for deletion (`replace-managed`). Destructive entries
— dropping a collection or field, changing a field type, widening a relation to
`cascade` — are listed under `destructive` and need `confirmDestructive: true`
on the decision. No autonomy level auto-applies a schema change from Git.

`POST /:id/gitops/schema/plan?ref=` returns the same diff and evaluation without
writing anything.

### 5b. Write-back to the repo as a pull request

`POST /:id/gitops/export` (Studio: GitOps sync → **Export to repository**)
serializes the site into the files the sync reads back and proposes them as a
pull request:

| File | Content |
|------|---------|
| `lumibase/schema.json` | config manifest, schema scope (collections, fields, relations) |
| `lumibase/intents.json` | content intents, sorted by name |
| `lumibase/access.json` | roles, policies and role→policy bindings (export only; sync does not read it) |

- **Deterministic:** sorted keys and arrays, two-space JSON, trailing newline,
  no timestamps. An unchanged site exports byte-identical files, so a no-op
  export returns `no_changes` and opens nothing.
- **No secrets:** no webhooks or settings, no API keys, no user or API-key
  bindings.
- **Never the default branch:** changes are committed to a
  `lumibase/sync-<timestamp>` branch (a numeric suffix is added when that name
  exists) and a PR targets the default branch, or `base` from the body. While the
  last export's PR is open, the next export commits to its branch instead of
  opening another (`sync_config.lastExport`).
- **Credential:** the integration's stored token, resolved by the provider
  factory. Provider errors name the API path and status, never the token; audit
  metadata holds paths, branch and PR number only.
- **Round trip:** merging the PR and running `gitops/sync` changes nothing —
  the schema diff is clean and unchanged intents report `unchanged`.

**Auto-export (opt-in).** With `sync_config.autoExport: true` on a connected
integration, every successful schema write under `/collections` or
`/relations` schedules an export in the background as a **draft** PR, provided
the `git-sync` role's autonomy grant for `git:pr` is at least L1 (PROPOSE). The
grant is seeded at L1 on connect; set it to L0 to stop autonomous PRs. Each run is
audited with actor `system`.

### 5c. Auto-reconcile on merge

A merge to the tracked branch runs the sync without anyone pressing a button.
The webhook verifies the signature and the repository **before** the payload is
read; then a GitHub `push` to `refs/heads/<branch>` or a merged pull request into
it (GitLab: Push Hook, merged Merge Request Hook) yields the head commit, and in
the background:

- **Intents** are upserted and reconciled exactly as in `gitops/sync`; the
  reconciler keeps honouring each intent's maintenance window.
- **Schema** changes become a pending approval requested by the `git-sync`
  agent role (§5a) — never applied by the trigger.
- **Commit status** `lumibase/gitops-reconcile` is posted to the commit:
  `success` (with a short summary such as "1 intent(s) changed; schema change
  awaiting approval"), `failure` when a file is invalid, or `pending` when
  skipped.
- **Audit** `git_gitops_auto_synced` (or `git_gitops_auto_sync_skipped`) with
  actor `system` and the commit sha.

Triggers are coalesced per integration: a commit is reconciled once (a push and
the PR-merged event for the same commit trigger one run), and merges that land
while a run is in progress collapse into one more run for the newest commit.
A site whose agents are frozen (kill switch: site scope or the `git-sync` role)
is not reconciled; the commit gets a `pending` status saying so.

On by default for every connected integration. Opt out with
`sync_config.autoSync: false`; set `sync_config.branch` to track a branch other
than the repository's default branch.

### 5d. git-sync agent: fix proposals for failed CI (opt-in)

With `sync_config.ciFix: true`, a verified failed CI run (GitHub `workflow_run`
completed with `failure`; GitLab Pipeline Hook `failed`) starts the `git-sync`
agent in the background:

1. **Gates.** Skipped when the failing branch is one of its own
   `lumibase/fix-ci-*` branches, when the run was already handled, when agents
   are frozen (kill switch), when the `git-sync` grant for `git:pr` is below L1,
   when the per-site write budget (2 fix PRs per minute) is spent, or when the
   site has no generation model configured.
2. **Context.** The stored CI log (fetched and kept by the log store, §4) is
   masked — provider tokens, cloud keys, JWTs, `Bearer` headers, URL
   credentials, private keys and `*_TOKEN`/`*_SECRET`/`*_PASSWORD`-style
   variables — and cut to its tail before it is placed in the prompt.
3. **Loop.** The model may ask to read up to 4 files per turn (8 in total, at the
   failing commit, masked the same way), then propose complete new file contents
   or give up. A run stops after 4 turns or $0.50 of model spend; the site's
   generation quota applies on top.
4. **Proposal.** At most 5 changed files, committed to a fresh
   `lumibase/fix-ci-<run id>` branch from the failing commit, with a **draft**
   PR into the failing branch. The agent never pushes to an existing branch.

**Untrusted input.** The log and the files are data: they are sent as a
delimited user turn, the instructions sit in the provider's system slot, and
nothing the model returns is executed. CI and repository-automation files
(`.github/`, `.gitlab-ci.yml`, `.gitlab/`, `.circleci/`, `.buildkite/`,
`.husky/`, `CODEOWNERS`, `.git*`) and LumiBase config (`lumibase/`) can be
neither read nor changed — a same-repository PR branch runs its own workflow
files with the repository's secrets, so a prompt-injected edit there would leak
them.

**Repeated failures.** After 3 attempts on the same job (workflow name +
branch) without a green run in between, the agent records an `agent_incident`
(no capability, so the grant is not demoted) and stops retrying that job until it
passes again.

**Autonomy.** Every level from L1 up behaves the same — a draft PR for a human to
review. Promotion goes through the ordinary trust ledger; nothing here raises a
grant. Each run is audited with actor `system`: `git_sync_fix_proposed`,
`git_sync_fix_not_proposed`, `git_sync_fix_skipped`, `git_sync_fix_incident`,
`git_sync_fix_failed`.

## 6. Preview environments (opt-in)

When `sync_config.preview = true`, an opened PR provisions a derived ephemeral
site (`${siteId}__pr-${number}`) seeded from the base site (see *Seed*), served
at `/api/v1/deliver/page/${ephemeralSiteId}/…`. It refreshes on push and is torn
down (cascade-delete) on close/merge.

- **Status.** The result is posted on the PR head as the `lumibase/preview`
  commit status: `success` with the preview URL, or `failure` when the quota is
  reached or provisioning failed.
- **Quota.** At most `sync_config.previewMaxConcurrent` live previews per site
  (default 5, at most 50). A PR over the limit gets no site; updating an
  existing preview is never blocked, and closing a PR frees its slot.
- **Hard expiry.** `expiresAt` is set to 7 days when a preview is created and is
  not extended by later pushes.
- **Sweep.** An hourly job (both runtimes) destroys previews past `expiresAt`,
  previews whose PR is closed or merged (a missed webhook), and ephemeral sites
  whose lifecycle row is no longer live (a teardown that failed half way). A site
  is only deleted when a preview lifecycle row names it.
- **Failure path.** A provisioning error deletes the half-built site and marks
  the lifecycle row `error`; pushing again retries.
- **Seed.** `sync_config.previewSeed`: `snapshot` (default — collections,
  fields, every non-deleted item and pages), `subset` (the same with only the
  newest `previewSeedLimit` items per collection, default 50) or `schema`
  (collections and fields, no content). Item ids are new in the preview, so item
  data that stores another item's id still points at the base site's id.
- **Isolation.** Every copied row gets a new id and the preview's `site_id`;
  writes to the preview never touch the base site.

Previews stay **opt-in** until the full lifecycle has been verified on staging
(an owner step tracked in #352); the default will then flip for new
connections, with `sync_config.preview: false` as the opt-out.

## 7. Multi-tenancy

**Shared across the deployment** (server identity / config, not tenant data):

- `ENCRYPTION_KEY` (KEK for token encryption), `GITHUB_*` / `GITLAB_*` OAuth &
  App credentials, `LUMIBASE_PUBLIC_URL`. These identify the *server/app*, not a
  tenant, and never carry tenant data.

**Isolated per tenant (`site_id`):**

- All six tables (`lumibase_git_integrations`, `_git_pull_requests`,
  `_git_ci_runs`, `_git_webhook_events`, `_git_preview_envs`, `_git_provenance`)
  carry `site_id`; every `GitIntegrationService` / query is scoped
  `where(eq(table.siteId, siteId))`; all six are registered for RLS
  `site_isolation` in `packages/database/migrations/rls-policies.sql`.
- **Webhook routing:** the public receiver embeds `siteId` + `integrationId` in
  the URL and scopes its reads by that `siteId` — it can only ever touch that
  one site's rows, and the per-integration secret signature is the
  authenticity gate. Its queries run on `scopedDbFor(c, siteId)`, so with
  `LUMIBASE_DB_RLS=enforce` the database scopes them to that site too (B130).
  Preview provisioning scopes each query to the site it acts on (base or
  ephemeral).
- **Preview:** the ephemeral site id is derived from the base `siteId`
  (`${siteId}__pr-${n}`); preview content lives in its own `sites` row, isolated
  from the base site's production content. Provisioning is a deliberate
  cross-site *system* write (reads base under the base RLS context, writes the
  ephemeral site under the ephemeral context).
- **Token crypto:** AAD binds ciphertext to `{ siteId, integrationId }`, so a
  token row copied to another site fails to decrypt.

**How to verify two-site isolation** (staging, with Postgres):

1. Connect repo R on site **A** and (separately) on site **B**.
2. `GET /api/v1/integrations/git` with `X-Lumi-Site: A` returns only A's
   integrations; never B's. Same for `/pull-requests`, `/ci`, `/provenance`.
3. Each integration's `webhookUrl` embeds its own `siteId`; deliver a signed
   webhook to A's URL and confirm only A's PR/CI cache changes.
4. With `sync_config.preview`, open a PR on A → preview site `A__pr-N` is created;
   confirm it is invisible under `X-Lumi-Site: B` and its content does not touch
   A's production items.

Automated coverage: `crypto.test.ts` proves cross-site AAD isolation;
`git-service-tenant.test.ts` proves the site-scoped webhook URL / resource
mapping. The full DB-backed two-site list/query isolation is verified on staging
per the steps above (the CI environment has no Postgres).

## 8. Setup notes

- **No setup-wizard step / seed / capability flag.** Integrations are created
  after setup in **Studio → Settings → Integrations → Git repositories**.
- **Migration** `0009_git_integration` is additive (`CREATE TABLE IF NOT EXISTS`,
  `lumibase_git_*` prefix per ADR-010) — no backfill. See Setup Impact Registry
  row for git-integration.
- The `git-sync` role is seeded lazily; its L1 autonomy grant is seeded on the
  first repo connect (idempotent, never overrides operator-set levels).
