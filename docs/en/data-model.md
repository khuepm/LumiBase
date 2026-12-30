---
version: 61
lastUpdated: 2026-12-30T22:18:30.099Z
sourceLang: en
contentHash: a352d72338168566
codeVerified: 2026-12-30T22:18:30.099Z
codeVerifiedHash: a352d72338168566
codeVerifiedClaims: 22
---

# Data Model (Drizzle / Postgres)

This document describes the tables declared in `packages/database/src/schema/`. Internal database rows use text IDs by default. No-code content collections also carry a logical item primary key strategy through `collections.primaryKeyField` and `collections.primaryKeyType`.

Site-plane domain rows carry `site_id`; organization-plane rows carry `organization_id`.

> **Physical table names carry a `lumibase_` prefix.** Every LumiBase system table
> is physically named `lumibase_<name>` (e.g. the logical `users` table is physically
> `lumibase_users`), created by the `0000_lumibase_init` migration. This reserves the
> `lumibase_` namespace for the platform,
> so any table WITHOUT that prefix is unambiguously user-created (or a `mat_*`
> materialization). See [ADR-010](./architecture/decisions/adr-010-lumibase-table-prefix.md).
> The section headings below use the short logical name for readability; the
> summary table lists the physical names.

Schema files are split by domain:

| File | Tables (physical) |
|------|------|
| `core.ts` | `lumibase_identity_pools`, `lumibase_organizations`, `lumibase_organization_members`, `lumibase_sites`, `lumibase_users`, `lumibase_user_sites`, `lumibase_teams`, `lumibase_team_members`, `lumibase_notifications` |
| `access.ts` | `lumibase_roles`, `lumibase_policies`, `lumibase_role_policies`, `lumibase_user_policies`, `lumibase_permissions`, `lumibase_refresh_tokens` |
| `cms.ts` | `lumibase_pages`, `lumibase_collections`, `lumibase_fields`, `lumibase_relations`, `lumibase_items`, `lumibase_revisions`, `lumibase_releases`, `lumibase_release_items`, `lumibase_activity`, `lumibase_flows`, `lumibase_flow_runs`, `lumibase_flow_revisions`, `lumibase_flow_mail_sends`, `lumibase_operations`, `lumibase_materialized_collections` |
| `platform.ts` | `lumibase_folders`, `lumibase_files`, `lumibase_file_versions`, `lumibase_upload_claims`, `lumibase_upload_sessions`, `lumibase_file_captions`, `lumibase_video_assets`, `lumibase_presets`, `lumibase_dashboard_layouts`, `lumibase_translations`, `lumibase_settings`, `lumibase_webhooks`, `lumibase_extensions`, `lumibase_translation_memory`, `lumibase_glossary`, `lumibase_push_subscriptions` |
| `coedit.ts` | `lumibase_coedit_documents`, `lumibase_coedit_updates` |
| `realtime.ts` | `lumibase_realtime_permission_groups`, `lumibase_realtime_relay` |
| `ai.ts` | `lumibase_ai_approvals`, `lumibase_agent_*` |
| `firebase-sync.ts` | `lumibase_firebase_sync_pipelines`, `lumibase_firebase_sync_log` |
| `external-auth.ts` | `lumibase_auth_external_issuers` |
| `social-auth.ts` | `lumibase_user_identities`, `lumibase_social_auth_providers` |
| `imports.ts` | `lumibase_import_jobs` |
| `locale-generation.ts` | `lumibase_locale_generation_jobs`, `lumibase_translation_suggestions` |
| `members.ts` | `lumibase_member_settings`, `lumibase_member_tiers`, `lumibase_members`, `lumibase_member_newsletters`, `lumibase_member_login_tokens`, `lumibase_member_segments`, `lumibase_newsletters`, `lumibase_newsletter_sends`, `lumibase_newsletter_deliveries`, `lumibase_email_sequences`, `lumibase_sequence_enrollments`, `lumibase_sending_domains` |
| `comments.ts` | `lumibase_comment_settings`, `lumibase_comments` |
| `forms.ts` | `lumibase_form_definitions`, `lumibase_form_consent_versions`, `lumibase_form_submissions` |
| `activitypub.ts` | `lumibase_ap_settings`, `lumibase_ap_followers`, `lumibase_ap_objects`, `lumibase_ap_activities`, `lumibase_ap_deliveries` |
| `activation.ts` | `lumibase_activation_milestones`, `lumibase_telemetry_state` |
| `personalisation.ts` | `lumibase_audiences`, `lumibase_content_variants`, `lumibase_variant_exposures` |
| `experiments.ts` | `lumibase_experiments`, `lumibase_experiment_arms`, `lumibase_experiment_participants` |
| `instance.ts` | `lumibase_instance_provisionings` |
| `feature-catalog.ts` | `lumibase_feature_changes` |

In `lumibase_form_submissions`, `notify_status` is `none`, `pending`, `sent`, `failed` or `suppressed` (above the hourly email limit of the form). See [Forms](./features/forms.md).

Migrations live in `packages/database/migrations/` and `packages/database/drizzle/`.

---

## 1. Core tenancy & identity (`core.ts`)

### `identity_pools` (migration `0080`, #1202)
- `id` text PK, `name`, `policy` jsonb default `{}` (password / lockout / session overrides, merged with the instance policy by the stricter value), `createdAt`, `updatedAt`.
- The default pool `'__default__'` is inserted by the migration itself; every account written without a pool lands in it. Instance-level like `users`: no `site_id`, not in `rls-policies.sql`. Managed by the bootstrap admin at `/api/v1/admin/identity-pools`. See [User management §2c](./security/user-management.md).

### `organizations`
- `id` text PK (nanoid), unique `slug`, `name`, `settings` jsonb default `{}`, `createdAt`, `updatedAt`.

### `organization_members`
- `userId`, `organizationId`, `role`, `createdAt`; composite PK `(userId, organizationId)`. Role CHECK: `owner`, `admin`, `billing`, `member`. Roles use the fixed `canOrg` matrix, not site policies. Organization tables have RLS using `lumibase.organization_id`.

### `instance_provisionings` (`instance.ts`, migration `0082`)
- Receipt of one instance-plane provisioning (ADR-013 §6): `id` text PK (nanoid), `idempotencyKey` (unique), `fingerprint` (sha256 of the validated payload), `organizationId` FK to `organizations` with delete CASCADE, `siteId`, `ownerUserId`, `credentialFingerprint` (8 hex chars, never the credential), `responseStatus`, `response` jsonb, `createdAt`. Written in the same transaction as the rows it describes. Platform table with no site scope: RLS is enabled and forced with no policy, so only the system role reads or writes it.

### `sites`
- `organizationId` is a required FK to `organizations` with delete RESTRICT. Migration `0024_organizations` backfills existing sites into the `default` organization before enforcing NOT NULL. Setup creates the personal organization and its bootstrap owner before creating the default site.
- `id`, `name`, `domain`, `createdAt`, plus identity/branding/theme columns and `defaultLanguage`, `defaultAppearance`, and `defaultSaveAction` (`stay`|`return`|`create_new`, default `stay` — the site-wide default Studio save action; per-user override lives in `users.preferences.saveAction`).
- `emailIdentityStrict` boolean, default `false` (migration `0027`) — per-site email identity tier: when on, one membership per root mailbox (see `user_sites.identityKey`).
- `endUserPoolId` text, nullable FK to `identity_pools` (migration `0080`) — the site's end-user pool; `NULL` means the default pool (CHECK `sites_end_user_pool_not_default` forbids naming it). A change is refused by trigger `sites_end_user_pool_trg` while end users of another pool are members.

### `users`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `poolId` | text NOT NULL | FK `identity_pools`, default `'__default__'` (migration `0080`). Immutable (trigger `users_pool_immutable_trg`). |
| `externalId` | text, unique per pool | Subject from an external OIDC issuer or SCIM client; a `shadow_…` placeholder for an invited account; null for an account that only signs in with LumiBase |
| `email`, `firstName`, `lastName`, `avatar` | text |
| `status` | text | `active`/`invited`/`suspended` |
| `language`, `theme`, `tfa` | jsonb | preferences |
| `preferences` | jsonb | per-user UI prefs: `{ language, theme, timezone, defaultPresets, saveAction }`. `saveAction` (`stay`/`return`/`create_new`) overrides `sites.default_save_action`. |
| `lastSeenAt` | timestamp |
| `passwordChangedAt` | timestamp | Set on every reset/change (migration `0006`). A password-reset token whose `iat` predates it is rejected → single-use reset links. |
| `emailCanonical` | text unique | Account key under the instance email identity mode: `lower(email)` (`exact`) or the root mailbox (`root`). Written by a trigger (migration `0027`), never by the app. Nullable for one release; lookups fall back to `lower(email)` for null rows. |
| `emailRoot` | text | Root mailbox: `+tag` stripped on every domain; Gmail dots removed and `googlemail.com` → `gmail.com`. Derived by `lumibase_email_root()` in the same trigger. Plain index. |
| `createdAt`, `updatedAt` | timestamp |

