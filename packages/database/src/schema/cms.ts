import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { agentRuns } from './ai';
import { sites, users } from './core';

/**
 * Schema engine: collections (no-code definitions), fields (per-field
 * config), relations (m2o/o2m/m2m/m2a). Item storage is generic JSONB
 * (`items`) — LumiBase does not run DDL at runtime in MVP.
 */

const id = () => text('id').$defaultFn(() => nanoid()).primaryKey();
const createdAt = () => timestamp('created_at').defaultNow().notNull();
const updatedAt = () => timestamp('updated_at').defaultNow().notNull();

/** Page-builder pages (kept from initial scaffold; consumed by /deliver). */
export const pages = pgTable(
  'lumibase_pages',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    /** Sections + CVA mappings consumed by the 1-roundtrip Delivery API. */
    layoutConfig: jsonb('layout_config').default({}).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteSlugUnique: uniqueIndex('pages_site_slug_unique').on(t.siteId, t.slug),
  }),
);

export const collections = pgTable(
  'lumibase_collections',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Machine name; unique per site. */
    name: text('name').notNull(),
    label: text('label'),
    pluralLabel: text('plural_label'),
    hidden: boolean('hidden').default(false).notNull(),
    system: boolean('system').default(false).notNull(),
    singleton: boolean('singleton').default(false).notNull(),
    icon: text('icon'),
    color: text('color'),
    note: text('note'),
    primaryKeyField: text('primary_key_field').default('id').notNull(),
    primaryKeyType: text('primary_key_type').default('nanoid').notNull(),
    storageMode: text('storage_mode').default('jsonb').notNull(),
    /** Default mustache display template, e.g. `{{title}} — {{status}}`. */
    displayTemplate: text('display_template'),
    sortField: text('sort_field'),
    archiveField: text('archive_field'),
    archiveValue: text('archive_value'),
    unarchiveValue: text('unarchive_value'),
    itemDuplicationFields: jsonb('item_duplication_fields').default([]).notNull(),
    translations: jsonb('translations').default({}).notNull(),
    /** `all` | `activity` | `none` — controls revision/activity granularity. */
    accountability: text('accountability').default('all').notNull(),
    versioning: boolean('versioning').default(false).notNull(),
    /** UI hints (group order, presentation defaults). */
    meta: jsonb('meta').default({}).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteNameUnique: uniqueIndex('collections_site_name_unique').on(t.siteId, t.name),
  }),
);

export const fields = pgTable(
  'lumibase_fields',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Storage type — see docs/features/field-types-and-config.md. */
    type: text('type').notNull(),
    /** UI editor key (input, wysiwyg, select-dropdown, relation-m2m, ...). */
    interface: text('interface').notNull(),
    /** Optional display formatter key. */
    display: text('display'),
    label: text('label'),
    note: text('note'),
    defaultValue: jsonb('default_value'),
    nullable: boolean('nullable').default(true).notNull(),
    unique: boolean('unique').default(false).notNull(),
    indexed: boolean('indexed').default(false).notNull(),
    searchable: boolean('searchable').default(true).notNull(),
    length: integer('length'),
    precision: integer('precision'),
    scale: integer('scale'),
    special: jsonb('special').default([]).notNull(),
    options: jsonb('options').default({}).notNull(),
    displayOptions: jsonb('display_options').default({}).notNull(),
    validation: jsonb('validation').default({ rules: [] }).notNull(),
    conditions: jsonb('conditions').default([]).notNull(),
    translations: jsonb('translations').default({}).notNull(),
    required: boolean('required').default(false).notNull(),
    readonly: boolean('readonly').default(false).notNull(),
    hidden: boolean('hidden').default(false).notNull(),
    encrypted: boolean('encrypted').default(false).notNull(),
    /**
     * The field stores one value per language: `data[field][languageCode]`
     * (ADR-1164 §2). `type` describes the value of ONE language.
     */
    translatable: boolean('translatable').default(false).notNull(),
    /**
     * Data sensitivity classification (Req 5): `none|internal|pii|phi`.
     * `pii|phi` require `encrypted=true`, are masked by default unless the
     * caller has `read_decrypted`, and their decrypted reads are audited.
     */
    classification: text('classification').default('none').notNull(),
    versioned: boolean('versioned').default(false).notNull(),
    rawEnabled: boolean('raw_enabled').default(true).notNull(),
    /** `half` | `full` | `fill` */
    width: text('width').default('full').notNull(),
    group: text('group'),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    collectionNameUnique: uniqueIndex('fields_collection_name_unique').on(
      t.collectionId,
      t.name,
    ),
    siteIdx: index('fields_site_idx').on(t.siteId),
  }),
);

