---
sourceLang: en
version: 7
lastUpdated: 2026-12-08T05:21:13.215Z
contentHash: 25de27d08cf91dbf
codeVerified: 2026-12-08T05:21:13.215Z
codeVerifiedHash: 25de27d08cf91dbf
codeVerifiedClaims: 18
---

# Content Environments

A content environment is an isolated copy of a site — its schema and, if you
choose, its content — where you can make a large change (rename fields, change
types, rewrite a hundred items for a new structure) without touching
production. When the work is done, you promote the schema and then the content
back to the original site, the **origin**.

Environments are tracked in [#853](https://github.com/khuepm/LumiBase/issues/853).
They ship dark behind the `content-environments` [release flag](./release-flags.md):
until the flag is released on the deployment and switched on for the site,
every route answers `404`.

## How it works

An environment is a **child site** of the origin, in the same organization.
Everything that is already isolated per site — queries, row-level security,
cache keys, search indexes — isolates the environment without any change. Three
tables hold what a site row cannot (`packages/database/src/schema/environments.ts`,
migration `0059_content_environments`):

| Table | Belongs to | Holds |
|---|---|---|
| `lumibase_environments` | origin | key, name, status, content scope, fork progress |
| `lumibase_environment_lineage` | environment | the identity map from each copied row to its origin row, with the **base**: the origin's state at fork time or at the last promote |
| `lumibase_environment_merge_runs` | origin | every applied promote with per-item outcomes |

Items keep their id across the fork (the same id in two sites). Collections,
fields, relations, files and folders get new ids and are mapped through
lineage.

## Fork

`POST /api/v1/environments` with `{ key, name, contentScope }` creates the
child site and answers `202` with `status: "forking"`. `contentScope` is
`{ mode: "none" }` (schema only), `{ mode: "all" }` or
`{ mode: "collections", collections: [...] }`.

The fork runs in steps under a short lease, like background imports: the
request runs the first steps, and the minute tick resumes the rest on Docker
and on Workers. Each step is idempotent, so a fork that stopped half-way
continues without duplicating rows. A fork that fails is `failed` with a reason;
`POST /api/v1/environments/:key/retry` resumes it from where it stopped.

What a fork copies:

- every collection, field and relation;
- roles, policies and permissions — but only the person who forked becomes a
  member of the environment;
- settings, except secrets and outbound targets (`revalidation.*`, mail,
  release flags, encryption and similar keys);
- webhooks and flows, **inactive**, webhooks without their secret or headers;
- folders and file metadata: the copy points at the same storage object, so no
  bytes are duplicated;
- items of the collections in scope, with the same id. Encrypted fields are
  decrypted with the origin's key context and encrypted again for the
  environment. References to files are mapped to the environment's file rows;
  a many-to-one reference into a collection outside the scope is kept and
  marked external.

What a fork never copies: API keys, sessions, audit log, revisions, agent
memory and trust ledger, releases, content versions, materialized collections,
Firebase Sync pipelines, Change Feed subscriptions, deployments, intents and
extensions. No extension is enabled in a new environment.

Limits are platform ceilings set by the operator
([environment variables](../deployment/environment-variables.md#content-environments)):
3 environments per origin and 20 per organization, 50 000 items in the content
scope, 100 000 file rows and 20 000 schema, access and configuration rows per
fork, and 10 new environments per origin per hour (deleted ones count). A site
admin may lower the first and the item limit for their site with the settings
`environments.maxPerSite` and `environments.maxItemsPerFork`, never raise them
(`400 SETTING_LIMIT_EXCEEDS_PLATFORM`). Over a limit, the fork is refused with
`409 ENVIRONMENT_LIMIT_REACHED`, `409 ENVIRONMENT_ORGANIZATION_LIMIT_REACHED`,
`409 ENVIRONMENT_TOO_LARGE` or `429 ENVIRONMENT_RATE_LIMITED`; the limits are
checked under a lock, so concurrent requests cannot exceed them. An environment
cannot itself be forked (`409 ENVIRONMENT_NESTING_UNSUPPORTED`).

## Working in an environment

In Studio, **Settings → Environments → Open in Studio** switches the active
site to the environment. A banner stays on every screen while you are inside
one, with a way back to the origin.

Nothing in an environment reaches the outside world:

- webhooks and flows are copied inactive, and the flow dispatcher, the
  Change Feed webhook sender, Firebase Sync, ISR revalidation and agent push
  notifications also refuse to send for an environment, even if someone turns
  them back on;
- push notifications stay off until an admin of the environment sets
  `environments.sideEffects.notifications` to `true`;
- public delivery of an environment answers `X-Robots-Tag: noindex, nofollow`.

The child site carries a platform setting, `environment.origin`, that these
checks read. The settings API refuses to write or delete any `environment.*`
key (`403 SETTING_RESERVED`).

## Promote the schema

`POST /api/v1/environments/:key/promote/schema` with `{ dryRun: true }` returns
the plan; with `dryRun: false` it applies it.

Rows are matched by lineage, not by name. For each collection, field and
relation, the plan compares three states — the base, the environment now and
the origin now:

| Origin vs base | Environment vs base | Action |
|---|---|---|
| same | same | `unchanged` |
| same | changed | `create`, `update` or `rename` |
| changed | same | `origin-only` (nothing to do) |
| changed | changed | `conflict` |

A field renamed in the environment is promoted as a **rename**, and the
origin's values move to the new name. Some changes are refused with a reason
(`blocked`): renaming a collection, renaming an encrypted field, switching a
field's encryption on or off, and changing which field a relation lives on.

An apply is refused with `422` until:

- every conflict has a resolution: `resolutions: [{ kind, key, take: "origin" | "environment" }]`
  (`UNRESOLVED_CONFLICTS`);
- risky changes — rename, type change, delete — carry `confirmRiskyChange: true`
  (`RISKY_CHANGE_UNCONFIRMED`);
- a type change carries a plan with a strategy, for example
  `migrationPlans: { "posts.rating": { "strategy": "cast-integer" } }`
  (`MIGRATION_PLAN_REQUIRED`).

The apply runs in one transaction on the origin. **It cannot be undone.** A
type change also converts the values already stored in the origin — items
created there after the fork included — by the plan's strategy: `cast` (to the
new type), `cast-integer`, `cast-float`, `cast-string`, `cast-boolean`, `keep`
or `clear`. One value that does not convert fails the whole promote
(`422 MIGRATION_FAILED`, with the items) and nothing is written; an unknown
strategy is `MIGRATION_PLAN_UNSUPPORTED`. Encrypted fields accept only `keep`
or `clear`.

## Promote content

`POST /api/v1/environments/:key/promote/content` with `{ dryRun, items? }`
promotes items changed in the environment; `items: [{ collection, itemId }]`
limits the run to those items.

Each item is compared in the origin's terms (file ids mapped back, encrypted
values compared by hash):

| Result | When |
|---|---|
| `promote` | only the environment changed the item |
| `create` | the item was created in the environment; it is created in the origin with the **same id** |
| `delete` | the item was deleted in the environment and the origin did not change it |
| `conflict` | the origin changed the item too — **it is never overwritten** |
| `blocked` | `SCHEMA_NOT_PROMOTED` (promote the schema first) or `DEPENDENCY_NOT_PROMOTED` (it references an item that is neither in the origin nor in this run) |

Writes go through your own permissions on the origin, with its validation,
editorial workflow and pinned fields, exactly as a normal edit. Each update
sends the origin version the plan was made from, so an edit that lands in the
origin between the plan and the write turns the item into a `conflict` instead
of being lost. New items are created in dependency order; two new items that
reference each other are created first and linked after. Files that exist only
in the environment are registered in the origin, on the same storage object.

What is promoted is the item's `data`. Its status, publish window and order stay
as they are in the origin; an item created by the promote takes the
environment's status through the editorial workflow.

The result lists every item with an outcome (`promoted`, `created`, `deleted`,
`conflict`, `skipped`, `failed`, `unchanged`). Revisions written in the origin
name the source: `sources: [{ type: "environment", environmentId, mergeRunId }]`.
A run that stops half-way can be repeated: applied items now match their new
base and are not written twice. One run looks at up to 2 000 items
(`truncated: true` beyond that; run again).

A small apply finishes in the request (`200` with every outcome). One with more
than `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` writes (default 100) answers `202`
with `{ mergeRunId, async: true, status: "running", progress }` and continues in
the background: the request starts it, and the minute tick resumes it under a
lease until it ends. Every step re-checks your permissions on the origin; if
they were revoked the run fails and releases the lock. A worker that dies
mid-chunk is resumed without writing an item twice. Follow it with
`GET …/merge-runs/:id` (`progress: { done, total }`); the environment stays
locked (`409 ENVIRONMENT_BUSY`) until it ends. A merge applies the same way.

To bring an item the origin also changed, use the three-way merge below.

## Merge (three-way)

`POST /api/v1/environments/:key/merge` with `{ dryRun, items?, resolutions? }`
does everything a content promote does, and also merges the items a promote
lists as `conflict`. Each such item is compared field by field against its
**base** — the snapshot taken at the fork, or at the last promote or merge of
that item:

| Origin vs base | Environment vs base | Result |
|---|---|---|
| same | same | nothing to do |
| same | changed | the environment's value is written (`auto`) |
| changed | same | the origin keeps its value |
| changed | changed, to the same value | nothing to do |
| changed | changed, differently | **conflict** |

A field whose interface is `translatable-text` is compared per locale, so an
edit to `vi` in one site and to `en` in the other merges on its own. Arrays
(blocks, many-to-many) are one value. A field pinned in the origin (Law Zero)
that the environment wants to change is a conflict too (`PINNED`). An item with
no base compares every field that differs as a conflict (`BASE_MISSING`);
nothing is guessed.

The dry-run lists, per item, `auto` changes and `conflicts` with the base,
origin and environment values. Values of encrypted fields are never shown
(`redacted: "encrypted"`), nor values of fields your role cannot read
(`redacted: "hidden"`).

Each conflict needs a resolution before anything is written. `resolutions` is
keyed by `collection/itemId`, then by the change key (`field`, or
`field:locale`):

```json
{
  "dryRun": false,
  "resolutions": {
    "posts/hello": { "title": "environment", "headline:vi": "origin", "summary": { "custom": "Both" } },
    "posts/bye": { "$item": "origin" }
  }
}
```

`origin` keeps the origin's value, `environment` takes the environment's,
`{ "custom": value }` writes your own. While **one** conflict in the run is
left without a resolution, the merge answers
`422 UNRESOLVED_CONFLICTS` (`details.items` lists them) and writes nothing.

When one side deleted the item and the other changed it, the choice is per item
(`$item`). Deleted in the environment, changed in the origin: `origin` keeps
it, `environment` deletes it in the origin. Deleted in the origin, changed in
the environment: only `origin` — a merge does not bring back a deleted item.

Merged items are written like a promote: your permissions, the origin's
validation and editorial workflow, and the planned origin version as a
precondition, so an edit that lands in between makes the item a `conflict`
(outcome `merged` otherwise). After a merge the item's base is the environment's
version, so a later promote does not mistake origin-only edits for something to
undo.

## Undo a merge

`POST /api/v1/environments/:key/merge-runs/:id/revert` undoes a merge run, item
by item:

- an item the merge updated gets back the values it replaced, including
  encrypted fields, **only while nobody edited it since**; otherwise the item
  is reported as `conflict` and left alone;
- an item the merge created is soft-deleted;
- an item the merge deleted is reported (`DELETE_NOT_REVERTIBLE`); there is no
  restore.

The undo is a run of its own (`kind: "revert"`), its revisions name it as their
source, and the merge run becomes `reverted`; a run is undone once. A schema
promote cannot be undone.

Undo data is kept for the 20 newest merge runs of an environment, for at most
30 days (both configurable by the operator), pruned by the minute tick. An older
run stays in the history with `plan.undoExpired` and can no longer be undone
(`409 NOT_REVERTIBLE`); run rows themselves are deleted after 365 days. A run
that stopped half way (`failed`) records the items it wrote, and those can be
undone too (Studio offers Undo on it); each undo is pinned to the version that
run's own write left, so an item someone wrote since is reported as a
`conflict` and left alone.

## Concurrency and audit

A promote, merge or undo moves the environment to `merging`; while one runs,
any other promote, merge or undo on the same origin answers
`409 ENVIRONMENT_BUSY`, and so does deleting that environment. A lock left by a crashed promote is taken over after
15 minutes without a write; a running promote renews it before every item and
every minute while it plans (for at most an hour, so a hung process cannot hold
it forever). The lock belongs to the origin: taking over a stale
lock, from the same environment or another one, fences the old run, which stops
before its next write
(`409 MERGE_LOCK_LOST`). Dry runs take no lock but at most 2 run at once per
origin (`429 ENVIRONMENT_DRY_RUN_BUSY`).

Audit events: `environment_forked`, `environment_deleted`,
`environment_schema_promoted`, `environment_content_promoted`,
`environment_merged`, `environment_merge_reverted`. Metadata carries
ids and counts, never item content.

## Who can do what

Every route needs a signed-in staff user who is an administrator of the origin
site. API keys are refused, even with `schema:write` (`403 STAFF_USER_REQUIRED`).
An environment is always looked up under the request's own site; another
site's key answers `404`. No agent skill can fork or promote in this version.

## Delete

`DELETE /api/v1/environments/:key` deletes the child site and everything in it.
The origin is not touched, and storage objects shared with the origin are not
deleted. Inside an environment, deleting a file that came from the fork keeps
the origin's object, and replacing its content writes the new bytes under a
key of the environment.

## Limits of this version

- One level: an environment cannot be forked.
- There is no rebase from the origin: origin changes reach an environment only
  by forking a new one.
- A merge compares top-level fields (per locale for `translatable-text`);
  arrays and nested JSON are one value.
- File ids are mapped in fields whose interface is `file` or `files`. File ids
  inside rich text or free-form JSON keep their origin value.
- Objects that exist only in the site-prefixed media library (`/media`) are not
  shared with an environment.

## Studio

**Settings → Environments** (shown once the flag is on): fork, watch progress,
open, retry, delete, and preview the schema and content plans before applying
them. **Merge (three-way)** shows each conflict as Base / Origin / Environment
with a choice per field (or a custom JSON value); **Merge** stays disabled
until every conflict has one. **History** lists the runs, with **Undo** on a
merge run; a schema promote is marked as not undoable.

## API summary

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/environments` | List |
| `POST` | `/api/v1/environments` | Fork (`202`) |
| `GET` | `/api/v1/environments/:key` | Detail with `originChanged`, `changedItems`, `truncated` |
| `DELETE` | `/api/v1/environments/:key` | Delete |
| `POST` | `/api/v1/environments/:key/retry` | Resume a failed fork |
| `POST` | `/api/v1/environments/:key/promote/schema` | Schema plan / apply |
| `POST` | `/api/v1/environments/:key/promote/content` | Content plan / apply |
| `POST` | `/api/v1/environments/:key/merge` | Three-way merge plan / apply |
| `GET` | `/api/v1/environments/:key/merge-runs` | Applied promotes, merges and undos |
| `POST` | `/api/v1/environments/:key/merge-runs/:id/revert` | Undo a merge run |

Full request and error reference: [API spec](../api/hono-api-spec.md#3d-content-environments-853).