Unique indexes: `users_external_id_unique`, `users_is_bootstrap_unique` (partial, `is_bootstrap = true`), and `users_email_lower_unique` on `lower(email)` (migration `0006`) — email is identity-global, one account per address. ⚠️ Migrating an existing instance fails if it already holds case-insensitive duplicate emails; de-duplicate first. Migration `0027` adds `users_email_canonical_unique` on `email_canonical` and `users_email_root_idx` on `email_root`; under the `root` mode the canonical index makes "one root mailbox = one account" a database guarantee. Migration `0080` (#1202) turns the email, canonical-email and external-id indexes into per-pool ones under the same names — `users_email_lower_unique (pool_id, lower(email))`, `users_email_canonical_unique (pool_id, email_canonical)`, `users_external_id_unique (pool_id, external_id)` — plus `users_id_pool_unique (id, pool_id)` for the composite FK of `user_identities`. The names are kept so an instance of the previous version still recognises a duplicate address (409, not 500) during a rolling upgrade. While only the default pool holds accounts, the uniqueness is exactly what it was.

### `user_sites` (membership N-N)
- `userId`, `siteId`, `roleId`, `createdAt`. PK composite.
- `identityKey` text (migration `0027`) — `users.email_root` when the site is strict, otherwise null. Unique index `user_sites_site_identity_unique` on `(site_id, identity_key)` allows one membership per root mailbox on a strict site (nulls never collide). Set by a trigger on insert and re-keyed when the member's email changes. Outside the default pool the key is `pool_id|email_root` (migration `0080`), so a staff account and an end user with one mailbox are two keys.
- Pool compatibility (migration `0080`): trigger `user_sites_pool_compat_trg` refuses (`23514`, `user_sites_pool_compatible`) a membership whose user is outside the default pool and not in the site's `end_user_pool_id`.

**Email identity policy (migration `0027`).** The instance tier lives in `system_state.email_identity_mode` (`exact` | `root`, default `exact`; existing instances are backfilled to `exact`, so nothing changes on upgrade). Every writer — routes, SCIM, setup, seeds, an older app version — gets the same derived columns because triggers compute them: `lumibase_users_email_identity()` on `users` (reads the singleton `FOR SHARE`), `lumibase_user_sites_identity_key()` on `user_sites` (reads the site `FOR SHARE`) and `lumibase_users_rekey_memberships()` after an email change. The guarded change endpoint holds `FOR UPDATE` on the same rows, so a row is never keyed under a stale policy. See [User management](./security/user-management.md) and `/api/v1/admin/email-identity` in the API spec.

**Release manifest (migration `0043`).** `release_manifests` is a singleton table (`id = 'current'`, CHECK-enforced) with `issued_at_ms` (bigint) and `manifest` (jsonb: the envelope as received, the verified `flags`, `issuedAt`, `acceptedAt`, `source` `push` | `pull`, `acceptedBy`). It holds the last signed release manifest the deployment accepted, written only after Ed25519 verification by an upsert that applies only when `issued_at_ms` is strictly greater. It has no `site_id`: release gates belong to the deployment. It is a separate table rather than a `system_state` column because Drizzle lists every declared column in an INSERT, so a new `system_state` column would break the startup INSERT of an image running on the previous schema. Per-site choices live in `settings` under key `release.flags`. See [Release flags](./features/release-flags.md).

**Feature changes (migration `0096`).** `lumibase_feature_changes` is the append-only history of the feature catalog, one row per change of one feature: `id` (uuidv7), `site_id`, `feature_key`, `kind` (`change` | `rollback`), `source` (`agent_approval` | `rest_catalog` | `rest_flags` | `settings_api`), `targets` (jsonb: each switch or config field with its value before and after; an absent key means nothing was stored), `reason`, `actor_type` (`user` | `api_key`) with `actor_user_id` / `actor_api_key_id`, `requested_by_agent` / `requested_by_user_id` / `approval_id` for a change an agent proposed, `reverts_change_id`, `descriptor_schema_version`, `cms_version` and `created_at`. A partial unique index on `(site_id, reverts_change_id)` allows one rollback per change. Actor ids carry no foreign key, so the history outlives the account. It is covered by `rls-policies.sql`. See [Feature lifecycle](./features/feature-lifecycle.md).

### `teams` / `team_members`
- `teams`: `id`, `siteId`, `name`, `description`.
- `team_members`: `teamId`, `userId`. PK composite.

### `notifications`
- Persistent inbox for mentions, denial reasons, and system events. Realtime delivery is handled above this persistence layer.

## 2. Schema (no-code) — `cms.ts`

### `pages`
- Page-builder pages consumed by `/deliver`.

### `collections`
| Column | Type | Note |
|---|---|---|
| `id` | text PK |
| `siteId` | text FK |
| `name` | text | machine name, unique per site |
| `label`, `pluralLabel` | text | author-facing labels |
| `hidden`, `system` | boolean |
| `singleton` | boolean |
| `icon`, `color`, `note` | text |
| `primaryKeyField` | text | logical item identifier field, defaults to `id` |
| `primaryKeyType` | text | `nanoid`, `uuid`, `integer`, `bigInteger`, `string` |
| `storageMode` | text | `jsonb`, `materialized`, `physical`, `external` |
| `displayTemplate` | text | mustache template default |
| `sortField`, `archiveField`, `archiveValue`, `unarchiveValue` | text |
| `itemDuplicationFields`, `translations` | jsonb |
| `accountability` | text | `all` / `activity` / `none` |
| `versioning` | boolean |
| `meta` | jsonb | extra UI hints, including safe system-field presentation overrides |
| `createdAt`, `updatedAt` |

Primary key strategy:

- `nanoid`: default logical string identifier generated by LumiBase.
- `uuid`: service-generated UUID string.
- `string`: caller-provided string identifier.

Whatever the strategy, an item id is unique **per site**, across all of that site's collections: `items` has the primary key `(siteId, id)` (migration `0035`). Two sites may use the same id; inside one site a reused id, even in another collection, is refused with `409 ITEM_ID_EXISTS`.
- `integer` / `bigInteger`: sequence-backed strategies reserved for materialized/physical storage support; JSONB collections block these combinations.

Storage modes are intentionally explicit:

- `jsonb`: default logical collection backed by `items.data`; fastest schema evolution, no runtime DDL, advisory SQL-native indexes/unique constraints.
- `materialized`: JSONB source of truth plus managed physical read projection for hot paths.
- `physical`: future Directus-like owned table mode; schema diffs mark this as a storage runtime change.
- `external`: future introspected table mode; destructive DDL/relation actions are limited because LumiBase does not own the table.

### `fields`
| Column | Type | Note |
|---|---|---|
| `id` | text PK |
| `siteId`, `collectionId` | text FK |
| `name` | text | machine |
| `type` | text | `string`,`text`,`integer`,`decimal`,`boolean`,`json`,`uuid`,`date`,`datetime`,`time`,`csv`,`hash`,`geometry`,`alias` |
| `interface` | text | UI editor key |
| `display` | text | display formatter key |
| `options`, `displayOptions`, `validation`, `conditions`, `translations` | jsonb |
| `required`, `readonly`, `hidden`, `encrypted`, `versioned`, `rawEnabled` | boolean |
| `translatable` | boolean, default `false` | The value is stored per language in `items.data[field][code]` |
| `classification` | text | Data sensitivity (Req 5): `none`/`internal`/`pii`/`phi`. `pii`/`phi` must be `encrypted=true`; drives default masking, `read_decrypted` gating, and `field_access_log` audit. |
| `sortOrder` | integer |
| `width`, `group` | text |

Compiled schemas expose generated system fields in addition to user-defined rows:

| Field | Type | Notes |
|---|---|---|
| `id` | `string` | Primary item identifier, readonly/generated. |
| `status` | `string` | Workflow status; visible when status/archive behavior is enabled. |
| `sort` | `integer` | Manual ordering value. |
| `user_created` | `string` | Creator user ID, readonly/generated. |
| `user_updated` | `string` | Last updater user ID, readonly/generated. |
| `created_at` | `datetime` | Creation timestamp, readonly/generated. |
| `updated_at` | `datetime` | Last update timestamp, readonly/generated. |
| `deleted_at` | `datetime` | Soft-delete timestamp, readonly/generated and hidden. |

### `relations`
- `id`, `siteId`, `manyCollection`, `manyField`, `oneCollection`, `oneField`, `junctionCollection?`, `type`, `aliasField?`, `relatedDisplayTemplate?`, `junctionManyField?`, `junctionOneField?`, `sortField?`, `onDelete`, `meta jsonb`.
- Relation types are `m2o`, `o2m`, `m2m`, with `m2a` reserved.
- The schema service validates referenced collections and fields, and blocks collection deletes when relations still reference either side.

### `items`
| Column | Type |
|---|---|
| `id` | text | unique per site |
| `siteId`, `collectionId` | text FK |
| `status` | text | `draft`/`published`/`archived` |
| `data` | jsonb | values keyed by field.name. A `translatable` field holds a per-language map `{ "<code>": value }` |
| `translationStatus` | jsonb, default `{}` | Status of translated values, `{ "<field>": { "<code>": "machine"\|"review"\|"approved" } }` (migration `0091`). `missing` and `draft` are derived, not stored. See [Translations & i18n](./features/translations-i18n.md) |
| `version` | integer, default 0 | Optimistic-concurrency counter: incremented by every write that changes the item's content (data, status, pins, soft delete including tree cascade, crypto-shred, moving the item in a tree, a field rename moving its value to the new key); descendant path rebases, sibling sort renumbering and key-rotation re-encryption leave it alone. Served as the item's `ETag`; `If-Match` compares against it. |
| `sort` | integer |
| `userCreated`, `userUpdated` | text FK users |
| `publishAt`, `unpublishAt` | timestamp nullable | Scheduling window (Req 7); the reconcile worker flips status, delivery filters to the window. Setting them needs the right to write `status`; in an editorial-workflow collection only an approved item is published, and a due item that waits returns `publishBlockedReason`. |
| `editorialState` | text nullable | Human review state (Req 9): `draft`/`in_review`/`approved`/`published`/`rejected`. Distinct from the AI veto-window. |
| `firstPublishedAt` | timestamp nullable | First publish (#687, migration 0037). Set once, never moved by a re-publish. |
| `publishedAt` | timestamp nullable | Most recent publish (#687). Kept when the item is unpublished. |
| `hasUnpublishedChanges` | boolean, default false | Data edited since the last publish (#687); cleared by the next publish. Partial index `items_unpublished_changes_idx (siteId, collectionId) WHERE has_unpublished_changes AND deleted_at IS NULL`. |
| `dekWrapped` | text nullable | Envelope mode (Req 4.5): the per-record DEK wrapped by the KEK. Non-null ⇒ this record's encrypted fields use a per-record DEK; null ⇒ shared-key mode. Reads are self-describing from this column. |
| `createdAt`, `updatedAt` | timestamp |
| `deletedAt` | timestamp nullable |

Primary key `(siteId, id)`. Indexes: `(siteId, collectionId, status)`, GIN on `data`, `(siteId, status, publishAt)`, `(siteId, status, unpublishAt)`.

### `revisions`
- `id`, `siteId`, `itemId`, `collectionId`, `delta jsonb`, `parentId`, `userId`, `createdAt`.
- `(siteId, itemId) → items (siteId, id)` (cascade): a revision always belongs to an item of its own site.
- `contributors jsonb` (migration 0074, #854): the user ids a co-editing checkpoint folded in; `NULL` for an ordinary save.
- A `PATCH ?saveRevision=false` writes no revision (#693); a collection's `meta.revisionRetention: { maxRevisions?, maxAgeDays? }` lets the hourly `revision-retention` sweep prune old rows (never an item's newest, staged, release-pinned or agent revisions).

### `releases` (Content Releases)
- A cross-collection publish bundle. `id`, `siteId`, `name`, `description`, `status` (`draft`|`scheduled`|`published`|`failed`|`partially_failed`), `atomicityMode` (`all_or_nothing`|`best_effort`), `publishAt`, `publishedAt`, `maintenanceWindow jsonb`, `statusReason`, `createdBy → users.id (set null)`, `createdByPrincipal jsonb`, `scheduledByPrincipal jsonb` (migration 0099: the user or API key behind each; the scheduler publishes with that principal's current rights, `NULL` means it cannot), `createdAt`, `updatedAt`.
- Indexes: `releases_site_status_idx (siteId, status)`, `releases_publish_due_idx (siteId, status, publishAt)` (mirrors `items.publishDueIdx` for the scheduler sweep).

### `release_items` (Content Releases)
- Junction release ↔ item, optionally pinned to one revision. `id`, `siteId`, `releaseId → releases.id (cascade)`, `collection`, `(siteId, itemId) → items (siteId, id)` (cascade), `targetStatus` (default `published`), `revisionId → revisions.id (set null)`, `outcome` (`published`|`skipped`|`failed`), `outcomeReason`, `createdAt`.
- Unique `(releaseId, collection, itemId)` (upsert key); index `(siteId, releaseId)`.

### `activity`
- `id`, `siteId`, `action`, `userId`, `collection`, `itemId`, `ip`, `userAgent`, `comment`, `payload jsonb`, `createdAt`.

### `flows` (POST-GA3)
| Column | Type | Note |
|---|---|---|
| `id`, `siteId` | PK + FK |
| `name`, `description` | text |
| `status` | text | `active` / `inactive` / `draft` |
| `triggerType` | text | `webhook` / `event` / `schedule` / `manual` |
| `triggerOptions`, `graph` | jsonb | graph: `{ entry?, nodes: [{ id, key, options, next?, onError?, branches?, position? }] }` |
| `nextRunAt` | timestamp | used by the schedule trigger |
| `accountability` | text |

### `flow_runs`
- Each run stores `status`, `input`, `steps` (per-node output), `output`, `error`, `startedAt`, `finishedAt`.

### `flow_revisions`
- State of a flow before each edit; the newest 50 per flow are kept. `snapshot` (name, description, status, trigger type and options, graph) never holds the webhook token.
- `reason` (`update` / `upgrade` / `revert`), `authorType` (`human` / `agent`), `authorId`, `approvalId`, `createdAt`.

### `flow_mail_sends`
- One row per `mail` node and run, unique on `(site_id, flow_run_id, node_id)`: this is what stops a second send. Holds a status, a recipient count and a hash of the recipients, no addresses.

### `operations`
- Declares each operation node in the flow (key + type + options + position).
- Type: `condition` / `transform` / `http` / `mail` / `log` / `sleep` / `run-extension` / `item.create|update|delete` / `notify`.

### `materialized_collections` (POST-GA6)
- Defines denormalized read tables for hot paths.
- `target`, `refreshStrategy` (`auto`/`cron`/`manual`), `refreshCron`, `projection jsonb`, `filter jsonb`, `lastRefreshedAt`, `rowCount`, `status`, `error`.

### `import_jobs` (`imports.ts`, migration `0028`)
- One background import (#726): `collection`, `format` (`csv`/`json`), `mode` (`create`/`upsert`), `status` (`queued`/`running`/`succeeded`/`failed`/`cancelled`/`timed_out`), `principal` jsonb (re-resolved at every step), `created_by`.
- Progress: `total_rows`, `cursor` (next row), `created_rows`, `updated_rows`, `failed_rows`, `errors` jsonb (`{ row, id?, message }[]`, capped) and `errors_truncated`.
- Worker coordination: `lease_owner`, `lease_until`, `timeout_ms`, `cancel_requested_at`, `started_at`, `finished_at`. `source` holds the uploaded file until the job ends, then is cleared. Site-isolated under RLS.

### `activation_milestones` and `telemetry_state` (`activation.ts`, migration `0029`)
- `activation_milestones`: one row per `site_id` and `milestone` (`site_created`/`item_published`/`delivery_request`/`agent_run`), with `reached_at` and `source` (`event`/`derived`). Written once, never updated. Site-isolated under RLS.
- `telemetry_state`: instance-level singleton (`id = 'singleton'`), not site-scoped. Holds the random `install_id` and `sent` jsonb (event name → day delivered). The row is created only after an operator opts in to usage telemetry.

### Schema diff/apply runtime contract

The schema service exposes a Directus-parity lifecycle:

- `POST /api/v1/collections/diff` compares proposed collection metadata, fields, and relations with the current schema.
- `PUT /api/v1/collections/{name}/schema` validates and applies metadata, field, and relation changes transactionally when the database runtime supports transactions.
- Apply invalidates compiled schema, permission, and typegen cache keys and emits a `schema.changed` event.

Diff output includes root `risk`, `runtimeImpact`, and per collection/field/relation entries. Runtime impact values include `cache_invalidation`, `permission_recompile`, `typegen_rebuild`, `data_migration_required`, `relation_reindex`, and `storage_runtime_change`.

### Typegen manifest v2

`GET /api/v1/typegen/schema` returns a versioned manifest with:

- collection `primaryKey`, `primaryKeyField`, and `primaryKeyType`;
- user fields plus compiled system fields;
- `required`, `nullable`, `readonly`, `generated`, `system`, `encrypted`, and `primaryKey` flags;
- relation descriptors for expanded response types.

SDK generation uses this manifest to emit base collection interfaces and `CollectionExpanded` relation response types.

## 3. Permissions (`access.ts`)

### `roles`
- `id`, `siteId`, `name`, `description`, `icon`, `parentId`, `adminAccess` boolean, `appAccess` boolean.
- `parentId` (no foreign key) makes the role inherit the permission rows of its ancestors' policies; elevation flags never inherit. See [ADR-357](./architecture/decisions/adr-357-role-inheritance.md).
- Note: `adminAccess/appAccess` are where a role's flags are set; the evaluator does not read them. Since migration `0088` the database mirrors them into the role's managed policy (below), which is what grants access. See [Role Flag to Policy Flag Migration](./features/role-policy-flag-migration.md).

### `policies`
- `id`, `siteId`, `name`, `description`, `rules jsonb`. A standalone policy can be attached to many roles/users.
- Explicit flags: `adminAccess`, `appAccess`, `enforceTfa`, `ipAllow`, `ipDeny`, `validFrom`, `validUntil`. These are the only source of admin/app/TFA/IP/time guards.
- `managedRoleId` (FK `roles`, cascade, unique when set): marks the flag-only policy the database keeps for that role's `adminAccess/appAccess` (triggers `lumibase_roles_flag_policy_sync` and `lumibase_policies_managed_heal`, migration `0088`). Read-only through the API.

### `role_policies` / `user_policies`
- Many-to-many with `priority`. `user_policies` allows attaching a policy straight to a user (overriding the role).

### `permissions`
- `id`, `siteId`, `policyId`, `collection`, `action` (`create`/`read`/`update`/`delete`/`share`), `permissions jsonb` (row-level rule DSL), `validation jsonb`, `presets jsonb`, `fields text[]` (field-level allow list, `*` = all), `locales jsonb` (languages a `create`/`update` row may write in translatable fields; `null` = every language, migration `0091`).

### `refresh_tokens` (migration `0005`, physical `lumibase_refresh_tokens`)
- `id`, `siteId`, `userId`, `audience` (`studio`/`frontend`), `tokenHash` (sha256, unique — plaintext never stored), `familyId` (rotation chain), `replacedBy`, `expiresAt`, `revokedAt`, `lastIp`, `lastUserAgent`, `amr` (jsonb, nullable — migration `0044`), `createdAt`.
- Rotating, revocable session-renewal tokens. Reuse of a revoked row revokes the whole `familyId` (theft detection). Swept on the hourly cron once expired. See [`security/user-management.md`](./security/user-management.md) §4d.
- `amr` records the authentication methods the login proved (`["pwd","totp"]`, `["webauthn"]`, …) and is copied to every rotation, so `/auth/refresh` keeps `tfaVerified` for a second-factor session (#987). NULL for single-factor logins and for families minted before `0044`. See §4f of the same guide.

### `user_passkeys` (migration `0032`, physical `lumibase_user_passkeys`)
- `id` (nanoid), `userId`, `credentialId` (base64url, unique), `publicKey` (COSE public key), `counter`, `transports`, `aaguid`, `name`, `deviceType`, `backedUp`, `rpId`, `siteId`, `createdAt`, `lastUsedAt`, `updatedAt`.
- Identity-scoped like `lumibase_user_totp_credentials`: keyed by `user_id`, not under RLS — a staff passkey belongs to an RP ID (domain), not to a site. Nothing secret is stored. See [`security/passkeys.md`](./security/passkeys.md).
- `siteId` (migration `0079`, nullable): null for a staff/Studio passkey; set for a frontend passkey, registered on that site's own relying party and usable only for that site's frontend realm (`auth.frontendMfa`).

### System collections seed permissions

When seeding local/staging/prod, seed system collection permissions explicitly. Sensitive collections such as `system_state`, `audit_log`, `login_attempts`, `login_baselines`, `admin_backup_codes`, `scim_tokens`, and future API key tables are admin/security-only. See [System Collections & Sensitive Access](./features/system-collections-access.md).

### `api_keys`
- `scope` is `site` (default) or `organization`. CHECK requires exactly one matching target: site scope has `siteId` and no `organizationId`; organization scope has `organizationId` and no `siteId`. Both targets are foreign keys with delete CASCADE.
- `prefix`, `tokenHash`, name/expiry/revocation/rotation metadata; plaintext is not stored in this table. Site keys retain their role/policy links. Organization keys have fixed admin authority on their organization, and inherit administrator on its sites.
- `agentScope` (migration `0097`, nullable): the external agent the key belongs to, `^[a-z][a-z0-9_-]{2,47}$`, set only at creation. CHECK `api_keys_agent_scope_shape` allows it only on a secret site key. See [agent run contract](./features/agent-run-contract.md).

## 4. Files & Assets (`platform.ts`)

### `files`
- `id`, `siteId`, `storage` (`r2`/`s3`/external), `filenameDisk`, `filenameDownload`, `mime`, `filesize`, `width`, `height`, `duration`, `folder`, `metadata jsonb`, `uploadedBy`, `contentHash`, `version`, `scanStatus`, `createdAt`, `updatedAt`.
- `contentHash` — full SHA-256 (hex) of the current binary, used for duplicate detection; index `(siteId, contentHash)`. `version` — bumped by every in-place replace (same id and `filenameDisk`). `scanStatus` — `skipped` (default) / `pending` / `clean` / `infected` / `error`; only `skipped` and `clean` are delivered. `metadata.embedded` holds extracted EXIF/IPTC/XMP and `metadata.searchText` the searchable summary. Migration `0038_dam_assets`. Partial index `files_pending_scan_idx` on `updatedAt` where `scanStatus = 'pending'` serves the malware-scan sweeper (migration `0050_malware_scan_pending_idx`).

### `file_versions`
- `id`, `siteId`, `fileId` (FK cascade), `version`, `filenameDisk` (archive key `sites/<site>/file-versions/<id>/v<n>`), `filenameDownload`, `mime`, `filesize`, `width`, `height`, `contentHash`, `metadata jsonb`, `replacedBy`, `createdAt`, `expiresAt`.
- The file's state **before** a replace, kept until `expiresAt` for undo; pruned with its object afterwards. See [Digital Asset Management](./features/digital-asset-management.md).

### `folders`
- `id`, `siteId`, `name`, `parent`. Paths, sub-trees and cycle checks are derived in `apps/cms/src/services/files/folder-tree.ts`.

### `upload_claims`
- `siteId`, `storageKey` (primary key together), `principal` (`user:<id>` or `api_key:<id>`), `state` (`issued` → `uploading` → `uploaded` → `registered`), `createdAt`, `expiresAt`. Migration `0045`.
- One row per key `POST /files/presigned-url` issues (#993): only that principal can register the key, once, after its upload finished, and a registered key refuses further signed PUTs. Swept after 24 hours. See [upload security](./security/upload-security.md).

### `upload_sessions`
- `id`, `siteId`, `createdBy`, `filename`, `mime`, `length`, `offset`, `storageKey`, `multipartId`, `parts jsonb`, `tailSize`, `folder`, `metadata jsonb`, `status` (`active`/`completed`/`aborted`), `lockToken`, `lockedUntil`, `fileId`, `expiresAt`, `createdAt`, `updatedAt`.
- One TUS resumable upload in progress: committed `offset`, the multipart parts written so far and the size of the tail object. `lockToken`/`lockedUntil` is the single-writer lease taken by each `PATCH`; `fileId` is set on completion. Index `(siteId, status)` and a partial index on `expiresAt` for active uploads (expiry sweep). Migration `0051_upload_sessions`. See [Digital Asset Management](./features/digital-asset-management.md).
### `file_captions`
- `id`, `siteId`, `fileId` (the video, FK cascade), `captionFileId` (the WebVTT file, FK cascade), `locale`, `kind` (`subtitles`/`captions`/`descriptions`/`chapters`), `label`, `isDefault`, `createdBy`, `createdAt`, `updatedAt`.
- Caption/subtitle tracks of a video (#871); unique `(siteId, fileId, locale, kind)`. Migration `0049_file_captions`. See [Digital Asset Management](./features/digital-asset-management.md).
### `video_assets`
- `id`, `siteId`, `fileId` (FK cascade, unique per site), `fileVersion`, `provider`, `providerAssetId`, `playbackId`, `status` (`uploaded`/`processing`/`ready`/`failed`), `error`, `attempts`, `durationMs`, `width`, `height`, `renditions jsonb`, `signedPlayback`, `submittedAt`, `readyAt`, `createdAt`, `updatedAt`.
- Video processing state for one file (#871), tied to the `fileVersion` it was submitted for; a replace re-queues the row. Every write is a compare-and-set on status + version. Partial index on `(status, updatedAt)` for queued/processing rows (sweep). Migration `0048_video_assets`. See [Digital Asset Management](./features/digital-asset-management.md).

## Personalisation (`personalisation.ts`, #762)

### `audiences`
- `id`, `siteId`, `key` (unique per site), `name`, `description`, `rules jsonb` (`{ match, conditions[] }`), `priority`, `enabled`, `createdAt`, `updatedAt`.

### `content_variants`
- `id`, `siteId`, `subjectType` (`page`/`item`), `subjectId` (page id or item id), `audienceId` (FK cascade), `overrides jsonb`, `status` (`draft`/`published`), `createdBy`, `createdAt`, `updatedAt`. Unique `(siteId, subjectType, subjectId, audienceId)`.

### `variant_exposures`
- `id`, `siteId`, `day`, `subjectType`, `subjectId`, `audienceKey` (`_` = default content), `count`, `updatedAt`. Unique `(siteId, day, subjectType, subjectId, audienceKey)`; incremented only with analytics consent, no visitor data. Migration `0046_personalisation`. See [Personalisation](./features/personalisation.md).

## A/B experiments (`experiments.ts`, #763)

### `experiments`
- `id`, `siteId`, `key` (unique per site), `name`, `hypothesis`, `subjectType` (`page`/`item`), `subjectId`, `goal`, `status` (`draft`/`running`/`stopped`/`completed`), `minSampleSize`, `startedAt`, `endedAt`, `winnerArm`, `createdBy`, `createdAt`, `updatedAt`.

### `experiment_arms`
- `id`, `siteId`, `experimentId` (FK cascade), `key` (`control` or another key), `name`, `weight`, `overrides jsonb`, `createdAt`, `updatedAt`. Unique `(siteId, experimentId, key)`.

### `experiment_participants`
- `id`, `siteId`, `experimentId` (FK cascade), `visitorHash` (SHA-256 of `<experiment id>:<visitor id>`; the visitor id itself is never stored), `armKey`, `exposedAt`, `convertedAt`. Unique `(siteId, experimentId, visitorHash)`: one exposure per visitor, and at most one conversion, set only on an existing exposure of the same arm. Written only with analytics consent. Migration `0047_experiments`. See [A/B experiments](./features/experiments.md).

## 5. UX state (`platform.ts`)

### `presets` (bookmark + view state)
- `id`, `siteId`, `bookmark` text nullable, `collection`, `userId?`, `roleId?`, `layout` (`tabular`/`cards`/`kanban`/`calendar`/`map`), `layoutQuery jsonb`, `layoutOptions jsonb`, `search`, `filter jsonb`, `icon`, `color`, `refreshInterval`.

### `dashboard_layouts` (migration `0056`, physical `lumibase_dashboard_layouts`)
- `id`, `siteId`, `userId?` (null = the site default), `layout jsonb` (`DashboardLayout` from `@lumibase/contracts`), `updatedBy?`, `createdAt`, `updatedAt`. One row per `(siteId, userId)` and one site default per site (two partial unique indexes). RLS-scoped by `site_id`.

### `translations` (UI strings + content)
- `id`, `siteId`, `language`, `namespace` (`ui`/`field`/`content`), `key`, `value`. Unique `(siteId, language, namespace, key)`.

## 6. Settings & Config (`platform.ts`)

### `settings` (key/value per site)
- `id`, `siteId`, `key`, `value jsonb`, `scope` (`site`/`module`), `updatedAt`.
- Key `agentApprovals`: `{ ttlHours }`, how long a parked approval waits (1–2160 hours, `null` for no deadline; unset means 168). Validated on every write path. See [Approvals: human-only and expiry](./features/agent-harness-layer.md#approvals-human-only-and-expiry).

### `webhooks`
- `id`, `siteId`, `name`, `url`, `actions text[]`, `collections text[]`, `headers jsonb`, `status`, `secret`, `createdAt`.

## 7. Extensions + Marketplace (`platform.ts`)

### `extensions`
| Column | Type | Note |
|---|---|---|
| `id` | text PK |
| `siteId` | nullable text FK | null = global |
| `name`, `version` | text |
| `type` | text | `hook`/`endpoint`/`module`/`interface`/`display`/`layout`/`panel`/`operation` |
| `enabled` | boolean |
| `bundleUrl` | text | R2/S3 path |
| `manifest` | jsonb |
| `capabilities` | jsonb | granted subset of manifest |
| `installedBy`, `installedAt` |
| **Marketplace fields (POST-GA5)**: `signature`, `signatureAlg` (`ed25519`/`ed25519+ml-dsa-65`/`rsa-pss-sha256`), `publisherKeyId`, `publisher`, `marketplaceSlug`, `publishedAt`, `bundleSha256` |

Indexes: `(siteId, name)`, `(publisher, publishedAt)`, `marketplaceSlug`.

## 8. Translation Memory (`platform.ts`, POST-GA1)

### `translation_memory`
- `(sourceLang, targetLang, sourceText, targetText)` + `quality` (0-100), `source` (`human`/`mt`/`imported`), `provider`, `hits`, `context`.

### `glossary`
- Term-level constraints: `rule` (`do-not-translate`/`prefer`/`forbidden`), `term`, `translation`, `note`.

## 9. Realtime / Notifications (`core.ts`)

### `notifications`
- `id`, `siteId`, `recipient` (userId), `sender?`, `subject`, `message`, `collection?`, `item?`, `status`, `createdAt`.

### `coedit_documents`, `coedit_updates` (field co-editing, #854)
- `lumibase_coedit_documents`: one row per co-edited rich-text field. `id`, `siteId`, `collectionId`, `itemId`, `versionKey` (`''` = the item), `field`, `locale` (`''` = not localized), `generation`, `state bytea` (Yjs state at the last checkpoint), `projectedHash` (hash of the value that checkpoint stored), `createdAt`, `updatedAt`. Unique `(siteId, itemId, versionKey, field, locale)`; `(siteId, itemId) → items (siteId, id)` (cascade).
- `lumibase_coedit_updates`: updates acknowledged since the last checkpoint. `id`, `siteId`, `documentId` (cascade), `generation`, `updateId` (unique per document: a retried request is stored once), `update bytea`, `userId → users (set null)`, `createdAt`.
- Both are under `site_isolation` RLS (migration 0074). Cursors and selections are not persisted: they are only relayed by the realtime room. See [Field co-editing](./features/co-editing.md).

### `realtime_permission_groups` (realtime fan-out masking, #353)
- `lumibase_realtime_permission_groups`: one row per permission group and collection. `id`, `siteId`, `groupKey` (fingerprint of a principal's read permissions, carried by the studio realtime ticket), `collection` (name), `permVersion` (site permission version the group was compiled under), `rule jsonb` (row rule with principal-bound variables resolved; `null` = every row), `fields jsonb` (field whitelist), `createdAt`, `lastSeenAt`. Unique `(siteId, groupKey, collection, permVersion)`; index `(siteId, collection, permVersion)`.
- Written when a studio ticket is issued, read by the item write path to mask each realtime event per group. Rows two or more permission versions behind, or not seen for 30 days, are pruned on the next ticket.
- Under `site_isolation` RLS (migration 0086). See [Realtime / WebSocket](./features/websockets-realtime.md).

### `realtime_relay` (realtime between Docker replicas, #354)
- `lumibase_realtime_relay`: bodies of cross-replica realtime messages too large for a Postgres `NOTIFY` payload (8000 bytes). `id` (random UUID from the transport), `siteId`, `origin` (node id of the publishing hub), `body text` (the wire message), `createdAt`. Index `(siteId, createdAt)`. `UNLOGGED`, no foreign keys; rows are removed about a minute later.
- Used only by the Postgres `LISTEN/NOTIFY` transport of the Docker runtime. Under `site_isolation` RLS (migration 0087).

## 10. AI Copilot and Agent Harness (`ai.ts`)

The existing Copilot tables provide chat/HITL history. The Agent Harness extends
that foundation with first-class lifecycle, tools, approvals, artifacts,
evaluations, and memory. See [Agent Harness Layer](./features/agent-harness-layer.md)
for the user-facing and runtime contract.

### `ai_approvals`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | existing IDs preserved; UUIDv7 for organization approvals |
| `siteId` | text nullable FK → sites CASCADE | site-scoped approval parent |
| `organizationId` | text nullable FK → organizations CASCADE | organization-scoped approval parent |
| `organizationRequester` | jsonb nullable | requesting user or API-key identity |
| `result` | jsonb nullable | committed human receipt, possibly a new key |
| `agentName` | text | default `'lumibase-copilot'` |
| `skillName` | text | from the `CORE_SKILLS` registry |
| `arguments` | jsonb | the skill's arguments |
| `status` | text | `pending` / `approved` / `rejected` |
| `context` | text nullable | the user's original message |
| `createdAt`, `decidedAt` | timestamp |
| `decidedBy` | text FK → users SET NULL |

Index: `(siteId, status)`, `(organizationId, status)`.

Behavior: dangerous skills (`schema:write` or names starting with `delete`) must
create an `ai_approvals` row and wait for approval instead of executing
directly. See [AI Copilot](./features/ai-copilot.md). New dangerous harness
actions also write linked/generalized `agent_approvals` records where applicable.

Migration `0025_organization_approvals` makes `siteId` nullable and adds `organizationId`, `organizationRequester`, and `result`. The CHECK allows one site parent or one organization parent; organization approvals also require requester provenance. Both parents cascade on deletion. Paired restrictive/permissive RLS policies isolate receipts by the active site or organization scope.

Organization MCP writes always wait for human approval. Requester reauthorization, the domain write, and its stored receipt share a transaction. Only authorized humans can retrieve a receipt containing a newly minted key; list responses and agent results omit that secret. Organization-only requests do not borrow the default site. IDs for these organization approvals are UUIDv7; existing approval IDs remain valid.

### `agent_*` harness tables

| Collection | Purpose |
|---|---|
| `agent_goals` | Business goals created by a user, workflow, or generation template |
| `agent_runs` | Individual execution attempts with status, budget, metrics, and retry linkage |
| `agent_plans` | Planned steps associated with a run |
| `agent_tools` | Tool registry entries with schemas, owner, enabled state, capability, risk, and rate policy |
| `agent_permissions` | Agent/role/policy capability grants |
| `agent_tool_calls` | Scoped audit records for each tool call or denial |
| `agent_approvals` | Generalized approvals for plans, tool calls, artifacts, and schema diffs |
| `agent_artifacts` | Versioned generated outputs such as schema diffs, specs, seed data, prompts, and migrations |
| `agent_evaluations` | Evaluation results used as gates before approval/publish |
| `agent_memory` | Scoped long-lived memory with provenance, confidence, expiry, and optional embedding |

All harness tables include `siteId` and must be queried through tenant-scoped
filters.

Operational notes:

- `POST /api/v1/agent/generate-app` creates `page_spec`, `component_spec`, `seed_data`, and `api_spec` artifacts and evaluates each artifact before returning.
- `agent_runs.metrics.stopReason` records completion or budget stop reasons such as `completed`, `error`, and `max_tool_calls`.
- `agent_tool_calls.cost` stores token/cost estimates after secret masking.
- `agent_runs.status` `waiting_user` (#710): the run asked a human with `askUser` and is parked until the question is answered (`succeeded`, `stopReason: answered`), times out (`failed`, `stopReason: question_timeout`) or is cancelled. No schema change: the question is an `agent_approvals` row (see below).
- If the same goal fails at least three runs and a runtime `QueueProvider` is available, the run service enqueues `agent-dead-letter` with the scoped run failure payload.

### Draft review tables (Jev)

| Table | Purpose |
|---|---|
| `lumibase_review_profiles` | Versioned review rubrics; rows are immutable, unique `(site_id, key, version)` |
| `lumibase_review_runs` | One decision run of a profile on an item or snapshot, with provider, model, content hash and answers; purged after `DECISION_REVIEW_RETENTION_DAYS` |
| `lumibase_review_feedback` | Accept/edit/reject per run, question and principal; deleted with its run |
| `lumibase_review_sessions` | Pilot timing (#516): one editor session from opening the editor to the first save, `mode` `baseline`/`assisted`, `duration_ms`, `locale`, the viewed `run_id` and `viewed_questions`. No content. `run_id` is set null when the run is purged |
| `lumibase_ai_automation_actions` | Jev automation (#518): one metadata action (`tag` / `route`) per flow run, node and item, unique `(site_id, flow_run_id, node_id, item_id)`. `mode` `shadow`/`live`, `status`, `reason`, `proposed`, `previous`, `applied`, `approval_id`, `reverted_at`, plus the chain ids `revision_id`, `review_run_id` and `content_hash`. `review_run_id` is set null when the run is purged |

All five tables have `site_id` (FK cascade) and every query is site scoped. All five are also in the `site_isolation` RLS list of `packages/database/migrations/rls-policies.sql`. The retention purge of `lumibase_review_runs` runs site by site, each in a transaction that sets `app.site_id` (`apps/cms/src/services/review-run-retention.ts`), so it keeps deleting on a database where those policies are applied.
Turning the draft-review pilot off deletes none of these rows.

### Content OS tables (`content-os.ts`)

| Collection | Purpose |
|---|---|
| `content_intents` | Declared desired state (SLO) per collection: rules, cron schedule, budget, autonomy cap, maintenance window. `scan_cursor` resumes the deterministic scan; `semantic_scan_cursor` (migration 0022, J12) resumes the separately budgeted [semantic pass](./features/jev-semantic-drift.md) |
| `content_drifts` | Detected rule violations; unique `(siteId, fingerprint)` dedupes detection across scans. `status` is `open`/`assigned`/`resolved`/`stale`, or `unevaluated` for a semantic rule that could not be judged (plain text column, no CHECK constraint). Semantic rows use `rule_type = 'semantic'` and `rule_key = <key>@v<version>:<profileVersion>:<contentHash>` |
| `agent_autonomy_grants` | Earned trust per (site, agentRole, capability): level 0–4, evidence, expiry |
| `agent_incidents` | Demotion evidence and exception-inbox feed (`veto`, `eval_fail`, `load_guard`, …) |
| `agent_freezes` | Kill-switch freezes (scope `site`/`role`); `liftedAt IS NULL` = active; doubles as audit trail |
| `agent_roles` | Multi-agent role library with minimal capability sets; harness enforces role ∩ grant |
| `constitutions` | Versioned publish-gate evaluator sets; sha256 hash identity; at most one `active` per site |
| `site_skills` | Site Skills (`site-skills.ts`, migration 0026): playbooks injected into matching agent runs. Unique `(siteId, slug)`; `status` `draft`/`active`/`archived`; `riskClass`; scope columns `surfaces`, `tools`, `collections`, `triggers`, `requiredCapabilities`; current `body`, `version`, `hash` |
| `site_skill_versions` | Immutable version trail of a site skill: unique `(skillId, version)`, content `snapshot`, sha256 `hash`, `source`/`sourceRef`, `changeNote`, author. Both tables are in the `site_isolation` RLS list |
| `agent_tool_secrets` | Secrets of external-action tools (`ai.ts`, migration 0030). Unique `(siteId, name)`; `ciphertext` is a `KeyProvider` envelope bound to site and name, `keyId` the key version, `updatedBy` the administrator. Never returned by an API. In the `site_isolation` RLS set. See [external-action tools](features/external-action-tools.md) |

Content OS columns on existing tables:

- `revisions`: `authorType`, `createdByRunId`, `model`, `constitutionHash`, `sources`, `confidence`, `staged`, `autoCommitAt` (provenance + veto staging).
- `items`: `pinnedFields` (Law Zero — fields a human edit locked against agent writes).
- `agent_goals`: `parentGoalId` (goal tree), `origin` (`user/reconciler/planner/flow`), `intentId`, `driftFingerprint`, `agentRole`.
- `agent_goals` (migration `0097`): `ownerAgent` (scope of the agent-scoped key that submitted the goal; null for everyone else) and `dispatchKey` (idempotency key, unique per `(siteId, ownerAgent)`, goals without an owner sharing one namespace).
- `agent_runs` (migration `0097`): `principalAgentScope`, the agent scope the run executed under; it decides which outputs a scoped key may read. Index `(siteId, createdAt, id)`.
- `agent_approvals`: `kind` (`approval`/`veto`/`promotion`/`question`), `autoCommitAt`, `approverType` (`human`/`agent`), `approverRunId`. A `question` row (`askUser`, #710) uses the existing columns: `subject_id` is the `askUser` tool call (whose `input` holds the question, options and context), `status` is `pending`/`answered`/`expired`/`cancelled`, `expires_at` is the deadline, and `decision_reason`/`decided_by`/`decided_at` record the answer and who gave it. An `approval` row gets `expires_at` when it is parked (null for no deadline, and on rows from before v2.7.0) and ends as `expired` when nobody decides in time, or as `cancelled` when its run is cancelled first (index `agent_approvals_expiry_due_idx` on `site_id, expires_at` over pending approvals, migration 0100); `approval_policy = 'human_required'` marks one only a person may approve; `decided_by` references `users` and is null when an agent reviewer without a user decided. New approval ids are UUIDv7; earlier ids stay as they are.

### Directus-inspired tables (`cms.ts`)

| Collection | Purpose |
|---|---|
| `content_versions` | Named parallel draft branches of an item, distinct from linear `revisions`. Snapshots item `data` + a `hash` of main at snapshot time (divergence detection). Promote applies a version to main via ItemService (writes a revision). Unique `(siteId, collectionId, itemId, key)`. See `.kiro/specs/content-versioning`. |
| `dashboards` | Insights dashboard container per site (name/icon/color/note). |
| `panels` | One visualization on a dashboard: `type` (metric/timeSeries/bar/pie/list/table), `position` (`{x,y,w,h}`), `query` (a `PanelQuery`), `options`. Aggregates run safely (field whitelist + siteId scope). See `.kiro/specs/insights-dashboard`. |
| `transform_presets` | Named image-transform presets: URL-safe `key` → a `TransformDsl` (`{ width?, height?, format?, quality?, fit?, focal? }`). Resolved by `GET /media/:key?preset=<key>`. Unique `(siteId, key)`. Migration `0004_transform_presets`. See `.kiro/specs/image-transform-dsl`. |

## 11. Firebase Sync (`firebase-sync.ts`)

See [features/firebase-sync.md](./features/firebase-sync.md). Migration: `0000_lumibase_init` (consolidated).

## 11d. Change Feed (`cdc.ts` — spec cdc-extension-integration)

| Table | Purpose |
|---|---|
| `lumibase_cdc_change_events` | Append-only transactional outbox: one row per committed mutation (`resource` `item`/`collection`/`field`/`setting` — default `item`, migration `0008`; `collection`, `item_id`, `operation`, masked `payload`, `changed_fields`, actor/source, `occurred_at` — millisecond precision, the same unit as the feed cursor, migration `0092`; default `lumibase_cdc_event_time()`, UTC time of the write, migration `0094`). The envelope `type` is `<plural-resource>.<operation>`. Feed order = keyset `(occurred_at, id)`; `id` has `COLLATE "C"`. Indexes `(site_id, occurred_at, id)` and `(site_id, collection, occurred_at, id)`. |
| `lumibase_cdc_subscriptions` | Consumer registry + checkpoint (`cursor_occurred_at` + `cursor_id`), kind `pull`/`webhook`/`extension`, status `active`/`paused`/`dead`/`stale`, filters, `consecutive_failures`. Unique `(site_id, name)`. |
| `lumibase_cdc_deliveries` | Append-only delivery-attempt log per batch (attempt, status, http status, bounded error message, duration). Pruned on the same retention window as the outbox. |
| `lumibase_cdc_pruned` | Newest event retention has deleted, one row per site (`site_id` PK, `occurred_at`, `event_id`). Decides whether an old cursor missed something (410). Migration `0094`. |

All four are `site_id`-scoped with `site_isolation` RLS. See `docs/en/features/cdc-change-feed.md`.

## 11c. External JWT auth (`external-auth.ts`)

### `auth_external_issuers`
- Per-site trusted external JWT issuer. **Public config only — no secrets** (signatures verify against the issuer's JWKS). `id`, `siteId` (FK sites, cascade), `issuer` (matches the `iss` claim), `jwksUri`/`discoveryUrl` (one required), `audience` (jsonb: string|string[]), `algorithms` (jsonb: asymmetric allowlist), `claimMapping` (jsonb: `{ email, roles, siteId?, externalId? }`), `roleMapping` (jsonb: `{ "<claim role>": { roleId|systemKey } }`), `defaultRoleId`, `jitProvisioning`, `clockSkewSeconds`, `enabled`, `createdAt`, `updatedAt`.
- Unique `(siteId, issuer)`; index `(siteId, enabled)`. Migration: `0000_lumibase_init` (consolidated). See [security/external-jwt-auth.md](./security/external-jwt-auth.md).

### `user_identities` (`social-auth.ts`, migration `0033`)
- External login identities linked to an account: `id`, `userId` (FK users, cascade), `issuer`, `subject`, `emailAtLink`, `createdAt`. Unique `(issuer, subject)`; index on `user_id`.
- `poolId` (migration `0080`): the account's identity pool, filled by trigger `user_identities_pool_trg` and held to the account by the composite FK `lumibase_user_identities_user_pool_fk` → `users (id, pool_id)`. The unique index keeps its name, `user_identities_issuer_subject_unique`, now on `(pool_id, issuer, subject)`.
- **Identity-global** like `users` — no `site_id`, not under RLS; site access stays in `user_sites`. Migration `0033` backfills every `users.external_id` under issuer `urn:lumibase:external-id`. See [security/social-login.md](./security/social-login.md).

### `social_auth_providers` (`social-auth.ts`, migration `0033`)
- Per-site Google / Apple / GitHub configuration: `id`, `siteId` (FK sites, cascade), `provider`, `enabled`, `clientId`, `clientSecretCiphertext`, `appleTeamId`, `appleKeyId`, `applePrivateKeyCiphertext`, `allowedRedirectUris` (jsonb), `createdAt`, `updatedAt`. Unique `(siteId, provider)`; RLS `site_isolation`.
- Secrets are KeyProvider AES-GCM envelopes bound to site + provider, never plaintext and never returned by the API.

### `lumibase_firebase_sync_pipelines`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text | FK `sites.id` (cascade) |
| `name` | text | unique per `(siteId, name)` |
| `target` | text | `firestore` / `rtdb` |
| `status` | text | `active` / `paused` / `error` |
| `statusMessage` | text | the most recent error (nullable) |
| `projectId` | text | Firebase project id |
| `credentialsEncrypted` | text | AES-GCM encrypted credential blob (write-only) |
| `collections` | jsonb | machine-names; `[]` = every collection |
| `targetPath` | text | template, defaults to `{collection}` |
| `syncOnCreate` / `syncOnUpdate` / `syncOnDelete` | integer | 1/0 to enable each action |
| `lastSyncAt` | timestamp | the most recent successful sync |
| `lastSyncItemCount` | integer | nullable |
| `createdAt` / `updatedAt` | timestamp | |

### `lumibase_firebase_sync_log`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `pipelineId` | text | FK `lumibase_firebase_sync_pipelines.id` (cascade) |
| `siteId` | text | FK `sites.id` (cascade) |
| `collection` / `itemId` | text | the source of the change |
| `action` | text | `create` / `update` / `delete` |
| `result` | text | `success` / `error` |
| `errorMessage` | text | nullable |
| `durationMs` | integer | round-trip of the Firebase REST call |
| `recordedAt` | timestamp | index `(pipelineId, recordedAt)` |

---

## 11b. Regulated / sensitive content (`regulated.ts`)

Opt-in, additive tables for the regulated-content-readiness capability set. Default Tier 1 installations never write to them. ID convention: `nanoid` for all (domain + audit-grade), matching the existing `audit_log` PK.

### `encryption_keys`
Metadata **only** for key versioning/rotation (Req 3.3) — never stores key material; the bytes live in the runtime `KeyProvider` (Workers Secrets / env).
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK nullable | null ⇒ global key |
| `keyId` | text | version id embedded in the ciphertext envelope (e.g. `v1`) |
| `status` | text | `active` (encrypt new) / `retired` (decrypt only) |
| `algo` | text | default `AES-GCM` |
| `createdAt`, `retiredAt` | timestamp |
Unique: `(siteId, keyId)`.

### `field_access_log`
Audit of every decrypted read of a `pii`/`phi` field (Req 6). Never stores the decrypted value; written in batches, site-isolated by RLS.
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK |
| `collection` | text |
| `recordIds` | jsonb | affected record ids (aggregate for list reads) |
| `fields` | jsonb | field names decrypted |
| `actor`, `action`, `requestId` | text |
| `timestamp` | timestamp |
Indexes: `(siteId, timestamp)`, `(actor, timestamp)`.

### `content_reviews`
Human editorial sign-off records (Req 9). `(siteId, itemId) → items (siteId, id)` with `ON DELETE SET NULL (item_id)`: deleting the item clears `itemId` and keeps `siteId`, so review history survives erasure (Req 11.3). The column-list form needs PostgreSQL 15+.
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK |
| `itemId` | text FK nullable | set null on item delete |
| `revisionId` | text |
| `requestedBy`, `decidedBy` | text FK users (set null) |
| `assignedTo` | text | user id or role token |
| `status` | text | `pending`/`approved`/`rejected` |
| `reason` | text |
| `decidedAt`, `createdAt` | timestamp |
Indexes: `(siteId, status)`, `(siteId, assignedTo)`.

### `erasure_requests`
GDPR right-to-erasure lifecycle (Req 11). Stores a **hash** of the subject identifier, never plaintext; supports dual-control.
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK |
| `scope` | jsonb | `{ collection, filter }` |
| `subjectHash` | text | hash of subject id (never plaintext) |
| `reason` | text |
| `requestedBy`, `confirmedBy` | text FK users (set null) | `confirmedBy` = second admin (dual-control, Req 11.4) |
| `status` | text | `pending`/`confirmed`/`executing`/`completed`/`failed` |
| `recordCount` | integer |
| `createdAt`, `completedAt` | timestamp |
Index: `(siteId, status)`.

---

## 11d. Git Integration (`git-integration.ts`)

Per-tenant GitHub/GitLab connections + cached PR/CI state, raw webhook log,
ephemeral preview environments, and commit↔content provenance. All tables carry
`site_id` (cascade) and are registered for RLS. Physical names carry the
`lumibase_` prefix (ADR-010). Migration `0009_git_integration`.

| Table (physical) | Purpose | Key columns |
|-------|---------|-------------|
| `lumibase_git_integrations` | One repo connection per `(site, provider, repo)` | `provider`, `repo_full_name`, `auth_method` (app\|pat), `installation_id`, `encrypted_token`, `webhook_secret_enc`, `status`, `scopes`, `sync_config` |
| `lumibase_git_pull_requests` | Cached PR/MR state | unique `(integration_id, number)`; `state`, `ci_status`, `mergeable`, `head_sha`, `preview_url`, `raw` |
| `lumibase_git_ci_runs` | CI run + jobs + stored-log ref | unique `(integration_id, provider_run_id)`; `status`, `jobs`, `duration_ms`, `log_ref` (runtime blob) |
| `lumibase_git_webhook_events` | Raw inbound events (replay-able) | unique `(provider, delivery_id)`; `event`, `payload`, `processed`, `error` |
| `lumibase_git_preview_envs` | Ephemeral preview site per PR | unique `(pr_id)`; `ephemeral_site_id`, `status`, `url`, `expires_at` |
| `lumibase_git_provenance` | Commit/PR → content/schema/intent link | `commit_sha`, `pr_number`, `collection`, `item_id`, `change_type` |

Tokens + webhook secrets are encrypted at rest via `CryptoService` (AES-GCM,
AAD-bound to `{ siteId, integrationId, field }`); plaintext is never stored.

## 11e. Backend templates (`backend-templates.ts`)

Each site's private template catalog (#902, epic #900) and install plans
(#903). Every table carries `site_id` (cascade) and is registered for RLS.
Migrations `0052_backend_templates`, `0053_backend_template_plans`,
`0054_backend_template_installations`, `0055_backend_template_review_hardening`.

| Table (physical) | Purpose | Key columns |
|-------|---------|-------------|
| `lumibase_backend_templates` | One editable draft per `(site, slug)` | `slug`, `display_name`, `draft` (jsonb), `draft_revision` (optimistic counter), `created_by` |
| `lumibase_backend_template_revisions` | Immutable published revisions | unique `(site_id, template_id, template_version)`; `digest` (`sha256:`), `document` (canonical jsonb), `published_by` |
| `lumibase_backend_template_plans` | Expiring install plans (#903); `site_id` = the target | `source_kind`, `source_site_id`, `slug`, `template_version`, `digest`, `snapshot` (jsonb), `snapshot_digest`, `namespace_map`, `seed_pack`, `target_fingerprint`, `inventory`, `status`, `expires_at` |
| `lumibase_backend_template_installations` | Committed installations (#904), written in the install transaction | unique `(site_id, idempotency_key)` and `(site_id, plan_id)`; `payload_digest`, `digest`, `namespace_map`, `seed_pack`, `baseline`, `resources`, `effects_completed_at` |

## 11f. Chat agent (`chat-agent.ts`)

The Content Agent reached from Slack or a signed generic webhook (#711). All
three tables carry `site_id` (cascade) and are registered for RLS. Migration
`0057_chat_agent`.

| Table (physical) | Purpose | Key columns |
|-------|---------|-------------|
| `lumibase_chat_integrations` | One installed Slack app or webhook per row | `provider` (slack\|webhook), `name`, `external_id` (Slack workspace `team_id`), `signing_secret_enc`, `bot_token_enc`, `enabled` |
| `lumibase_chat_user_links` | Chat user → LumiBase user of the same site | unique `(integration_id, external_user_id)`; `user_id` |
| `lumibase_chat_events` | Delivered events: idempotency and thread → conversation | unique `(integration_id, event_key)`; `thread_key`, `external_user_id`, `conversation_id`, `status` |

The signing secret and bot token are encrypted at rest via `CryptoService`
(AES-GCM, AAD-bound to `{ siteId, collection: 'chat_integrations', field, recordId }`).
A link counts only while its user is still a member of the site.
## 11e. Memberships & newsletters (`members.ts`, epic #672)

Migration `0059_members`, additive. Every table has `site_id` and is in the RLS list. Guide: [features/memberships.md](./features/memberships.md).

| Table | Purpose |
|---|---|
| `lumibase_member_settings` | One row per site: Portal switch, self-signup, magic-link `redirect_uris`, default newsletters, `signup_copy` per locale |
| `lumibase_member_tiers` | Tiers (`kind` `free`/`paid`, prices, `external_ids` for a payment provider); `policy_id` → the tier's `member-tier:<key>` policy |
| `lumibase_members` | Member profile: `email_lower` unique per site, `status` `free`/`paid`/`comped`, `tier_id`, `tier_expires_at`, `labels`, `user_id` (subscriber account, set on first Portal sign-in), mail counters |
| `lumibase_member_newsletters` | Per-member newsletter toggles, PK `(member_id, newsletter_id)` |
| `lumibase_member_login_tokens` | Magic links: SHA-256 `token_hash` only, `expires_at`, single-use `consumed_at` |
| `lumibase_member_segments` | Saved segment filters (evaluated live, never materialised) |
| `lumibase_newsletters` | Newsletters: sender, `audience`, tracking opt-in, layout |
| `lumibase_newsletter_sends` | One issue per (newsletter, collection, item): frozen `segment_filter`, rendered body, `link_base`, keyset `cursor`, lease, `counters` |
| `lumibase_newsletter_deliveries` | One row per recipient, PK `(send_id, member_id)`: exactly-once claim, `opened_at` / `clicked_at` |
| `lumibase_email_sequences` | Sequence definition: `trigger`, `trigger_options`, `steps` |
| `lumibase_sequence_enrollments` | Per-member position: `step_index`, `next_run_at`, lease, `attempts` (failed sends of the current step; migration `0062_sequence_attempts`), `status` / `stopped_reason`; unique `(sequence_id, member_id)` |
| `lumibase_sending_domains` | Domain, DKIM selector + public key + sealed private key, next/previous keys for rotation, `checks`, `status` |

Reader comments (#725, migration `0060_comments`) and ActivityPub (#724, migration `0061_activitypub`), both additive, every table with `site_id` in the RLS list:

| Table | Holds |
|---|---|
| `lumibase_comment_settings` | One row per site: `enabled`, `access`, `moderation`, `collections`, `blockedTerms`, `maxLinks`, `editWindowMinutes`, `anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap` |
| `lumibase_comments` | `collectionId`, `itemId` (composite FK to the item), `parentId`, `memberId` (cascade: a member's comments leave with them), `authorName`, `body`, `status`, `flags`, `ipHash` (salted, anonymous comments), moderation stamps |
| `lumibase_ap_settings` | One row per site: `enabled`, `baseUrl`, `handle`, profile, `collections`, actor public key + sealed private key; `max_followers_per_domain`, `uncapped_follower_domains`, `follower_limit_*` (refusals by a follower cap, for admins) |
| `lumibase_ap_followers` | Remote actor, inbox, shared inbox, handle; `actor_domain` (counted for the per-domain cap) with `actor_domain_rule` (rule version; older rows are re-derived by the tick), `key_id` (key the Follow was signed with) and `public_key_pem` (that key, pinned for the follower's Undo / Delete), `last_delivered_at`, `failure_streak`, `first_failure_at`, `last_failure_at` (delivery history for pruning; migrations `0063_ap_follower_state`, `0064_ap_follower_history`, `0065_ap_drop_inbox_pending`). Unique `(siteId, actorUri)`, indexes `(site_id, actor_domain)`, `(site_id, inbox_url)`, `(site_id, shared_inbox_url)` |
| `lumibase_ap_objects` | Item → object id, hash of what was sent, `deletedAt` (drives `Update` / `Delete`) |
| `lumibase_ap_activities` | The outbox, append-only; `public = false` for `Accept` |
| `lumibase_ap_deliveries` | One signed POST per inbox: `status`, `attempts`, `nextAttemptAt`, `lastError`. Unique `(activityId, inboxUrl)` |

## 11g. Content Environments (`environments.ts`, migration `0071`)

An environment is a child site (an ordinary `sites` row in the origin's
organization). Three tables pair it with its origin. See
[Content Environments](./features/content-environments.md).

### `lumibase_environments`
- `id` (nanoid), `siteId` = the **origin** (FK cascade), `environmentSiteId` = the child site (unique, FK cascade), `key` (unique per origin), `name`.
- `status` (`forking` | `ready` | `merging` | `failed` | `archived`, CHECK), `statusReason`, `contentScope` (jsonb `{ mode: 'none' | 'all' | 'collections', collections? }`).
- `forkCursor` (jsonb: phase, collection index, last id, counts), `leaseOwner`, `leaseUntil` — the fork's resumable steps.
- `forkedBy` (FK users, set null), `forkedAt`, `mergedAt` (last content promote), `createdAt`, `updatedAt`.
- `site_id` is the origin, not the child, so an origin-scoped connection under `LUMIBASE_DB_RLS=enforce` can list and lock its environments.

### `lumibase_environment_lineage`
- `id`, `siteId` = the child site, `environmentId` (FK cascade), `kind` (`collection` | `field` | `relation` | `item` | `file` | `folder`, CHECK), `collection`.
- `envRowId`, `originRowId` (null for a row created in the environment and not yet promoted). Items keep their id across the fork, so `envRowId = originRowId` for `item`.
- `baseHash` (SHA-256 of `baseSnapshot`), `baseSnapshot` (the origin's state at fork time or at the last promote; encrypted values stored as `{ "$enc": "<sha256>" }`, never in clear), `baseRevisionId` (provenance only), `external` (a reference kept read-only: the origin item lies outside the content scope).
- Unique `(environmentId, kind, envRowId)` and, where `originRowId` is not null, `(environmentId, kind, originRowId)`.

### `lumibase_environment_merge_runs`
- `id`, `siteId` = the origin, `environmentId`, `kind` (`schema` | `content` | `merge` | `revert`), `status` (`running` | `succeeded` | `failed` | `reverted`; migration `0072`).
- `plan` (jsonb, without item content), `outcomes` (jsonb `[{ collection, itemId, action, outcome, reason?, revisionId?, revert? }]`; on a merge run, `revert` holds what an undo needs: `versionAfter`, the replaced origin values — encrypted fields sealed with the key provider — and the previous base. It is never returned by the API), `counts`, `error`, `startedBy`, `startedAt`, `finishedAt`.
- Background apply (migration `0073`): `job` (jsonb: the ordered steps, the starting principal and the custom merge values sealed with the key provider; cleared when the run ends), `cursor` (steps done), `lockToken` (the environment lock the run holds), `leaseOwner` / `leaseUntil` (the worker driving it), `inFlight` (a chunk was started and not saved: the next worker re-checks each step against the run's own revisions before writing). Partial index `environment_merge_runs_job_idx` on `(status, leaseUntil)` where `job` is set.

All three are in the RLS `site_isolation` list. The child site also carries the
reserved setting `environment.origin` (`{ originSiteId, key }`).

## 11h. Feature change history (`feature-catalog.ts`, migration `0096`)

### `lumibase_feature_changes`
- `id` (uuidv7, so it is also the time order and the page cursor), `siteId` (FK cascade), `featureKey`, `kind` (`change` | `rollback`, CHECK), `source` (`agent_approval` | `rest_catalog` | `rest_flags` | `settings_api`, CHECK).
- `targets` (jsonb): each switch or config field the change touched, with its value before and after. For a flag, `null` means the site never chose. For a config field, `null` is a value; a field that was not set has no `before` / `after` property.
- `actorType` (`user` | `api_key`, CHECK), `actorUserId`, `actorApiKeyId`: the principal whose authority wrote it. `requestedByAgent`, `requestedByUserId`, `approvalId`: who asked, when an agent did. No foreign keys, so deleting a user does not delete the evidence.
- `reason`, `revertsChangeId` (set exactly when `kind = 'rollback'`, CHECK), `descriptorSchemaVersion`, `cmsVersion`, `createdAt`.
- Unique `(siteId, revertsChangeId)` when it is set: a change is rolled back at most once. Indexes `(siteId, id)` and `(siteId, featureKey, id)`.

Append-only: no code updates or deletes a row, and a rollback is a new row. History starts with the first change made on this version; nothing is backfilled. The table is in the `site_isolation` RLS list, so re-apply `rls-policies.sql` after migrating if you use it.

## 12. Indexing & RLS

- An index on `(siteId, …)` is mandatory on every domain table.
- Apply the Drizzle `scopeSite(siteId)` helper at the repository layer.
- Defence in depth: with `LUMIBASE_DB_RLS=enforce`, `withDb()` (`apps/cms/src/middleware/db.ts`) runs each request statement in its own transaction with `app.site_id` set, and `withRls()` (`apps/cms/src/middleware/rls.ts`) fails closed if the request db is not scoped. Off by default (B130).
- The policies live in `packages/database/migrations/rls-policies.sql`. The operator applies that file by hand; `pnpm db:migrate` does not. Each listed table gets two policies with the same predicate: `site_isolation` (RESTRICTIVE) and `site_isolation_permit` (PERMISSIVE). The exception is `lumibase_extensions`, whose global rows (`site_id IS NULL`) stay visible. With `app.site_id` unset, no row of a scoped table is visible.