export const relations = pgTable(
  'lumibase_relations',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    manyCollection: text('many_collection').notNull(),
    manyField: text('many_field').notNull(),
    oneCollection: text('one_collection').notNull(),
    oneField: text('one_field'),
    junctionCollection: text('junction_collection'),
    /** `m2o` | `o2m` | `m2m` | reserved `m2a` */
    type: text('type').default('m2o').notNull(),
    aliasField: text('alias_field'),
    relatedDisplayTemplate: text('related_display_template'),
    junctionManyField: text('junction_many_field'),
    junctionOneField: text('junction_one_field'),
    sortField: text('sort_field'),
    /** `restrict` | `cascade` | `set null` | `no action` */
    onDelete: text('on_delete').default('no action').notNull(),
    meta: jsonb('meta').default({}).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    siteIdx: index('relations_site_idx').on(t.siteId),
    manyIdx: index('relations_many_idx').on(t.manyCollection, t.manyField),
  }),
);

/**
 * Generic item store. Each row is a document for `collectionId`. JSONB
 * `data` is keyed by `fields.name`. Materialization to physical tables is
 * a Phase-2 optimization.
 */
export const items = pgTable(
  'lumibase_items',
  {
    /**
     * Item id, unique within its site (primary key `(site_id, id)`, migration
     * 0035). String primary keys are caller-chosen, so the same id may exist in
     * two sites; every lookup by id must also filter by `site_id`.
     */
    id: text('id').$defaultFn(() => nanoid()).notNull(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    /** `draft` | `published` | `archived` */
    status: text('status').default('draft').notNull(),
    data: jsonb('data').default({}).notNull(),
    /**
     * Workflow status of translated values (#1164 LM12):
     * `{ [field]: { [languageCode]: 'machine' | 'review' | 'approved' } }`.
     * No entry = draft; no value = missing.
     */
    translationStatus: jsonb('translation_status').$type<Record<string, Record<string, string>>>().default({}).notNull(),
    /**
     * Optimistic-concurrency counter (content-environments Phase A, migration
     * 0036). Incremented by every write that changes the item's logical
     * content: `data`, `status`, pins, soft delete (incl. tree cascade),
     * crypto-shred, moving the item in a tree, a field rename moving the
     * value to the new key. Descendant path rebases, sibling
     * sort renumbering and key-rotation re-encryption leave it alone. Exposed as the strong ETag
     * of `GET /items/:collection/:id`; `If-Match` compares against it.
     */
    version: integer('version').default(0).notNull(),
    /**
     * Field names pinned by a human edit (Law Zero / override-is-law).
     * Agents are denied writes to pinned fields at the harness boundary.
     */
    pinnedFields: jsonb('pinned_fields').default([]).notNull(),
    sort: integer('sort').default(0).notNull(),
    /**
     * Hierarchical collections (#749). Only written for collections with
     * `meta.tree.enabled`; NULL/NULL reads as a root. `path` is the
     * materialised ancestor chain including the item itself (`/root/child/`),
     * maintained server-side by ItemService (create/move/delete) under a
     * per-collection advisory lock. No FK on `parent_id`: integrity is kept by
     * the service and soft-deleted parents keep their rows.
     */
    parentId: text('parent_id'),
    path: text('path'),
    /**
     * Content scheduling window (Req 7). When set, the Scheduler publishes at
     * `publishAt` and unpublishes at `unpublishAt`; delivery filters to the
     * current Publish_Window. Both nullable → default behaviour unchanged.
     */
    publishAt: timestamp('publish_at'),
    unpublishAt: timestamp('unpublish_at'),
    /**
     * Editorial workflow state (Req 8). Null = use `status` only (no workflow);
     * preserves Tier 1 behaviour for collections without `editorialWorkflow`.
     */
    editorialState: text('editorial_state'),
    /**
     * Publication timestamps (#687, migration 0037). `firstPublishedAt` is
     * stamped once, on the first transition into `published`, and never moves.
     * `publishedAt` is the most recent publish (kept on unpublish, so it reads
     * "last published at"). `hasUnpublishedChanges` flips on when the data of
     * an item that has been published is edited, and clears on the next
     * publish. Maintained by ItemService / EditorialService / the scheduler
     * through `publication-state.ts`.
     */
    firstPublishedAt: timestamp('first_published_at'),
    publishedAt: timestamp('published_at'),
    hasUnpublishedChanges: boolean('has_unpublished_changes').default(false).notNull(),
    /**
     * Per-record wrapped DEK for envelope encryption (Req 4.5). Null unless
     * `LUMIBASE_ENVELOPE_ENCRYPTION` is enabled; deleting it crypto-shreds the
     * record (Req 11.2).
     */
    dekWrapped: text('dek_wrapped'),
    userCreated: text('user_created').references(() => users.id),
    userUpdated: text('user_updated').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp('deleted_at'),
  },
  (t) => ({
    pk: primaryKey({ name: 'lumibase_items_pkey', columns: [t.siteId, t.id] }),
    collectionStatusIdx: index('items_collection_status_idx').on(
      t.siteId,
      t.collectionId,
      t.status,
    ),
    /** GIN over JSONB enables fast contains/path lookups on item data. */
    dataGinIdx: index('items_data_gin_idx')
      .using('gin', t.data)
      .where(sql`${t.deletedAt} is null`),
    siteIdx: index('items_site_idx').on(t.siteId),
    /** Scheduler scans for items due to publish/unpublish (Req 7.3, 7.4). */
    publishDueIdx: index('items_publish_due_idx').on(t.siteId, t.status, t.publishAt),
    unpublishDueIdx: index('items_unpublish_due_idx').on(t.siteId, t.status, t.unpublishAt),
    /** Default list sort by updated_at (high-load-cache-readiness Req 16). */
    siteCollUpdatedIdx: index('items_site_coll_updated_idx').on(
      t.siteId,
      t.collectionId,
      t.updatedAt,
    ),
    /** Delivery publish-window filter (high-load-cache-readiness Req 16). */
    deliverIdx: index('items_deliver_idx')
      .on(t.siteId, t.collectionId, t.status, t.publishAt, t.unpublishAt)
      .where(sql`${t.deletedAt} is null`),
    /** Tree children + sibling order (#749, migration 0034_item_tree). */
    treeParentIdx: index('items_tree_parent_idx')
      .on(t.siteId, t.collectionId, t.parentId, t.sort)
      .where(sql`${t.deletedAt} is null`),
    /** Tree subtree prefix scans (#749, migration 0034_item_tree). */
    treePathIdx: index('items_tree_path_idx')
      .on(t.siteId, t.collectionId, t.path.op('text_pattern_ops'))
      .where(sql`${t.path} is not null`),
    /** "Modified since publish" list filter (#687, migration 0037). */
    unpublishedChangesIdx: index('items_unpublished_changes_idx')
      .on(t.siteId, t.collectionId)
      .where(sql`${t.hasUnpublishedChanges} = true and ${t.deletedAt} is null`),
  }),
);

export const revisions = pgTable(
  'lumibase_revisions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    itemId: text('item_id').notNull(),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    /** JSON patch (RFC 6902) or compact delta. */
    delta: jsonb('delta').default({}).notNull(),
    parentId: text('parent_id'),
    userId: text('user_id').references(() => users.id),
    /** Provenance: `human` | `agent`. Agent revisions must carry a run id. */
    authorType: text('author_type').default('human').notNull(),
    createdByRunId: text('created_by_run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    /** LLM model identifier used to produce this revision, if agent-authored. */
    model: text('model'),
    /** Constitution version hash pinned by the producing run. */
    constitutionHash: text('constitution_hash'),
    /** Source references (URLs, item ids, memory ids) used by the agent. */
    sources: jsonb('sources'),
    /**
     * Everyone whose edits a co-editing checkpoint folded in (#854): user ids,
     * in first-contribution order. NULL for an ordinary save, whose author is
     * `user_id` alone.
     */
    contributors: jsonb('contributors'),
    /** Agent self-reported confidence in [0, 1]. */
    confidence: real('confidence'),
    /** Veto-window staging: staged revisions are not live until committed. */
    staged: boolean('staged').default(false).notNull(),
    /** When a staged revision auto-commits unless vetoed (L3 veto window). */
    autoCommitAt: timestamp('auto_commit_at'),
    createdAt: createdAt(),
  },
  (t) => ({
    /** Same-site item (composite FK, migration 0035). */
    itemFk: foreignKey({
      name: 'lumibase_revisions_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    itemIdx: index('revisions_item_idx').on(t.itemId, t.createdAt),
    stagedIdx: index('revisions_staged_idx')
      .on(t.siteId, t.autoCommitAt)
      .where(sql`${t.staged} = true`),
  }),
);

export const activity = pgTable(
  'lumibase_activity',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** `create` | `update` | `delete` | `login` | `permission_denied` | ... */
    action: text('action').notNull(),
    userId: text('user_id').references(() => users.id),
    collection: text('collection'),
    itemId: text('item_id'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    comment: text('comment'),
    payload: jsonb('payload').default({}).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    siteCreatedIdx: index('activity_site_created_idx').on(t.siteId, t.createdAt),
    actorIdx: index('activity_actor_idx').on(t.userId, t.createdAt),
  }),
);


// ---------------------------------------------------------------------------
// PGA3 — Flows / Operations engine.
//
// A Flow is a directed graph of Operations executed when a Trigger fires.
// Triggers: webhook, item.* event, schedule (cron), manual.
// Operations: condition, transform, http, mail, log, sleep, run-extension.
// ---------------------------------------------------------------------------

export const flows = pgTable(
  'lumibase_flows',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /** `active` | `inactive` | `draft` */
    status: text('status').default('draft').notNull(),
    /** `webhook` | `event` | `schedule` | `manual` */
    triggerType: text('trigger_type').notNull(),
    /** Trigger-specific config (collection, action, cron expr, headers, ...). */
    triggerOptions: jsonb('trigger_options').default({}).notNull(),
    /** Graph of operations: `{ nodes: [{ id, key, options, next?, onError? }] }`. */
    graph: jsonb('graph').default({ nodes: [] }).notNull(),
    /** When status = active and triggerType = schedule, the next run time. */
    nextRunAt: timestamp('next_run_at'),
    accountability: text('accountability').default('all').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteIdx: index('flows_site_idx').on(t.siteId, t.status),
    nextRunIdx: index('flows_next_run_idx').on(t.nextRunAt),
  }),
);

