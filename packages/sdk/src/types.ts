export type DefaultSchema = Record<string, Record<string, unknown>>;

/**
 * Turn the output of `lumibase types` into a schema the client accepts.
 *
 * Typegen emits one `interface` per collection and a `LumibaseCollections`
 * interface mapping names to them. Interfaces carry no implicit index
 * signature, so `createLumiClient<LumibaseSchema>()` fails the
 * `DefaultSchema` constraint. Mapping over the keys yields structurally
 * identical anonymous object types, which do satisfy it:
 *
 * ```ts
 * import type { LumibaseSchema } from './lumibase-types';
 * const lumi = createLumiClient<SchemaOf<LumibaseSchema>>({ … });
 * ```
 */
export type SchemaOf<T> = {
  [Collection in keyof T & string]: { [Field in keyof T[Collection]]: T[Collection][Field] };
};

export type ID = string;
export type Locale = string;
export type Brand<TBrand extends string, TValue> = TValue & {
  readonly __brand: TBrand;
};

/**
 * Value of a timezone-aware datetime field (`options.timezone: true`, #747).
 * Write either `{ instant, tz }` or `{ local, tz }`; reads return all three.
 */
export interface ZonedDateTime {
  /** ISO-8601 instant in UTC. */
  instant: string;
  /** IANA time zone the value was authored in. */
  tz: string;
  /** UTC offset of `tz` at `instant`, e.g. `-04:00`. */
  offset: string;
}

/**
 * One block of a `blocks` field (dynamic zone, #748). `type` is the block
 * template's collection name and discriminates the union; generated types
 * narrow it to a literal per template.
 */
export interface LumibaseBlock<TType extends string = string, TData = Record<string, unknown>> {
  id: string;
  type: TType;
  data: TData;
}

export type AgentRiskLevel = "safe" | "review_required" | "dangerous" | "blocked";

