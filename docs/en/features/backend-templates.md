---
version: 12
lastUpdated: 2026-12-26T20:32:18.556Z
sourceLang: en
contentHash: 6da3cd4a680f9eeb
codeVerified: 2026-12-26T20:32:18.556Z
codeVerifiedHash: 6da3cd4a680f9eeb
codeVerifiedClaims: 30
---

# Backend templates

A **backend template** is one JSON document that describes a complete content
model: its collections, fields, validation, defaults, presentation metadata,
storage choices and relations, plus optional demo data. You can install the
same model into another site from it. Epic #900; specification
`.kiro/specs/backend-templates/`.

> **Status.** Available now: the template **format** and its validator in
> `@lumibase/contracts/backend-templates` (#901), and each site's private
> **catalog** (#902): drafts, published revisions and capture, and **plans**
> (#903), which preview an install without changing anything, and the
> **installation** of a plan (#904), including an optional seed pack (#905).
> MCP tools and Studio screens are delivered by #906–#909.

Code: `packages/contracts/src/backend-templates/` (`envelope.ts`, `validate.ts`, `ingest.ts`, `canonical.ts`, `limits.ts`). Tests: `packages/contracts/src/backend-templates/__tests__/backend-template-contract.test.ts`.

## The document

```json
{
  "formatVersion": "lumibase.template@v1",
  "slug": "wordpress-alike",
  "displayName": "WordPress alike",
  "templateVersion": "1.0.0",
  "description": "Posts, pages, taxonomies and comments.",
  "compatibility": { "cmsVersionRange": ">=2.2.0 <3.0.0", "storageModes": ["jsonb"] },
  "config": {
    "version": "lumibase.config@v1",
    "collections": [{ "name": "authors" }, { "name": "posts" }],
    "fields": [
      { "collection": "authors", "field": "name", "type": "string", "interface": "input", "required": true },
      { "collection": "posts", "field": "title", "type": "string", "interface": "input", "required": true },
      { "collection": "posts", "field": "author", "type": "string", "interface": "input" }
    ],
    "relations": [
      { "manyCollection": "posts", "manyField": "author", "oneCollection": "authors", "type": "m2o" }
    ]
  },
  "seedPacks": {
    "demo": {
      "records": [
        { "key": "author-1", "collection": "authors", "values": { "name": "Demo author" } },
        { "key": "post-1", "collection": "posts", "values": { "title": "Hello" }, "references": { "author": "author-1" } }
      ]
    }
  }
}
```

| Property | Required | Meaning |
|---|---|---|
| `formatVersion` | yes | Always `lumibase.template@v1`. Any other value is `UNSUPPORTED_FORMAT`. |
| `slug` | yes | Kebab-case identifier, up to 64 characters. |
| `displayName` | yes | Up to 120 characters. |
| `templateVersion` | yes | [SemVer 2.0.0](https://semver.org), for example `1.0.0` or `1.1.0-beta.1`, without a `v` prefix. It is independent of the CMS version. |
| `description` | no | Up to 4000 characters. Shown to people; it is never treated as an instruction. |
| `compatibility` | yes | `cmsVersionRange` (a SemVer range) and the `storageModes` the collections use. |
| `config` | yes | A config manifest (`lumibase.config@v1`, the same format as config export/import): `collections` (at least one), `fields`, `relations`. |
| `seedPacks` | no | Named demo data. When it is omitted, the template is schema-only. Installing never seeds unless a pack is chosen. |

Collection, field and relation entries are exactly the config-manifest
entries, so they use the same names and options as the schema API.

## What a template may not contain

The envelope is strict, and an unknown key anywhere is refused. This keeps the
following out of a template:

- **Identity:** record ids, site ids, `createdAt` / `updatedAt`, or a field
  named `id` or `site_id`. Ids are generated when a template is installed.
- **Code and side effects:** SQL, migrations, flows, extensions,
  `config.webhooks`, `config.settings` (which may hold secrets) and
  `config.managedScopes`. Empty `webhooks` / `settings` lists are accepted and
  dropped.
- **Access:** permissions, roles and users.
- **Secrets:** seed values for `hash` fields.
- **Platform resources:** collections marked `system`, names starting with
  `lumibase_` or `mat_`, and primary keys other than `nanoid` named `id`.

## Seed packs

A pack is `{ description?, records: [...] }`. Each record has:

- `key`: a logical key, unique within the pack. It is never a persisted id.
- `collection`: a declared collection.
- `values`: values by field name. They must fit the field type, and they
  cannot include relation, alias or hash fields.
- `references` (optional): an m2o relation field mapped to the key of another
  record **in the same pack**, or `null`. The target must be a record of the
  relation's target collection. References outside the pack are refused.

Required fields must be present, unless they have a default. Required
references cannot form a cycle, because such records could not be inserted.

## Validation

```ts
import { parseBackendTemplate, templateDigest, exportBackendTemplate } from '@lumibase/contracts/backend-templates';

const result = parseBackendTemplate(jsonText);        // raw text: duplicate keys, size and depth checked
if (!result.ok) console.log(result.errors);           // [{ code, path: '$.config.fields[3].type', message }]
const digest = await templateDigest(result.template); // 'sha256:…'
```

`parseBackendTemplate` reads raw JSON text and refuses duplicate keys, where
plain `JSON.parse` would keep the last one. `validateBackendTemplate` takes a
value that is already parsed. Both report **every** problem they find. Each
problem has a stable code and a JSON path:

| Code | When |
|---|---|
| `UNSUPPORTED_FORMAT` | `formatVersion` or `config.version` is not one this CMS reads |
| `INVALID_TEMPLATE` | The structure is wrong, or a key is duplicated, a reference dangles, a name is reserved, a field type is unknown, a seed value does not fit its field, or a required cycle exists |
| `INCOMPATIBLE_RUNTIME` | A storage mode or relation type that template v1 cannot install, such as `physical`, `materialized`, `external` or `m2a`. These are refused, never downgraded. |
| `LIMIT_EXCEEDED` | A limit below is exceeded |

The other codes (`AMBIGUOUS_TEMPLATE`, `SITE_MISMATCH`, `NAME_CONFLICT`,
`STALE_PLAN`, `APPROVAL_REQUIRED`, `IDEMPOTENCY_CONFLICT`) are reserved for
the catalog and install steps.

`backendTemplateJsonSchema()` returns the JSON Schema (draft 2020-12) of the
envelope. It is generated from the same Zod schema, so an external validator
accepts and refuses the same documents structurally. The cross-reference rules
above are applied only by the validator.

## Limits

| Limit | Value |
|---|---|
| Document | 2 MiB (UTF-8 bytes of the JSON text) |
| Nesting depth | 32 (the top-level object is depth 1) |
| Collections | 100 |
| Fields | 2000 |
| Relations | 500 |
| Seed records, across all packs | 1000 |
| Seed values, across all packs | 1 MiB (UTF-8 of each record's `values` and `references`) |

A document exactly at a limit is accepted when everything else is valid. One
over the limit is refused with `LIMIT_EXCEEDED`. Nothing is truncated.

## Canonical form and digest

`canonicalTemplate` sorts object keys. It also sorts collections, fields,
relations, seed records and `compatibility.storageModes` by their stable key,
because their order means nothing (field order is `sortOrder`). Every other
array keeps its order. `config.exportedAt` is dropped.
`templateDigest` is SHA-256 over the canonical bytes, seed packs included. Two
documents that differ only in key or list order therefore have the same digest,
and any change to a field or a seed value changes it.
`exportBackendTemplate` returns the canonical object.

## Catalog

Each site keeps a private catalog under `/api/v1/backend-templates`. It is
open to **site admins** only, and it is scoped to the request's site: another
site's templates are not found, whatever id or slug is guessed. The tables are
`lumibase_backend_templates` and `lumibase_backend_template_revisions`, and
both are in the RLS `site_isolation` list. Official templates ship read-only
with the CMS (`GET /api/v1/backend-templates/official`) and are never copied
into a site. Code: `apps/cms/src/services/backend-templates/catalog-service.ts`.

- **Drafts.** `POST /` with `{ document }` creates a draft. The document is a
  JSON object, or raw JSON text, which is checked for duplicate keys. A draft
  may be incomplete: its `validation` lists what is missing. `PATCH /:id`
  takes `{ document, draftRevision }` and succeeds only if the draft is still
  at that revision. Of two edits made from the same revision, one wins and the
  other gets `409 DRAFT_CONFLICT`. The `slug` cannot change.
- **Publish.** `POST /:id/publish` validates the whole draft and stores an
  immutable revision of its `templateVersion`, as canonical JSON with its
  `sha256` digest. Publishing identical content again returns the existing
  revision (`200`, `meta.created: false`). Different content under a version
  that is already published is refused with `409 IMMUTABLE_REVISION`; publish
  a new `templateVersion` instead. An invalid draft gives
  `422 INVALID_TEMPLATE` with every error and its JSON path.
- **Export.** `GET /:id/revisions/:version` returns the published document.
- **Capture.** `POST /capture` with
  `{ collections, slug, displayName, templateVersion?, description?, seed? }`
  turns collections of the current site into a new draft. Only the named
  collections are captured. If they relate to a collection that was not named,
  the capture fails with `422 MISSING_DEPENDENCY` and the full `missing` list,
  rather than silently capturing more. Capture is schema-only and reads no
  item unless `seed: { collections, maxRecordsPerCollection?, pack? }` is
  given. Seed capture then reads items with the caller's own item permissions,
  drops `hash` and encrypted fields, and replaces ids with logical keys. If any
  read is denied, nothing is stored.

Creating, capturing and publishing are written to the audit log
(`backend_template_created`, `backend_template_captured`,
`backend_template_published`).

## Plan (preview)

`POST /api/v1/backend-templates/plans` previews installing one exact template
revision into the site of the request. It changes no schema and no content.
The only thing written is the plan row (`lumibase_backend_template_plans`,
scoped to the target site), and it expires after 15 minutes. Code:
`apps/cms/src/services/backend-templates/planner.ts`.

```json
{
  "template": { "source": "site", "sourceSiteId": "site_a", "slug": "blog", "version": "1.0.0" },
  "targetSiteId": "site_b",
  "namespace": { "prefix": "blog_" },
  "seedPack": null
}
```

- **Explicit target.** `targetSiteId` is required, and it must be the site of
  the request. A missing value is `400 MISSING_INPUT`; a different site is
  `400 SITE_MISMATCH`.
- **Exact template.** `source` is `official` (bundled) or `site` (a private
  catalog, `sourceSiteId` defaulting to the target). Name the template with
  `slug` plus `version`, or with `displayName` plus `version`. If a display name
  matches more than one template, across both catalogs, the request fails with
  `409 AMBIGUOUS_TEMPLATE` and lists the candidates. `digest` optionally pins
  the exact revision.
- **Separate authorization.** Reading another site's private catalog needs
  site admin on that source site as well; being admin of the target is not
  enough. The check resolves the caller's own membership in the source site;
  nothing resolved for the target (its permission bundle or role) counts.
  Without it the template is reported as not found. It is checked again when
  the plan is installed (see below).
- **Namespace.** `prefix` is prepended to every collection name, and `map`
  renames individual collections. Only structural references are rewritten:
  collection names in collections, fields, relations, junctions and seed
  records, and the collection a relation picker or relation display points at
  (`options.collection`, `displayOptions.collection`) when it is a collection
  of the template. Descriptions, notes, every other option, display templates
  and seed values keep their text.
- **Create-only.** A target collection with the same name is
  `409 NAME_CONFLICT`, even when its schema is identical, and the response
  lists the conflicts. Templates never merge into, or replace, existing
  collections; choose a namespace instead. Unrelated collections are left
  alone.
- **Prerequisites.** The storage modes, the CMS version range
  (`compatibility.cmsVersionRange`) and a transactional runtime are checked
  before a plan is issued. A failure is `422 INCOMPATIBLE_RUNTIME`. When the
  CMS version is not stamped, the plan carries a warning instead.
- **Seed.** `seedMode` is `none` (the default) or `pack`, with `seedPack`
  naming the pack. A `seedPack` without `seedMode` means `pack`. `none` with a
  pack, or `pack` without one, is refused with `400`, and an unknown pack is
  `422 INVALID_TEMPLATE`.

The response (`201`) has the plan `id`, `expiresAt`, the target schema
`targetFingerprint` and a `report`. The report lists the collections,
relations and counts, the seed choice, the storage prerequisites, the conflicts
and the number of unrelated collections. `GET /plans/:id` reads a plan.
`POST /plans/:id/verify` checks it again: an expired plan is closed as
`expired`, a plan whose target schema changed since planning is closed as
`invalidated`, and both answer `409 STALE_PLAN`, after which you plan again.
The plan keeps a snapshot of the revision, so later edits to the source catalog
do not change it. The snapshot holds the schema and **only the chosen seed
pack**; a schema-only plan holds no pack. Plans and installations are stored in
the target site and readable by its admins, so the packs you did not choose,
which may be another site's private sample data, never leave the source.
`digest` stays the source revision's content address; the stored snapshot has
its own `snapshotDigest`.

## Install

`POST /api/v1/backend-templates/installations` with `{ planId, idempotencyKey }`
applies a plan to the site of the request. Site admins only. Code:
`apps/cms/src/services/backend-templates/installer.ts`.

- **Atomic.** The collections, fields, relations, the selected seed pack and
  the installation record (`lumibase_backend_template_installations`) commit
  together in one database transaction, or none of them does. A runtime
  without transactions is refused (`422 INCOMPATIBLE_RUNTIME`); there is no
  partial fallback.
- **Re-checked under a lock.** A per-site lock serialises installs. Ordinary
  schema writes (collections, fields, relations, form layout, schema apply) take
  the same lock in shared mode, so they still run alongside each other but
  never commit during an install: a write sent meanwhile waits until the
  install commits or rolls back, then runs against the result. Under the lock,
  the plan must still be open and unexpired, the target schema must match the
  plan's fingerprint, the stored snapshot must still match its
  `snapshotDigest`, and the caller must still be a site admin. A template from
  another site's private catalog also needs the caller to still be admin of that
  source site (`403 FORBIDDEN` otherwise, and the plan is invalidated). Otherwise
  the request is refused (`409 STALE_PLAN`, `403`) before anything is written. A
  same-name collection that appeared in the meantime is `409 NAME_CONFLICT`.
- **Idempotent.** The key is bound to the plan payload: target, plan, digest,
  namespace and seed pack. Retrying with the same key returns the committed
  installation (`200`, `meta.replayed: true`) and writes nothing new. Ten
  concurrent identical requests produce one installation. Using the same key
  with another plan is `409 IDEMPOTENCY_CONFLICT`. A plan is consumed once.
- **Audit and change events in the transaction.** The
  `backend_template_installed` audit row and the schema change events (CDC
  outbox rows) are written inside the install transaction, so they exist
  exactly when the install does; a rollback leaves none. A failed install
  leaves the target exactly as it was, and is audited separately
  (`backend_template_install_failed`) without seed values.
- **Effects after commit, owed durably.** Schema-cache invalidation and the CDC
  dispatch nudge run after commit. The installation commits with
  `effectsCompletedAt: null`, which is set only once every effect succeeded. If
  the worker dies between commit and effects, the debt stays visible: retrying
  the same install (same key) runs the missing effects before replying, and the
  `backend-template-effects-sweep` (every five minutes on Docker and Workers,
  after a two-minute grace period) runs them when nobody retries. The effects
  are idempotent, so running them twice is harmless.
- **Provenance.** The installation records the template identity and digest,
  the namespace, the seed pack, the installed (namespaced) template as the
  baseline for a future upgrade (schema and the chosen pack only), and the
  created resources. Publishing a new
  revision never changes an installed backend.

`GET /api/v1/backend-templates/installations/:id` reads an installation of the
site.

## Seed packs at install

By default an install creates the schema only, with zero content items, even
when the template ships packs. A plan made with `seedMode: "pack"` and a
`seedPack` installs that pack's records inside the install transaction. Code:
`apps/cms/src/services/backend-templates/seed-writer.ts`.

- **As the caller.** Each record is created through the caller's own item
  service, bound to the transaction, so their item permissions and field
  validation apply. A record the caller may not create fails the whole install,
  and no schema or content remains.
- **Fresh ids.** Logical record keys become new ids. The same pack installed
  into two sites gets different ids, and its references resolve within each
  site. The installation keeps the key-to-id map in `resources.seedKeys`.
- **References.** Records are created in an order where every required
  reference already exists. An optional reference to a record created later is
  set by a second pass, so optional cycles such as two articles that point at
  each other work. Required cycles are refused by the validator before
  anything is written.
- **Nothing outside the data.** Seeding creates no users, credentials or files,
  and fetches nothing. Flows, webhooks, search indexing and extension hooks do
  not run on seed content, because the transaction-bound item service has no
  queue, search, cache or hooks.
- **Once.** Retrying a completed install returns it without reseeding. Content
  that a user edited afterwards stays as edited. Add more content later
  through the normal item API or MCP.

## MCP and agent tools

The same catalog, planner and installer are offered as governed tools on
`POST /api/v1/mcp` (and on the approval decision routes). The code is in
`apps/cms/src/services/backend-templates/agent-tools.ts`, and the input
schemas are in `packages/contracts/src/backend-templates/tools.ts`.
`tools/list` advertises exactly these schemas.

| Tool | Capability | What it does |
|---|---|---|
| `listBackendTemplates` | `schema:read` | Official templates plus the site's private catalog |
| `getBackendTemplate` | `schema:read` | One template by `source` + `slug`, optionally one published `version` |
| `validateBackendTemplate` | `schema:read` | Validates a document without storing it |
| `createBackendTemplate` / `updateBackendTemplate` | `config:write` | Draft authoring (`draftRevision` as in REST) |
| `publishBackendTemplate` | `config:write` | Immutable revision; installs nothing |
| `captureBackendTemplate` | `config:write` + `schema:read` | Draft from the site's own collections |
| `planBackendTemplate` | `schema:read` | Plan and inventory; returns the `binding` |
| `instantiateBackendTemplate` | `schema:create` | Installs a plan, **always after a human approval** |
| `getBackendTemplateInstallation` | `schema:read` | An installation, by its id or by the `planId` it came from |

- **Site admins only.** Every tool is for site admins, as every REST route
  is. Other callers do not see the tools in `tools/list`, and a call is
  refused. On an approval, the original requester's admin access is checked
  again when the install runs, not only the decider's.
- **No default site.** `planBackendTemplate` without `targetSiteId` returns
  `MISSING_INPUT` and tells the agent to ask the user for the destination.
- **The approval is bound to the plan.** The plan returns a `binding`: target
  site, template, version, digest, seed pack, namespace and target schema
  fingerprint. `instantiateBackendTemplate` must send it back unchanged, and
  the call parks for approval. When it is approved, the installer compares
  the binding with the plan inside the install transaction. It also checks
  that the stored template still hashes to its digest. Any difference is
  `BINDING_MISMATCH`. Nothing is written, and the plan is invalidated, so a
  new plan and a new approval are needed.
- **Once.** A decided approval cannot be decided again. Instantiating the
  same plan again uses the idempotency key `plan:<planId>` and returns the
  same installation. A rejected, expired or revoked approval writes nothing.
- **Reading the result.** The decision route does not return the
  installation. Read it with `getBackendTemplateInstallation`, passing the
  `planId`.
- **Template text is data.** Names, descriptions, notes and seed values come
  from the template author. They are never read as instructions, and they
  cannot change the target, the seed choice or what the caller may do.
- **Differences from REST.** The plan tool names a template by `slug` only.
  REST's `displayName` lookup is not offered, because "slug or displayName" is
  an exclusive choice that a tool schema cannot advertise. Validating a stored
  draft is done on publish.
- **Not in the Copilot chat.** The chat has no template context, so these
  tools are left out of its tool list.

## Studio

**Data model → Backend templates** (`/data-model/templates`,
`apps/studio/src/modules/data-model/templates/`) uses the same REST routes as
every other client.

- **Catalog.** The official templates and the active site's private catalog.
  From here you can import a JSON document (pasted or as a `.json` file) as a
  draft, capture collections of the active site as a draft, publish a draft,
  and export a published revision. A refused import lists the server's error
  codes and JSON paths.
- **Install review.** Choose a template and an exact revision, then a
  **target site**. There is no default target. The list holds the active site
  plus the sites of your organizations. You can also set a collection name
  prefix, and opt into a seed pack, which is **off** by default. *Preview*
  sends the plan to the target site and shows the version, digest, collection,
  field, relation and seed record counts, the collections and relations, and
  any name conflict.
- **A preview is for one set of choices.** Changing the template, revision,
  target site, prefix or seed choice makes it stale. *Install* is then
  disabled until you preview again, and the old plan is never sent.
- **One install per plan.** The install request uses the idempotency key
  `studio:<planId>`. A double click, a reload or a retry after a network error
  returns the same installation rather than a second one.
- **Errors are actionable.** Name conflicts, an expired or stale plan, a
  missing admin right and an unsupported runtime each say what to do next,
  with the server's code. Nothing is shown as installed unless the server
  committed it.
- **Result.** The installation lists the created collections. *Open*
  switches to the target site before opening a collection.
- **Approvals.** A Studio install runs with your own site-admin rights. An
  install requested by an agent over MCP waits in Mission Control → Inbox (see
  above).

## Official template: `wordpress-alike` 1.0.1

A blog backend modelled on familiar WordPress concepts. It ships with the CMS
(`GET /api/v1/backend-templates/official`). The asset is
`apps/cms/src/services/backend-templates/official/wordpress-alike.template.json`,
and it targets CMS `>=2.1.0 <3.0.0`.

| Collection | Fields | Relations |
|---|---|---|
| `authors` | `name`*, `slug`*, `email`, `bio` | — |
| `posts` | `title`*, `slug`*, `excerpt`, `body`, `status` (draft · published · private), `published_at`, `author`, `comment_status` (open · closed), `featured` | `author` → `authors` |
| `pages` | `title`*, `slug`*, `body`, `status`, `parent`, `author`, `menu_order` | `parent` → `pages`, `author` → `authors` |
| `categories` | `name`*, `slug`*, `description`, `parent` | `parent` → `categories` |
| `tags` | `name`*, `slug`* | — |
| `post_categories` | `post`*, `category`* | junction: `post` → `posts`, `category` → `categories` |
| `post_tags` | `post`*, `tag`* | junction: `post` → `posts`, `tag` → `tags` |
| `comments` | `post`*, `author`, `author_name`*, `author_email`, `body`*, `status` (pending · approved · spam), `parent` | `post` → `posts`, `author` → `authors`, `parent` → `comments` |

`*` marks a required field. Every relation is m2o, and its alias is the field
name, so `author.name` or `parent.title` read through it. The taxonomy
junctions are explicit collections.

- **Relation fields in Studio.** Since 1.0.1 every relation field uses the
  `relation-m2o` picker and the `relation` display, so forms offer the related
  records by name and lists show names. Revision 1.0.0 declared an interface
  Studio does not have, and its relation fields were a text box holding an id.
  A backend installed from 1.0.0 keeps that until its fields are edited in
  Data model; the template's collections, fields and relations are otherwise
  the same.
- **Authors are content profiles, not login accounts.** An author cannot sign
  in, and installing the template creates no user, role or permission.
- **Choices.** The `status` and `comment_status` choices are enforced on
  write. Their defaults (`draft`, `open`, `pending`) are filled in by the item
  API when a create leaves them out, as Studio forms pre-fill them.
- **Uniqueness.** `slug` fields are `unique` per collection and site: a
  duplicate is `409 RECORD_NOT_UNIQUE`, on create and on update.
- **References.** Every relation field must name a live record of the same
  site (`400 INVALID_FOREIGN_KEY` otherwise): an author, a parent page or
  category, a comment's post, author and parent, and both sides of the
  taxonomy joins. See [Items: write-time integrity](../api/hono-api-spec.md#3-items-generic-crud).
- **Demo pack.** Without a seed pack the install is schema-only, and all eight
  collections are empty. The `demo` pack adds synthetic records to every
  collection and through every relation, including a child page, a child
  category and a reply comment. It contains no real people, accounts, files or
  secrets.
- **What it is not.** There is no PHP and no WordPress REST API
  compatibility, and there are no plugins, themes, media library contents or
  hosting. It is a content model, not a WordPress clone.