export const flowRuns = pgTable(
  'lumibase_flow_runs',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Null for `run_type = ai_chat` async jobs (high-load §21.5). */
    flowId: text('flow_id').references(() => flows.id, { onDelete: 'cascade' }),
    /** `flow` | `ai_chat` — AI chat async reuses this table (design §10.3). */
    runType: text('run_type').default('flow').notNull(),
    /**
     * `pending` | `running` | `success` | `error` | `cancelled` | `skipped`.
     * `skipped`: unattended runs the flow run cap refused, ONE row per flow,
     * clock hour and refusal code (`output.skipped` counts them), with a
     * deterministic id upserted by `recordSkippedRun` (flow-dispatch.ts).
     */
    status: text('status').default('pending').notNull(),
    /** Initial payload (trigger event / webhook body / AI chat context). */
    input: jsonb('input').default({}).notNull(),
    /** Per-node output, keyed by node id. */
    steps: jsonb('steps').default({}).notNull(),
    /** Final output (last node / AI harness result). */
    output: jsonb('output').default({}).notNull(),
    error: text('error'),
    createdAt: createdAt(),
    startedAt: timestamp('started_at'),
    finishedAt: timestamp('finished_at'),
  },
  (t) => ({
    flowIdx: index('flow_runs_flow_idx').on(t.flowId, t.startedAt),
    statusIdx: index('flow_runs_status_idx').on(t.siteId, t.status),
    siteFlowCreatedIdx: index('flow_runs_site_flow_created_idx').on(
      t.siteId,
      t.flowId,
      t.createdAt,
    ),
  }),
);