export interface AgentGoalResource {
  id: string;
  siteId: string;
  title: string;
  description: string | null;
  source: string;
  createdBy: string | null;
  assigneeAgent: string;
  priority: string;
  deadline: string | null;
  status: string;
  successCriteria: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AgentGoalCreateInput {
  title: string;
  description?: string;
  source?: "user" | "flow" | "api" | "schedule";
  assigneeAgent?: string;
  priority?: "low" | "normal" | "high" | "urgent";
  successCriteria?: Record<string, unknown>;
}

export interface AgentRunResource {
  id: string;
  goalId: string;
  siteId: string;
  agentName: string;
  provider: string;
  model: string;
  status: string;
  budget: Record<string, unknown>;
  policySnapshotHash: string | null;
  risk: AgentRiskLevel | string;
  metrics: Record<string, unknown>;
  error: string | null;
  retryOfRunId: string | null;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentToolResource {
  name: string;
  description: string;
  requiredCapabilities: string[];
  service: "schema" | "items" | "ai";
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  riskPolicy: { level: AgentRiskLevel; approvalPolicy?: string };
  /** Only a signed-in person may approve this tool. Absent on servers before v2.7.0. */
  humanOnly?: boolean;
  rateLimit: { maxCallsPerMinute?: number; maxCallsPerRun?: number };
  enabled: boolean;
  owner: string;
  extensionId?: string | null;
}

export interface AgentApprovalResource {
  id: string;
  runId: string;
  siteId: string;
  legacyApprovalId: string | null;
  subjectType: "plan" | "tool_call" | "artifact" | "schema_diff" | string;
  subjectId: string;
  status: string;
  approvalPolicy: string;
  requestedByAgent: string;
  decidedBy: string | null;
  decisionReason: string | null;
  expiresAt: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export type AgentArtifactType =
  | "schema_diff"
  | "page_spec"
  | "component_spec"
  | "seed_data"
  | "api_spec"
  | "prompt"
  | "migration";

export interface AgentArtifactResource {
  id: string;
  runId: string;
  siteId: string;
  type: AgentArtifactType | string;
  target: string | null;
  title: string;
  contentRef: string | null;
  content: Record<string, unknown>;
  hash: string;
  version: number;
  status: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AgentArtifactCreateInput {
  runId: string;
  type: AgentArtifactType;
  title: string;
  target?: string;
  content: Record<string, unknown>;
}

export interface AgentEvaluationResource {
  id: string;
  runId: string;
  siteId: string;
  artifactId: string | null;
  kind: string;
  status: "pass" | "warn" | "fail" | string;
  score: number | null;
  summary: string;
  details: Record<string, unknown>;
  artifactHash: string | null;
  createdAt: string;
}

export interface AgentMemoryResource {
  id: string;
  siteId: string;
  scope: string;
  scopeId: string | null;
  sourceType: string;
  sourceId: string | null;
  content: string;
  embedding: unknown;
  confidence: number;
  metadata: Record<string, unknown>;
  expiresAt: string | null;
  createdAt: string;
}

export interface AgentMemoryContext {
  siteId: string;
  memories: AgentMemoryResource[];
  recentRuns: AgentRunResource[];
  approvedArtifacts: AgentArtifactResource[];
}

export interface AgentMemoryWriteInput {
  scope: string;
  scopeId?: string;
  sourceType: string;
  sourceId?: string;
  content: string;
  confidence?: number;
}

export interface AgentGenerateAppInput {
  collections?: string[];
  targetApp?: string;
  constraints?: Record<string, unknown>;
  budget?: Record<string, unknown>;
  approvalPolicy?: string;
}

export interface AgentGenerateAppResult {
  run: { goalId: string; runId: string; agentName: string };
  artifacts: AgentArtifactResource[];
  evaluations: AgentEvaluationResource[];
}

export type PrimaryKeyType =
  | "nanoid"
  | "uuid"
  | "integer"
  | "bigInteger"
  | "string";

export type StorageMode = "jsonb" | "materialized" | "physical" | "external";

export interface CollectionResource {
  id: string;
  siteId: string;
  name: string;
  label?: string | null;
  pluralLabel?: string | null;
  hidden?: boolean;
  system?: boolean;
  singleton: boolean;
  icon?: string | null;
  color?: string | null;
  note?: string | null;
  primaryKeyField?: string;
  displayTemplate: string | null;
  sortField: string | null;
  archiveField: string | null;
  archiveValue: string | null;
  unarchiveValue?: string | null;
  itemDuplicationFields?: string[];
  translations?: Record<string, unknown>;
  accountability?: "all" | "activity" | "none";
  versioning?: boolean;
  primaryKeyType?: PrimaryKeyType;
  storageMode?: StorageMode;
  meta: Record<string, unknown>;
  fields?: FieldResource[];
  systemFields?: FieldResource[];
  createdAt?: string;
  updatedAt?: string;
}

export type CollectionInput = Omit<
  Partial<CollectionResource>,
  "id" | "siteId" | "fields" | "systemFields" | "createdAt" | "updatedAt"
> & {
  name: string;
};

export interface FieldResource {
  id: string;
  collectionId: string;
  name: string;
  type: string;
  interface: string;
  display?: string | null;
  label?: string | null;
  note?: string | null;
  defaultValue?: unknown;
  nullable?: boolean;
  unique?: boolean;
  indexed?: boolean;
  searchable?: boolean;
  length?: number | null;
  precision?: number | null;
  scale?: number | null;
  special?: unknown[];
  translations?: Record<string, unknown>;
  options?: Record<string, unknown>;
  displayOptions?: Record<string, unknown>;
  validation?: Record<string, unknown>;
  conditions?: unknown[];
  required: boolean;
  readonly?: boolean;
  hidden: boolean;
  encrypted?: boolean;
  /** The field stores one value per language: `data[field][languageCode]`. `type` is the type of one language. */
  translatable?: boolean;
  versioned?: boolean;
  rawEnabled?: boolean;
  width?: "half" | "full" | "fill";
  group?: string | null;
  sortOrder: number;
  system?: boolean;
  locked?: boolean;
  generated?: boolean;
  column?: string;
  renameFrom?: string;
  migrationPlan?: Record<string, unknown>;
  confirmRiskyChange?: boolean;
  [key: string]: unknown;
}

export type FieldInput = Omit<
  Partial<FieldResource>,
  "id" | "collectionId"
> & {
  name: string;
  type: string;
  interface: string;
};

export interface FieldMutationOptions {
  migrationPlan?: Record<string, unknown>;
  confirmRiskyChange?: boolean;
}

export interface FieldRenameInput extends FieldMutationOptions {
  type: string;
  interface: string;
  display?: string | null;
  label?: string | null;
  note?: string | null;
  defaultValue?: unknown;
  nullable?: boolean;
  unique?: boolean;
  indexed?: boolean;
  searchable?: boolean;
  length?: number | null;
  precision?: number | null;
  scale?: number | null;
  special?: unknown[];
  options?: Record<string, unknown>;
  displayOptions?: Record<string, unknown>;
  validation?: Record<string, unknown>;
  conditions?: unknown[];
  required?: boolean;
  readonly?: boolean;
  hidden?: boolean;
  encrypted?: boolean;
  /** The field stores one value per language: `data[field][languageCode]`. `type` is the type of one language. */
  translatable?: boolean;
  versioned?: boolean;
  rawEnabled?: boolean;
  width?: "half" | "full" | "fill";
  group?: string | null;
  sortOrder?: number;
  [key: string]: unknown;
}

export interface FieldDeleteOptions extends FieldMutationOptions {
  force?: boolean;
  backupToRevisions?: boolean;
}

export interface RelationResource {
  id: string;
  siteId: string;
  manyCollection: string;
  manyField: string;
  oneCollection: string;
  oneField: string | null;
  junctionCollection: string | null;
  type?: RelationType;
  aliasField?: string | null;
  relatedDisplayTemplate?: string | null;
  junctionManyField?: string | null;
  junctionOneField?: string | null;
  sortField?: string | null;
  onDelete?: "restrict" | "cascade" | "set null" | "no action";
  meta?: Record<string, unknown>;
}

export type RelationType = "m2o" | "o2m" | "m2m" | "m2a";

export type RelationInput = Omit<
  Partial<RelationResource>,
  "id" | "siteId"
> & {
  manyCollection: string;
  manyField: string;
  oneCollection: string;
  type?: RelationType;
};

export type SchemaDiffRisk = "low" | "medium" | "high";

export type SchemaRuntimeImpact =
  | "cache_invalidation"
  | "permission_recompile"
  | "typegen_rebuild"
  | "data_migration_required"
  | "relation_reindex"
  | "storage_runtime_change";

export interface SchemaDiffEntry {
  name?: string;
  field?: string;
  identity?: string;
  type?: string;
  changes?: string[];
  risk: SchemaDiffRisk;
  runtimeImpact: SchemaRuntimeImpact[];
}

export interface SchemaDiff {
  risk: SchemaDiffRisk;
  runtimeImpact: SchemaRuntimeImpact[];
  collection: {
    added: string[];
    removed: string[];
    changed: SchemaDiffEntry[];
  };
  fields: {
    added: SchemaDiffEntry[];
    removed: SchemaDiffEntry[];
    changed: SchemaDiffEntry[];
  };
  relations: {
    added: SchemaDiffEntry[];
    removed: SchemaDiffEntry[];
    changed: SchemaDiffEntry[];
  };
}

export interface SchemaChangedEvent {
  type: "schema.changed";
  siteId: string;
  collection: string;
  affectedCollections: string[];
  diff: SchemaDiff;
}

export interface SchemaApplyResult {
  collection: CollectionResource;
  diff: SchemaDiff;
  affectedCollections: string[];
  event: SchemaChangedEvent;
}

export type SchemaApplyInput = Partial<CollectionInput> & {
  fields?: FieldInput[];
  relations?: RelationInput[];
};

export type SchemaDiffInput = SchemaApplyInput & {
  name: string;
};

export interface TypegenSchemaFilters {
  include?: string[];
  exclude?: string[];
}

export type ItemFilterOp =
  | "_eq"
  | "_neq"
  | "_in"
  | "_nin"
  | "_gt"
  | "_gte"
  | "_lt"
  | "_lte"
  | "_contains"
  | "_starts_with"
  | "_ends_with"
  | "_null"
  | "_nnull"
  // JSON field search: query into nested JSONB. A dotted field key
  // (e.g. "metadata.author.country") addresses a nested path; these operators
  // act on JSON containment / key existence.
  | "_json_contains"
  | "_has_key"
  | "_has_any_keys"
  | "_has_all_keys"
  // geopoint fields: `{ lat, lng, radius }` (metres) / `[minLng, minLat, maxLng, maxLat]`.
  | "_near"
  | "_within_bbox";

/** Value of a `geopoint` field: WGS 84 degrees. */
export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface ItemFilter {
  _and?: ItemFilter[];
  _or?: ItemFilter[];
  /** Field key; may be a dotted path into nested JSON, e.g. "meta.author.country". */
  [key: string]: { [op in ItemFilterOp]?: unknown } | ItemFilter[] | undefined;
}

/** Result of `items(name).tree.move()` (#749). */
export interface TreeMoveResult {
  id: string;
  parentId: string | null;
  path: string;
  sort: number;
}

/**
 * Locale resolution on a read (#1164 LM6). With `locale`, each translatable
 * field comes back as ONE value instead of a `{ languageCode: value }` map,
 * and filter / sort on a translatable field use that language.
 */
export interface LocaleReadOptions {
  /** A language enabled on the site, e.g. `"vi"`. Unknown or disabled: `400 LOCALE_NOT_SUPPORTED`. */
  locale?: string;
  /**
   * What to return when `locale` has no value. Default `true`: the site's
   * fallback chain, then the default language. `false`: `null`. A list of
   * language codes replaces the chain. Needs `locale`.
   */
  fallback?: boolean | string[];
  /** `"approved"`: return only translations whose status is `approved` (#1164 LM12). Needs `locale`. */
  translations?: "all" | "approved";
}

/** `meta.locale` of a read that resolved a locale. */
export interface LocaleReadMeta {
  locale: string;
  /** Languages tried after `locale`, in order. */
  fallback: string[];
  /** Item id → field path → the language the value came from, for values that fell back. */
  fallbacks: Record<string, Record<string, string>>;
}

/** Options for one relation expanded with `deep` (`deep[alias][fields]`, `deep[alias][limit]`). */
export interface DeepRelationParams {
  /** Related fields to return; default every readable field. */
  fields?: string[];
  /** Most related items per row (to-many relations). */
  limit?: number;
}

export interface ListItemsParams extends LocaleReadOptions {
  fields?: string[];
  /**
   * Expand relations by alias without projecting the item itself: each row
   * keeps its full `data`, with `data[alias]` replaced by the related item(s).
   * The related collection's read permission and field mask apply.
   */
  deep?: Record<string, DeepRelationParams>;
  filter?: ItemFilter;
  sort?: string[];
  limit?: number;
  offset?: number;
  status?: string | null;
  /**
   * Controls whether the server computes the `count(*)` total. `'total_count'`
   * (default) returns `meta.total`; `'none'` skips the extra aggregate query
   * for a cheaper list (e.g. infinite scroll) and omits `meta.total`.
   */
  meta?: 'total_count' | 'none';
  /**
   * Publication cohort (#688): `live` (published, inside its window),
   * `preview` (draft + published) or `all`. Anonymous callers always get `live`.
   */
  publicationState?: PublicationState;
  /** Only items edited since their last publish (#687). */
  modifiedSincePublish?: boolean;
}

export type PublicationState = 'live' | 'preview' | 'all';

/** A revision named in a comparison (#686). */
export interface RevisionRef {
  id: string;
  createdAt: string;
  userId: string | null;
  authorType: string;
  staged: boolean;
}

/** `items(name).compareRevisions()` result (#686). */
export interface RevisionComparison {
  /** `null` = the empty state before the item existed. */
  from: RevisionRef | null;
  /** `'current'` = the live item. */
  to: RevisionRef | 'current';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  changes: Array<{ key: string; state: 'added' | 'removed' | 'changed' | 'unchanged'; before: unknown; after: unknown }>;
}

/** Options for `items(name).duplicate()` — `POST /items/:collection/:id/duplicate` (#689). */
export interface DuplicateItemOptions {
  /** `reference` (default) copies m2m links; `deep` also copies o2m children; `none` copies the item alone. */
  relations?: 'none' | 'reference' | 'deep';
  /** `false` keeps only `locale` of translatable fields. Default `true`. */
  translations?: boolean;
  locale?: string;
  /** Field values to set on the copy. */
  overrides?: Record<string, unknown>;
}

/** Options for `items(name).export()` — `GET /items/:collection/export` (#727). */
export interface ExportItemsParams {
  /** `csv` (default) or `json` (`{ collection, format, items: [...] }`). */
  format?: 'csv' | 'json';
  /** Data fields to include; structural columns are always written. */
  fields?: string[];
  /** Locales for translatable fields. CSV writes one `field.locale` column each. */
  locales?: string[];
  /** `id` (default) keeps foreign ids; `slug` swaps in the related slug; `embed` adds the related record. */
  relations?: 'id' | 'slug' | 'embed';
  filter?: ItemFilter;
  sort?: string[];
  status?: string;
}

/** Cast a JSON path filter compares under (`data.price::numeric`, #729). */
export type JsonPathCast = 'numeric' | 'boolean' | 'timestamp' | 'text';

/**
 * Expression index advice for a JSON path filter
 * (`GET /api/v1/collections/:name/index-advice`, #729). Advice only — the
 * server never runs the DDL; an operator reviews and applies it.
 */
export interface JsonPathIndexAdvice {
  path: string;
  cast: JsonPathCast;
  indexName: string;
  /** The SQL expression the filter builder emits for this path + cast. */
  expression: string;
  /** `CREATE INDEX CONCURRENTLY …`, or `null` when the cast cannot be indexed (timestamp). */
  ddl: string | null;
  notes: string[];
}

export type ImportJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

/** A background import job (`/api/v1/imports`, #726). The uploaded file is never returned. */
export interface ImportJob {
  id: string;
  collection: string;
  format: 'csv' | 'json';
  mode: 'create' | 'upsert';
  status: ImportJobStatus;
  totalRows: number;
  processedRows: number;
  createdRows: number;
  updatedRows: number;
  failedRows: number;
  /** Row errors beyond the stored cap, counted but not kept. */
  errorsTruncated: number;
  message: string | null;
  createdBy: string | null;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ImportRowError {
  /** 1-based data row (CSV: line after the header; JSON: position in `items`). */
  row: number;
  id?: string;
  message: string;
}

/** Reserved metadata attributes present on every search hit. */
export interface SearchHitMeta {
  /** Which collection the hit belongs to. */
  _collection?: string;
  /** Human-readable display title derived at index time. */
  _title?: string;
  /** Item update timestamp, if available. */
  _updatedAt?: string | number;
}

export type SearchHit = SearchHitMeta & Record<string, unknown>;

export interface SearchParams {
  /** Restrict to one collection. Omit for cross-collection (global) search. */
  collection?: string;
  /**
   * Search one language (#1164 LM7): translatable fields are matched and
   * returned in it, with the site's fallback chain. Unknown or disabled:
   * `400 LOCALE_NOT_SUPPORTED`.
   */
  locale?: string;
  /** MeiliSearch filter expression. */
  filter?: string;
  /** Sort directives, e.g. `["_updatedAt:desc"]`. */
  sort?: string[];
  limit?: number;
  offset?: number;
}

/** One page of `POST /search/reindex`. Call again with `nextCursor` until it is `null`. */
export interface SearchReindexPage {
  collection: string;
  /** Items sent to the index by this call. */
  indexed: number;
  /** Items of this page the engine or the queue did not accept. */
  failed?: number;
  nextCursor: string | null;
  /** Documents without a live item removed by this call. One the engine has not removed yet can be counted again. */
  removed?: number;
  /**
   * On the last page: `complete` when no document without a live item is left,
   * `partial` when that could not be established.
   */
  orphanScan?: "complete" | "partial";
}

export interface SearchResponse {
  data: SearchHit[];
  meta: {
    query: string;
    limit: number;
    offset: number;
    totalHits?: number;
    processingTimeMs?: number;
    /** Single-collection search: the collection searched. */
    collection?: string;
    /** Cross-collection search: the collections fanned out over. */
    collections?: string[];
    /** Cross-collection search: true when the collection set was capped. */
    truncated?: boolean;
    /** The language searched, when the request named one. */
    locale?: string;
    /** Collections whose index has no text for that language yet: reindex them. */
    reindexRequired?: string[];
    /**
     * Cross-collection search: collections you may read that could not be
     * searched this time. The result is incomplete; try again.
     */
    failedCollections?: string[];
    /** Every hit was checked against the current item before it was returned. */
    liveChecked?: boolean;
  };
}

export interface ItemRow<
  TData extends Record<string, unknown> = Record<string, unknown>,
> {
  id: string;
  siteId: string;
  collectionId: string;
  status: string;
  data: TData;
  sort: number;
  /**
   * Optimistic-concurrency counter, also sent as the `ETag` of the detail
   * response. Pass it back as `ifMatch` on `patch`/`replace` to make the write
   * fail with 412 if someone else changed the item first. Absent on servers
   * older than this field.
   */
  version?: number;
  /** Content scheduling window (Publish_Window); null when not scheduled. */
  publishAt?: string | null;
  unpublishAt?: string | null;
  /**
   * Set on a detail read when the publish time has passed and the item is still
   * not published: the collection needs an approval first.
   */
  publishBlockedReason?: 'EDITORIAL_GATE_REQUIRED';
  /** Editorial workflow state; null when the workflow is not in use. */
  editorialState?: string | null;
  /** First publish; set once, never moves (#687). */
  firstPublishedAt?: string | null;
  /** Most recent publish; kept on unpublish (#687). */
  publishedAt?: string | null;
  /** Data edited since the last publish (#687). */
  hasUnpublishedChanges?: boolean;
  /** Tree collections (#749): parent item id (null = root) and materialised path `/root/…/self/`. */
  parentId?: string | null;
  path?: string | null;
  userCreated: string | null;
  userUpdated: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface RevisionRow {
  id: string;
  siteId: string;
  collectionId: string;
  itemId: string;
  delta: {
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown>;
  };
  userId: string | null;
  createdAt: string;
  /* Provenance (content-os Req 1.1; content-os-ui Req 4.1). The CMS has
   * returned these columns since the content-os provenance migration —
   * optional here so older payloads stay assignable. */
  authorType?: "human" | "agent";
  createdByRunId?: string | null;
  model?: string | null;
  constitutionHash?: string | null;
  confidence?: number | null;
  sources?: unknown[] | null;
  staged?: boolean;
  autoCommitAt?: string | null;
}

export interface ListItemsResponse<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  data: ItemRow<T>[];
  meta: { total: number; limit: number; offset: number; locale?: LocaleReadMeta };
}

/* ---------------- Access (Phase C) ---------------- */

export type PermissionAction =
  | "create"
  | "read"
  | "update"
  | "delete"
  | "share"
  | "read_decrypted";

export interface RoleResource {
  id: string;
  siteId: string;
  key: string | null;
  systemKey: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  parentId: string | null;
  adminAccess: boolean;
  appAccess: boolean;
  createdAt?: string;
}

export interface RoleDetail extends RoleResource {
  policies: Array<{ policyId: string; priority: number }>;
  users: Array<{ userId: string }>;
  /**
   * Ancestor roles reached through `parentId`, nearest first, with the
   * policies each one contributes. Members inherit the permission rows of
   * those policies; `adminAccess` / `appAccess` never inherit.
   */
  inherited?: Array<{
    roleId: string;
    name: string;
    depth: number;
    policies: Array<{ policyId: string; priority: number }>;
  }>;
  /** `ok`, or why the role inherits nothing (the evaluator fails closed). */
  inheritance?: { status: 'ok' | 'cycle' | 'too_deep' | 'public_role' };
}

export interface PolicyResource {
  id: string;
  siteId: string;
  key: string | null;
  name: string;
  icon: string | null;
  description: string | null;
  adminAccess: boolean;
  appAccess: boolean;
  enforceTfa: boolean;
  ipAllow: string[];
  ipDeny: string[];
  validFrom: string | null;
  validUntil: string | null;
  /** Top-level guardrails: time window, IP allow/deny. */
  rules: Record<string, unknown>;
  /**
   * Set on the flag-only policy the database keeps for a role's Admin access /
   * App access flags (#358). Read-only: the API answers 409
   * `ROLE_FLAG_POLICY_MANAGED` to edits; change the flags on the role.
   */
  managedRoleId?: string | null;
  createdAt?: string;
}

export interface PermissionRow {
  id: string;
  siteId: string;
  policyId: string;
  collection: string;
  action: PermissionAction;
  permissions: Record<string, unknown>;
  validation: Record<string, unknown>;
  presets: Record<string, unknown>;
  fields: string[];
  /** Languages writable in translatable fields (#1164); `null` or absent = every language. */
  locales?: string[] | null;
}

export interface PolicyDetail extends PolicyResource {
  permissions: PermissionRow[];
}

export interface CompiledPermission {
  collection: string;
  action: PermissionAction;
  rule: Record<string, unknown> | null;
  fields: string[];
  presets: Record<string, unknown>;
  validation: Record<string, unknown>;
  sources?: Array<{ policyId: string; policyName: string }>;
}

export interface PermissionBundle {
  admin: boolean;
  appAccess: boolean;
  tfaRequired: boolean;
  byKey: Record<string, CompiledPermission>;
  roles: Array<{
    id: string;
    name: string;
    adminAccess: boolean;
    appAccess: boolean;
  }>;
  policies: Array<{
    id: string;
    name: string;
    key: string | null;
  }>;
}

export interface PermissionCheckResult {
  allowed: boolean;
  reason: string | null;
  fields: string[];
  rule?: Record<string, unknown> | null;
  presets?: Record<string, unknown>;
}

export interface AccessConflict {
  severity: "warning" | "blocking";
  collection: string;
  action: PermissionAction;
  existingPolicy: string;
  incomingPolicy: string;
  reason: string;
}

export interface AccessConflictReport {
  ok: boolean;
  conflicts: AccessConflict[];
  warnings: AccessConflict[];
}

export interface AccessConflictCheckInput {
  target: { type: "role" | "user" | "api_key"; id: string };
  addPolicies?: string[];
  removePolicies?: string[];
}

/* ---------------- Non-staff access grants ---------------- */

/** Actions an operator may grant to a non-staff realm. */
export type GrantAction = "read" | "create" | "update" | "delete";

/** One `(collection, action)` grant held by a realm. */
export interface RealmAccessGrant {
  collection: string;
  action: GrantAction;
  /** Row scope: only `status = 'published'` rows. */
  publishedOnly: boolean;
  /** Row scope: only rows the principal created. Never set for `public`. */
  ownOnly: boolean;
  /** Field whitelist; `["*"]` = all, `["-secret"]` excludes. */
  fields: string[];
}

/**
 * A non-staff realm as the picker sees it: what it may be granted, and what it
 * currently holds. `allowedActions` and `supportsOwnOnly` are served by the
 * API rather than hard-coded client-side, so a realm's limits are stated once.
 */
export interface RealmAccessDescriptor {
  key: "public" | "subscriber";
  label: string;
  summary: string;
  allowedActions: GrantAction[];
  supportsOwnOnly: boolean;
  /** Whether an operator can turn the realm on and off (public only). */
  togglable: boolean;
  enabled: boolean;
  grants: RealmAccessGrant[];
}

export interface RealmAccessState {
  /** Grantable collections: non-system, non-hidden. */
  collections: Array<{ name: string; label: string | null }>;
  realms: RealmAccessDescriptor[];
}

export interface RealmGrantInput {
  collection: string;
  /** Defaults to `read`. */
  action?: GrantAction;
  publishedOnly?: boolean;
  ownOnly?: boolean;
  fields?: string[];
}

/* ---------------- Access Export / Import ---------------- */

export const ACCESS_EXPORT_SCHEMA = "lumibase.access@v1";

export type AccessImportMode = "merge" | "replace-managed" | "replace-all";

export interface AccessExportManifest {
  schema: typeof ACCESS_EXPORT_SCHEMA;
  exportedAt: string;
  roles: AccessExportRole[];
  policies: AccessExportPolicy[];
  bindings: AccessExportBindings;
  apiKeys: AccessExportApiKey[];
}

export interface AccessExportRole {
  ref: string;
  key: string | null;
  systemKey: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  parent: string | null;
  adminAccess: boolean;
  appAccess: boolean;
}

export interface AccessExportPolicy {
  ref: string;
  key: string | null;
  name: string;
  icon: string | null;
  description: string | null;
  adminAccess: boolean;
  appAccess: boolean;
  enforceTfa: boolean;
  ipAllow: string[];
  ipDeny: string[];
  validFrom: string | null;
  validUntil: string | null;
  rules: Record<string, unknown>;
  permissions: AccessExportPermission[];
}

export interface AccessExportPermission {
  collection: string;
  action: PermissionAction;
  permissions: Record<string, unknown>;
  validation: Record<string, unknown>;
  presets: Record<string, unknown>;
  fields: string[];
}

export interface AccessExportBindings {
  rolePolicies: Array<{ role: string; policy: string; priority: number }>;
  userRoles: Array<{ userId: string; role: string; primary: boolean }>;
  userPolicies: Array<{ userId: string; policy: string; priority: number }>;
  apiKeyRoles: Array<{ apiKey: string; role: string; priority: number }>;
  apiKeyPolicies: Array<{ apiKey: string; policy: string; priority: number }>;
}

export interface AccessExportApiKey {
  ref: string;
  name: string;
  description: string | null;
  prefix: string;
  expiresAt: string | null;
  revokedAt: string | null;
  metadata: Record<string, unknown>;
}

export interface AccessImportIssue {
  code: string;
  message: string;
  path?: string;
}

export interface AccessImportDiffEntry {
  ref: string;
  status: "create" | "update" | "unchanged" | "delete";
}

export interface AccessImportDiffSection {
  create: number;
  update: number;
  unchanged: number;
  delete: number;
  entries: AccessImportDiffEntry[];
}

export interface AccessImportDiff {
  roles: AccessImportDiffSection;
  policies: AccessImportDiffSection;
  apiKeys: AccessImportDiffSection;
  bindings: {
    rolePolicies: AccessImportDiffSection;
    userRoles: AccessImportDiffSection;
    userPolicies: AccessImportDiffSection;
    apiKeyRoles: AccessImportDiffSection;
    apiKeyPolicies: AccessImportDiffSection;
  };
}

export interface AccessImportDryRunResult {
  dryRun: true;
  valid: boolean;
  errors: AccessImportIssue[];
  diff: AccessImportDiff;
  conflicts: AccessConflictReport;
}

export interface AccessImportSummary {
  mode: AccessImportMode;
  roles: AccessImportDiffSection;
  policies: AccessImportDiffSection;
  apiKeys: AccessImportDiffSection;
  bindings: AccessImportDiff["bindings"];
}

export interface AccessImportApplyResult
  extends Omit<AccessImportDryRunResult, "dryRun"> {
  dryRun: false;
  mode: AccessImportMode;
  applied: boolean;
  audit: {
    event: "access_import_applied";
    summary: AccessImportSummary;
  };
}

export interface AccessImportOptions {
  mode?: AccessImportMode;
}

export interface ApiKeyResource {
  id: string;
  siteId: string;
  name: string;
  description: string | null;
  prefix: string;
  createdBy: string | null;
  rotatedAt: string | null;
  rotatedBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  lastUsedUserAgent: string | null;
  metadata: Record<string, unknown>;
  /**
   * True for a client-embeddable `lbk_pub_…` key. Derived from the prefix
   * server-side, so it always matches the token the client actually holds.
   *
   * A publishable key is NOT a secret — treat its scope as fully public.
   */
  publishable: boolean;
  /** Origins the key may be used from in a browser. Empty = no constraint. */
  allowedOrigins: string[];
  /** The external agent this key belongs to; null for an ordinary key. Fixed when the key is created. */
  agentScope: string | null;
  createdAt: string;
  roles: Array<{ roleId: string; priority: number }>;
  policies: Array<{ policyId: string; priority: number }>;
}

export interface ApiKeyCreateInput {
  name: string;
  description?: string;
  expiresAt?: string | Date | null;
  metadata?: Record<string, unknown>;
  /** Mint a client-embeddable `lbk_pub_…` token. Defaults to false. */
  publishable?: boolean;
  /** Browser origins the key may be used from. Empty/omitted = no constraint. */
  allowedOrigins?: string[];
  /** Bind the key to one external agent. Refused while the site has `agent-runs.scoped-credentials` off. */
  agentScope?: string;
}

export interface ApiKeyRotateInput {
  expiresAt?: string | Date | null;
}

export interface ApiKeySecretResult extends ApiKeyResource {
  /** Plaintext token. Returned only by create/rotate responses. */
  token: string;
}

export interface ApiKeyRoleAttachment {
  apiKeyId: string;
  siteId: string;
  roleId: string;
  priority: number;
  createdAt?: string;
}

export interface ApiKeyPolicyAttachment {
  apiKeyId: string;
  siteId: string;
  policyId: string;
  priority: number;
  createdAt?: string;
}

export interface ShareResource {
  id: string;
  siteId: string;
  collection: string;
  itemId: string;
  roleId: string;
  validFrom: string | null;
  validUntil: string | null;
  maxUses: number | null;
  usedCount: number;
  revokedAt: string | null;
  revokedBy: string | null;
  createdBy: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface ShareCreateInput {
  collection: string;
  itemId: string;
  roleId: string;
  password?: string;
  validFrom?: string | Date | null;
  validUntil?: string | Date | null;
  maxUses?: number | null;
}

export interface ShareSecretResult extends ShareResource {
  token: string;
  url: string;
}

/** `POST /api/v1/preview/token` body (epic #667). Item (+ version) or release. */
export interface PreviewTokenMintInput {
  collection?: string;
  itemId?: string;
  versionKey?: string;
  releaseId?: string;
  locale?: string;
  ttlSeconds?: number;
}

/** A preview secret row (never includes the token hash). */
export interface PreviewTokenResource {
  id: string;
  siteId: string;
  collection: string | null;
  itemId: string | null;
  versionKey: string | null;
  releaseId: string | null;
  locale: string | null;
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  useCount: number;
  lastUsedAt: string | null;
  createdAt: string;
}

/** Mint result: the token (shown once) and the URL built from the collection's `meta.previewUrl`. */
export interface PreviewTokenSecretResult extends PreviewTokenResource {
  token: string;
  url: string | null;
}

export interface PreviewSettingsResource {
  allowedOrigins: string[];
  ttlSeconds: number;
  /** Frontend URL template of a page (`{slug}`), for the page composer preview. */
  pageUrl?: string | null;
}

export interface PresetResource {
  id: string;
  siteId: string;
  bookmark: string | null;
  collection: string;
  userId: string | null;
  roleId: string | null;
  layout: string;
  layoutQuery: Record<string, unknown>;
  layoutOptions: Record<string, unknown>;
  search: string | null;
  filter: Record<string, unknown>;
  icon: string | null;
  color: string | null;
  refreshInterval: number;
  createdAt: string;
}

export interface TranslationResource {
  id: string;
  siteId: string;
  language: string;
  namespace: string;
  key: string;
  value: string;
  status: string;
  updatedAt: string;
}

/** One string of a bulk upsert (`POST /api/v1/translations/bulk`). */
export interface TranslationEntryInput {
  language: string;
  namespace: string;
  key: string;
  value: string;
  /** Omit to keep the status of a string that already exists. */
  status?: "missing" | "machine" | "draft" | "review" | "approved";
}

export interface TranslationBulkResult {
  created: number;
  updated: number;
  total: number;
}

export type TranslationFileFormat = "json" | "csv";

export interface TranslationExportResource {
  format: TranslationFileFormat;
  filename: string;
  count: number;
  content: string;
}

export interface SettingResource {
  id: string;
  siteId: string;
  key: string;
  value: Record<string, unknown>;
  scope: string;
  updatedAt: string;
}

/** One language of a site's language registry (`GET /api/v1/languages`). */
export interface SiteLanguageResource {
  /** BCP-47 tag in canonical form, e.g. `pt-BR`. */
  code: string;
  name: string;
  direction: "ltr" | "rtl";
  /** `false`: being prepared. Editors can write it; reads may not ask for it by `locale`. */
  enabled: boolean;
  /** Codes tried, in order, when this language has no value. The default language is always last. */
  fallback: string[];
}

/** A site's language registry. */
/** Result of `tm.translateItem` (#1164): translated values for one language, not saved. */
export interface ItemTranslationResource {
  from: string;
  to: string;
  values: Record<string, unknown>;
  skipped: Array<{ field: string; reason: "not_translatable" | "empty" | "not_text" | "unknown_field" }>;
  provider: string;
  texts: { memory: number; provider: number };
  /** Of the provider texts, how many were a free repeat of a paid translation (exact-match cache). */
  cached?: number;
  /** Texts the provider could not translate; they keep their source text. */
  failed?: number;
  /** `limited`: the translation-memory work bound skipped candidates, so a memory match may have been missed. */
  memory?: { limited: boolean };
}

/** Workflow status of one translated value (#1164). `missing` and `draft` are derived, never stored. */
export type TranslationStatus = "missing" | "machine" | "draft" | "review" | "approved";

/** Workflow status of an item's translations (#1164). */
export interface ItemTranslationStatusResource {
  /** `{ [field]: { [language]: status } }`. */
  fields: Record<string, Record<string, TranslationStatus>>;
  /** One status per language: the least advanced among its values. */
  languages: Record<string, TranslationStatus>;
  /** Languages the caller may write; `null` = every language. */
  writableLanguages: string[] | null;
}

export interface LanguageRegistryResource {
  version: number;
  defaultLanguage: string;
  /** Every registered language, in display order. */
  languages: SiteLanguageResource[];
  /** Codes of the enabled languages, in order. */
  supported: string[];
}

/** Content held in one language: what removing it from the registry leaves stored. */
export interface LanguageUsageResource {
  items: number;
  strings: number;
}

/** Fields to turn translations on and/or off for (`POST /api/v1/collections/:name/translatable`). */
export interface TranslatableChangeInput {
  enable?: string[];
  disable?: string[];
}

export interface TranslatableFieldChangeResource {
  field: string;
  action: "enable" | "disable";
  /** False when the field is already in the requested state, or is refused. */
  changed: boolean;
  /** Items whose stored value is rewritten (soft-deleted items included). */
  items: number;
  /** Disable only: items holding a value in a language other than the default, which is dropped. */
  losingTranslations: number;
  refusal: { code: string; message: string } | null;
}

export interface TranslatableChangeResource {
  collection: string;
  defaultLanguage: string;
  fields: TranslatableFieldChangeResource[];
}

/** How complete the site's content is in one language (`GET /api/v1/languages/completeness`). */
export interface LanguageCompletenessResource {
  code: string;
  filled: number;
  total: number;
  /** 0–100. 100 when the site has nothing to translate. */
  percent: number;
}

export interface LanguageCatalogEntryResource {
  code: string;
  name: string;
  nativeName: string;
}

/** A named parallel draft branch of a content item (content-versioning). */
export interface ContentVersion {
  id: string;
  siteId: string;
  itemId: string;
  collectionId: string;
  /** Stable slug, unique per item. */
  key: string;
  /** Human-readable label. */
  name: string;
  /** Snapshot of the item data for this branch. */
  data: Record<string, unknown>;
  /** Hash of main's data at snapshot time — detects divergence before promote. */
  hash: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** True when main's data changed since this version branched (list only). */
  mainChanged?: boolean;
}

/** One changed field between main and a version. */
export interface VersionFieldChange {
  field: string;
  main: unknown;
  version: unknown;
}

/** `GET …/versions/:key/compare` payload. */
export interface VersionCompare {
  main: Record<string, unknown>;
  version: Record<string, unknown>;
  changes: VersionFieldChange[];
}

/** Origin of a translation-memory entry. */
export type TmSource = "human" | "mt" | "imported";

/** A stored translation-memory pair for a language pair. */
export interface TmEntry {
  id: string;
  siteId: string;
  sourceLang: string;
  targetLang: string;
  sourceText: string;
  targetText: string;
  context: string | null;
  quality: number | null;
  source: TmSource;
  provider: string | null;
  hits: number;
  updatedAt: string;
}

/** A fuzzy-match suggestion surfaced from the TM store (score normalized to `similarity`). */
export interface TmSuggestion {
  targetText: string;
  /** Levenshtein similarity 0–100. */
  similarity: number;
  source: TmSource;
  entryId?: string;
}

/** Site (tenant) configuration row — identity, branding and theme defaults. */
export interface SiteResource {
  id: string;
  name: string;
  domain: string | null;
  displayTitle: string | null;
  siteUrl: string | null;
  descriptor: string | null;
  defaultLanguage: string;
  defaultAppearance: string;
  /** Default Studio save action: `stay` | `return` | `create_new`. */
  defaultSaveAction: string;
  branding: { logoUrl?: string; faviconUrl?: string; brandColor?: string };
  themeOverrides: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  };
  customCss: string | null;
  createdAt: string;
  updatedAt: string;
}

/** PATCH payload for `/api/v1/site`; every field optional. */
export type SiteConfigUpdate = Partial<
  Omit<SiteResource, 'id' | 'createdAt' | 'updatedAt'>
>;

/* ---------------- Custom domains ---------------- */

/** One DNS record the operator must publish, surfaced verbatim in the UI. */
export interface DomainVerificationRecord {
  type: 'CNAME' | 'TXT';
  name: string;
  value: string;
  purpose?: string;
}

/** A hostname registered for a site (free subdomain or custom domain). */
export interface DomainResource {
  id: string;
  hostname: string;
  kind: 'subdomain' | 'custom';
  isPrimary: boolean;
  status: 'pending_dns' | 'verifying' | 'active' | 'failed';
  statusReason: string | null;
  sslStatus: string | null;
  verification: { records: DomainVerificationRecord[] };
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Body for `POST /api/v1/domains`. */
export interface DomainCreateInput {
  kind: 'subdomain' | 'custom';
  /** Full FQDN for `custom`; bare DNS label for `subdomain`. */
  hostname: string;
}

/* ---------------- CDC ---------------- */

export type CdcConnectorType =
  | "debezium_kafka"
  | "materialized_engine"
  | "airbyte";

export type CdcPipelineStatus =
  | "active"
  | "paused"
  | "error"
  | "provisioning";

export type CdcDeploymentTarget = "docker_compose" | "cloudflare_workers";

export type CdcDeploymentStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "rolled_back";

export interface CdcPipelineResource {
  id: string;
  siteId: string;
  pipelineName: string;
  connectorType: CdcConnectorType;
  status: CdcPipelineStatus;
  statusMessage: string | null;
  replicationTables: string[];
  config: Record<string, unknown>;
  lastSyncAt: string | null;
  lastSyncRecordCount: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CdcPipelineCreateInput {
  pipeline_name: string;
  cdc_connector_type: CdcConnectorType;
  source_database_connection: string;
  clickhouse_sink_connection: string;
  replication_tables: string[];
  intermediary_connection?: string;
  config?: Record<string, unknown>;
}

export interface CdcPipelinePatchInput {
  pipeline_name?: string;
  source_database_connection?: string;
  clickhouse_sink_connection?: string;
  intermediary_connection?: string | null;
  replication_tables?: string[];
  config?: Record<string, unknown>;
}

export interface CdcHealthCheckResult {
  healthy: boolean;
  latencyMs?: number;
  error?: string;
  details?: Record<string, unknown>;
}

export interface CdcPipelineMetrics {
  pipelineId?: string;
  replicationLagMs: number;
  eventsPerSecond: number;
  errorCount: number;
  lastEventAt?: string | null;
  status?: string;
}

export interface CdcHealthMetricEntry {
  pipelineId: string;
  replicationLagMs: number;
  eventsPerSecond: number;
  errorCount: number;
  recordedAt: string;
}

export interface CdcDeploymentStep {
  id?: string;
  name: string;
  status: string;
  startedAt?: string;
  completedAt?: string;
  error?: string | Record<string, unknown>;
  [key: string]: unknown;
}

export interface CdcDeploymentResult {
  deploymentId: string;
  status: CdcDeploymentStatus;
  steps: CdcDeploymentStep[];
  completedAt: string;
  error?: {
    code?: string;
    description?: string;
    [key: string]: unknown;
  };
}

export interface CdcDeployInput {
  approach: CdcConnectorType;
  target: CdcDeploymentTarget;
  pipeline_id?: string;
  env?: Record<string, string>;
}

export interface CdcValidateEnvInput {
  approach: CdcConnectorType;
  target: CdcDeploymentTarget;
  env: Record<string, string>;
}

export interface CdcEnvValidationResult {
  valid: boolean;
  invalidFields: Array<{
    key: string;
    reason: string;
  }>;
}

export interface CdcRollbackResult {
  deploymentId: string;
  status: CdcDeploymentStatus;
  steps: CdcDeploymentStep[];
  rolledBackAt?: string;
  error?: string | Record<string, unknown>;
}

/* -------- Change Feed (first-party outbox+relay; distinct from the
 * ClickHouse CDC pipelines above). Mirrors packages/contracts/schemas/cdc-feed.ts
 * and the serialized SubscriptionRecord/delivery shapes. -------- */

export type CdcOperation = "create" | "update" | "delete";
export type CdcActorType = "user" | "api_key" | "agent" | "system";
export type CdcSource = "api" | "agent" | "flow" | "system";
export type CdcPayloadMode = "reference" | "snapshot";
export type CdcSubscriptionKind = "pull" | "webhook" | "extension";
export type CdcSubscriptionStatus = "active" | "paused" | "dead" | "stale";

/** A change-feed event envelope (schemaVersion 1). `id` is the idempotency key. */
export interface CdcEventEnvelope {
  id: string;
  type: string;
  schemaVersion: number;
  siteId: string;
  collection: string;
  itemId: string;
  operation: CdcOperation;
  occurredAt: string;
  actor: { type: CdcActorType; id?: string };
  source: CdcSource;
  changedFields?: string[];
  /** Present only in snapshot payload mode; pii/phi already masked. */
  data?: Record<string, unknown> | null;
  /** This event's keyset token — ack/resume marker. */
  cursor: string;
}

export interface CdcFeedPage {
  data: CdcEventEnvelope[];
  meta: { nextCursor: string | null; hasMore: boolean };
}

export interface CdcFeedReadParams {
  cursor?: string;
  collections?: string[];
  operations?: CdcOperation[];
  limit?: number;
  /** Long-poll budget in seconds (0/omitted = return immediately; server caps at 25). */
  wait?: number;
}

export interface CdcSubscriptionResource {
  id: string;
  siteId: string;
  name: string;
  kind: CdcSubscriptionKind;
  collections: string[];
  operations: CdcOperation[];
  payloadMode: CdcPayloadMode;
  cursor: string | null;
  status: CdcSubscriptionStatus;
  webhookId: string | null;
  extensionName: string | null;
  consecutiveFailures: number;
  lastDeliveredAt: string | null;
  createdAt: string;
  updatedAt: string;
  lag: { events: number; behindMs: number | null };
}

export interface CdcSubscriptionCreateInput {
  name: string;
  kind: CdcSubscriptionKind;
  collections?: string[];
  operations?: CdcOperation[];
  payload_mode?: CdcPayloadMode;
  /** Required when kind=webhook (webhook must have a secret). */
  webhook_id?: string;
  /** Required when kind=extension. */
  extension_name?: string;
}

export interface CdcSubscriptionPatchInput {
  name?: string;
  collections?: string[];
  operations?: CdcOperation[];
  payload_mode?: CdcPayloadMode;
  /** Admin flip only between active/paused; dead/stale exit via replay. */
  status?: "active" | "paused";
}

/** Provide exactly one of cursor or occurredAfter (within retention). */
export interface CdcReplayInput {
  cursor?: string;
  occurredAfter?: string;
}

export interface CdcDeliveryResource {
  id: string;
  subscriptionId: string;
  eventIdFrom: string | null;
  eventIdTo: string | null;
  eventCount: number;
  attempt: number;
  status: "success" | "failed";
  httpStatus: number | null;
  errorMessage: string | null;
  durationMs: number;
  createdAt: string;
}

export interface UserResource {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  avatar: string | null;
  status: string;
  lastSeenAt: string | null;
  roleId: string | null;
  joinedAt: string;
  /**
   * Owner/admin role in the site's organization (#1067). Those members
   * administer every site of the organization and are managed from the
   * organization members, not from a site.
   */
  organizationRole?: 'owner' | 'admin' | null;
  /** Whether the caller may change or remove this member. */
  manageable?: boolean;
}

export interface TeamResource {
  id: string;
  siteId: string;
  name: string;
  description: string | null;
  createdAt: string;
}

export interface TeamMemberResource {
  teamId: string;
  userId: string;
  addedAt: string;
}

export interface FolderResource {
  id: string;
  siteId: string;
  name: string;
  parent: string | null;
  createdAt: string;
}

export interface FileResource {
  id: string;
  siteId: string;
  storage: string;
  filenameDisk: string;
  filenameDownload: string;
  mime: string;
  filesize: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  folder: string | null;
  metadata: Record<string, unknown>;
  uploadedBy: string | null;
  /** Full SHA-256 (hex) of the current binary; null until known (#706). */
  contentHash?: string | null;
  /** Binary revision; bumped by every in-place replace (#703). */
  version?: number;
  /** Malware scan state (#707): `skipped` | `pending` | `clean` | `infected` | `error`. */
  scanStatus?: string;
  createdAt: string;
  updatedAt?: string;
}

/** A previous binary of a file, kept for undo after a replace (#703). */
export interface FileVersionResource {
  id: string;
  siteId: string;
  fileId: string;
  version: number;
  filenameDisk: string;
  filenameDownload: string;
  mime: string;
  filesize: number;
  width: number | null;
  height: number | null;
  contentHash: string | null;
  metadata: Record<string, unknown>;
  replacedBy: string | null;
  createdAt: string;
  expiresAt: string;
}

/** Where a file is used (#706). */
export type FileReferenceResource =
  | { kind: "item"; collection: string; id: string; status: string; fields: string[] }
  | { kind: "page"; id: string; slug: string; title: string };

export interface FolderTreeNodeResource extends Omit<FolderResource, "siteId" | "createdAt"> {
  path: string;
  namePath: string;
  depth: number;
  children: FolderTreeNodeResource[];
}

/** Query for `files.list` — every key optional (media picker backend, #708). */
export interface FileListQuery {
  /** Folder id, or `"root"` for files outside any folder. */
  folder?: string;
  /** Widen `folder` to its whole subtree. */
  subfolders?: boolean;
  search?: string;
  /** Exact MIME types or `type/*` prefixes. */
  mime?: string[];
  ids?: string[];
  limit?: number;
  offset?: number;
}

/** Per-site DAM settings (`files.dam`). */
export interface DamSettingsResource {
  deletePolicy: "confirm" | "block";
  versionRetentionDays: number;
  stripGpsOnPublic: boolean;
  extractMetadata: boolean;
  scan: { enabled: boolean; provider: "http"; onError: "quarantine" | "allow" };
  /** Video pipeline (#871): transcoding through the deployment's provider. */
  video: { enabled: boolean; signedPlayback: boolean; playbackTtlSeconds: number };
}

export type VideoStatus = "uploaded" | "processing" | "ready" | "failed";

/** Processing state of a video file (#871). */
export interface VideoAssetResource {
  fileId: string;
  fileVersion: number;
  provider: string;
  status: VideoStatus;
  error: string | null;
  attempts: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  renditions: Array<{ width: number; height: number; bitrate?: number }>;
  signedPlayback: boolean;
  submittedAt: string | null;
  readyAt: string | null;
  updatedAt: string;
}

/** HLS manifest + poster of a ready video; provider-signed URLs expire at `expiresAt`. */
export interface VideoPlaybackResource {
  hls: string;
  poster: string | null;
  expiresAt: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

export type CaptionKind = "subtitles" | "captions" | "descriptions" | "chapters";

/** A caption / subtitle track of a video: a WebVTT file linked for one locale and kind (#871). */
export interface CaptionTrackResource {
  id: string;
  fileId: string;
  captionFileId: string;
  locale: string;
  kind: CaptionKind;
  label: string;
  isDefault: boolean;
  /** Version-pinned delivery URL of the WebVTT file; null when the caller cannot see it. */
  src: string | null;
  captionVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface UploadTypeCatalogueEntry {
  mime: string;
  extensions: string[];
  label: string;
  note?: string;
}

export interface UploadConfigResource {
  /** Maximum accepted upload size, in bytes. */
  maxBytes: number;
  /** Allowed MIME types (the enforced allowlist). */
  allowedMimeTypes: string[];
  /** Extensions derived from the allowlist, for the file picker `accept`. */
  allowedExtensions: string[];
  /** Full catalogue of selectable types (label + extensions per MIME). */
  catalogue: UploadTypeCatalogueEntry[];
}

export interface WebhookResource {
  id: string;
  siteId: string;
  name: string;
  url: string;
  actions: string[];
  collections: string[];
  headers: Record<string, string>;
  status: string;
  secret: string | null;
  createdAt: string;
}

export interface ActivityResource {
  id: string;
  siteId: string;
  action: string;
  userId: string | null;
  collection: string | null;
  itemId: string | null;
  ip: string | null;
  userAgent: string | null;
  comment: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ExtensionResource {
  id: string;
  siteId: string | null;
  key: string | null;
  name: string;
  version: string;
  type: string;
  enabled: boolean;
  bundleUrl: string;
  manifest: Record<string, unknown>;
  capabilities: string[];
  installedBy: string | null;
  installedAt: string;
}

/* ---------------- AI Copilot (POST-GA1) ---------------- */

export type AIChatStatus = "executed" | "pending_approval" | "denied";

export interface AIChatResponse {
  status: AIChatStatus;
  message: string;
  conversationId: string;
  pendingId: string | null;
  result: Record<string, unknown> | null;
}

export interface AIConversation {
  id: string;
  siteId: string;
  userId: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AIMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  content: string;
  toolCalls: Array<Record<string, unknown>> | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export type AIApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";

export interface AIApproval {
  id: string;
  siteId: string;
  userId: string | null;
  conversationId: string | null;
  toolName: string;
  toolArgs: Record<string, unknown>;
  status: AIApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface AIFieldSuggestion {
  type: string;
  interface: string;
  confidence: number;
}

export interface AIContentAssistResult {
  content: string;
  tokensUsed: number;
}

/* ---------------- Flows Automation (POST-GA2) ---------------- */

export interface FlowNode {
  id: string;
  key: string;
  options?: Record<string, unknown>;
  next?: string | null;
  onError?: string | null;
}

export interface FlowGraph {
  entry?: string | null;
  nodes: FlowNode[];
}

export type FlowStatus = "active" | "inactive" | "draft";
export type FlowTriggerType = "webhook" | "event" | "schedule" | "manual";

export interface FlowResource {
  id: string;
  siteId: string;
  name: string;
  description: string | null;
  status: FlowStatus;
  triggerType: FlowTriggerType;
  triggerOptions: Record<string, unknown>;
  graph: FlowGraph;
  createdAt: string;
  updatedAt: string;
}

export type FlowRunStatus = "running" | "success" | "error";

export interface FlowRun {
  id: string;
  flowId: string;
  siteId: string;
  status: FlowRunStatus;
  input: Record<string, unknown>;
  steps: Array<Record<string, unknown>>;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface FlowRunResult {
  runId: string;
  status: "success" | "error";
  steps: Array<Record<string, unknown>>;
  error: string | null;
}

/* ---------------- Marketplace (POST-GA3) ---------------- */

export interface MarketplaceExtension {
  id: string;
  name: string;
  slug: string;
  version: string;
  type: string;
  bundleUrl: string;
  /** Base64-encoded Ed25519 detached signature of SHA-256(bundle). */
  signature: string;
  keyId: string;
  manifest: Record<string, unknown>;
  capabilities: string[];
  publishedAt: string;
  verified: boolean;
}

export interface ListMarketplaceExtensionsParams {
  type?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface MarketplaceListResponse {
  data: MarketplaceExtension[];
  meta: { total: number; limit: number; offset: number };
}

/* ---------------- Materialized Collections (POST-GA4) ---------------- */

export type MaterializeRefreshStrategy = "auto" | "cron" | "manual";

export interface MaterializeProjection {
  fields: string[];
  orderBy?: string | null;
}

export interface MaterializedCollection {
  id: string;
  siteId: string;
  collection: string;
  target: string;
  refreshStrategy: MaterializeRefreshStrategy;
  refreshCron: string | null;
  projection: MaterializeProjection;
  filter: Record<string, unknown>;
  lastRefreshedAt: string | null;
  rowCount: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface MaterializeRefreshResult {
  rowsInserted: number;
  refreshedAt: string;
}

export interface MaterializeDataResponse {
  data: Array<Record<string, unknown>>;
  meta: { total: number; limit: number; offset: number };
}

/* ---------------- SCIM Token Management (POST-GA5) ---------------- */

export interface SCIMTokenMeta {
  id: string;
  label: string;
  createdBy: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface SCIMTokenCreated extends SCIMTokenMeta {
  /** Raw bearer token — returned exactly once in plaintext. Store immediately. */
  token: string;
}

export interface SCIMTokenRotated extends SCIMTokenCreated {
  /** Old token continues to accept requests until this ISO-8601 timestamp (24h grace). */
  oldTokenGraceExpiresAt: string;
}

export interface CreateSCIMTokenParams {
  label: string;
  /** Number of days until expiry. Default: 90. Max: 365. */
  lifespanDays?: number;
}

/** Deployment integrations (spec: deployment-integrations). Token never serialized. */
export interface DeploymentTargetResource {
  id: string;
  provider: "vercel" | "netlify";
  name: string;
  projectId: string;
  defaultBranch: string | null;
  productionUrl: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentResource {
  id: string;
  siteId: string;
  targetId: string;
  provider: string;
  providerDeploymentId: string | null;
  status: "queued" | "building" | "ready" | "error" | "canceled";
  branch: string | null;
  commitSha: string | null;
  commitMessage: string | null;
  url: string | null;
  triggeredBy: string | null;
  triggerSource: "manual" | "auto" | "agent" | "promote";
  errorMessage: string | null;
  logExcerpt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** Deployment environment (#743): preview / staging / production or any site-defined slug. */
export interface DeploymentEnvironmentResource {
  key: string;
  name: string;
  targetIds: string[];
  requiresApproval: boolean;
  promotesTo: string | null;
}

/** A parked deploy/promotion waiting for a human approver (#743). */
export interface DeploymentApprovalResource {
  id: string;
  kind: "trigger" | "promote";
  scope: "environment" | "target";
  environment: string;
  sourceEnvironment: string | null;
  sourceDeploymentId: string | null;
  targetIds: string[];
  branch: string | null;
  reason: string | null;
  status: "pending" | "deciding" | "approved" | "rejected" | "expired" | "failed";
  requestedBy: { type: string; id: string | null } | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  result: unknown;
  /** Present on list responses: whether the caller may decide it. */
  canDecide?: boolean;
}

export interface DeploymentDispatchResult {
  targetId: string;
  ok: boolean;
  deployment: DeploymentResource | null;
  mode?: "native" | "retrigger";
  error?: { code: string; message: string };
}

/** Outcome of an environment deploy / promotion request. */
export type DeploymentRequestOutcome =
  | { status: "dispatched"; environment: string | null; results: DeploymentDispatchResult[] }
  | { status: "pending_approval"; environment: string; approval: DeploymentApprovalResource };

/** What the caller may do on the deployments page. */
export interface DeploymentAccessResource {
  admin: boolean;
  capabilities: string[];
  humanDecider: boolean;
  environments: Array<{ key: string; canTrigger: boolean; canApprove: boolean }>;
}