/**
 * Before-images of flows (E06): what the flow held BEFORE each save, so the
 * first edit after an upgrade can already be undone. Written in the same
 * transaction as the save (`updateFlowRecord`), pruned to the newest 50.
 */
export const flowRevisions = pgTable(
  'lumibase_flow_revisions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    flowId: text('flow_id')
      .notNull()
      .references(() => flows.id, { onDelete: 'cascade' }),
    /** `{ name, description, status, triggerType, triggerOptions, graph }`, without the webhook token. */
    snapshot: jsonb('snapshot').notNull(),
    /** `update` | `upgrade` | `revert` */
    reason: text('reason').notNull(),
    /** `human` | `agent` */
    authorType: text('author_type').default('human').notNull(),
    userId: text('user_id'),
    approvalId: text('approval_id'),
    createdAt: createdAt(),
  },
  (t) => ({
    flowIdx: index('flow_revisions_flow_idx').on(t.siteId, t.flowId, t.createdAt),
  }),
);

/**
 * One row per `mail` node per run (E06). The unique index is what stops a
 * redelivered run from sending the same mail twice. Never holds an address:
 * only a count and a hash of the recipient list.
 */
export const flowMailSends = pgTable(
  'lumibase_flow_mail_sends',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** No FK: the trace outlives a deleted flow. */
    flowId: text('flow_id'),
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** `sending` | `sent` | `failed` | `refused` */
    status: text('status').default('sending').notNull(),
    recipientCount: integer('recipient_count').notNull(),
    /** SHA-256 of the normalized, sorted recipient list. */
    recipientsHash: text('recipients_hash').notNull(),
    templateKey: text('template_key'),
    /** Error code only, never provider text (it can contain addresses). */
    error: text('error'),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at'),
  },
  (t) => ({
    once: uniqueIndex('flow_mail_sends_once').on(t.siteId, t.runId, t.nodeId),
    siteCreatedIdx: index('flow_mail_sends_site_created_idx').on(t.siteId, t.createdAt),
  }),
);

export const operations = pgTable(
  'lumibase_operations',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    flowId: text('flow_id')
      .notNull()
      .references(() => flows.id, { onDelete: 'cascade' }),
    /** Stable key referenced by graph edges. */
    key: text('key').notNull(),
    /** `condition` | `transform` | `http` | `mail` | `log` | `sleep` | `run-extension` | `item.create` | `item.update` | `item.delete` | `notify` */
    type: text('type').notNull(),
    name: text('name'),
    options: jsonb('options').default({}).notNull(),
    /** Position info for the visual editor; not used at runtime. */
    position: jsonb('position').default({}).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    flowKeyUnique: uniqueIndex('operations_flow_key_unique').on(t.flowId, t.key),
  }),
);


// ---------------------------------------------------------------------------
// PGA6 — Materialized collections.
//
// For hot-path read traffic (high-RPS Delivery API), expensive JSONB
// queries can be cached in a denormalized table refreshed on a schedule
// or after writes.
// ---------------------------------------------------------------------------

export const materializedCollections = pgTable(
  'lumibase_materialized_collections',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** The source collection name. */
    collection: text('collection').notNull(),
    /** Materialized view name (target table). */
    target: text('target').notNull(),
    /** `auto` | `cron` | `manual` */
    refreshStrategy: text('refresh_strategy').default('manual').notNull(),
    /** Cron expression when `refreshStrategy = 'cron'`. */
    refreshCron: text('refresh_cron'),
    /** Pre-computed projection: which fields to flatten + ordering. */
    projection: jsonb('projection').default({ fields: ['*'] }).notNull(),
    /** Optional row filter (subset of items). */
    filter: jsonb('filter').default({}).notNull(),
    /** Last successful refresh timestamp. */
    lastRefreshedAt: timestamp('last_refreshed_at'),
    /** Total rows in the materialized target as of last refresh. */
    rowCount: integer('row_count').default(0).notNull(),
    /** `idle` | `refreshing` | `error` */
    status: text('status').default('idle').notNull(),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteCollectionUnique: uniqueIndex('mc_site_collection_unique').on(
      t.siteId,
      t.collection,
      t.target,
    ),
  }),
);

/**
 * Insights dashboards — a named container of panels, per site.
 * See `.kiro/specs/insights-dashboard`.
 */
export const dashboards = pgTable(
  'lumibase_dashboards',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    icon: text('icon'),
    color: text('color'),
    note: text('note'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteIdx: index('dashboards_site_idx').on(t.siteId),
  }),
);

/**
 * Insights panels — one visualization on a dashboard. `query` is a
 * `PanelQuery` (see `@lumibase/contracts`); `position` is the grid placement.
 */
export const panels = pgTable(
  'lumibase_panels',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    dashboardId: text('dashboard_id')
      .notNull()
      .references(() => dashboards.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** `metric` | `timeSeries` | `bar` | `pie` | `list` | `table` */
    type: text('type').notNull(),
    /** Grid placement `{ x, y, w, h }`. */
    position: jsonb('position').default({ x: 0, y: 0, w: 4, h: 4 }).notNull(),
    /** A `PanelQuery` object. */
    query: jsonb('query').notNull(),
    /** Display options (refetch interval, formatting, etc.). */
    options: jsonb('options').default({}).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteDashboardIdx: index('panels_site_dashboard_idx').on(t.siteId, t.dashboardId),
  }),
);

/**
 * Content versions — named, parallel draft branches of an item, distinct from
 * the linear `revisions` history. A version snapshots item data off the live
 * record; promoting applies it to main via ItemService (which writes a
 * revision). See `.kiro/specs/content-versioning`.
 */
export const contentVersions = pgTable(
  'lumibase_content_versions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    itemId: text('item_id').notNull(),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    /** Stable slug, unique per item. */
    key: text('key').notNull(),
    /** Human-readable label. */
    name: text('name').notNull(),
    /** Snapshot of the item data for this branch. */
    data: jsonb('data').default({}).notNull(),
    /** Hash of main at snapshot time → detects divergence before promote. */
    hash: text('hash').notNull(),
    createdBy: text('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    keyUnique: uniqueIndex('content_versions_key_unique').on(
      t.siteId,
      t.collectionId,
      t.itemId,
      t.key,
    ),
    /** Same-site item (migration 0070); erasure of the item removes this row. */
    itemFk: foreignKey({
      name: 'lumibase_content_versions_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    itemIdx: index('content_versions_item_idx').on(t.siteId, t.itemId),
  }),
);

// ---------------------------------------------------------------------------
// Content Releases (spec: .kiro/specs/content-releases)
// A Release collates specific item revisions across collections into a named
// bundle, published all at once (manual) or scheduled for a date/time. Reuses
// the items/revisions model and the content-scheduler queue; only these two
// junction tables are new.
// ---------------------------------------------------------------------------

/** A cross-collection publish bundle. */
export const releases = pgTable(
  'lumibase_releases',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /** `draft` | `scheduled` | `published` | `failed` | `partially_failed` */
    status: text('status').default('draft').notNull(),
    /** `all_or_nothing` | `best_effort` — publish atomicity strategy. */
    atomicityMode: text('atomicity_mode').default('all_or_nothing').notNull(),
    /** When a scheduled release should publish (null for manual-only). */
    publishAt: timestamp('publish_at'),
    /** Set once the release reaches `published`. */
    publishedAt: timestamp('published_at'),
    /** `{ tz, windows: [{ dow, start, end }] }` — borrowed from contentIntents. */
    maintenanceWindow: jsonb('maintenance_window'),
    /** Circuit-breaker detail when status is `failed`/`partially_failed`. */
    statusReason: text('status_reason'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    /**
     * Who created the release, as a principal reference (`{ type, siteId, … }`),
     * so an API key can be named too: `createdBy` only holds people.
     */
    createdByPrincipal: jsonb('created_by_principal'),
    /**
     * Who scheduled what the release holds now, same shape. The sweep publishes
     * with this principal's rights, resolved at that moment; the reference never
     * carries capabilities. Null = nobody on record: the sweep does not publish.
     */
    scheduledByPrincipal: jsonb('scheduled_by_principal'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteStatusIdx: index('releases_site_status_idx').on(t.siteId, t.status),
    // Release sweep scan: due scheduled releases per site (mirrors items.publishDueIdx).
    publishDueIdx: index('releases_publish_due_idx').on(t.siteId, t.status, t.publishAt),
  }),
);

/** Junction: a release ↔ a specific item, optionally pinned to one revision. */
export const releaseItems = pgTable(
  'lumibase_release_items',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    releaseId: text('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    /** Collection name (releases span collections). */
    collection: text('collection').notNull(),
    itemId: text('item_id').notNull(),
    /** Target `items.status` to set on publish (`published` default). */
    targetStatus: text('target_status').default('published').notNull(),
    /** Revision pin; null → publish the item's live state at publish time. */
    revisionId: text('revision_id').references(() => revisions.id, { onDelete: 'set null' }),
    /** Publish outcome: null until publish; `published` | `skipped` | `failed`. */
    outcome: text('outcome'),
    outcomeReason: text('outcome_reason'),
    createdAt: createdAt(),
  },
  (t) => ({
    /** Same-site item (composite FK, migration 0035). */
    itemFk: foreignKey({
      name: 'lumibase_release_items_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    releaseItemUnique: uniqueIndex('release_items_release_item_unique').on(
      t.releaseId,
      t.collection,
      t.itemId,
    ),
    releaseIdx: index('release_items_release_idx').on(t.siteId, t.releaseId),
  }),
);

/**
 * Named image-transform presets — a stable slug (`key`) mapped to a
 * `TransformDsl` (@lumibase/contracts). The delivery route resolves `?preset=key`
 * to these params so callers get canonical derivatives (e.g. `thumbnail`,
 * `hero`) without spelling out every dimension. See
 * `.kiro/specs/image-transform-dsl`.
 */
export const transformPresets = pgTable(
  'lumibase_transform_presets',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** URL-safe slug used as `?preset=<key>`. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    /** The TransformDsl object: `{ width?, height?, format?, quality?, fit?, focal? }`. */
    dsl: jsonb('dsl').default({}).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteKeyUnique: uniqueIndex('transform_presets_site_key_unique').on(t.siteId, t.key),
  }),
);

/**
 * Preview secrets (epic #667, V01) — one row per minted preview token.
 *
 * The token itself is an HS256 JWT signed with a key derived per site from
 * the deployment secret, so a token minted for site A never verifies on site
 * B. Only the SHA-256 of the token is stored: the row is the server-side
 * record that makes a token revocable and auditable, and the delivery read
 * requires both a valid signature AND a live row on the requesting site.
 *
 * A token targets one item (optionally a named content version of it) or a
 * whole release; `locale` is carried through to the frontend.
 */
export const previewSecrets = pgTable(
  'lumibase_preview_secrets',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** SHA-256 hex of the signed token. Plaintext is returned only on mint. */
    tokenHash: text('token_hash').notNull(),
    collection: text('collection'),
    itemId: text('item_id'),
    /** `content_versions.key` — preview a named branch of the item. */
    versionKey: text('version_key'),
    releaseId: text('release_id').references(() => releases.id, { onDelete: 'cascade' }),
    locale: text('locale'),
    /** The token reads with this user's permissions, re-evaluated per read. */
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at').notNull(),
    revokedAt: timestamp('revoked_at'),
    revokedBy: text('revoked_by').references(() => users.id, { onDelete: 'set null' }),
    useCount: integer('use_count').default(0).notNull(),
    lastUsedAt: timestamp('last_used_at'),
    createdAt: createdAt(),
  },
  (t) => ({
    tokenHashUnique: uniqueIndex('preview_secrets_token_hash_unique').on(t.tokenHash),
    siteActiveIdx: index('preview_secrets_site_active_idx').on(t.siteId, t.revokedAt, t.expiresAt),
    /** Same-site item (migration 0070); erasure of the item removes this row. */
    itemFk: foreignKey({
      name: 'lumibase_preview_secrets_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    siteItemIdx: index('preview_secrets_site_item_idx').on(t.siteId, t.collection, t.itemId),
    targetCheck: check(
      'preview_secrets_target_chk',
      sql`(${t.collection} is not null and ${t.itemId} is not null) or ${t.releaseId} is not null`,
    ),
    useCountNonNegative: check('preview_secrets_use_count_non_negative', sql`${t.useCount} >= 0`),
  }),
);
