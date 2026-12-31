import {
  activity,
  collections,
  contentIntents,
  extensions as extensionsTable,
  items,
  relations,
  revisions,
  scopeSite,
  materializedCollections,
  type Database,
} from '@lumibase/database';
import { refreshPhysicalTable, type MaterializeConfig } from './materialize-service';
import { dispatchItemEvent } from './flow-dispatch';
import { nextItemVersion } from './item-etag';
import { isManualSort, manualSortOrder, nextManualSort } from './item-reorder';
import {
  publicationStamps,
  publicationStateClause,
  publishBlocker,
  sameItemData,
  unpublishTarget,
  type PublicationState,
} from './publication-state';
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PgSelect } from 'drizzle-orm/pg-core';
import { SchemaService } from './schema-service';
import { validateItem, type ValidationIssue } from './validation';
import { isTranslatableField, type ValidationLanguages } from '@lumibase/contracts/schemas';
import { readLanguageRegistry } from './language-registry';
import { flattenTranslatable, localeReadSource, localizeFilter, localizeSort, type LocaleRead } from './locale-resolution';
import {
  ItemIntegrityError,
  applyFieldDefaults,
  assertManyToOneTargets,
  assertUniqueValues,
} from './item-integrity';
import { applyHiddenValuePolicy, parseFormLayout } from '@lumibase/contracts/form-layout';
import { hasBlocksFields, resolveBlockTemplates } from './blocks';
import {
  searchIndexName,
  type CacheProvider,
  type EdgeCacheProvider,
  type SearchProvider,
  type QueueProvider,
  type RealtimeProvider,
} from '@lumibase/runtime';
import { buildSearchDocument, encryptedFieldNames, withoutFields, type SearchLocalization } from './search-document';
import { searchLocalizationFor } from './search-localization';
import {
  RETRIEVAL_RECONCILE_JOB,
  ensureConfigured,
  makeConfiguredSet,
  retrievalReconcileJobs,
  searchSnapshotHash,
  type SearchIndexJob,
} from './content-indexing-worker';
import {
  GEO_OPERATORS,
  GeoFilterError,
  HAVERSINE_DIALECT,
  compileGeoClause,
  filterUsesGeo,
  resolveGeoDialect,
  type GeoDialect,
} from './geo-filter';
import { containsPattern, endsWithPattern, startsWithPattern } from './like-pattern';
import {
  FIELD_FORBIDDEN_CODE,
  MAX_FILTER_DEPTH,
  collectFilterFields,
  findUnreadableQueryField,
  isFieldReadable,
  readableFieldSet,
  sortTokenField,
  topLevelField,
} from './filter-guard';
import { PermissionService, type CompiledPermission, type PermissionAction } from './permission-service';
import { applyFieldMask, evaluate, type ItemsTable, type MagicContext } from './permission-dsl';
import { relatedRows, relationFilterClause, relationHop, relationSortExpression, type RelationHopTarget, type RelationHops } from './relation-query';
import { sqlInList } from './sql-in-list';
import type { PolicyRule } from '@lumibase/contracts';
import { diffFields, type Change } from '@lumibase/contracts';
import { isZonedDateTimeField, normalizeZonedDateTime, ZonedDateTimeError } from '@lumibase/contracts/field';
import {
  changedLanguages,
  changedTranslations,
  forbiddenLanguages,
  languageStatus,
  nextTranslationStatus,
  translationStatusOf,
  translationStatusView,
  type SettableTranslationStatus,
  type TranslationStatus,
  type TranslationStatusMap,
} from '@lumibase/contracts/field';
import { siteLanguageCodes } from './language-registry';
import { CryptoService, DecryptionError, SingleKeyProvider, type CryptoContext } from './crypto-service';
import {
  newEnvelopeRecordCipher,
  openEnvelopeRecordCipher,
  sharedRecordCipher,
  type RecordCipher,
} from './crypto/record-cipher';
import { readEnvelopeSetting } from './crypto/envelope-settings';
import {
  assertEditorialGate,
  editorialStateFromStatus,
  type EditorialState,
} from './editorial-service';
import type { KeyProvider } from '@lumibase/runtime';
import { nanoid } from 'nanoid';
import { ExtensionSandbox, type ExtensionActorDataAccess } from '../extensions/sandbox';
import { HookDispatcher } from '../extensions/hook-dispatcher';
import { buildSandboxVerifyOptions } from './extension-verifier';
import { checkContentIntegrity, type ContentIntegrityActor } from '../modules/content-integrity/monitor';
import type { Bindings } from '../env';
import {
  OutboxWriter,
  maskChangeEventPayload,
  type OutboxActor,
  type OutboxMutationInput,
} from '../modules/cdc/change-feed/outbox-writer';
import { CDC_DISPATCH_QUEUE } from '../modules/cdc/change-feed/dispatcher';
import type { CdcOperation } from '@lumibase/contracts/schemas';
import { AuditLogger } from '../modules/audit/logger';
import { writeFieldAccessLog as enqueueFieldAccessLog } from '../modules/audit/field-access';
import { FirebaseSyncService } from '../modules/lumibase-firebase-sync';
import { WriteCoalescer } from './load-guard-service';
import type { CompiledCollection, CompiledField, PrimaryKeyType, StorageMode } from './schema-service';
import { formatSafeError } from '@lumibase/contracts/utils';
import {
  RealtimePermissionGroupStore,
  buildMaskedVariants,
  type CollectionGroup,
  type RealtimeItemImage,
} from '../realtime/permission-groups';
import {
  dispatchItemRevalidation,
  invalidateItemsTag,
} from './content-invalidation';
import { runSiteTransaction, type SiteTransaction } from './rls-transaction';
import { queueAccepts } from './queue-routing';
import { liveItemIds } from './search-orphans';
import { newSearchRemovalReport, removeFromSearch, type SearchRemovalReport } from './search-removal';
import {
  CASTABLE_OPS,
  CastValueError,
  castExpression,
  castKindForFieldType,
  castValue,
  ZONED_DATETIME_FILTER_TYPE,
  inferCastKindFromValue,
  type CastKind,
} from './json-filter-cast';
import {
  depthExpression,
  depthOf,
  effectivePath,
  isSelfOrDescendant,
  parentPathOf,
  parseTreeConfig,
  pathFor,
  pathPrefixClause,
  pathSegments,
  renumberSiblings,
  treeLockSql,
  type TreeConfig,
  type TreeQuery,
} from './tree-service';
import { isEnvironmentSite } from './environments/isolation';
import { mergeTranslatablePatch } from './translatable-patch';

const BULK_INSERT_CHUNK = 100;
/** Rows read and announced per round in {@link ItemService.announceDirectUpdate}. */
const ANNOUNCE_BATCH = 200;

/** The item's own columns (not its fields) that differ, by column name as in a tree move's event. */
function changedItemColumns(
  before: { status: string; sort: number; publishAt: Date | null; unpublishAt: Date | null },
  after: { status: string; sort: number; publishAt: Date | null; unpublishAt: Date | null },
): string[] {
  const changed: string[] = [];
  if (before.status !== after.status) changed.push('status');
  if (before.sort !== after.sort) changed.push('sort');
  if ((before.publishAt?.getTime() ?? null) !== (after.publishAt?.getTime() ?? null)) changed.push('publish_at');
  if ((before.unpublishAt?.getTime() ?? null) !== (after.unpublishAt?.getTime() ?? null)) changed.push('unpublish_at');
  return changed;
}

/** Search indexes this process configured on the direct (no queue) indexing path. */
const DIRECT_CONFIGURED_INDEXES = makeConfiguredSet();

export function bulkMaxItems(env?: Record<string, string | undefined>): number {
  const raw = env?.LUMIBASE_BULK_MAX ?? process.env.LUMIBASE_BULK_MAX ?? '500';
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 500;
}

/**
 * ItemService — generic CRUD over the `items` JSONB store, driven by the
 * SchemaService manifest. Handles list/detail/create/update/delete + bulk
 * with multi-tenant scoping and pluggable filter/sort/paginate. Permissions
 * (Phase C) wrap this service with row/field masks.
 */

export interface ListItemsParams {
  fields?: string[];
  deep?: DeepQuery;
  filter?: ItemFilter;
  sort?: string[];
  limit?: number;
  offset?: number;
  status?: string | null;
  /**
   * Whether to run the `count(*)` total (high-load-cache-readiness Req 5).
   * Defaults to `true` to preserve the historical response shape; callers that
   * don't render a total (infinite scroll, delivery) pass `false` to skip the
   * extra aggregate query. When `false`, `meta.total` is omitted.
   */
  withTotal?: boolean;
  /**
   * Tree navigation (#749) on a `meta.tree.enabled` collection: children of a
   * parent, a subtree, or a node's ancestors. Row rules apply to every row
   * returned, and the anchor node must itself be readable.
   */
  tree?: TreeQuery;
  /**
   * "Modified since publish" (#687): only items that have been published and
   * whose data was edited after their last publish.
   */
  modifiedSincePublish?: boolean;
  /**
   * Resolved locale request (#1164 LM6). Translatable fields come back as one
   * flat value, filter and sort on them use the requested language, and
   * `locale.fallbacks` is filled with the fields that fell back.
   */
  locale?: LocaleRead | null;
}

export type ItemFilterOp =
  | '_eq'
  | '_neq'
  | '_in'
  | '_nin'
  | '_gt'
  | '_gte'
  | '_lt'
  | '_lte'
  | '_contains'
  | '_starts_with'
  | '_ends_with'
  | '_null'
  | '_nnull'
  // JSON field-search (json-field-search Req 3): containment + key-existence.
  | '_json_contains'
  | '_has_key'
  | '_has_any_keys'
  | '_has_all_keys'
  // geopoint (#746): radius in metres / `[minLng, minLat, maxLng, maxLat]`.
  | '_near'
  | '_within_bbox';

/** Recursive tree-shaped filter, e.g. `{ _and: [ { status: { _eq: 'published' } } ] }`. */
export interface ItemFilter {
  _and?: ItemFilter[];
  _or?: ItemFilter[];
  [key: string]:
    | { [op in ItemFilterOp]?: unknown }
    | ItemFilter[]
    | undefined;
}

export interface ItemRow {
  id: string;
  siteId: string;
  collectionId: string;
  status: string;
  data: Record<string, unknown>;
  sort: number;
  /** Optimistic-concurrency counter; the item's strong ETag. */
  version?: number;
  /** Tree collections only (#749). */
  parentId?: string | null;
  path?: string | null;
  /** Publication state (#687). */
  firstPublishedAt?: Date | null;
  publishedAt?: Date | null;
  hasUnpublishedChanges?: boolean;
  /** Set on a detail read when the publish time has passed and something still blocks it. */
  publishBlockedReason?: 'EDITORIAL_GATE_REQUIRED';
  userCreated: string | null;
  userUpdated: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

/** Write precondition for `patch`/`replace` (content-environments Req 6). */
export interface ItemWriteOptions {
  /**
   * When set, the write proceeds only if the item's current `version` is one
   * of these, checked atomically in the UPDATE; otherwise it fails with
   * `PRECONDITION_FAILED` (412) and writes nothing. An empty list always
   * fails. Omit for the legacy last-write-wins behaviour.
   */
  expectedVersions?: number[];
  /**
   * Everyone whose edits this write folds in (#854 co-editing checkpoint),
   * recorded on the revision as `contributors`. Omit for an ordinary write.
   */
  revisionContributors?: string[];
  /**
   * Workflow status for translated values this write sets (#1164 LM12), for
   * example `machine` for values a translation provider produced. A changed
   * value without an entry here goes back to draft.
   */
  translationStatus?: Array<{ field: string; language: string; status: SettableTranslationStatus }>;
}

/** Out-parameter for `detail`: values the caller needs that projection may drop. */
export interface ItemDetailMeta {
  version?: number;
  /** In: resolved locale request (#1164 LM6); its `fallbacks` is filled by the read. */
  locale?: LocaleRead | null;
}

/** A revision named in a comparison (#686). */
export interface RevisionRef {
  id: string;
  createdAt: Date;
  userId: string | null;
  authorType: string;
  staged: boolean;
}

/** `compareRevisions` result (#686). */
export interface RevisionComparison {
  /** `null` = the empty state before the item existed. */
  from: RevisionRef | null;
  /** `'current'` = the live item. */
  to: RevisionRef | 'current';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  changes: Change[];
}

export interface DeepRelationOptions {
  fields?: string[];
  limit?: number;
}

export type DeepQuery = Record<string, DeepRelationOptions>;

/**
 * Relation aliases that must never be used as object keys: reading or writing
 * them walks the prototype chain (`obj['__proto__']` resolves to
 * `Object.prototype`), which turns a user-controlled `deep[<alias>][...]` query
 * param into a prototype-pollution sink. No real relation is ever named these.
 */
const UNSAFE_ALIASES = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Per-record crypto threading for {@link ItemService.processCrypto}.
 * - `dekWrapped` (read): the record's stored wrapped DEK; non-null selects the
 *   envelope cipher for that record.
 * - `wrappedDek` (write, out): set by an encrypt pass to the wrapped DEK to
 *   persist on the row (envelope mode), or null in shared-key mode.
 */
interface CryptoRecordOpts {
  dekWrapped?: string | null;
  wrappedDek?: string | null;
  /**
   * The collection's compiled schema, when the caller already holds it. A
   * caller that runs `processCrypto` once per row of a page passes it so the
   * schema is read once per page instead of once per row.
   */
  compiled?: CompiledCollection | null;
}

/** One problem of a refused write, addressed to a field and, for a translatable field, a language. */
export interface ItemErrorIssue {
  field: string;
  code: string;
  message: string;
  locale?: string;
}

/** Workflow status of an item's translations (#1164 LM12). */
export interface ItemTranslationStatus {
  /** `{ [field]: { [language]: status } }` for every translatable field and site language. */
  fields: Record<string, Record<string, TranslationStatus>>;
  /** One status per language: the least advanced among its values. */
  languages: Record<string, TranslationStatus>;
  /** Languages the caller may write; `null` = every language. */
  writableLanguages: string[] | null;
}

export class ItemServiceError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    /** Per-field detail, so a client can mark the field and the language tab (#1164). */
    public issues?: ItemErrorIssue[],
  ) {
    super(message);
    this.name = 'ItemServiceError';
  }
}

function preconditionFailed(id: string): ItemServiceError {
  return new ItemServiceError(
    'PRECONDITION_FAILED',
    `Item "${id}" was changed by another write. Reload it and apply your change again.`,
    412,
  );
}

interface PrimaryKeyStrategyInput {
  field?: string | null;
  type?: string | null;
  storageMode?: string | null;
}

export interface PrimaryKeyResolution {
  field: string;
  type: PrimaryKeyType;
  storageMode: StorageMode;
  id: string | undefined;
}

/**
 * Provenance carried onto every revision written by this service instance.
 * Human callers omit it (defaults to authorType 'human'); the AI harness
 * sets an agent provenance with the executing run id before invoking skills.
 */
export interface ItemProvenance {
  authorType: 'human' | 'agent';
  runId?: string | null;
  model?: string | null;
  constitutionHash?: string | null;
  /** Source references (URLs, item ids, memory ids) used by the agent. */
  sources?: unknown[] | null;
  /** Agent self-reported confidence in [0, 1]. */
  confidence?: number | null;
}

export interface ItemServiceDeps {
  db: Database;
  /** Optional cache used by SchemaService for compiled manifests. */
  cache?: CacheProvider;
  /**
   * Optional HTTP edge cache. Supplied so a content write can reach the copy
   * stored at the edge, not just the application cache (#392).
   */
  edgeCache?: EdgeCacheProvider;
  /**
   * Negative-cache TTL (seconds) forwarded to SchemaService (Req 19.5).
   * Resolved from the runtime env by the caller — see the note on
   * `SchemaServiceDeps.negativeCacheTtl` for why it is not read from
   * `process.env` inside the service.
   */
  negativeCacheTtl?: number;
  /** Optional search provider for auto-indexing content on create/update/delete. */
  search?: SearchProvider;
  /** Optional queue provider for enqueuing background jobs. */
  queue?: QueueProvider;
  siteId: string;
  /** Caller user id; written to revisions/activity for audit. */
  userId?: string | null;
  /** Optional MagicContext to enable permission filtering (Phase C). */
  permissionCtx?: MagicContext;
  /** Optional base64 AES-GCM key for field encryption (legacy single-key path). */
  encryptionKey?: string;
  /**
   * Optional runtime KeyProvider enabling key versioning/rotation. When
   * provided it takes precedence over `encryptionKey`.
   */
  keyProvider?: KeyProvider;
  /**
   * SiteRoom Durable Object namespace (Cloudflare Workers only).
   * @deprecated Prefer `realtime` (RealtimeProvider) for runtime-agnostic
   * fan-out (ADR-002). Kept for the GraphQL subscription bridge which still
   * connects to the DO directly.
   */
  realtimeNamespace?: DurableObjectNamespace;
  /**
   * Runtime realtime provider (ADR-002). When provided, item mutations are
   * published through it (Cloudflare DO or Docker hub). Takes precedence over
   * `realtimeNamespace`.
   */
  realtime?: RealtimeProvider;
  /**
   * Environment bindings passed to ExtensionSandbox for capability-gated access.
   * When omitted, extension hooks are skipped.
   */
  extensionEnv?: Record<string, unknown>;
  /** Internal guard for actor-scoped extension item access to avoid recursive hooks. */
  suppressExtensionHooks?: boolean;
  /** Revision provenance; defaults to `{ authorType: 'human' }` when omitted. */
  provenance?: ItemProvenance;
  /**
   * Change Feed actor override (spec cdc-extension-integration, Req 1.1).
   * Lets the request factory attribute outbox events to an API key
   * (`{ type: 'api_key', id }`) — ItemService itself only knows `userId`.
   * When omitted the actor is derived: agent provenance → agent, userId →
   * user, otherwise system.
   */
  cdcActor?: OutboxActor;
  /**
   * Publication cohort for reads (#688): `live` | `preview` | `all`. Applies
   * to list, detail and nested relation expansion. `undefined` = no cohort
   * filter (historical behaviour). The request factory clamps anonymous
   * callers to `live`.
   */
  publicationState?: PublicationState;
  /**
   * `false` skips the revision row on `patch` (#693, `?saveRevision=false`)
   * for autosave / machine writes. Ignored for agent-authored writes — their
   * revision is the provenance record and is always kept.
   */
  saveRevision?: boolean;
}

const STRUCTURAL_FIELDS = new Set([
  'id',
  'status',
  'sort',
  'user_created',
  'user_updated',
  'created_at',
  'updated_at',
]);

const WRITABLE_STRUCTURAL_FIELDS = ['status', 'sort'] as const;

type RelationMetadata = typeof relations.$inferSelect;

/** Most ids one `readableIds` call checks. */
const MAX_READABLE_IDS = 500;

// JSON field-search limits (json-field-search Req 5).
const MAX_PATH_DEPTH = 8;
const MAX_SEGMENT_LEN = 64;
const MAX_FILTER_CLAUSES = 100;
const SEGMENT_RE = /^[A-Za-z0-9_]+$/;

/**
 * Validate + split a field reference into path segments. A dotted key (e.g.
 * `metadata.author.country`) addresses nested JSONB; a single segment keeps the
 * existing top-level behavior. Throws INVALID_FILTER on any unsafe / malformed
 * segment so nothing unvalidated reaches SQL (json-field-search Req 5, 6).
 */
export function resolveFieldPath(name: string): string[] {
  const segments = name.split('.');
  if (segments.length > MAX_PATH_DEPTH) {
    throw new ItemServiceError('INVALID_FILTER', 'Filter path is too deep.');
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg.length > MAX_SEGMENT_LEN || !SEGMENT_RE.test(seg)) {
      throw new ItemServiceError('INVALID_FILTER', `Invalid path segment "${seg}".`);
    }
  }
  return segments;
}

/**
 * Bind a validated path as a Postgres `text[]` for `#>` / `#>>`. The array
 * literal is passed as a single BOUND parameter (`'{a,b}'` → `::text[]`), not a
 * positional record — segments have already passed the strict allow-list, so no
 * special character can appear inside the braces.
 */
function bindArrayLiteral(segments: string[]): SQL {
  const literal = `{${segments.join(',')}}`;
  return sql`${literal}::text[]`;
}

/**
 * Coerce a `_has_any_keys`/`_has_all_keys` value to a bound `text[]` SQL. Each
 * key is a bound parameter inside `array[...]::text[]` (user values, so they
 * must stay parameterized — never inlined). Rejects non-string arrays.
 */
function asKeyArray(raw: unknown, op: string): SQL {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((v) => typeof v === 'string')) {
    throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" expects a non-empty array of strings.`);
  }
  const bound = (raw as string[]).map((k) => sql`${k}`);
  return sql`array[${sql.join(bound, sql`, `)}]::text[]`;
}

/** Reserved data keys that map to structural columns rather than JSONB. */
function fieldExpression(name: string, mode: 'text' | 'json' = 'text'): SQL {
  switch (name) {
    case 'id':
      return items.id as unknown as SQL;
    case 'status':
      return items.status as unknown as SQL;
    case 'sort':
      return items.sort as unknown as SQL;
    case 'user_created':
      return items.userCreated as unknown as SQL;
    case 'user_updated':
      return items.userUpdated as unknown as SQL;
    case 'created_at':
      return items.createdAt as unknown as SQL;
    case 'updated_at':
      return items.updatedAt as unknown as SQL;
    default: {
      // JSONB access. `name` may be a dotted path into nested JSON.
      const segments = resolveFieldPath(name);
      if (segments.length === 1) {
        // Top-level — unchanged. Drizzle keeps the key a bound parameter.
        return mode === 'json' ? sql`${items.data}->${segments[0]}` : sql`${items.data}->>${segments[0]}`;
      }
      // Nested path via #> / #>>, which take a text[]. Every segment has already
      // passed the strict `^[A-Za-z0-9_]+$` allow-list in resolveFieldPath, so
      // building the array literal cannot inject (no quotes/braces/commas can
      // appear in a segment). `bindArrayLiteral` produces a parameter-bound
      // `'{a,b}'::text[]` rather than a positional record.
      const pathArray = bindArrayLiteral(segments);
      return mode === 'json' ? sql`${items.data}#>${pathArray}` : sql`${items.data}#>>${pathArray}`;
    }
  }
}

/** Field name → schema type, used by the Cast_Rule. */
export type FieldTypeMap = ReadonlyMap<string, string>;

/**
 * Build the Cast_Rule type map. A timezone-aware datetime (#747) is mapped to
 * {@link ZONED_DATETIME_FILTER_TYPE} so filters and sort read its instant.
 */
export function buildFieldTypeMap(fields: ReadonlyArray<{ name: string; type: string; options?: unknown }>): FieldTypeMap {
  return new Map(
    fields.map((f) => [f.name, isZonedDateTimeField(f) ? ZONED_DATETIME_FILTER_TYPE : f.type]),
  );
}

function isZonedKey(key: string, types?: FieldTypeMap): boolean {
  return !key.includes('.') && types?.get(key) === ZONED_DATETIME_FILTER_TYPE;
}

/**
 * Expression for a field in filters / sort. A timezone-aware datetime stores
 * `{ instant, tz, offset }`; comparisons use `instant`. A value still in the
 * legacy bare-string shape (written before the option was enabled) is used
 * as-is: `#>> '{f,instant}'` is NULL on a JSON string, so `coalesce` falls back
 * to `->> 'f'`, and a non-ISO object text is turned into NULL by the guard.
 */
function filterExpression(key: string, types?: FieldTypeMap, mode: 'text' | 'json' = 'text'): SQL {
  if (mode === 'text' && isZonedKey(key, types)) {
    return sql`coalesce(${items.data}#>>${bindArrayLiteral([key, 'instant'])}, ${items.data}->>${key})`;
  }
  return fieldExpression(key, mode);
}

/**
 * A filter value on a timezone-aware field may itself be zoned
 * (`{ local, tz }` / `{ instant, tz }`); compare on its instant.
 */
function zonedFilterValue(raw: unknown, key: string, op: string): unknown {
  if (Array.isArray(raw)) return raw.map((v) => zonedFilterValue(v, key, op));
  if (!raw || typeof raw !== 'object') return raw;
  try {
    return normalizeZonedDateTime(raw).instant;
  } catch (err) {
    if (err instanceof ZonedDateTimeError) {
      throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" on "${key}": ${err.message}`);
    }
    throw err;
  }
}

/**
 * Pick the cast for a comparison on `key` (json-field-search Req 4, #729).
 * Structural columns are natively typed → no cast. A top-level schema field
 * uses its declared type; nested paths, `json` fields and unknown keys fall
 * back to the value's JSON type (number → numeric, boolean → boolean), else
 * text — the historical behaviour.
 */
function resolveCastKind(key: string, raw: unknown, types?: FieldTypeMap): CastKind {
  if (STRUCTURAL_FIELDS.has(key)) return 'text';
  if (!key.includes('.')) {
    const fromSchema = castKindForFieldType(types?.get(key));
    if (fromSchema) return fromSchema;
  }
  return inferCastKindFromValue(raw);
}

function castOrThrow(raw: unknown, kind: CastKind, key: string, op: string): SQL {
  try {
    return castValue(raw, kind);
  } catch (err) {
    if (err instanceof CastValueError) {
      throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" on "${key}": ${err.message}.`);
    }
    throw err;
  }
}

/**
 * Most values one `_in` / `_nin` filter list may hold. Each value is a bound
 * parameter (PostgreSQL takes at most 65,535 per statement) and a caller-chosen
 * list must not make the query arbitrarily large: longer lists are refused as
 * INVALID_FILTER (400) before any SQL is built.
 */
export const MAX_FILTER_IN_VALUES = 1000;

function assertInListSize(raw: readonly unknown[], op: string): void {
  if (raw.length > MAX_FILTER_IN_VALUES) {
    throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" accepts at most ${MAX_FILTER_IN_VALUES} values.`);
  }
}

/** `_in` / `_nin` take an array; anything else is a client error, not a SQL error. */
function asFilterArray(raw: unknown, op: string): unknown[] {
  if (!Array.isArray(raw)) throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" expects an array.`);
  assertInListSize(raw, op);
  return raw;
}


/**
 * Typed comparison clause. Returns `undefined` for a text comparison so the
 * caller keeps the original (byte-identical) SQL for backward compatibility.
 */
function typedComparison(key: string, op: string, input: unknown, types?: FieldTypeMap): SQL | undefined {
  if (!CASTABLE_OPS.has(op)) return undefined;
  const raw = isZonedKey(key, types) ? zonedFilterValue(input, key, op) : input;
  const kind = resolveCastKind(key, raw, types);
  if (kind === 'text') return undefined;
  const expr = castExpression(filterExpression(key, types), kind);
  if (op === '_in' || op === '_nin') {
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" expects a non-empty array.`);
    }
    assertInListSize(raw, op);
    const values = sql.join(
      raw.map((v) => castOrThrow(v, kind, key, op)),
      sql`, `,
    );
    // `not in` would treat a NULL (failed guard) row as unknown → excluded,
    // matching `<> all(...)` semantics of the text path.
    return op === '_in' ? sql`${expr} in (${values})` : sql`${expr} not in (${values})`;
  }
  const value = castOrThrow(raw, kind, key, op);
  switch (op) {
    case '_eq':
      return sql`${expr} = ${value}`;
    case '_neq':
      return sql`${expr} <> ${value}`;
    case '_gt':
      return sql`${expr} > ${value}`;
    case '_gte':
      return sql`${expr} >= ${value}`;
    case '_lt':
      return sql`${expr} < ${value}`;
    default:
      return sql`${expr} <= ${value}`;
  }
}

/**
 * `_near` / `_within_bbox` on a geopoint (#746). The operand sits under the
 * field key like every other operator, so the readable-field guard sees it.
 * Only JSON data fields can hold a point; a top-level field whose declared type
 * is not `geopoint` (or `json`) is refused from the schema alone — never from
 * stored data, so the refusal reveals nothing about rows.
 */
function geoClause(key: string, op: string, raw: unknown, types: FieldTypeMap | undefined, geo: GeoDialect): SQL {
  if (STRUCTURAL_FIELDS.has(key)) {
    throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" needs a geopoint field, not "${key}".`);
  }
  const segments = resolveFieldPath(key);
  const declared = segments.length === 1 ? types?.get(key) : undefined;
  if (declared !== undefined && declared !== 'geopoint' && declared !== 'json') {
    throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" needs a geopoint field; "${key}" is ${declared}.`);
  }
  const coords = {
    lat: sql`${items.data}#>>${bindArrayLiteral([...segments, 'lat'])}`,
    lng: sql`${items.data}#>>${bindArrayLiteral([...segments, 'lng'])}`,
  };
  try {
    return compileGeoClause(op, raw, coords, geo);
  } catch (err) {
    if (err instanceof GeoFilterError) {
      throw new ItemServiceError('INVALID_FILTER', `Operator "${op}" on "${key}": ${err.message}.`);
    }
    throw err;
  }
}

/**
 * Compile a filter tree to SQL. Exported for the sanitisation (#738) and geo
 * filter (#746) tests; callers go through {@link ItemService.list}, which runs
 * the readable-field guard first. `depth` counts `_and` / `_or` nesting and is
 * capped at `MAX_FILTER_DEPTH`.
 */
export function buildFilter(
  filter?: ItemFilter,
  types?: FieldTypeMap,
  geo: GeoDialect = HAVERSINE_DIALECT,
  depth = 0,
  hops?: RelationHops,
): SQL | undefined {
  if (!filter) return undefined;
  if (depth > MAX_FILTER_DEPTH) {
    throw new ItemServiceError('INVALID_FILTER', 'Filter is nested too deeply.');
  }
  const clauses: SQL[] = [];

  if (filter._and?.length) {
    const sub = filter._and
      .map((f) => buildFilter(f, types, geo, depth + 1, hops))
      .filter((c): c is SQL => c !== undefined);
    if (sub.length) clauses.push(sql.join(sub, sql` and `));
  }

  if (filter._or?.length) {
    const sub = filter._or
      .map((f) => buildFilter(f, types, geo, depth + 1, hops))
      .filter((c): c is SQL => c !== undefined);
    if (sub.length) clauses.push(sql`(${sql.join(sub, sql` or `)})`);
  }

  for (const [key, value] of Object.entries(filter)) {
    if (key === '_and' || key === '_or') continue;
    if (!value || typeof value !== 'object') continue;
    // One m2o hop (#1256 TB07): compare inside the related item. The inner
    // filter gets no hops, so a key never crosses a second relation.
    const through = relationHop(key, hops);
    if (through) {
      if (clauses.length >= MAX_FILTER_CLAUSES) {
        throw new ItemServiceError('INVALID_FILTER', 'Filter has too many clauses.');
      }
      const inner = buildFilter({ [through.rest]: value } as ItemFilter, through.hop.types, geo, depth + 1);
      if (inner) clauses.push(relationFilterClause(through.hop, inner));
      continue;
    }
    const expr = filterExpression(key, types);
    for (const [op, raw] of Object.entries(value as Record<string, unknown>)) {
      if (clauses.length >= MAX_FILTER_CLAUSES) {
        throw new ItemServiceError('INVALID_FILTER', 'Filter has too many clauses.');
      }
      if (GEO_OPERATORS.has(op)) {
        clauses.push(geoClause(key, op, raw, types, geo));
        continue;
      }
      const typed = typedComparison(key, op, raw, types);
      if (typed) {
        clauses.push(typed);
        continue;
      }
      switch (op as ItemFilterOp) {
        // ── JSON containment / key-existence (json-field-search Req 3) ──
        // Use the json-mode expression (-> / #>) and jsonb_* functions rather
        // than the ?/?|/?& operators (which collide with the driver's
        // parameter placeholder). Value/keys are bound parameters.
        case '_json_contains':
          clauses.push(sql`${fieldExpression(key, 'json')} @> ${JSON.stringify(raw)}::jsonb`);
          break;
        case '_has_key':
          clauses.push(sql`jsonb_exists(${fieldExpression(key, 'json')}, ${String(raw)})`);
          break;
        case '_has_any_keys':
          clauses.push(sql`jsonb_exists_any(${fieldExpression(key, 'json')}, ${asKeyArray(raw, op)})`);
          break;
        case '_has_all_keys':
          clauses.push(sql`jsonb_exists_all(${fieldExpression(key, 'json')}, ${asKeyArray(raw, op)})`);
          break;
        case '_eq':
          clauses.push(sql`${expr} = ${raw}`);
          break;
        case '_neq':
          clauses.push(sql`${expr} <> ${raw}`);
          break;
        case '_in':
          clauses.push(sqlInList(expr, asFilterArray(raw, op), false));
          break;
        case '_nin':
          clauses.push(sqlInList(expr, asFilterArray(raw, op), true));
          break;
        case '_gt':
          clauses.push(sql`${expr} > ${raw}`);
          break;
        case '_gte':
          clauses.push(sql`${expr} >= ${raw}`);
          break;
        case '_lt':
          clauses.push(sql`${expr} < ${raw}`);
          break;
        case '_lte':
          clauses.push(sql`${expr} <= ${raw}`);
          break;
        // `%` / `_` / `\` in the value are literals (#738): the operators
        // promise substring / prefix / suffix semantics, not a LIKE pattern.
        case '_contains':
          clauses.push(sql`${expr} ilike ${containsPattern(raw)}`);
          break;
        case '_starts_with':
          clauses.push(sql`${expr} ilike ${startsWithPattern(raw)}`);
          break;
        case '_ends_with':
          clauses.push(sql`${expr} ilike ${endsWithPattern(raw)}`);
          break;
        case '_null':
          clauses.push(raw ? sql`${expr} is null` : sql`${expr} is not null`);
          break;
        case '_nnull':
          clauses.push(raw ? sql`${expr} is not null` : sql`${expr} is null`);
          break;
        default:
          throw new ItemServiceError('INVALID_FILTER', `Unknown operator "${op}".`);
      }
    }
  }

  if (!clauses.length) return undefined;
  return sql.join(clauses, sql` and `);
}

/**
 * Related values for the relation tokens of a sort: one subquery per token
 * (`select id, <value> from lumibase_items where <related rows>`), left-joined
 * on the foreign key. Returns the join step and each token's value column.
 */
function relatedSortValues(
  db: Database,
  sort: string[] | undefined,
  hops: RelationHops | undefined,
): { values: ReadonlyMap<string, SQL>; join: <Q extends PgSelect>(q: Q) => Q } | undefined {
  if (!hops || !sort?.length) return undefined;
  const subs: Array<{ name: string; base: string; sub: ReturnType<typeof relatedValueSubquery> }> = [];
  for (const token of sort) {
    const name = token.replace(/^[-+]/, '');
    const through = relationHop(name, hops);
    if (!through || subs.some((s) => s.name === name)) continue;
    subs.push({ name, base: through.hop.base, sub: relatedValueSubquery(db, through.hop, through.rest, `lb_sort_${subs.length}`) });
  }
  if (subs.length === 0) return undefined;
  return {
    values: new Map(subs.map((s) => [s.name, sql`${s.sub.v}`])),
    join: (q) => {
      let joined = q;
      for (const s of subs) joined = joined.leftJoin(s.sub, eq(s.sub.id, sql`${items.data}->>${s.base}`)) as unknown as typeof q;
      return joined;
    },
  };
}

function relatedValueSubquery(db: Database, hop: RelationHopTarget, field: string, name: string) {
  return db
    .select({ id: items.id, v: sql`${relatedSortValue(items, field, hop.types)}`.as('v') })
    .from(items)
    .where(relatedRows(hop, items))
    .as(name);
}

/**
 * Value of `field` on a related row (alias `t`) for a relation sort: a
 * structural column, or the data field cast by its declared type like a
 * top-level sort (a timezone-aware datetime by its instant).
 */
function relatedSortValue(t: ItemsTable, field: string, types: FieldTypeMap): SQL {
  switch (field) {
    case 'id':
      return sql`${t.id}`;
    case 'status':
      return sql`${t.status}`;
    case 'sort':
      return sql`${t.sort}`;
    case 'created_at':
      return sql`${t.createdAt}`;
    case 'updated_at':
      return sql`${t.updatedAt}`;
    case 'user_created':
      return sql`${t.userCreated}`;
    case 'user_updated':
      return sql`${t.userUpdated}`;
    default:
      break;
  }
  const segments = resolveFieldPath(field);
  if (segments.length > 1) return sql`${t.data}#>>${bindArrayLiteral(segments)}`;
  const base = isZonedKey(field, types)
    ? sql`coalesce(${t.data}#>>${bindArrayLiteral([field, 'instant'])}, ${t.data}->>${field})`
    : sql`${t.data}->>${field}`;
  const kind = castKindForFieldType(types.get(field));
  return kind && kind !== 'text' ? castExpression(base, kind) : base;
}

/**
 * Compile sort tokens to ORDER BY expressions (exported for #738 tests). The
 * result always ends in a unique key, so the order is total.
 */
export function buildSort(
  sort?: string[],
  types?: FieldTypeMap,
  hops?: RelationHops,
  /** Joined related values by sort token name (`ItemService.list`); else a correlated subquery. */
  joined?: ReadonlyMap<string, SQL>,
): SQL[] {
  if (!sort?.length) return [desc(items.updatedAt), asc(items.id)];
  let sortsById = false;
  const order = sort.flatMap((token) => {
    const dir = token.startsWith('-') ? desc : asc;
    const name = token.replace(/^[-+]/, '');
    if (name === 'id') sortsById = true;
    // The manual order (#690) breaks `sort` ties by creation, exactly like
    // `manualSortOrder()` and the reorder service's neighbour lookup — so a
    // row dragged "after X" in a list sorted by `sort` lands where it was shown.
    if (name === 'sort') return [dir(items.sort), dir(items.createdAt)];
    const value = joined?.get(name);
    if (value) return [dir(value as never)];
    const through = relationHop(name, hops);
    if (through) {
      const { hop, rest } = through;
      return [dir(relationSortExpression(hop, (t) => relatedSortValue(t, rest, hop.types)) as never)];
    }
    // Cast_Rule for sort (json-field-search Req 9): only a top-level schema
    // field has a declared type; a sort token carries no value to infer from.
    const kind =
      STRUCTURAL_FIELDS.has(name) || name.includes('.') ? null : castKindForFieldType(types?.get(name));
    const base = filterExpression(name, types);
    const expr = kind && kind !== 'text' ? castExpression(base, kind) : base;
    return [dir(expr as never)];
  });
  // Unique tie-breaker (#1256): rows with equal sort values otherwise have no
  // fixed order, so offset paging could repeat or skip them between pages.
  return sortsById ? order : [...order, asc(items.id)];
}

export class ItemService {
  private readonly schemaService: SchemaService;
  /**
   * Set while a bulk operation runs: item ids whose retrieval reconcile is
   * left to one `retrieval:reconcile` job per collection (embedded together),
   * instead of one per `search:index` job.
   */
  private retrievalBatch: Map<string, string[]> | null = null;
  private readonly permissions: PermissionService | null;
  private readonly cryptoService: CryptoService | null;
  /** KEK provider for envelope mode (wrap/unwrap per-record DEKs). */
  private readonly keyProvider: KeyProvider | null;
  private hookDispatcher: HookDispatcher | null = null;
  private outboxWriter: OutboxWriter | null = null;
  private provenance: ItemProvenance;
  private writeCoalescer: WriteCoalescer | null = null;
  /** Memoized per-site envelope-write decision (resolved at most once). */
  private envelopeWritePromise: Promise<boolean> | null = null;
  /** Realtime permission groups per collection, memoized for this instance (#353). */
  private readonly realtimeGroupCache = new Map<
    string,
    { at: number; value: Promise<{ permVersion: number; groups: CollectionGroup[] }> }
  >();

  constructor(private readonly deps: ItemServiceDeps) {
    this.provenance = deps.provenance ?? { authorType: 'human' };
    this.schemaService = new SchemaService({
      db: deps.db,
      siteId: deps.siteId,
      cache: deps.cache,
      negativeCacheTtl: deps.negativeCacheTtl,
    });
    this.permissions = deps.permissionCtx
      ? new PermissionService({ db: deps.db, cache: deps.cache, ctx: deps.permissionCtx })
      : null;
    this.keyProvider = deps.keyProvider
      ? deps.keyProvider
      : deps.encryptionKey
        ? new SingleKeyProvider(deps.encryptionKey)
        : null;
    this.cryptoService = this.keyProvider ? new CryptoService(this.keyProvider) : null;
  }

  /**
   * The same service bound to a different principal's row/field rules.
   *
   * Exists for work that is **authorised by one principal and triggered by
   * another** — an approval being executed after a human approves it (#472).
   * The action must run under the requester's rules, not the approver's, so the
   * executing service has to be rebound at that moment.
   *
   * Every other dependency is carried over deliberately. Constructing a fresh
   * `ItemService` from `{ db, siteId }` alone would silently drop the cache,
   * search, queue, key provider and extension environment, so writes would stop
   * invalidating tags and stop indexing — a regression that looks like nothing at
   * the call site and shows up as stale reads later (DoD §2b).
   *
   * `siteId` comes from the context, so a context for another tenant cannot be
   * used to widen this service's scope; the caller checks tenancy first, and this
   * keeps the two from disagreeing.
   */
  withPermissionContext(permissionCtx: MagicContext): ItemService {
    const next = new ItemService({ ...this.deps, siteId: permissionCtx.siteId, permissionCtx });
    next.setProvenance(this.provenance);
    return next;
  }

  /**
   * Whether new writes for this site should use envelope (per-record DEK) mode.
   * Driven by the `encryption.envelope` setting (operator-controlled, not a raw
   * env flag); memoized so a batch write reads the setting at most once.
   */
  private envelopeWriteEnabled(): Promise<boolean> {
    if (!this.envelopeWritePromise) {
      this.envelopeWritePromise = readEnvelopeSetting(this.deps.db, this.deps.siteId)
        .then((s) => s.enabled)
        .catch(() => false);
    }
    return this.envelopeWritePromise;
  }

  /**
   * Overrides revision provenance for subsequent writes. Called by the AI
   * harness once the executing run is known (the run is created after this
   * service instance is constructed).
   */
  setProvenance(provenance: ItemProvenance): void {
    this.provenance = provenance;
  }

  /** Resolve permission for the active principal; returns null when denied. */
  private async perm(collectionName: string, action: PermissionAction) {
    if (!this.permissions) return null;
    const granted = await this.permissions.canAccess(collectionName, action);
    if (!granted) {
      throw new ItemServiceError('FORBIDDEN', `Action "${action}" on "${collectionName}" is not allowed.`, 403);
    }
    return granted;
  }

  /**
   * Schema + relation metadata for a collection export (#727). Checks `read`
   * permission first, so a caller without access gets 403 before any byte is
   * streamed. Relations are scoped to this site.
   */
  async describeForExport(collectionName: string): Promise<{
    fields: CompiledField[];
    relations: Array<{ type: 'm2o' | 'o2m' | 'm2m'; field: string; alias: string; related: string }>;
  }> {
    await this.resolveCollection(collectionName);
    await this.perm(collectionName, 'read');
    const compiled = await this.schemaService.getCompiled(collectionName);
    const relationRows = await this.deps.db
      .select()
      .from(relations)
      .where(
        and(
          scopeSite(relations.siteId, this.deps.siteId),
          sql`(${relations.manyCollection} = ${collectionName} or ${relations.oneCollection} = ${collectionName})`,
        ),
      );
    const out: Array<{ type: 'm2o' | 'o2m' | 'm2m'; field: string; alias: string; related: string }> = [];
    for (const rel of relationRows) {
      const alias = relationAlias(rel);
      if (rel.type === 'm2o' && rel.manyCollection === collectionName) {
        out.push({ type: 'm2o', field: rel.manyField, alias, related: rel.oneCollection });
      } else if (rel.type === 'o2m' && rel.oneCollection === collectionName) {
        out.push({ type: 'o2m', field: alias, alias, related: rel.manyCollection });
      } else if (rel.type === 'm2m' && rel.manyCollection === collectionName) {
        out.push({ type: 'm2m', field: alias, alias, related: rel.oneCollection });
      }
    }
    return { fields: compiled?.fields ?? [], relations: out };
  }

  /**
   * Check `read` on every collection an export will expand (#855). Relation
   * expansion checks it lazily, only once a page has rows to expand, which is
   * after the export's 200 and header are already sent. Calling this before
   * streaming turns a missing grant into a 403 instead of a truncated file.
   */
  async assertExportRelationsReadable(relationsToExpand: ReadonlyArray<{ related: string }>): Promise<void> {
    for (const related of new Set(relationsToExpand.map((r) => r.related))) {
      await this.resolveCollection(related);
      await this.perm(related, 'read');
    }
  }

  /**
   * Per-row transform for collection export (#727): runs the extensions'
   * `items.export.before` hook. Returns `null` when no hook extension is
   * enabled, so the exporter skips the call entirely. A hook returns
   * `{ item }` to replace the exported record; throwing aborts the export.
   */
  async exportRowTransformer(
    collectionName: string,
  ): Promise<((record: Record<string, unknown>) => Promise<Record<string, unknown>>) | null> {
    const hooks = await this.getHookDispatcher();
    if (!hooks) return null;
    return async (record) => {
      const ctx = await hooks.dispatch('items.export.before', {
        collection: collectionName,
        item: record,
        itemId: typeof record.id === 'string' ? record.id : undefined,
        userId: this.deps.userId ?? null,
        siteId: this.deps.siteId,
      });
      return ctx.item ?? record;
    };
  }

  /**
   * Lazily load the HookDispatcher for this site's enabled extensions.
   * Cached after first call; re-loaded if extensions change (evict from sandbox).
   */
  private async getHookDispatcher(): Promise<HookDispatcher | null> {
    if (this.deps.suppressExtensionHooks) return null;
    if (!this.deps.extensionEnv) return null;
    if (this.hookDispatcher) return this.hookDispatcher;
    try {
      const rows = await this.deps.db
        .select()
        .from(extensionsTable)
        .where(
          and(
            eq(extensionsTable.siteId, this.deps.siteId),
            eq(extensionsTable.enabled, true),
            eq(extensionsTable.type, 'hook'),
          ),
        );
      const sandbox = new ExtensionSandbox(
        this.deps.extensionEnv as never,
        this.deps.db,
        this.actorDataAccess(),
        async (event) => {
          const actorEmail =
            typeof this.deps.permissionCtx?.user?.email === 'string'
              ? this.deps.permissionCtx.user.email
              : null;
          await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
            event: 'extension_service_account_used',
            actorEmail,
            ip: this.deps.permissionCtx?.ip ?? null,
            userAgent: this.deps.permissionCtx?.headers?.['user-agent'] ?? null,
            requestId: null,
            metadata: {
              extensionName: event.extensionName,
              operation: event.operation,
              statement: redactSql(event.statement),
              siteId: this.deps.siteId,
              userId: this.deps.userId ?? null,
              principalType: this.deps.permissionCtx?.apiKey ? 'api_key' : 'user',
            },
          });
        },
      );
      this.hookDispatcher = new HookDispatcher(sandbox, rows, undefined, (ext) =>
        buildSandboxVerifyOptions(ext, this.deps.db, this.deps.extensionEnv as unknown as Bindings),
      );
    } catch {
      /* non-critical — return null if extensions can't be loaded */
    }
    return this.hookDispatcher;
  }

  /**
   * Append a Change Feed outbox event for a committed mutation (spec
   * cdc-extension-integration, Req 1.2–1.6). Sits in the same post-mutation
   * side-effect cluster as indexing/realtime/flows; the writer never throws
   * (a failed insert emits a `cdc_event_write_failed` audit warning instead
   * — Req 1.3) and returns immediately for sites without the feed enabled.
   */
  private async writeCdcEvent(
    collection: string,
    operation: CdcOperation,
    itemId: string,
    payload: Record<string, unknown> | null,
    changedFields?: string[] | null,
  ): Promise<void> {
    await this.writeCdcEvents([{ collection, itemId, operation, payload, changedFields }]);
  }

  private getOutboxWriter(): OutboxWriter {
    if (!this.outboxWriter) {
      this.outboxWriter = new OutboxWriter({
        db: this.deps.db,
        siteId: this.deps.siteId,
        cache: this.deps.cache,
        getSensitiveFields: async (coll) => {
          const compiled = await this.schemaService.getCompiled(coll);
          return new Set(
            (compiled?.fields ?? [])
              .filter((f) => f.classification === 'pii' || f.classification === 'phi')
              .map((f) => f.name),
          );
        },
        auditWarn: async (warning) => {
          await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
            event: warning.event,
            actorEmail: null,
            ip: this.deps.permissionCtx?.ip ?? null,
            userAgent: null,
            requestId: null,
            metadata: { ...warning },
          });
        },
      });
    }
    return this.outboxWriter;
  }

  private async writeCdcEvents(mutations: OutboxMutationInput[]): Promise<void> {
    const actor: OutboxActor =
      this.provenance.authorType === 'agent'
        ? { type: 'agent', id: this.provenance.runId ?? null }
        : this.deps.cdcActor ??
          (this.deps.userId
            ? { type: 'user', id: this.deps.userId }
            : { type: 'system' });
    const source =
      this.provenance.authorType === 'agent'
        ? ('agent' as const)
        : actor.type === 'system'
          ? ('system' as const)
          : ('api' as const);
    const result = await this.getOutboxWriter().writeMany(mutations, actor, source);
    if (result.written && this.deps.queue) {
      // Latency optimization only — the 30s sweep is the correctness backstop
      // (Req 4.7), so a lost enqueue is harmless.
      this.deps.queue
        .enqueue(CDC_DISPATCH_QUEUE, 'dispatch', { siteId: this.deps.siteId })
        .catch(() => {});
    }
  }

  /**
   * Announce an update that another service wrote to the item rows directly
   * (the content scheduler, the editorial workflow, clearing a relation), so a
   * consumer that only reads the feed still learns about it. Call it once the
   * write is committed. Never throws, and reads nothing when the feed is off.
   *
   * The rows are read back as stored, so the stored form of an encrypted field,
   * which means nothing to a consumer, is masked.
   */
  async announceDirectUpdate(
    collectionName: string,
    ids: readonly string[],
    changedFields: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    try {
      if (!(await this.getOutboxWriter().isFeedEnabled())) return;
      const coll = await this.resolveCollection(collectionName);
      const encrypted = await this.encryptedFieldNames(collectionName);
      for (let start = 0; start < ids.length; start += ANNOUNCE_BATCH) {
        const batch = ids.slice(start, start + ANNOUNCE_BATCH);
        const rows = await this.deps.db
          .select({ id: items.id, data: items.data })
          .from(items)
          .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, coll.id), inArray(items.id, [...batch])));
        const dataOf = new Map(rows.map((row) => [row.id, (row.data ?? {}) as Record<string, unknown>]));
        await this.writeCdcEvents(
          batch.flatMap((itemId) => {
            const data = dataOf.get(itemId);
            // Gone since: whoever removed it announces the delete.
            if (!data) return [];
            return [{
              collection: collectionName,
              itemId,
              operation: 'update' as const,
              payload: maskChangeEventPayload(data, encrypted),
              changedFields,
            }];
          }),
        );
      }
    } catch (err) {
      // The write is committed: a feed problem must not turn it into an error.
      console.error('[item-service] change feed announcement failed', formatSafeError(err));
    }
  }

  /**
   * The same actor-scoped item access extension hooks get, for other sandbox
   * entry points (extension MCP tools, #715): row/field/action permissions are
   * those of this service's principal.
   */
  extensionDataAccess(): ExtensionActorDataAccess {
    return this.actorDataAccess();
  }

  private actorDataAccess(): ExtensionActorDataAccess {
    const buildService = () =>
      new ItemService({
        ...this.deps,
        suppressExtensionHooks: true,
      });
    return {
      list: (collection, params) => buildService().list(collection, params as ListItemsParams | undefined),
      detail: (collection, id, fields) => buildService().detail(collection, id, fields),
      create: (collection, payload) => buildService().create(collection, payload),
      patch: (collection, id, patch) => buildService().patch(collection, id, patch),
      delete: (collection, id) => buildService().softDelete(collection, id),
    };
  }

  private async resolveCollection(name: string) {
    // Route through SchemaService.getCompiled so collection-name probes share
    // the positive schema cache AND the negative tombstone (Req 19.5 / 19.12).
    const compiled = await this.schemaService.getCompiled(name);
    if (!compiled) {
      throw new ItemServiceError('NOT_FOUND', `Collection "${name}" not found.`, 404);
    }
    return {
      id: compiled.id,
      name: compiled.name,
      primaryKeyField: compiled.primaryKeyField,
      primaryKeyType: compiled.primaryKeyType,
      storageMode: compiled.storageMode,
      meta: compiled.meta,
      fieldTypes: buildFieldTypeMap(compiled.fields),
    };
  }

  async list(collectionName: string, params: ListItemsParams = {}) {
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, 'read');
    const compiled = await this.schemaService.getCompiled(collectionName);
    const knownFields = compiled?.fields.map((f) => f.name) ?? [];
    // Readable-field guard (#738): a filter / sort may only name fields the
    // caller can read. Checked before any query runs, from the permission and
    // the query alone, so the refusal cannot depend on (or leak) stored data.
    const unreadable = findUnreadableQueryField({
      perm,
      knownFields,
      structuralFields: STRUCTURAL_FIELDS,
      filter: params.filter,
      sort: params.sort,
    });
    if (unreadable !== null) {
      throw new ItemServiceError(
        FIELD_FORBIDDEN_CODE,
        `Field "${unreadable}" cannot be used in a filter or sort.`,
        403,
      );
    }
    // One m2o hop in a filter / sort key (#1256 TB07), guarded against the
    // related collection's read permission. Loaded only for dotted keys.
    const hops = await this.relationHopsFor(collectionName, params.filter, params.sort);
    const permClause = this.permissions?.whereFor(perm) ?? undefined;
    // With a locale, a condition or sort on a translatable field reads the
    // requested language (#1164 LM6). Done after the readable-field guard, which
    // has already checked the field names as the caller wrote them.
    const read = params.locale ?? null;
    if (read) {
      const translatable = await this.translatableFieldNames(collectionName);
      params = {
        ...params,
        filter: localizeFilter(params.filter, translatable, read.locale),
        sort: localizeSort(params.sort, translatable, read.locale),
      };
    }
    // PostGIS is probed only when a geo operator is used (#746), once per isolate.
    const geo = filterUsesGeo(params.filter) ? await resolveGeoDialect(this.deps.db) : HAVERSINE_DIALECT;
    const treeScope = params.tree
      ? await this.treeListScope(coll, permClause, params.tree)
      : undefined;
    const where = and(
      scopeSite(items.siteId, this.deps.siteId),
      eq(items.collectionId, coll.id),
      isNull(items.deletedAt),
      params.status ? eq(items.status, params.status) : undefined,
      params.modifiedSincePublish ? eq(items.hasUnpublishedChanges, true) : undefined,
      buildFilter(params.filter, coll.fieldTypes, geo, 0, hops),
      treeScope?.where,
      permClause,
      publicationStateClause(this.deps.publicationState),
    );

    const limit = Math.min(params.limit ?? 25, 200);
    const offset = params.offset ?? 0;

    // A relation sort joins the related values once (a hash join) rather
    // than running one subquery per listed row (#1256 TB07).
    const sortJoins = relatedSortValues(this.deps.db, params.sort, hops);
    const order =
      treeScope && !params.sort?.length
        ? treeScope.order
        : !params.sort?.length && isManualSort(coll.meta)
          ? manualSortOrder()
          : buildSort(params.sort, coll.fieldTypes, hops, sortJoins?.values);
    const rows = sortJoins
      ? await sortJoins
          .join(this.deps.db.select(getTableColumns(items)).from(items).$dynamic())
          .where(where)
          .orderBy(...order)
          .limit(limit)
          .offset(offset)
      : await this.deps.db
          .select()
          .from(items)
          .where(where)
          .orderBy(...order)
          .limit(limit)
          .offset(offset);

    // `count(*)` is opt-out (Req 5): skip the extra aggregate when the caller
    // doesn't need a total. Default preserves the historical behaviour.
    const withTotal = params.withTotal ?? true;
    let total: number | undefined;
    if (withTotal) {
      const totals = await this.deps.db
        .select({ count: sql<number>`count(*)::int` })
        .from(items)
        .where(where);
      total = totals[0]?.count ?? 0;
    }

    const masked = perm && this.permissions
      ? rows.map((r) => this.permissions!.maskItem(perm, r as ItemRow, knownFields))
      : rows;

    const degraded = this.degradedReadEnabled(coll);
    const decrypted: ItemRow[] = [];
    for (const r of masked) {
      r.data = await this.processCrypto(
        collectionName,
        r.data as Record<string, unknown>,
        'decrypt',
        (r as ItemRow).id,
        false,
        degraded,
        undefined,
        { dekWrapped: (r as Record<string, unknown>).dekWrapped as string | null, compiled },
      );
      decrypted.push(r as ItemRow);
    }
    const expanded = params.fields || params.deep
      ? await this.expandRelationFields(collectionName, decrypted, params.fields ?? [], params.deep, read)
      : decrypted;
    if (read) await this.flattenRows(collectionName, expanded, read);
    const data = expanded.map((r) => (params.fields ? projectFields(r, params.fields) : r));

    return {
      data,
      meta: total === undefined ? { limit, offset } : { total, limit, offset },
    };
  }

  /**
   * Of `ids`, those that exist in `collectionName`, are not deleted, and the
   * active principal may read: the same site, collection, row-rule and
   * publication-state conditions as `list`, without loading `data`. This is a
   * check, not a read of content, so nothing is written to the access logs.
   */
  async readableIds(collectionName: string, ids: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Set();
    if (unique.length > MAX_READABLE_IDS) {
      throw new ItemServiceError('VALIDATION', `At most ${MAX_READABLE_IDS} ids can be checked at once.`, 400);
    }
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, 'read');
    const rows = await this.deps.db
      .select({ id: items.id })
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          inArray(items.id, unique),
          isNull(items.deletedAt),
          this.permissions?.whereFor(perm) ?? undefined,
          publicationStateClause(this.deps.publicationState),
        ),
      );
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Relation hops for the dotted filter / sort keys of a list request whose
   * first segment is the foreign key of an m2o relation of this collection
   * (#1256 TB07). The foreign key itself was already checked readable by the
   * query-field guard. Here, before any item is read: the caller needs `read`
   * on the related collection, and the related field must be readable under
   * that permission — otherwise the same refusal as for a hidden field
   * (`FIELD_FORBIDDEN`), so a sort or filter cannot reveal related values.
   * A dotted key whose first segment is no m2o field stays a JSON path.
   */
  private async relationHopsFor(
    collectionName: string,
    filter: ItemFilter | undefined,
    sort: string[] | undefined,
  ): Promise<RelationHops | undefined> {
    const refs = [...collectFilterFields(filter), ...(sort ?? []).map(sortTokenField)].filter((r) => r.includes('.'));
    if (refs.length === 0) return undefined;
    const bases = [...new Set(refs.map(topLevelField))];
    const rels = await this.deps.db
      .select()
      .from(relations)
      .where(
        and(
          scopeSite(relations.siteId, this.deps.siteId),
          eq(relations.manyCollection, collectionName),
          eq(relations.type, 'm2o'),
          inArray(relations.manyField, bases),
        ),
      );
    if (rels.length === 0) return undefined;
    const hops = new Map<string, RelationHopTarget>();
    for (const rel of rels) {
      if (hops.has(rel.manyField) || !bases.includes(rel.manyField)) continue;
      const related = await this.schemaService.getCompiled(rel.oneCollection);
      if (!related) continue;
      const forbidden = (ref: string) =>
        new ItemServiceError(FIELD_FORBIDDEN_CODE, `Field "${ref}" cannot be used in a filter or sort.`, 403);
      const mine = refs.filter((r) => topLevelField(r) === rel.manyField);
      let relatedPerm: CompiledPermission | null = null;
      if (this.permissions) {
        relatedPerm = await this.permissions.canAccess(rel.oneCollection, 'read');
        if (!relatedPerm) throw forbidden(mine[0]!);
      }
      const readable = readableFieldSet(relatedPerm, related.fields.map((f) => f.name));
      for (const ref of mine) {
        const field = topLevelField(ref.slice(rel.manyField.length + 1));
        if (!STRUCTURAL_FIELDS.has(field) && !isFieldReadable(readable, field)) throw forbidden(ref);
      }
      const permissions = this.permissions;
      const state = this.deps.publicationState;
      hops.set(rel.manyField, {
        base: rel.manyField,
        siteId: this.deps.siteId,
        relatedCollectionId: related.id,
        types: buildFieldTypeMap(related.fields),
        scope: (t) => and(permissions?.whereFor(relatedPerm, t) ?? undefined, publicationStateClause(state, new Date(), t)),
      });
    }
    return hops.size > 0 ? hops : undefined;
  }

  async detail(
    collectionName: string,
    id: string,
    fields?: string[],
    deep?: DeepQuery,
    meta?: ItemDetailMeta,
  ) {
    const perm = await this.perm(collectionName, 'read');
    const permClause = this.permissions?.whereFor(perm) ?? undefined;
    const coll = await this.resolveCollection(collectionName);
    const [row] = await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, id),
          isNull(items.deletedAt),
          permClause,
          publicationStateClause(this.deps.publicationState),
        ),
      )
      .limit(1);
    if (!row) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
    if (meta) meta.version = row.version;
    const publishBlockedReason = publishBlocker(row, coll.meta);
    if (publishBlockedReason) Object.assign(row, { publishBlockedReason });
    const knownFields = (await this.schemaService.getCompiled(collectionName))?.fields.map((f) => f.name) ?? [];
    const masked = perm && this.permissions ? this.permissions.maskItem(perm, row as ItemRow, knownFields) : row;
    masked.data = await this.processCrypto(collectionName, masked.data as Record<string, unknown>, 'decrypt', (masked as ItemRow).id, false, false, undefined, { dekWrapped: (masked as Record<string, unknown>).dekWrapped as string | null });
    const read = meta?.locale ?? null;
    if (!fields && !deep) {
      if (read) await this.flattenRows(collectionName, [masked as ItemRow], read);
      return masked;
    }
    const [expanded] = await this.expandRelationFields(collectionName, [masked as ItemRow], fields ?? [], deep, read);
    if (read) await this.flattenRows(collectionName, [(expanded ?? masked) as ItemRow], read);
    return fields ? projectFields(expanded ?? masked as ItemRow, fields) : expanded ?? masked;
  }

  /**
   * The top-level fields the caller may read, per item, for many items of one
   * collection in ONE query (Content Environments merge dry runs, #853). Same
   * row rule and field mask as {@link detail}; an item the caller cannot read
   * (or that does not exist) is absent from the map. Values are never
   * decrypted or returned — only which keys survive the mask.
   */
  async readableFieldNames(collectionName: string, ids: readonly string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (ids.length === 0) return out;
    const perm = await this.perm(collectionName, 'read');
    const permClause = this.permissions?.whereFor(perm) ?? undefined;
    const coll = await this.resolveCollection(collectionName);
    const rows = await this.deps.db
      .select({ id: items.id, data: items.data })
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          inArray(items.id, [...new Set(ids)]),
          isNull(items.deletedAt),
          permClause,
          publicationStateClause(this.deps.publicationState),
        ),
      );
    const knownFields = (await this.schemaService.getCompiled(collectionName))?.fields.map((f) => f.name) ?? [];
    for (const row of rows) {
      const masked = perm && this.permissions ? this.permissions.maskItem(perm, row as unknown as ItemRow, knownFields) : row;
      out.set(row.id, new Set(Object.keys((masked.data as Record<string, unknown> | null) ?? {})));
    }
    return out;
  }

  async create(
    collectionName: string,
    payload: {
      data: Record<string, unknown>;
      status?: string;
      sort?: number;
      publishAt?: string | Date | null;
      unpublishAt?: string | Date | null;
      /** Tree collections (#749): parent item id; null/absent = root. */
      parentId?: string | null;
    },
    opts: {
      /**
       * Create under this exact id instead of the collection's generated key.
       * Content Environments (#853): an item created in an environment is
       * promoted to its origin with the SAME id (design §14.9), whatever the
       * key type. Taken ids answer `409 ITEM_ID_EXISTS` as usual.
       */
      fixedId?: string;
      /** See {@link ItemWriteOptions.translationStatus}. */
      translationStatus?: ItemWriteOptions['translationStatus'];
    } = {},
  ) {
    const coll = await this.resolveCollection(collectionName);
    const tree = parseTreeConfig(coll.meta);
    if (payload.parentId && !tree) {
      throw new ItemServiceError('TREE_NOT_ENABLED', `Collection "${collectionName}" is not a tree collection.`, 400);
    }
    const primaryKey = resolvePrimaryKey({
      field: coll.primaryKeyField,
      type: coll.primaryKeyType,
      storageMode: coll.storageMode,
    }, payload.data ?? {});
    const perm = await this.perm(collectionName, 'create');
    // Placing under a parent requires that the parent is readable: a caller
    // must not be able to probe or attach to items its row rules hide.
    const parentReadClause = payload.parentId
      ? this.permissions?.whereFor(await this.perm(collectionName, 'read')) ?? undefined
      : undefined;
    const knownFields = await this.getKnownWritableFields(collectionName);
    assertWritablePermissionFields(perm, knownFields, payload.data ?? {}, {
      status: payload.status,
      sort: payload.sort,
    });
    const withPresets = this.permissions?.applyPresets(perm, payload.data ?? {}) ?? payload.data ?? {};
    const status = payload.status ?? 'draft';
    // Editorial gate (Req 8.2) on the create path too. `patch` already refuses a
    // direct draft→published on an editorialWorkflow collection, but `create`
    // accepted `status: 'published'` and inserted it live, so the review step
    // was skipped by creating instead of updating (#578). A new item has no
    // editorial state yet, so it can never be in the approved/scheduled state
    // that publishing requires.
    if (
      status === 'published' &&
      (coll.meta as Record<string, unknown> | null)?.editorialWorkflow === true
    ) {
      throw new ItemServiceError(
        'EDITORIAL_GATE_REQUIRED',
        'Item must be approved before it can be published.',
        409,
      );
    }
    // Manual-sort collections (#690) append new items at the end.
    const sort = payload.sort ?? (isManualSort(coll.meta) && !tree
      ? await nextManualSort(this.deps.db, this.deps.siteId, coll.id)
      : 0);
    const createSnapshot = buildPermissionSnapshot({
      data: withPresets,
      status,
      sort,
      userCreated: this.deps.userId ?? null,
      userUpdated: this.deps.userId ?? null,
    });
    if (perm && this.permissions && !this.permissions.matches(perm, createSnapshot)) {
      throw new ItemServiceError('FORBIDDEN', 'Item violates create rule.', 403);
    }

    // Before hook — extensions can mutate data before insert.
    const hooks = await this.getHookDispatcher();
    const hookCtx = await hooks?.dispatch('items.create.before', {
      collection: collectionName,
      item: withPresets,
      userId: this.deps.userId ?? null,
      siteId: this.deps.siteId,
    }) ?? { collection: collectionName, item: withPresets };
    const hookedData = (hookCtx.item as Record<string, unknown>) ?? withPresets;

    const data = await this.runValidation(collectionName, hookedData, false);
    const finalCreateSnapshot = buildPermissionSnapshot({
      data,
      status,
      sort,
      userCreated: this.deps.userId ?? null,
      userUpdated: this.deps.userId ?? null,
    });
    if (perm && this.permissions && !this.permissions.matches(perm, finalCreateSnapshot)) {
      throw new ItemServiceError('FORBIDDEN', 'Item violates create rule.', 403);
    }
    this.assertPermissionValidation(perm, finalCreateSnapshot);
    // Allocate the record id up front so AAD-bound encryption can reference it
    // before the row is flushed (Req 2.3). Matches the schema's nanoid default.
    const recordId = opts.fixedId ?? primaryKey.id ?? nanoid();
    const { publishAt, unpublishAt } = normalizePublishWindow(payload.publishAt, payload.unpublishAt);
    this.assertMaySchedule(perm, knownFields, coll.meta, { publishAt, unpublishAt }, null, {
      data,
      sort,
      userCreated: this.deps.userId ?? null,
      userUpdated: this.deps.userId ?? null,
    });
    const cryptoOut: CryptoRecordOpts = {};
    const encryptedData = await this.processCrypto(collectionName, data, 'encrypt', recordId, true, false, undefined, cryptoOut);
    if (primaryKey.id || opts.fixedId) {
      await this.assertItemIdAvailable(recordId);
    }
    const integrityFields = (await this.schemaService.getCompiled(collectionName))?.fields;
    const l10n = await this.languageWrite(collectionName, perm, null, data, undefined, opts.translationStatus);
    const row = await runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      const placement = tree
        ? await this.placeNewTreeItem(tx, coll.id, tree, recordId, {
            parentId: payload.parentId ?? null,
            sort: payload.sort,
            parentReadClause,
          })
        : undefined;
      const [inserted] = await tx
        .insert(items)
        .values({
          id: recordId,
          siteId: this.deps.siteId,
          collectionId: coll.id,
          data: encryptedData,
          status,
          sort: placement?.sort ?? sort,
          parentId: placement?.parentId,
          path: placement?.path,
          publishAt,
          unpublishAt,
          ...publicationStamps(null, { status, dataChanged: true }),
          translationStatus: l10n.status,
          dekWrapped: cryptoOut.wrappedDek ?? null,
          userCreated: this.deps.userId ?? null,
          userUpdated: this.deps.userId ?? null,
        })
        .returning();
      if (!inserted) throw new ItemServiceError('CREATE_FAILED', 'Failed to insert item.');
      await tx.insert(revisions).values({
        siteId: this.deps.siteId,
        collectionId: coll.id,
        itemId: inserted.id,
        delta: { before: null, after: encryptedData, ...(l10n.locales.length ? { locales: l10n.locales } : {}) },
        userId: this.deps.userId ?? null,
        authorType: this.provenance.authorType,
        createdByRunId: this.provenance.runId ?? null,
        model: this.provenance.model ?? null,
        constitutionHash: this.provenance.constitutionHash ?? null,
        sources: this.provenance.sources ?? null,
        confidence: this.provenance.confidence ?? null,
      });
      await tx.insert(activity).values({
        siteId: this.deps.siteId,
        action: 'create',
        userId: this.deps.userId ?? null,
        collection: coll.name,
        itemId: inserted.id,
        payload: { data: payload.data },
      });
      // B240/B241: unique values and m2o targets, in this transaction.
      await this.enforceIntegrity(tx, coll.id, collectionName, integrityFields, [{ id: inserted.id, data }]);
      return inserted;
    }).catch((err: unknown) => {
      throw itemIdConflict(err, recordId) ?? err;
    });
    const storedData = row.data;
    row.data = await this.processCrypto(collectionName, row.data as Record<string, unknown>, 'decrypt', row.id, false, false, undefined, { dekWrapped: cryptoOut.wrappedDek ?? null });
    // Before any fan-out (search, realtime, sync, flows, CDC), so an item the
    // integrity policy sends back to draft is never announced as published.
    await this.contentIntegrityGate(collectionName, row, row.status === 'published');
    await this.indexItem(collectionName, row.id, row.data as Record<string, unknown>, storedData, (row as { dekWrapped?: string | null }).dekWrapped);
    await this.publishRealtimeEvent(collectionName, 'create', row.id, { after: toRealtimeImage(row) });
    await this.dispatchFirebaseSync(collectionName, 'create', row.id, row.data as Record<string, unknown>);
    await this.dispatchFlowEvent(collectionName, 'create', row.id, row.data as Record<string, unknown>);
    await this.writeCdcEvent(collectionName, 'create', row.id, row.data as Record<string, unknown>);
    // After hook — fire-and-forget.
    hooks?.dispatch('items.create.after', { collection: collectionName, item: row.data as Record<string, unknown>, itemId: row.id, userId: this.deps.userId ?? null, siteId: this.deps.siteId }).catch(() => {});
    await this.afterWriteInvalidation(collectionName);
    // No item-id tombstone to forget here: nothing writes `neg:{site}:item:*`.
    // Item-by-id reads are all authenticated, and Req 19.8 forbids serving a
    // tombstone to a credentialed request — so the read side cannot be wired as
    // design §14.5/§14.7 originally sketched. Dropping the key on every create
    // was a Redis round-trip that deleted something no code path ever wrote.
    return this.readableWriteResult(collectionName, row);
  }

  async patch(
    collectionName: string,
    id: string,
    patch: Partial<{
      data: Record<string, unknown>;
      status: string;
      sort: number;
      publishAt: string | Date | null;
      unpublishAt: string | Date | null;
    }>,
    opts: ItemWriteOptions = {},
    /** `false` for PUT and revision restore: a language map is written as given. */
    mergeLanguages = true,
  ) {
    const expectedVersions = opts.expectedVersions;
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, 'update');
    const permClause = this.permissions?.whereFor(perm) ?? undefined;
    const knownFields = await this.getKnownWritableFields(collectionName);
    assertWritablePermissionFields(perm, knownFields, patch.data ?? {}, {
      status: patch.status,
      sort: patch.sort,
    });
    
    const [rawRow] = await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, id),
          isNull(items.deletedAt),
          permClause,
        ),
      )
      .limit(1);
    if (!rawRow) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
    // Fail fast before hooks and validation run; the UPDATE below re-checks
    // atomically, so a write that lands between this read and the UPDATE is
    // still caught.
    if (expectedVersions && !expectedVersions.includes(rawRow.version)) {
      throw preconditionFailed(id);
    }

    // Law Zero: agents never overwrite fields a human pinned.
    const pinnedFields = Array.isArray(rawRow.pinnedFields)
      ? (rawRow.pinnedFields as string[])
      : [];
    if (patch.data) {
      const blocked = blockedPinnedFields(
        pinnedFields,
        Object.keys(patch.data),
        this.provenance.authorType,
      );
      if (blocked.length > 0) {
        throw new ItemServiceError(
          'PINNED_BY_HUMAN',
          `Field(s) pinned by a human edit: ${blocked.join(', ')}. Release the pin to allow agent writes.`,
          403,
        );
      }
    }

    const currentData = await this.processCrypto(collectionName, rawRow.data as Record<string, unknown>, 'decrypt', id, true, false, undefined, { dekWrapped: (rawRow as Record<string, unknown>).dekWrapped as string | null });

    // A partial language map updates only the languages it names (QA
    // 2026-12-19 finding 8); the rest of the write sees the merged maps.
    if (patch.data && mergeLanguages) {
      const fields = (await this.schemaService.getCompiled(collectionName))?.fields ?? [];
      patch = { ...patch, data: mergeTranslatablePatch(fields, currentData, patch.data) };
    }
    const merged: Record<string, unknown> = patch.data
      ? { ...currentData, ...patch.data }
      : currentData;

    if (patch.data) {
      await this.runValidation(collectionName, patch.data, true, merged, currentData);
    }

    // Before hook — extensions can mutate patch data before update.
    const hooks = await this.getHookDispatcher();
    const hookCtx = await hooks?.dispatch('items.update.before', {
      collection: collectionName,
      patch: patch.data,
      itemId: id,
      userId: this.deps.userId ?? null,
      siteId: this.deps.siteId,
    }) ?? { collection: collectionName };
    const hookPatch = hookCtx.patch as Record<string, unknown> | undefined;
    if (hookPatch) {
      await this.runValidation(collectionName, hookPatch, true, { ...merged, ...hookPatch }, currentData);
    }
    const mergedFinal = hookPatch ? { ...merged, ...hookPatch } : merged;
    // Form-layout hidden-value policy (#750): a data write re-applies `clear`
    // to fields its conditions now hide; a status/sort-only patch leaves data alone.
    const finalData = patch.data || hookPatch
      ? await this.applyHiddenValues(collectionName, mergedFinal)
      : mergedFinal;
    const finalStatus = patch.status ?? rawRow.status;
    const finalSort = patch.sort ?? rawRow.sort;
    // Editorial gate (Req 8.2): on collections with editorialWorkflow=true, an
    // item may only reach `published` via the approved/scheduled state. A
    // direct draft→published through patch is rejected.
    if (
      finalStatus === 'published' &&
      rawRow.status !== 'published' &&
      (coll.meta as Record<string, unknown> | null)?.editorialWorkflow === true
    ) {
      const current =
        (rawRow.editorialState as EditorialState | null) ?? editorialStateFromStatus('draft');
      try {
        assertEditorialGate(current, 'published');
      } catch {
        throw new ItemServiceError(
          'EDITORIAL_GATE_REQUIRED',
          'Item must be approved before it can be published.',
          409,
        );
      }
    }
    this.assertPermissionValidation(perm, buildPermissionSnapshot({
      id: rawRow.id,
      data: finalData,
      status: finalStatus,
      sort: finalSort,
      userCreated: rawRow.userCreated,
      userUpdated: this.deps.userId ?? null,
      createdAt: rawRow.createdAt,
      updatedAt: new Date(),
    }));
    // Validate the resulting Publish_Window against existing values (Req 7.2).
    const hasSchedulePatch = patch.publishAt !== undefined || patch.unpublishAt !== undefined;
    const effectiveWindow = hasSchedulePatch
      ? normalizePublishWindow(
          patch.publishAt !== undefined ? patch.publishAt : rawRow.publishAt,
          patch.unpublishAt !== undefined ? patch.unpublishAt : rawRow.unpublishAt,
        )
      : null;
    if (effectiveWindow) {
      this.assertMaySchedule(perm, knownFields, coll.meta, effectiveWindow, rawRow, {
        id: rawRow.id,
        data: finalData,
        sort: finalSort,
        userCreated: rawRow.userCreated,
        userUpdated: this.deps.userId ?? null,
        createdAt: rawRow.createdAt,
        updatedAt: new Date(),
      });
    }
    const cryptoOut: CryptoRecordOpts = {};
    const l10n = await this.languageWrite(
      collectionName,
      perm,
      currentData,
      finalData,
      (rawRow as { translationStatus?: unknown }).translationStatus,
      opts.translationStatus,
    );
    const encryptedFinal = await this.processCrypto(collectionName, finalData, 'encrypt', id, true, false, undefined, cryptoOut);

    // Law Zero: human edits on intent-governed collections pin the fields
    // they touched so the reconciler never argues with a person.
    const nextPinned = patch.data
      ? computeNextPinnedFields(
          pinnedFields,
          Object.keys(patch.data),
          this.provenance.authorType,
          await this.isIntentGoverned(coll.name),
        )
      : pinnedFields;

    const integrityFields = (await this.schemaService.getCompiled(collectionName))?.fields;
    const [row] = await runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      const [updated] = await tx
        .update(items)
        .set({
          data: encryptedFinal,
          status: finalStatus,
          sort: finalSort,
          pinnedFields: nextPinned,
          ...publicationStamps(rawRow, {
            status: finalStatus,
            dataChanged: !sameItemData(finalData, currentData),
            publishRequested: patch.status === 'published',
          }),
          dekWrapped: cryptoOut.wrappedDek ?? null,
          translationStatus: l10n.status,
          ...(effectiveWindow
            ? { publishAt: effectiveWindow.publishAt, unpublishAt: effectiveWindow.unpublishAt }
            : {}),
          userUpdated: this.deps.userId ?? null,
          updatedAt: new Date(),
          version: nextItemVersion(),
        })
        .where(
          and(
            scopeSite(items.siteId, this.deps.siteId),
            eq(items.collectionId, coll.id),
            eq(items.id, id),
            isNull(items.deletedAt),
            permClause,
            expectedVersions ? eq(items.version, rawRow.version) : undefined,
          ),
        )
        .returning();
      if (!updated) {
        throw expectedVersions
          ? preconditionFailed(id)
          : new ItemServiceError('UPDATE_FAILED', 'Failed to update item.');
      }
      // B240/B241 for the values this write changes: an untouched legacy
      // value (a duplicate, a reference to an item deleted since) does not
      // block an unrelated edit.
      const changed = Object.fromEntries(
        Object.entries(finalData).filter(([key, value]) => !sameItemData({ v: value }, { v: currentData[key] })),
      );
      await this.enforceIntegrity(tx, coll.id, collectionName, integrityFields, [{ id, data: changed }]);
      if (this.shouldSaveRevision()) await tx.insert(revisions).values({
        siteId: this.deps.siteId,
        collectionId: coll.id,
        itemId: id,
        delta: {
          before: rawRow.data as Record<string, unknown>,
          after: encryptedFinal,
          ...(l10n.locales.length ? { locales: l10n.locales } : {}),
        },
        userId: this.deps.userId ?? null,
        authorType: this.provenance.authorType,
        createdByRunId: this.provenance.runId ?? null,
        model: this.provenance.model ?? null,
        constitutionHash: this.provenance.constitutionHash ?? null,
        sources: this.provenance.sources ?? null,
        confidence: this.provenance.confidence ?? null,
        contributors: opts.revisionContributors?.length ? opts.revisionContributors : null,
      });
      await tx.insert(activity).values({
        siteId: this.deps.siteId,
        action: 'update',
        userId: this.deps.userId ?? null,
        collection: coll.name,
        itemId: id,
        payload: { patch },
      });
      const addedPins = nextPinned.filter((field) => !pinnedFields.includes(field));
      if (addedPins.length > 0) {
        await tx.insert(activity).values({
          siteId: this.deps.siteId,
          action: 'pin',
          userId: this.deps.userId ?? null,
          collection: coll.name,
          itemId: id,
          payload: { fields: addedPins },
        });
      }
      return [updated] as const;
    });

    if (!row) throw new ItemServiceError('UPDATE_FAILED', 'Failed to update item.');
    const storedData = row.data;
    row.data = await this.processCrypto(collectionName, row.data as Record<string, unknown>, 'decrypt', row.id, false, false, undefined, { dekWrapped: cryptoOut.wrappedDek ?? null });
    // Before any fan-out, as on create. A first publish is this write moving
    // `firstPublishedAt` from unset to set — not any save within a minute of it.
    await this.contentIntegrityGate(
      collectionName,
      row,
      rawRow.firstPublishedAt == null && row.firstPublishedAt != null,
    );
    await this.indexItem(collectionName, row.id, row.data as Record<string, unknown>, storedData, (row as { dekWrapped?: string | null }).dekWrapped);
    await this.publishRealtimeEvent(collectionName, 'update', row.id, {
      // The row rule reads the values as the write path saw them (decrypted).
      before: toRealtimeImage({ ...rawRow, data: currentData }),
      after: toRealtimeImage(row),
    });
    await this.dispatchFirebaseSync(collectionName, 'update', row.id, row.data as Record<string, unknown>);
    await this.dispatchFlowEvent(collectionName, 'update', row.id, row.data as Record<string, unknown>);
    await this.writeCdcEvent(
      collectionName,
      'update',
      row.id,
      row.data as Record<string, unknown>,
      [...new Set([
        ...Object.keys(patch.data ?? {}),
        ...Object.keys(hookPatch ?? {}),
        ...changedItemColumns(rawRow, row),
      ])],
    );
    // After hook — fire-and-forget.
    hooks?.dispatch('items.update.after', { collection: collectionName, item: row.data as Record<string, unknown>, itemId: row.id, userId: this.deps.userId ?? null, siteId: this.deps.siteId }).catch(() => {});
    await this.afterWriteInvalidation(collectionName);
    return this.readableWriteResult(collectionName, row);
  }

  /**
   * Validate a payload against the compiled schema. `context` is the full
   * record form-layout conditions read (#750) — the merged item on a PATCH.
   * A full (create) validation also applies the layout's hidden-value
   * policy to the returned data.
   */
  private async runValidation(
    collectionName: string,
    data: Record<string, unknown>,
    partial: boolean,
    context?: Record<string, unknown>,
    /** Stored data before an update — lets `allowClear: false` reject clearing (#751). */
    current?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    if (!compiled) return data;
    // B242: a create fills absent keys from `defaultValue` before validation,
    // so `required` + default works through the API as in the Studio form.
    if (!partial) data = applyFieldDefaults(compiled.fields, data);
    const layout = parseFormLayout(compiled.meta?.formLayout);
    // Dynamic zones (#748): resolve the block templates reachable from this
    // collection so each block validates against its own template schema.
    const blockTemplates = hasBlocksFields(compiled.fields)
      ? await resolveBlockTemplates(compiled.fields, (name) => this.schemaService.getCompiled(name))
      : undefined;
    const languages = await this.validationLanguages(compiled.fields, blockTemplates);
    const result = validateItem(compiled.fields, data, { partial, layout, context, current, blockTemplates, languages });
    if (!result.ok) {
      throw new ItemServiceError(
        'VALIDATION',
        result.issues.map((i) => `${i.field}: ${i.message}`).join('; '),
        400,
        result.issues.map((i) => ({ field: i.field, code: i.code, message: i.message, ...(i.locale ? { locale: i.locale } : {}) })),
      );
    }
    if (partial || !layout) return result.data;
    return applyHiddenValuePolicy(compiled.fields, result.data, layout).data;
  }

  /**
   * Per-language side of an item write (#1164 LM12). Refuses a change to a
   * translation in a language the principal's permission does not cover
   * (`403 LOCALE_FORBIDDEN`), and returns what the write records: the
   * languages it changed and the status map after it.
   */
  private async languageWrite(
    collectionName: string,
    perm: CompiledPermission | null,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
    currentStatus?: unknown,
    set?: ItemWriteOptions['translationStatus'],
  ): Promise<{ locales: string[]; status: TranslationStatusMap }> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    const changes = changedTranslations(compiled?.fields ?? [], before, after);
    const asked = (set ?? []).filter((entry) => !changes.some((c) => c.field === entry.field && c.language === entry.language));
    const forbidden = forbiddenLanguages([...changes, ...asked], perm?.locales);
    if (forbidden.length > 0) {
      throw new ItemServiceError(
        'LOCALE_FORBIDDEN',
        `You may not write ${forbidden.length === 1 ? 'the language' : 'the languages'} ${forbidden.map((code) => `"${code}"`).join(', ')} in "${collectionName}".`,
        403,
        [...changes, ...asked]
          .filter((change) => forbidden.includes(change.language))
          .map((change) => ({
            field: change.field,
            code: 'LOCALE_FORBIDDEN',
            locale: change.language,
            message: `Language "${change.language}" is not writable.`,
          })),
      );
    }
    return {
      locales: changedLanguages(changes),
      status: nextTranslationStatus((currentStatus ?? {}) as TranslationStatusMap, changes, set ?? []),
    };
  }

  /** Per-collection languages for the search document (#1164 LM7), read once per service. */
  private readonly searchLocalizations = new Map<string, Promise<SearchLocalization | null>>();

  private searchLocalization(collectionName: string): Promise<SearchLocalization | null> {
    let pending = this.searchLocalizations.get(collectionName);
    if (!pending) {
      pending = (async () => {
        try {
          const compiled = await this.schemaService.getCompiled(collectionName);
          if (!compiled) return null;
          return await searchLocalizationFor(this.deps.db, this.deps.siteId, compiled.fields, (name) => this.schemaService.getCompiled(name));
        } catch (err) {
          // The item is still indexed, without per-language fields, and the
          // languages are read again on the next write.
          this.searchLocalizations.delete(collectionName);
          console.error('[item-service] search languages unavailable; indexing without them', { collectionName, err: formatSafeError(err) });
          return null;
        }
      })();
      this.searchLocalizations.set(collectionName, pending);
    }
    return pending;
  }

  /**
   * The workflow status of an item's translations (#1164 LM12): per field and
   * language, one status per language, and the languages this principal may
   * write (`null` = all).
   */
  async translationStatus(collectionName: string, id: string): Promise<ItemTranslationStatus> {
    const coll = await this.resolveCollection(collectionName);
    const readPerm = await this.perm(collectionName, 'read');
    const [row] = await this.deps.db
      .select({ data: items.data, translationStatus: items.translationStatus })
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, id),
          isNull(items.deletedAt),
          this.permissions?.whereFor(readPerm) ?? undefined,
        ),
      )
      .limit(1);
    if (!row) throw new ItemServiceError('NOT_FOUND', 'Item not found.', 404);
    return this.translationStatusOfRow(collectionName, row.data as Record<string, unknown>, row.translationStatus);
  }

  private async translationStatusOfRow(collectionName: string, data: Record<string, unknown>, stored: unknown): Promise<ItemTranslationStatus> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    const languages = await siteLanguageCodes(this.deps.db, this.deps.siteId);
    const readable = await this.readableNames(collectionName);
    const fields = translationStatusView(
      (compiled?.fields ?? []).filter((field) => !readable || readable.has(field.name)),
      data,
      stored as TranslationStatusMap,
      languages,
    );
    // Without a permission service (internal callers) or with admin access there is no limit.
    const updatePerm = this.permissions ? await this.permissions.canAccess(collectionName, 'update').catch(() => null) : null;
    return {
      fields,
      languages: Object.fromEntries(languages.map((language) => [language, languageStatus(fields, language)])),
      writableLanguages: updatePerm?.locales ?? null,
    };
  }

  /**
   * Set the workflow status of an item's translations in one language (#1164
   * LM12). Needs `update` on the item and write access to the language. Only
   * values that exist are marked; the item's data and version do not change.
   */
  async setTranslationStatus(
    collectionName: string,
    id: string,
    input: { language: string; status: SettableTranslationStatus; fields?: string[] },
  ): Promise<ItemTranslationStatus> {
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, 'update');
    const where = and(
      scopeSite(items.siteId, this.deps.siteId),
      eq(items.collectionId, coll.id),
      eq(items.id, id),
      isNull(items.deletedAt),
      this.permissions?.whereFor(perm) ?? undefined,
    );
    const [row] = await this.deps.db.select({ data: items.data, translationStatus: items.translationStatus }).from(items).where(where).limit(1);
    if (!row) throw new ItemServiceError('NOT_FOUND', 'Item not found.', 404);
    const languages = await siteLanguageCodes(this.deps.db, this.deps.siteId);
    if (!languages.includes(input.language)) {
      throw new ItemServiceError('VALIDATION', `"${input.language}" is not a language of this site.`, 400);
    }
    if (forbiddenLanguages([{ language: input.language }], perm?.locales).length > 0) {
      throw new ItemServiceError('LOCALE_FORBIDDEN', `You may not write the language "${input.language}" in "${collectionName}".`, 403);
    }
    const compiled = await this.schemaService.getCompiled(collectionName);
    const data = row.data as Record<string, unknown>;
    const stored = row.translationStatus as TranslationStatusMap;
    const set = (compiled?.fields ?? [])
      .filter((field) => !input.fields || input.fields.includes(field.name))
      .filter((field) => translationStatusOf(stored, data, field.name, input.language) !== 'missing')
      .map((field) => ({ field: field.name, language: input.language, status: input.status }));
    const next = nextTranslationStatus(stored, [], set);
    await this.deps.db.update(items).set({ translationStatus: next }).where(where);
    return this.translationStatusOfRow(collectionName, data, next);
  }

  /**
   * Send a page of a collection's items to the search index again (#1164 LM7):
   * after the site's languages or fallback chains change, or for content
   * indexed before per-language search. Keyset-paged by id; call again with
   * `nextCursor` until it is `null`. Not permission-checked: the route is
   * for site admins. Soft-deleted items are skipped. `failed` counts the items
   * of the page the engine or the queue did not accept.
   */
  async reindexSearch(
    collectionName: string,
    opts: { cursor?: string | null; limit?: number } = {},
  ): Promise<{ indexed: number; failed?: number; nextCursor: string | null }> {
    const coll = await this.resolveCollection(collectionName);
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const rows = await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          isNull(items.deletedAt),
          opts.cursor ? gt(items.id, opts.cursor) : undefined,
        ),
      )
      .orderBy(asc(items.id))
      .limit(limit);
    let failed = 0;
    for (const row of rows) {
      // Not decrypted: encrypted fields are not part of the search document.
      const ok = await this.indexItem(collectionName, row.id, row.data as Record<string, unknown>, row.data, (row as { dekWrapped?: string | null }).dekWrapped);
      if (!ok) failed += 1;
    }
    return { indexed: rows.length - failed, ...(failed > 0 ? { failed } : {}), nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null };
  }

  /** Names of the collection's translatable fields (#1164 LM6). */
  private async translatableFieldNames(collectionName: string): Promise<Set<string>> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    return new Set((compiled?.fields ?? []).filter((f) => isTranslatableField(f)).map((f) => f.name));
  }

  /**
   * Replace each translatable value of `rows` by its value for `read`
   * (requested language, then the fallback chain), in place. Runs after
   * masking and decryption, so a field the caller cannot read stays absent.
   */
  private async flattenRows(collectionName: string, rows: ItemRow[], read: LocaleRead): Promise<void> {
    if (rows.length === 0) return;
    const compiled = await this.schemaService.getCompiled(collectionName);
    if (!compiled) return;
    const blockTemplates = hasBlocksFields(compiled.fields)
      ? await resolveBlockTemplates(compiled.fields, (name) => this.schemaService.getCompiled(name))
      : undefined;
    for (const row of rows) {
      const source = localeReadSource(compiled.fields, row.data as Record<string, unknown>, read, (row as { translationStatus?: unknown }).translationStatus);
      row.data = flattenTranslatable(compiled.fields, source, read, row.id, blockTemplates);
    }
  }

  /**
   * The site's languages, for validating translatable fields (#1164). Read
   * only when the collection, or a block it can hold, has such a field.
   */
  private async validationLanguages(
    fields: readonly CompiledField[],
    blockTemplates?: ReadonlyMap<string, CompiledField[]>,
  ): Promise<ValidationLanguages | undefined> {
    const anyTranslatable =
      fields.some((f) => isTranslatableField(f)) ||
      [...(blockTemplates?.values() ?? [])].some((template) => template.some((f) => isTranslatableField(f)));
    if (!anyTranslatable) return undefined;
    const registry = await readLanguageRegistry(this.deps.db, this.deps.siteId);
    return {
      defaultLanguage: registry.defaultLanguage,
      enabled: registry.languages.filter((l) => l.enabled).map((l) => l.code),
      known: registry.languages.map((l) => l.code),
    };
  }

  /**
   * B240/B241 inside a write transaction, after the rows are written: unique
   * values and m2o targets (same site, live). Plaintext values only.
   */
  private async enforceIntegrity(
    tx: Database,
    collectionId: string,
    collectionName: string,
    /** Resolved BEFORE the transaction: nothing here may wait for another pool connection. */
    fields: readonly CompiledField[] | undefined,
    entries: Array<{ id: string; data: Record<string, unknown> }>,
  ): Promise<void> {
    if (!fields) return;
    const scope = { siteId: this.deps.siteId, collectionId, collectionName, fields };
    try {
      await assertUniqueValues(tx, scope, entries);
      await assertManyToOneTargets(tx, scope, entries);
    } catch (err) {
      if (err instanceof ItemIntegrityError) {
        throw new ItemServiceError(err.code, err.message, err.status, [
          { field: err.field, code: err.code, message: err.message, ...(err.locale ? { locale: err.locale } : {}) },
        ]);
      }
      throw err;
    }
  }

  /** Drop stale values of fields hidden with `hiddenValue: 'clear'` (#750). */
  private async applyHiddenValues(
    collectionName: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    const layout = parseFormLayout(compiled?.meta?.formLayout);
    if (!compiled || !layout) return data;
    return applyHiddenValuePolicy(compiled.fields, data, layout).data;
  }

  async replace(
    collectionName: string,
    id: string,
    body: { data: Record<string, unknown>; status?: string; sort?: number },
    opts: ItemWriteOptions = {},
  ) {
    return this.patch(collectionName, id, { data: body.data, status: body.status, sort: body.sort }, opts, false);
  }

  async softDelete(collectionName: string, id: string) {
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, 'delete');
    const permClause = this.permissions?.whereFor(perm) ?? undefined;

    const [rawRow] = await this.deps.db
      .select({ id: items.id })
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, id),
          isNull(items.deletedAt),
          permClause,
        ),
      )
      .limit(1);
    if (!rawRow) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);

    // Before hook — extension can cancel by throwing.
    const hooks = await this.getHookDispatcher();
    await hooks?.dispatch('items.delete.before', {
      collection: collectionName,
      itemId: id,
      userId: this.deps.userId ?? null,
      siteId: this.deps.siteId,
    });

    const tree = parseTreeConfig(coll.meta);
    let cascaded: string[] = [];
    if (tree) {
      cascaded = await this.deleteTreeNode(coll.id, tree, id, permClause);
    } else {
      const [row] = await this.deps.db
        .update(items)
        .set({ deletedAt: new Date(), userUpdated: this.deps.userId ?? null, version: nextItemVersion() })
        .where(
          and(
            scopeSite(items.siteId, this.deps.siteId),
            eq(items.collectionId, coll.id),
            eq(items.id, id),
            isNull(items.deletedAt),
            permClause,
          ),
        )
        .returning({ id: items.id });
      if (!row) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
    }
    // The rows as they were, for the realtime row-rule decision (#353).
    const deletedImages = await this.loadRealtimeImages(coll.id, [id, ...cascaded]);
    // Descendants removed by a `cascade` tree delete get the same side effects.
    for (const childId of cascaded) {
      await this.writeActivity('delete', coll.name, childId, { cascadedFrom: id });
      await this.deindexItem(collectionName, childId);
      await this.publishRealtimeEvent(collectionName, 'delete', childId, { before: deletedImages.get(childId) });
      await this.writeCdcEvent(collectionName, 'delete', childId, null);
    }
    await this.writeActivity('delete', coll.name, id, {});
    await this.deindexItem(collectionName, id);
    await this.publishRealtimeEvent(collectionName, 'delete', id, { before: deletedImages.get(id) });
    await this.dispatchFirebaseSync(collectionName, 'delete', id, {});
    await this.dispatchFlowEvent(collectionName, 'delete', id, {});
    await this.writeCdcEvent(collectionName, 'delete', id, null);
    // After hook — fire-and-forget.
    hooks?.dispatch('items.delete.after', { collection: collectionName, itemId: id, userId: this.deps.userId ?? null, siteId: this.deps.siteId }).catch(() => {});
    await this.afterWriteInvalidation(collectionName);
    return { ok: true } as const;
  }

  // ---------- Hierarchical collections (#749) ----------

  private requireTree(coll: { meta: unknown; name: string }): TreeConfig {
    const tree = parseTreeConfig(coll.meta);
    if (!tree) {
      throw new ItemServiceError('TREE_NOT_ENABLED', `Collection "${coll.name}" is not a tree collection.`, 400);
    }
    return tree;
  }

  /**
   * Tree read scope for {@link list}. The anchor (parent / node) must be
   * readable under the caller's row rules — otherwise 404, the same answer as
   * for an id that does not exist, so hidden items cannot be probed. Every row
   * returned additionally passes the read rule in `list` itself; a hidden
   * ancestor is therefore simply absent from an `ancestors` answer, and a
   * readable row's `parentId` / `path` are the only trace of hidden ids
   * (opaque structural ids, never data).
   */
  private async treeListScope(
    coll: { id: string; name: string; meta: unknown },
    readClause: SQL | undefined,
    query: TreeQuery,
  ): Promise<{ where: SQL | undefined; order: SQL[] }> {
    this.requireTree(coll);
    const siblingOrder = [asc(items.sort), asc(items.createdAt), asc(items.id)];
    const anchorId = query.mode === 'ancestors' ? query.node : query.parent;
    if (anchorId === null) {
      return query.mode === 'children'
        ? { where: isNull(items.parentId), order: siblingOrder }
        : { where: undefined, order: [asc(depthExpression()), ...siblingOrder] };
    }
    const [anchor] = await this.deps.db
      .select({ id: items.id, path: items.path })
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, anchorId),
          isNull(items.deletedAt),
          readClause,
        ),
      )
      .limit(1);
    if (!anchor) throw new ItemServiceError('NOT_FOUND', `Item "${anchorId}" not found.`, 404);
    const anchorPath = effectivePath(anchor);
    if (query.mode === 'children') {
      return { where: eq(items.parentId, anchor.id), order: siblingOrder };
    }
    if (query.mode === 'subtree') {
      return {
        where: and(pathPrefixClause(anchorPath), ne(items.id, anchor.id)),
        order: [asc(depthExpression()), ...siblingOrder],
      };
    }
    const ancestorIds = pathSegments(anchorPath).slice(0, -1);
    return {
      where: ancestorIds.length ? inArray(items.id, ancestorIds) : sql`false`,
      order: [asc(depthExpression())],
    };
  }

  /**
   * Resolve parent/path/sort for a new tree item. Runs inside the create
   * transaction under the tree lock, so the parent's path cannot change
   * between this read and the insert.
   */
  private async placeNewTreeItem(
    tx: SiteTransaction,
    collectionId: string,
    tree: TreeConfig,
    recordId: string,
    opts: { parentId: string | null; sort?: number; parentReadClause?: SQL },
  ): Promise<{ parentId: string | null; path: string; sort: number }> {
    await tx.execute(treeLockSql(this.deps.siteId, collectionId));
    let parentPath: string | null = null;
    if (opts.parentId) {
      const [parent] = await tx
        .select({ id: items.id, path: items.path })
        .from(items)
        .where(
          and(
            scopeSite(items.siteId, this.deps.siteId),
            eq(items.collectionId, collectionId),
            eq(items.id, opts.parentId),
            isNull(items.deletedAt),
            opts.parentReadClause,
          ),
        )
        .limit(1);
      if (!parent) {
        throw new ItemServiceError('PARENT_NOT_FOUND', `Parent item "${opts.parentId}" not found.`, 404);
      }
      parentPath = effectivePath(parent);
    }
    let path: string;
    try {
      path = pathFor(parentPath, recordId);
    } catch (err) {
      throw new ItemServiceError('TREE_INVALID_ID', (err as Error).message, 400);
    }
    if (depthOf(path) > tree.maxDepth) {
      throw new ItemServiceError('TREE_MAX_DEPTH', `Tree depth would exceed ${tree.maxDepth}.`, 409);
    }
    let sort = opts.sort;
    if (sort === undefined) {
      const [last] = await tx
        .select({ max: sql<number | null>`max(${items.sort})` })
        .from(items)
        .where(
          and(
            scopeSite(items.siteId, this.deps.siteId),
            eq(items.collectionId, collectionId),
            opts.parentId ? eq(items.parentId, opts.parentId) : isNull(items.parentId),
            isNull(items.deletedAt),
          ),
        );
      sort = last?.max === null || last?.max === undefined ? 0 : Number(last.max) + 1;
    }
    return { parentId: opts.parentId, path, sort };
  }

  /**
   * Move an item (and its whole subtree) under `parentId` (null = root),
   * optionally at `position` among its new siblings (0-based; siblings are
   * renumbered 0..n-1 — their `sort` is the only column touched). Without
   * `position` the item keeps its `sort` when the parent is unchanged and is
   * appended otherwise.
   *
   * Requires `update` on the moved item (row rule) and `read` on the new
   * parent. One transaction under the per-collection tree lock: the cycle
   * check, the depth check and the descendant path rewrite see one consistent
   * tree, and concurrent moves are serialised.
   */
  async move(
    collectionName: string,
    id: string,
    input: { parentId: string | null; position?: number },
  ): Promise<{ id: string; parentId: string | null; path: string; sort: number }> {
    const coll = await this.resolveCollection(collectionName);
    const tree = this.requireTree(coll);
    const perm = await this.perm(collectionName, 'update');
    const updateClause = this.permissions?.whereFor(perm) ?? undefined;
    const readClause = input.parentId
      ? this.permissions?.whereFor(await this.perm(collectionName, 'read')) ?? undefined
      : undefined;
    if (input.position !== undefined) {
      // Reordering writes `sort`; a field whitelist that excludes it refuses.
      assertWritablePermissionFields(perm, await this.getKnownWritableFields(collectionName), {}, { sort: input.position });
    }
    if (input.parentId === id) {
      throw new ItemServiceError('TREE_CYCLE', 'An item cannot be moved under itself.', 409);
    }

    const result = await runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      await tx.execute(treeLockSql(this.deps.siteId, coll.id));
      const scope = and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, coll.id));
      const [node] = await tx
        .select({ id: items.id, parentId: items.parentId, path: items.path, sort: items.sort })
        .from(items)
        .where(and(scope, eq(items.id, id), isNull(items.deletedAt), updateClause))
        .limit(1);
      if (!node) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
      const oldPath = effectivePath(node);

      let parentPath: string | null = null;
      if (input.parentId) {
        const [parent] = await tx
          .select({ id: items.id, path: items.path })
          .from(items)
          .where(and(scope, eq(items.id, input.parentId), isNull(items.deletedAt), readClause))
          .limit(1);
        if (!parent) {
          throw new ItemServiceError('PARENT_NOT_FOUND', `Parent item "${input.parentId}" not found.`, 404);
        }
        parentPath = effectivePath(parent);
        if (isSelfOrDescendant(parentPath, oldPath)) {
          throw new ItemServiceError('TREE_CYCLE', 'An item cannot be moved under its own descendant.', 409);
        }
      }
      let newPath: string;
      try {
        newPath = pathFor(parentPath, id);
      } catch (err) {
        throw new ItemServiceError('TREE_INVALID_ID', (err as Error).message, 400);
      }

      // Depth: the deepest live descendant moves by the same offset.
      const [deepest] = await tx
        .select({ depth: sql<number | null>`max(${depthExpression()})` })
        .from(items)
        .where(and(scope, pathPrefixClause(oldPath), isNull(items.deletedAt)));
      const height = Math.max(0, Number(deepest?.depth ?? depthOf(oldPath)) - depthOf(oldPath));
      if (depthOf(newPath) + height > tree.maxDepth) {
        throw new ItemServiceError('TREE_MAX_DEPTH', `Tree depth would exceed ${tree.maxDepth}.`, 409);
      }

      if (newPath !== oldPath) {
        // Soft-deleted descendants are rebased too, so a later restore stays consistent.
        await tx
          .update(items)
          .set({ path: sql`${newPath} || substr(${items.path}, ${oldPath.length + 1})` })
          .where(and(scope, pathPrefixClause(oldPath), ne(items.id, id)));
      }

      const sameParent = (node.parentId ?? null) === (input.parentId ?? null);
      let sort = node.sort;
      if (input.position !== undefined || !sameParent) {
        const siblings = await tx
          .select({ id: items.id, sort: items.sort })
          .from(items)
          .where(
            and(
              scope,
              input.parentId ? eq(items.parentId, input.parentId) : isNull(items.parentId),
              isNull(items.deletedAt),
              ne(items.id, id),
            ),
          )
          .orderBy(asc(items.sort), asc(items.createdAt), asc(items.id));
        if (input.position === undefined) {
          sort = siblings.reduce((max, s) => Math.max(max, s.sort + 1), 0);
        } else {
          const placed = renumberSiblings(siblings, id, input.position);
          const current = new Map(siblings.map((s) => [s.id, s.sort]));
          for (const entry of placed) {
            if (entry.id === id) {
              sort = entry.sort;
            } else if (current.get(entry.id) !== entry.sort) {
              await tx.update(items).set({ sort: entry.sort }).where(and(scope, eq(items.id, entry.id)));
            }
          }
        }
      }

      const [moved] = await tx
        .update(items)
        .set({
          parentId: input.parentId,
          path: newPath,
          sort,
          userUpdated: this.deps.userId ?? null,
          updatedAt: new Date(),
          // The moved item itself changed; descendants' path rebase and
          // siblings' sort renumbering above are structural side effects and
          // keep their versions, so an edit elsewhere in the tree does not
          // fail an unrelated If-Match.
          version: nextItemVersion(),
        })
        .where(and(scope, eq(items.id, id)))
        .returning({ id: items.id, parentId: items.parentId, sort: items.sort });
      if (!moved) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
      return { from: node.parentId ?? null, path: newPath, moved };
    });

    await this.writeActivity('update', coll.name, id, {
      move: { from: result.from, to: input.parentId, position: input.position ?? null },
    });
    // A move changes position only, so one image stands for both sides of the
    // row-rule decision (#353).
    const movedImage = (await this.loadRealtimeImages(coll.id, [id])).get(id);
    await this.publishRealtimeEvent(collectionName, 'update', id, { before: movedImage, after: movedImage });
    await this.writeCdcEvent(collectionName, 'update', id, null, ['parent_id', 'path', 'sort']);
    await this.afterWriteInvalidation(collectionName);
    return {
      id: result.moved.id,
      parentId: result.moved.parentId ?? null,
      path: result.path,
      sort: result.moved.sort,
    };
  }

  /**
   * Soft-delete a tree node per the collection's `onDelete` policy. Returns
   * the ids of descendants removed by `cascade` (empty otherwise).
   *  - `restrict` (default): refuse with 409 while live descendants exist.
   *  - `cascade`: delete the whole live subtree; every descendant must pass
   *    the caller's delete rule, or nothing is deleted (403).
   *  - `reparent`: children move up to the deleted item's parent; descendant
   *    paths drop the deleted segment.
   */
  private async deleteTreeNode(
    collectionId: string,
    tree: TreeConfig,
    id: string,
    deleteClause: SQL | undefined,
  ): Promise<string[]> {
    return runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      await tx.execute(treeLockSql(this.deps.siteId, collectionId));
      const scope = and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, collectionId));
      const [node] = await tx
        .select({ id: items.id, parentId: items.parentId, path: items.path })
        .from(items)
        .where(and(scope, eq(items.id, id), isNull(items.deletedAt), deleteClause))
        .limit(1);
      if (!node) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
      const nodePath = effectivePath(node);
      const descendants = await tx
        .select({ id: items.id })
        .from(items)
        .where(and(scope, pathPrefixClause(nodePath), ne(items.id, id), isNull(items.deletedAt)));
      const now = new Date();
      const userUpdated = this.deps.userId ?? null;
      let cascaded: string[] = [];
      if (descendants.length > 0) {
        if (tree.onDelete === 'restrict') {
          throw new ItemServiceError(
            'TREE_HAS_CHILDREN',
            `Item "${id}" has ${descendants.length} descendant(s); move or delete them first.`,
            409,
          );
        }
        if (tree.onDelete === 'cascade') {
          cascaded = descendants.map((d) => d.id);
          if (deleteClause) {
            const [allowed] = await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(items)
              .where(and(scope, inArray(items.id, cascaded), isNull(items.deletedAt), deleteClause));
            if (Number(allowed?.n ?? 0) !== cascaded.length) {
              throw new ItemServiceError(
                'FORBIDDEN',
                'Cascade delete would remove descendants you are not allowed to delete.',
                403,
              );
            }
          }
          await tx
            .update(items)
            .set({ deletedAt: now, userUpdated, version: nextItemVersion() })
            .where(and(scope, inArray(items.id, cascaded)));
        } else {
          const upPath = parentPathOf(nodePath);
          await tx
            .update(items)
            .set({ parentId: node.parentId ?? null })
            .where(and(scope, eq(items.parentId, id)));
          await tx
            .update(items)
            .set({ path: sql`${upPath} || substr(${items.path}, ${nodePath.length + 1})` })
            .where(and(scope, pathPrefixClause(nodePath), ne(items.id, id)));
        }
      }
      const [row] = await tx
        .update(items)
        .set({ deletedAt: now, userUpdated, version: nextItemVersion() })
        .where(and(scope, eq(items.id, id), isNull(items.deletedAt), deleteClause))
        .returning({ id: items.id });
      if (!row) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
      return cascaded;
    });
  }

  /**
   * Collect and decrypt every item matching a subject filter for a SAR export
   * (Req 13). Decrypts internally (admin scope) but forces field-access
   * auditing of pii/phi reads (Req 13.2), and includes latest-revision
   * provenance (Req 13.3). Site-scoped (Req 13.4).
   */
  async exportSubject(
    collectionName: string,
    filter: Record<string, unknown>,
  ): Promise<{ records: Array<Record<string, unknown>>; count: number }> {
    const coll = await this.resolveCollection(collectionName);
    const rows = await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          isNull(items.deletedAt),
          sql`${items.data} @> ${JSON.stringify(filter)}::jsonb`,
        ),
      );

    const records: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const data = await this.processCrypto(
        collectionName,
        row.data as Record<string, unknown>,
        'decrypt',
        row.id,
        true, // internal: bypass the read_decrypted perm gate (admin SAR)
        false,
        true, // force field-access audit (Req 13.2)
        { dekWrapped: (row as Record<string, unknown>).dekWrapped as string | null },
      );
      const [rev] = await this.deps.db
        .select({
          authorType: revisions.authorType,
          model: revisions.model,
          sources: revisions.sources,
          createdAt: revisions.createdAt,
        })
        .from(revisions)
        .where(and(scopeSite(revisions.siteId, this.deps.siteId), eq(revisions.itemId, row.id)))
        .orderBy(desc(revisions.createdAt))
        .limit(1);
      records.push({
        id: row.id,
        collection: collectionName,
        status: row.status,
        data,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        provenance: rev ?? null,
      });
    }
    return { records, count: records.length };
  }

  /**
   * Permanently remove an item and (via FK cascade) its revisions (Req 11.2).
   * Used by erasure/retention — bypasses soft-delete. Audit trails in
   * `audit_log` / `field_access_log` are intentionally NOT cascaded (Req 11.3).
   * Returns true when a row was removed. With `searchRemoval` (erasure and
   * retention) the outcome of removing the search document is recorded in it.
   */
  async hardDelete(collectionName: string, id: string, searchRemoval?: SearchRemovalReport): Promise<boolean> {
    const coll = await this.resolveCollection(collectionName);
    const deleted = await this.deps.db
      .delete(items)
      .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, coll.id), eq(items.id, id)))
      .returning({ id: items.id });
    if (deleted.length === 0) return false;
    if (searchRemoval) await removeFromSearch(this.deps, collectionName, id, searchRemoval);
    else await this.deindexItem(collectionName, id);
    await this.writeCdcEvent(collectionName, 'delete', id, null);
    return true;
  }

  /**
   * Crypto-shred a record by destroying its wrapped DEK (Req 11.2, envelope
   * mode). The row remains but its ciphertext becomes unrecoverable. The search
   * document was built from the decrypted values, so it is removed too.
   */
  async cryptoShred(
    collectionName: string,
    id: string,
    searchRemoval: SearchRemovalReport = newSearchRemovalReport(),
  ): Promise<boolean> {
    const coll = await this.resolveCollection(collectionName);
    const updated = await this.deps.db
      .update(items)
      .set({ dekWrapped: null, updatedAt: new Date(), version: nextItemVersion() })
      .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, coll.id), eq(items.id, id)))
      .returning({ id: items.id });
    if (updated.length === 0) return false;
    await removeFromSearch(this.deps, collectionName, id, searchRemoval);
    // Its content is gone for good, so a consumer has to drop its copy as well.
    await this.writeCdcEvent(collectionName, 'delete', id, null);
    return true;
  }

  /**
   * Remove the search documents of `ids` again after a removal that was not
   * confirmed. With `keepLive`, an id that names an item again is left alone:
   * its document is the current one.
   */
  async retrySearchRemoval(
    collectionName: string,
    ids: readonly string[],
    opts: { keepLive: boolean },
  ): Promise<SearchRemovalReport> {
    const report = newSearchRemovalReport();
    // In this collection: the same id elsewhere belongs to another index.
    const skip = opts.keepLive ? await liveItemIds(this.deps.db, this.deps.siteId, collectionName, ids) : new Set<string>();
    for (const id of ids) if (!skip.has(id)) await removeFromSearch(this.deps, collectionName, id, report);
    return report;
  }

  async bulk(
    collectionName: string,
    op: 'create' | 'update' | 'delete',
    payload: Array<Record<string, unknown>>,
    opts?: { bulkMax?: number },
  ) {
    const max = opts?.bulkMax ?? bulkMaxItems();
    if (payload.length > max) {
      throw new ItemServiceError(
        'BULK_TOO_LARGE',
        `Bulk batch exceeds limit of ${max} items.`,
        413,
      );
    }
    if (op === 'delete' || payload.length === 0 || this.retrievalBatch) {
      return this.bulkOps(collectionName, op, payload);
    }
    this.retrievalBatch = new Map();
    try {
      return await this.bulkOps(collectionName, op, payload);
    } finally {
      const batch = this.retrievalBatch;
      this.retrievalBatch = null;
      await this.enqueueRetrievalBatch(batch);
    }
  }

  private async bulkOps(
    collectionName: string,
    op: 'create' | 'update' | 'delete',
    payload: Array<Record<string, unknown>>,
  ) {
    if (op === 'create' && payload.length > 0) {
      return this.bulkCreate(collectionName, payload);
    }

    const out: unknown[] = [];
    for (const entry of payload) {
      if (op === 'update') {
        const id = entry.id as string;
        out.push(await this.patch(collectionName, id, { data: entry as Record<string, unknown> }));
      } else {
        const id = entry.id as string;
        out.push(await this.softDelete(collectionName, id));
      }
    }
    return out;
  }

  /**
   * Bulk create with chunked multi-row INSERT inside one transaction; side
   * effects run once after commit (high-load Req 16.4).
   */
  private async bulkCreate(
    collectionName: string,
    payload: Array<Record<string, unknown>>,
  ) {
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, 'create');
    const knownFields = await this.getKnownWritableFields(collectionName);

    type Prepared = {
      /** Languages this item's translations are written in (#1164 LM12). */
      locales: string[];
      recordId: string;
      encryptedData: Record<string, unknown>;
      status: string;
      sort: number;
      publishAt: Date | null;
      unpublishAt: Date | null;
      wrappedDek: string | null;
      rawData: Record<string, unknown>;
    };
    const prepared: Prepared[] = [];

    for (const entry of payload) {
      const primaryKey = resolvePrimaryKey(
        {
          field: coll.primaryKeyField,
          type: coll.primaryKeyType,
          storageMode: coll.storageMode,
        },
        entry ?? {},
      );
      const withPresets = this.permissions?.applyPresets(perm, entry ?? {}) ?? entry ?? {};
      const status = 'draft';
      const sort = 0;
      assertWritablePermissionFields(perm, knownFields, withPresets, { status, sort });
      const data = await this.runValidation(collectionName, withPresets, false);
      const recordId = primaryKey.id ?? nanoid();
      const { publishAt, unpublishAt } = normalizePublishWindow(null, null);
      const cryptoOut: CryptoRecordOpts = {};
      const encryptedData = await this.processCrypto(
        collectionName,
        data,
        'encrypt',
        recordId,
        true,
        false,
        undefined,
        cryptoOut,
      );
      if (primaryKey.id) {
        await this.assertItemIdAvailable(primaryKey.id);
      }
      const l10n = await this.languageWrite(collectionName, perm, null, data);
      prepared.push({
        locales: l10n.locales,
        recordId,
        encryptedData,
        status,
        sort,
        publishAt,
        unpublishAt,
        wrappedDek: cryptoOut.wrappedDek ?? null,
        rawData: data,
      });
    }

    const integrityFields = (await this.schemaService.getCompiled(collectionName))?.fields;
    const rows = await runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      const inserted: ItemRow[] = [];
      for (let i = 0; i < prepared.length; i += BULK_INSERT_CHUNK) {
        const chunk = prepared.slice(i, i + BULK_INSERT_CHUNK);
        const itemRows = await tx
          .insert(items)
          .values(
            chunk.map((p) => ({
              id: p.recordId,
              siteId: this.deps.siteId,
              collectionId: coll.id,
              data: p.encryptedData,
              status: p.status,
              sort: p.sort,
              publishAt: p.publishAt,
              unpublishAt: p.unpublishAt,
              dekWrapped: p.wrappedDek,
              userCreated: this.deps.userId ?? null,
              userUpdated: this.deps.userId ?? null,
            })),
          )
          .returning();
        inserted.push(...(itemRows as ItemRow[]));

        await tx.insert(revisions).values(
          chunk.map((p) => ({
            siteId: this.deps.siteId,
            collectionId: coll.id,
            itemId: p.recordId,
            delta: { before: null, after: p.encryptedData, ...(p.locales.length ? { locales: p.locales } : {}) },
            userId: this.deps.userId ?? null,
            authorType: this.provenance.authorType,
            createdByRunId: this.provenance.runId ?? null,
            model: this.provenance.model ?? null,
            constitutionHash: this.provenance.constitutionHash ?? null,
            sources: this.provenance.sources ?? null,
            confidence: this.provenance.confidence ?? null,
          })),
        );
        await tx.insert(activity).values(
          chunk.map((p) => ({
            siteId: this.deps.siteId,
            action: 'create',
            userId: this.deps.userId ?? null,
            collection: coll.name,
            itemId: p.recordId,
            payload: { data: p.rawData },
          })),
        );
      }
      await this.enforceIntegrity(tx, coll.id, collectionName, integrityFields, prepared.map((p) => ({ id: p.recordId, data: p.rawData })));
      return inserted;
    }).catch((err: unknown) => {
      throw itemIdConflict(err, null) ?? err;
    });

    for (const row of rows) {
      const storedData = row.data;
      const decrypted = await this.processCrypto(
        collectionName,
        row.data as Record<string, unknown>,
        'decrypt',
        row.id,
        false,
        false,
      );
      row.data = decrypted;
      await this.indexItem(collectionName, row.id, decrypted, storedData, (row as { dekWrapped?: string | null }).dekWrapped);
      await this.publishRealtimeEvent(collectionName, 'create', row.id, { after: toRealtimeImage(row) });
      await this.dispatchFirebaseSync(collectionName, 'create', row.id, decrypted);
      await this.dispatchFlowEvent(collectionName, 'create', row.id, decrypted);
      await this.writeCdcEvent(collectionName, 'create', row.id, decrypted);
    }
    await this.afterWriteInvalidation(collectionName);
    // No item-id tombstone to forget: `negativeItemKey` was removed because
    // nothing ever writes `neg:{site}:item:*` — item-by-id reads all sit behind
    // auth and Req 19.8 forbids serving a tombstone to a credentialed request.
    // In `bulk()` the dead call was also one Redis DEL *per row*, so a 500-row
    // insert spent 500 round-trips deleting keys that never existed.
    return this.readableWriteResults(collectionName, rows);
  }

  /**
   * Revision history of an item. With a principal, requires `read` on the
   * item itself (row rule included; a trashed item's history stays readable)
   * and field-masks each snapshot, so history never shows more than the item.
   */
  async listRevisions(collectionName: string, itemId: string) {
    const coll = await this.resolveCollection(collectionName);
    if (this.permissions) await this.assertItemAccess(collectionName, itemId, 'read', { includeDeleted: true });
    const rows = await this.deps.db
      .select()
      .from(revisions)
      .where(
        and(
          scopeSite(revisions.siteId, this.deps.siteId),
          eq(revisions.collectionId, coll.id),
          eq(revisions.itemId, itemId),
        ),
      )
      .orderBy(desc(revisions.createdAt));
    if (!this.permissions) return rows;
    return Promise.all(rows.map(async (row) => ({ ...row, delta: await this.maskRevisionDelta(collectionName, row.delta) })));
  }

  /** Field-mask the `before` / `after` snapshots of a revision delta. */
  private async maskRevisionDelta(collectionName: string, delta: unknown): Promise<unknown> {
    if (!delta || typeof delta !== 'object') return delta;
    const out: Record<string, unknown> = { ...(delta as Record<string, unknown>) };
    for (const key of ['before', 'after'] as const) {
      const snap = out[key];
      if (snap && typeof snap === 'object' && !Array.isArray(snap)) {
        out[key] = await this.maskForRead(collectionName, snap as Record<string, unknown>);
      }
    }
    return out;
  }

  async revertRevision(collectionName: string, itemId: string, revisionId: string) {
    const [rev] = await this.deps.db
      .select()
      .from(revisions)
      .where(
        and(
          scopeSite(revisions.siteId, this.deps.siteId),
          eq(revisions.id, revisionId),
          eq(revisions.itemId, itemId),
        ),
      )
      .limit(1);
    if (!rev) throw new ItemServiceError('NOT_FOUND', 'Revision not found.', 404);

    const snapshot = (rev.delta as { after?: Record<string, unknown> }).after ?? {};
    return this.replace(collectionName, itemId, { data: snapshot });
  }

  /**
   * Compare two snapshots of an item (#686): a revision's `after`, the empty
   * state (`from: null`) or the live item (`to: 'current'`). Requires `read`
   * on the item; values are decrypted and masked with the caller's field
   * permissions exactly like a normal read, so a diff never shows more than
   * the item itself would.
   */
  async compareRevisions(
    collectionName: string,
    itemId: string,
    from: string | null,
    to: string | 'current',
  ): Promise<RevisionComparison> {
    const coll = await this.resolveCollection(collectionName);
    const current = (await this.detail(collectionName, itemId)) as ItemRow;
    const [raw] = await this.deps.db
      .select({ dekWrapped: items.dekWrapped })
      .from(items)
      .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, coll.id), eq(items.id, itemId)))
      .limit(1);
    const dekWrapped = raw?.dekWrapped ?? null;
    const load = async (revisionId: string) => {
      const [rev] = await this.deps.db
        .select()
        .from(revisions)
        .where(
          and(
            scopeSite(revisions.siteId, this.deps.siteId),
            eq(revisions.collectionId, coll.id),
            eq(revisions.itemId, itemId),
            eq(revisions.id, revisionId),
          ),
        )
        .limit(1);
      if (!rev) throw new ItemServiceError('NOT_FOUND', `Revision "${revisionId}" not found.`, 404);
      const snapshot = (rev.delta as { after?: Record<string, unknown> } | null)?.after ?? {};
      const decrypted = await this.processCrypto(collectionName, snapshot, 'decrypt', itemId, false, true, undefined, {
        dekWrapped,
      });
      return {
        meta: {
          id: rev.id,
          createdAt: rev.createdAt,
          userId: rev.userId,
          authorType: rev.authorType,
          staged: rev.staged,
        } satisfies RevisionRef,
        data: await this.maskForRead(collectionName, decrypted),
      };
    };
    const left = from === null ? { meta: null, data: {} } : await load(from);
    const right = to === 'current' ? { meta: 'current' as const, data: current.data ?? {} } : await load(to);
    return {
      from: left.meta,
      to: right.meta,
      before: left.data,
      after: right.data,
      changes: diffFields(left.data, right.data),
    };
  }

  /**
   * Restore some fields (or, with no `fields`, every field) of an item from a
   * revision's snapshot (#686). Goes through `patch`, so validation, pins,
   * hooks and permissions apply and a new revision with this caller's
   * provenance is written. A requested field absent from the snapshot is
   * restored as `null` (it did not exist then).
   */
  async restoreRevisionFields(
    collectionName: string,
    itemId: string,
    revisionId: string,
    fields?: string[],
  ): Promise<ItemRow> {
    const comparison = await this.compareRevisions(collectionName, itemId, revisionId, 'current');
    const snapshot = comparison.before;
    const keys = fields && fields.length > 0 ? fields : Object.keys(snapshot);
    const known = new Set(await this.getKnownWritableFields(collectionName));
    const unknown = keys.filter((k) => !known.has(k));
    if (unknown.length > 0) {
      throw new ItemServiceError('UNKNOWN_FIELD', `Unknown field(s): ${unknown.join(', ')}.`, 400);
    }
    const data: Record<string, unknown> = {};
    for (const key of keys) data[key] = key in snapshot ? snapshot[key] : null;
    return (await this.patch(collectionName, itemId, { data }, {}, false)) as ItemRow;
  }

  /**
   * Assert the active principal may `action` this specific item: the
   * collection-level grant AND the item-level permission rule must match a
   * live row. Throws FORBIDDEN (403) / NOT_FOUND (404) like `detail`/`patch`.
   * Used by side stores keyed by item (content versions) that never go
   * through the CRUD path themselves.
   */
  async assertItemAccess(
    collectionName: string,
    id: string,
    action: 'read' | 'update',
    opts: { includeDeleted?: boolean } = {},
  ): Promise<void> {
    const perm = await this.perm(collectionName, action);
    const permClause = this.permissions?.whereFor(perm) ?? undefined;
    const coll = await this.resolveCollection(collectionName);
    const [row] = await this.deps.db
      .select({ id: items.id })
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, id),
          opts.includeDeleted ? undefined : isNull(items.deletedAt),
          permClause,
        ),
      )
      .limit(1);
    if (!row) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
  }

  /**
   * Whether the caller's rights are unlimited: a site administrator, or a system
   * service with no principal at all. `appAccess` is null for the latter.
   */
  async principalAccess(): Promise<{ unlimited: boolean; appAccess: boolean | null }> {
    if (!this.permissions) return { unlimited: true, appAccess: null };
    const bundle = await this.permissions.bundle();
    return { unlimited: bundle.admin, appAccess: bundle.appAccess };
  }

  /**
   * Refuse what {@link patch} would refuse this caller, without writing: the
   * `update` grant, its row rule, its field list (`status` included when the
   * patch sets it) and its validation of the resulting item. For services that
   * change an item themselves or on somebody's behalf later (editorial
   * transitions, content releases).
   */
  async assertMayPatch(
    collectionName: string,
    id: string,
    patch: { data?: Record<string, unknown>; status?: string },
    opts: { includeDeleted?: boolean } = {},
  ): Promise<void> {
    const perm = await this.perm(collectionName, 'update');
    const coll = await this.resolveCollection(collectionName);
    assertWritablePermissionFields(perm, await this.getKnownWritableFields(collectionName), patch.data ?? {}, {
      status: patch.status,
    });
    const [row] = await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, coll.id),
          eq(items.id, id),
          opts.includeDeleted ? undefined : isNull(items.deletedAt),
          this.permissions?.whereFor(perm) ?? undefined,
        ),
      )
      .limit(1);
    if (!row) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
    if (!perm || !Object.keys(perm.validation).length) return;
    const current = await this.processCrypto(collectionName, row.data as Record<string, unknown>, 'decrypt', id, true, false, undefined, { dekWrapped: row.dekWrapped });
    this.assertPermissionValidation(perm, buildPermissionSnapshot({
      id: row.id,
      data: { ...current, ...patch.data },
      status: patch.status ?? row.status,
      sort: row.sort,
      userCreated: row.userCreated,
      userUpdated: this.deps.userId ?? null,
      createdAt: row.createdAt,
      updatedAt: new Date(),
    }));
  }

  /**
   * The rows of the `items` table the caller may read, across every collection,
   * as a WHERE term for a query that joins `items`: each collection's `read`
   * grant with its row rule. `undefined` = no limit.
   */
  async readableItemsWhere(): Promise<SQL | undefined> {
    const permissions = this.permissions;
    if (!permissions || (await permissions.bundle()).admin) return undefined;
    const rows = await this.deps.db
      .select({ id: collections.id, name: collections.name })
      .from(collections)
      .where(scopeSite(collections.siteId, this.deps.siteId));
    const terms: SQL[] = [];
    for (const { id, name } of rows) {
      const perm = await permissions.canAccess(name, 'read');
      if (perm) terms.push(and(eq(items.collectionId, id), permissions.whereFor(perm))!);
    }
    return or(...terms) ?? sql`false`;
  }

  /**
   * What a write may answer with: the written row, holding only the values the
   * caller could read back with {@link detail}. No `read` grant, or a row the
   * caller's `read` rule does not match after the write, leaves `data` empty.
   * The structural columns (id, status, version…) stay, because the caller
   * needs them for the next conditional write.
   *
   * Returns copies: the after-hooks still hold the original rows.
   */
  private async readableWriteResults<T extends { id: string; data: unknown }>(
    collectionName: string,
    rows: T[],
  ): Promise<T[]> {
    if (!this.permissions || rows.length === 0) return rows;
    const perm = await this.permissions.canAccess(collectionName, 'read');
    if (!perm) return rows.map((row) => ({ ...row, data: {} }));
    let readable: Set<string> | null = null;
    if (perm.rule) {
      readable = new Set();
      const ids = rows.map((row) => row.id);
      for (let i = 0; i < ids.length; i += BULK_INSERT_CHUNK) {
        const found = await this.deps.db
          .select({ id: items.id })
          .from(items)
          .where(
            and(
              scopeSite(items.siteId, this.deps.siteId),
              inArray(items.id, ids.slice(i, i + BULK_INSERT_CHUNK)),
              this.permissions.whereFor(perm),
            ),
          );
        for (const { id } of found) readable.add(id);
      }
    }
    const knownFields = (await this.schemaService.getCompiled(collectionName))?.fields.map((f) => f.name) ?? [];
    return rows.map((row) => {
      if (readable && !readable.has(row.id)) return { ...row, data: {} };
      const copy = { ...row, data: (row.data ?? {}) as Record<string, unknown> };
      return this.permissions!.maskItem(perm, copy, knownFields) as T;
    });
  }

  /** Field names the caller's `read` grant covers; `null` = every field. */
  private async readableNames(collectionName: string): Promise<Set<string> | null> {
    if (!this.permissions) return null;
    const perm = await this.permissions.canAccess(collectionName, 'read');
    if (!perm) return new Set();
    const known = (await this.schemaService.getCompiled(collectionName))?.fields.map((f) => f.name) ?? [];
    const probe = this.permissions.maskItem(perm, { data: Object.fromEntries(known.map((name) => [name, true])) }, known);
    return new Set(Object.keys(probe.data ?? {}));
  }

  private async readableWriteResult<T extends { id: string; data: unknown }>(collectionName: string, row: T): Promise<T> {
    return (await this.readableWriteResults(collectionName, [row]))[0]!;
  }

  /** Throw FORBIDDEN when `data` names a field the caller may not update. */
  async assertWritableData(collectionName: string, data: Record<string, unknown>): Promise<void> {
    const perm = await this.perm(collectionName, 'update');
    assertWritablePermissionFields(perm, await this.getKnownWritableFields(collectionName), data);
  }

  /** Field-mask a data object with the caller's `read` permission (public). */
  async maskDataForRead(collectionName: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.maskForRead(collectionName, data);
  }

  /** Field-mask a data object with the caller's `read` permission. */
  private async maskForRead(collectionName: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.permissions) return data;
    const perm = await this.perm(collectionName, 'read');
    if (!perm) return data;
    const knownFields = (await this.schemaService.getCompiled(collectionName))?.fields.map((f) => f.name) ?? [];
    return (this.permissions.maskItem(perm, { data }, knownFields).data ?? {}) as Record<string, unknown>;
  }

  // ---------- internals ----------

  private async getKnownWritableFields(collectionName: string): Promise<string[]> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    const dataFields = compiled?.fields.map((f) => f.name) ?? [];
    return [...dataFields, ...WRITABLE_STRUCTURAL_FIELDS];
  }

  private async expandRelationFields(
    collectionName: string,
    rows: ItemRow[],
    fields: string[],
    deep?: DeepQuery,
    read: LocaleRead | null = null,
  ): Promise<ItemRow[]> {
    const selections = parseRelationFieldSelections(fields, deep);
    if (rows.length === 0 || selections.length === 0) return rows;
    const relationRows = await this.deps.db
      .select()
      .from(relations)
      .where(
        and(
          scopeSite(relations.siteId, this.deps.siteId),
          sql`(${relations.manyCollection} = ${collectionName} or ${relations.oneCollection} = ${collectionName})`,
        ),
      );

    for (const rel of relationRows) {
      const alias = relationAlias(rel);
      const selected = selections.find((selection) => selection.alias === alias);
      if (!selected) continue;
      if (rel.type === 'm2o' && rel.manyCollection === collectionName) {
        await this.expandManyToOne(rows, rel, selected, read);
        continue;
      }
      if (rel.type === 'o2m' && rel.oneCollection === collectionName) {
        await this.expandOneToMany(rows, rel, selected, read);
        continue;
      }
      if (rel.type === 'm2m' && rel.manyCollection === collectionName) {
        await this.expandManyToMany(rows, rel, selected, read);
      }
    }
    return rows;
  }

  private async expandManyToOne(
    rows: ItemRow[],
    rel: RelationMetadata,
    selected: RelationFieldSelection,
    read: LocaleRead | null = null,
  ): Promise<void> {
    const alias = relationAlias(rel);
    const foreignIds = uniqueStrings(rows.map((row) => row.data?.[rel.manyField]));
    if (foreignIds.length === 0) {
      assignRelation(rows, alias, () => null);
      return;
    }
    const byId = await this.loadRelatedByIds(rel.oneCollection, foreignIds, selected.fields, read);
    assignRelation(rows, alias, (row) => {
      const foreignId = row.data?.[rel.manyField];
      return typeof foreignId === 'string' ? byId.get(foreignId) ?? null : null;
    });
  }

  private async expandOneToMany(
    rows: ItemRow[],
    rel: RelationMetadata,
    selected: RelationFieldSelection,
    read: LocaleRead | null = null,
  ): Promise<void> {
    const alias = relationAlias(rel);
    const parentIds = uniqueStrings(rows.map((row) => row.id));
    if (parentIds.length === 0) {
      assignRelation(rows, alias, () => []);
      return;
    }
    const relatedCollection = await this.resolveCollection(rel.manyCollection);
    const relatedPerm = await this.perm(rel.manyCollection, 'read');
    // Grouping children by their foreign key reveals that key. When the caller
    // cannot read the FK field on the child collection, expanding would be a
    // relational oracle on a hidden field (#738) — expand to nothing instead.
    if (!(await this.canReadField(rel.manyCollection, relatedPerm, rel.manyField))) {
      assignRelation(rows, alias, () => []);
      return;
    }
    const relatedRows = await this.loadRowsByJsonField(
      relatedCollection.id,
      rel.manyField,
      parentIds,
      and(
        this.permissions?.whereFor(relatedPerm) ?? undefined,
        publicationStateClause(this.deps.publicationState),
      ),
    );
    const projected = await this.projectRelatedRows(rel.manyCollection, relatedRows, relatedPerm, selected.fields, read);
    const byParent = new Map<string, Record<string, unknown>[]>();
    for (const related of relatedRows) {
      const parentId = related.data?.[rel.manyField];
      if (typeof parentId !== 'string') continue;
      const list = byParent.get(parentId) ?? [];
      const projection = projected.get(related.id);
      if (projection) list.push(projection);
      byParent.set(parentId, list);
    }
    assignRelation(rows, alias, (row) => limitArray(byParent.get(row.id) ?? [], selected.limit));
  }

  private async expandManyToMany(
    rows: ItemRow[],
    rel: RelationMetadata,
    selected: RelationFieldSelection,
    read: LocaleRead | null = null,
  ): Promise<void> {
    const alias = relationAlias(rel);
    if (!rel.junctionCollection || !rel.junctionManyField || !rel.junctionOneField) {
      assignRelation(rows, alias, () => []);
      return;
    }
    const sourceIds = uniqueStrings(rows.map((row) => row.id));
    if (sourceIds.length === 0) {
      assignRelation(rows, alias, () => []);
      return;
    }
    const junctionCollection = await this.resolveCollection(rel.junctionCollection);
    // The junction rows are read like any other collection (#738): the caller
    // needs `read` on the junction, its row rule applies, and both link fields
    // must be readable — otherwise the expansion would reveal links the caller
    // cannot see through the items API. Fail closed to an empty expansion.
    let junctionClause: SQL | undefined;
    if (this.permissions) {
      const junctionPerm = await this.permissions.canAccess(rel.junctionCollection, 'read');
      const readable =
        junctionPerm !== null &&
        (await this.canReadField(rel.junctionCollection, junctionPerm, rel.junctionManyField)) &&
        (await this.canReadField(rel.junctionCollection, junctionPerm, rel.junctionOneField));
      if (!readable) {
        assignRelation(rows, alias, () => []);
        return;
      }
      junctionClause = this.permissions.whereFor(junctionPerm);
    }
    const junctionRows = await this.loadRowsByJsonField(
      junctionCollection.id,
      rel.junctionManyField,
      sourceIds,
      junctionClause,
    );
    const targetIds = uniqueStrings(junctionRows.map((row) => row.data?.[rel.junctionOneField!]));
    const targetById = targetIds.length > 0
      ? await this.loadRelatedByIds(rel.oneCollection, targetIds, selected.fields, read)
      : new Map<string, Record<string, unknown>>();
    const bySource = new Map<string, Record<string, unknown>[]>();
    for (const junction of junctionRows) {
      const sourceId = junction.data?.[rel.junctionManyField];
      const targetId = junction.data?.[rel.junctionOneField];
      if (typeof sourceId !== 'string' || typeof targetId !== 'string') continue;
      const target = targetById.get(targetId);
      if (!target) continue;
      const list = bySource.get(sourceId) ?? [];
      list.push(target);
      bySource.set(sourceId, list);
    }
    assignRelation(rows, alias, (row) => limitArray(bySource.get(row.id) ?? [], selected.limit));
  }

  /** Whether `field` on `collectionName` is readable under `perm` (#738). */
  private async canReadField(
    collectionName: string,
    perm: CompiledPermission | null,
    field: string,
  ): Promise<boolean> {
    if (STRUCTURAL_FIELDS.has(field)) return true;
    const knownFields = (await this.schemaService.getCompiled(collectionName))?.fields.map((f) => f.name) ?? [];
    return isFieldReadable(readableFieldSet(perm, knownFields), field);
  }

  private async loadRowsByJsonField(
    collectionId: string,
    field: string,
    values: string[],
    permissionClause?: SQL,
  ): Promise<ItemRow[]> {
    if (values.length === 0) return [];
    return (await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, collectionId),
          inArray(sql`${items.data}->>${field}`, values),
          isNull(items.deletedAt),
          permissionClause,
        ),
      )) as ItemRow[];
  }

  private async loadRelatedByIds(
    collectionName: string,
    ids: string[],
    fields: string[],
    read: LocaleRead | null = null,
  ): Promise<Map<string, Record<string, unknown>>> {
    const relatedCollection = await this.resolveCollection(collectionName);
    const relatedPerm = await this.perm(collectionName, 'read');
    const relatedPermClause = this.permissions?.whereFor(relatedPerm) ?? undefined;
    const relatedRows = await this.deps.db
      .select()
      .from(items)
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, relatedCollection.id),
          inArray(items.id, ids),
          isNull(items.deletedAt),
          relatedPermClause,
          publicationStateClause(this.deps.publicationState),
        ),
      );
    return this.projectRelatedRows(collectionName, relatedRows as ItemRow[], relatedPerm, fields, read);
  }

  private async projectRelatedRows(
    collectionName: string,
    rows: ItemRow[],
    perm: CompiledPermission | null,
    fields: string[],
    read: LocaleRead | null = null,
  ): Promise<Map<string, Record<string, unknown>>> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    const knownFields = compiled?.fields.map((f) => f.name) ?? [];
    const readable: ItemRow[] = [];
    for (const row of rows) {
      const masked = perm && this.permissions
        ? this.permissions.maskItem(perm, row, knownFields)
        : row;
      masked.data = await this.processCrypto(collectionName, masked.data as Record<string, unknown>, 'decrypt', masked.id, false, false, undefined, { dekWrapped: (masked as unknown as Record<string, unknown>).dekWrapped as string | null, compiled });
      readable.push(masked);
    }
    // One pass for the whole page, after masking and decryption, rather than
    // one schema read per related row.
    if (read) await this.flattenRows(collectionName, readable, read);
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of readable) byId.set(row.id, projectRelatedRow(row, fields));
    return byId;
  }

  /**
   * Item ids are unique per site (primary key `(site_id, id)`), across all of
   * the site's collections. Check the whole site so an id used by another
   * collection is a clean 409, not a key violation. Other sites never collide.
   */
  private async assertItemIdAvailable(id: string): Promise<void> {
    const [existing] = await this.deps.db
      .select({ id: items.id })
      .from(items)
      .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.id, id)))
      .limit(1);
    if (existing) {
      assertPrimaryKeyAvailable(id, true);
    }
  }

  private assertPermissionValidation(
    perm: CompiledPermission | null,
    snapshot: Record<string, unknown>,
  ): void {
    if (!perm || !Object.keys(perm.validation).length) return;
    if (evaluate(perm.validation as PolicyRule, snapshot, this.deps.permissionCtx ?? defaultMagicContext(this.deps.siteId))) return;
    throw new ItemServiceError('FORBIDDEN', 'Item violates permission validation rule.', 403);
  }

  /**
   * Setting, moving or clearing the publish window decides what is public, like
   * writing `status`, so it needs the same right: `status` among the
   * grant's fields, and a grant validation that accepts the status the scheduler
   * will write. An unchanged window needs nothing: clients send it back as read.
   */
  private assertMaySchedule(
    perm: CompiledPermission | null,
    knownFields: string[],
    collectionMeta: unknown,
    next: { publishAt: Date | null; unpublishAt: Date | null },
    current: { publishAt: Date | null; unpublishAt: Date | null } | null,
    snapshot: Omit<Parameters<typeof buildPermissionSnapshot>[0], 'status'>,
  ): void {
    const changed = (key: 'publishAt' | 'unpublishAt') =>
      (next[key]?.getTime() ?? null) !== (current?.[key]?.getTime() ?? null);
    const moved = (['publishAt', 'unpublishAt'] as const).filter(changed);
    if (!perm || moved.length === 0) return;
    if (!mayWriteStatus(perm, knownFields)) {
      throw new ItemServiceError(
        'FORBIDDEN',
        `Permission does not allow writing field(s): ${moved.join(', ')} (needs "status").`,
        403,
      );
    }
    for (const key of moved) {
      if (!next[key]) continue;
      const status = key === 'publishAt' ? 'published' : unpublishTarget(collectionMeta);
      this.assertPermissionValidation(perm, buildPermissionSnapshot({ ...snapshot, status }));
    }
  }

  /**
   * Index an item in the search engine after create/update.
   * Uses QueueProvider to enqueue a `search:index` job on the `content-indexing` queue.
   * Falls back to direct SearchProvider.index() if the queue is unavailable or,
   * on Workers, has no producer binding (B131).
   * Errors are logged but never block the main operation.
   *
   * The queue payload carries `siteId` so the worker can scope the physical
   * index name (`{siteId}__{collection}`); the direct fallback scopes it here.
   * It also carries `dataHash`, the fingerprint of the row's stored `data`
   * (`storedData`, before decryption), so the worker can drop the snapshot when
   * a retry arrives after the item was changed or deleted (#857), and says when
   * the record has its own key, so a job that outlives that key is not applied.
   */
  private async indexItem(
    collectionName: string,
    id: string,
    data: Record<string, unknown>,
    storedData: unknown,
    dekWrapped: string | null | undefined,
  ): Promise<boolean> {
    try {
      const compiled = await this.schemaService.getCompiled(collectionName);
      // Without the schema nobody can tell which fields are encrypted: do not index.
      if (!compiled) throw new Error('The schema of the collection is not available.');
      const indexed = withoutFields(data, encryptedFieldNames(compiled.fields));
      if (queueAccepts(this.deps.queue, 'content-indexing')) {
        const job: SearchIndexJob = {
          siteId: this.deps.siteId,
          collection: collectionName,
          id,
          data: indexed,
          dataHash: await searchSnapshotHash(storedData),
        };
        if (dekWrapped) job.envelope = true;
        const l10n = await this.searchLocalization(collectionName);
        if (l10n) job.l10n = l10n;
        if (this.retrievalBatch) {
          job.retrievalBatched = true;
          const ids = this.retrievalBatch.get(collectionName) ?? [];
          ids.push(id);
          this.retrievalBatch.set(collectionName, ids);
        }
        await this.deps.queue.enqueue('content-indexing', 'search:index', job);
      } else if (this.deps.search) {
        const indexName = searchIndexName(this.deps.siteId, collectionName);
        // The same settings the queue worker applies, so `_l10nv` is filterable.
        // A settings failure must not keep the document out of the index.
        await ensureConfigured(this.deps.search, indexName, DIRECT_CONFIGURED_INDEXES).catch((err: unknown) => {
          console.warn('[item-service] search index settings not applied', { collectionName, err: formatSafeError(err) });
        });
        await this.deps.search.index(indexName, [
          buildSearchDocument(collectionName, id, indexed, await this.searchLocalization(collectionName)),
        ]);
      }
      return true;
    } catch (err) {
      // Search indexing is non-critical — log and continue.
      console.error('[item-service] search index failed', { collectionName, id, err: formatSafeError(err) });
      return false;
    }
  }

  /** One `retrieval:reconcile` job per collection and 100 ids (`MAX_RECONCILE_BATCH`) of a bulk write. */
  private async enqueueRetrievalBatch(batch: Map<string, string[]> | null): Promise<void> {
    if (!batch || !queueAccepts(this.deps.queue, 'content-indexing')) return;
    for (const [collectionName, ids] of batch) {
      for (const job of retrievalReconcileJobs(this.deps.siteId, collectionName, ids)) {
        try {
          await this.deps.queue.enqueue('content-indexing', RETRIEVAL_RECONCILE_JOB, job);
        } catch (err) {
          // The items' `search:index` jobs already left retrieval to this job:
          // fall back to one job per item so none is left unindexed.
          console.error('[item-service] retrieval batch enqueue failed; enqueueing per item', {
            collectionName, items: job.ids.length, err: formatSafeError(err),
          });
          for (const id of job.ids) {
            try {
              await this.deps.queue.enqueue('content-indexing', RETRIEVAL_RECONCILE_JOB, { ...job, ids: [id] });
            } catch (itemErr) {
              console.error('[item-service] retrieval enqueue failed', { collectionName, id, err: formatSafeError(itemErr) });
            }
          }
        }
      }
    }
  }

  /**
   * Remove an item from the search index after soft-delete.
   * Uses QueueProvider to enqueue a `search:remove` job on the `content-indexing` queue.
   * Falls back to direct SearchProvider.delete() if the queue is unavailable or
   * has no producer binding (B131).
   * Errors are logged but never block the main operation.
   */
  private async deindexItem(collectionName: string, id: string): Promise<void> {
    try {
      if (queueAccepts(this.deps.queue, 'content-indexing')) {
        await this.deps.queue.enqueue('content-indexing', 'search:remove', {
          siteId: this.deps.siteId,
          collection: collectionName,
          id,
        });
      } else if (this.deps.search) {
        await this.deps.search.delete(searchIndexName(this.deps.siteId, collectionName), [id]);
      }
    } catch (err) {
      // Search de-indexing is non-critical — log and continue.
      console.error('[item-service] search deindex failed', { collectionName, id, err: formatSafeError(err) });
    }
  }

  /**
   * Permission groups subscribed principals of `collection` belong to, with
   * the permission version they are served under. Memoized briefly, so a bulk
   * write does not query once per row.
   */
  private realtimeGroupsFor(collection: string): Promise<{ permVersion: number; groups: CollectionGroup[] }> {
    const cached = this.realtimeGroupCache.get(collection);
    // Short-lived: a subscriber that connects mid-instance (a long import, a
    // background worker) must start receiving within seconds.
    if (cached && Date.now() - cached.at < REALTIME_GROUP_MEMO_MS) return cached.value;
    const value = (async () => {
      const permVersion = await PermissionService.currentVersion(this.deps.cache, this.deps.siteId);
      const groups = await new RealtimePermissionGroupStore(this.deps.db, this.deps.siteId).forCollection(
        collection,
        permVersion,
      );
      return { permVersion, groups };
    })();
    this.realtimeGroupCache.set(collection, { at: Date.now(), value });
    // A failed load must not poison later publishes of this instance.
    value.catch(() => this.realtimeGroupCache.delete(collection));
    return value;
  }

  /**
   * Item images for the realtime row-rule decision, by id (soft-deleted rows
   * included — a delete is evaluated against the row as it was). `data` is as
   * stored; encrypted fields never reach the wire (withheld by the publisher).
   */
  private async loadRealtimeImages(collectionId: string, ids: string[]): Promise<Map<string, RealtimeItemImage>> {
    const out = new Map<string, RealtimeItemImage>();
    if (ids.length === 0 || (!this.deps.realtime && !this.deps.realtimeNamespace)) return out;
    try {
      const rows = await this.deps.db
        .select({
          id: items.id,
          data: items.data,
          status: items.status,
          sort: items.sort,
          userCreated: items.userCreated,
          userUpdated: items.userUpdated,
          createdAt: items.createdAt,
          updatedAt: items.updatedAt,
        })
        .from(items)
        .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, collectionId), inArray(items.id, ids)));
      for (const row of rows) out.set(row.id, toRealtimeImage(row));
    } catch (err) {
      // No image → restricted groups get nothing for these ids (fail-closed).
      console.error('[item-service] realtime image load failed', { err: formatSafeError(err) });
    }
    return out;
  }

  /**
   * Publish an item mutation event to the realtime hub.
   * Non-critical: errors are caught and logged, never blocking the main response.
   *
   * SECURITY (#353, spec realtime-subscriptions Req 2): a studio collection
   * broadcast reaches every session subscribed to `collection`, and the hub
   * cannot evaluate permissions. So the envelope itself carries NO row
   * content (`payload: null`); what a subscriber receives is the variant
   * `buildMaskedVariants` computed for its permission group — the row rule
   * evaluated against the item before and after this write, the payload
   * masked with the group's field whitelist, encrypted fields withheld. A
   * group that may not see the row gets nothing, not even the item id.
   *
   * `change` supplies the item images. Without the image a decision needs,
   * only groups with no row rule receive a data-free signal. If the groups
   * cannot be loaded, nothing is published (fail-closed).
   */
  private async publishRealtimeEvent(
    collection: string,
    action: 'create' | 'update' | 'delete',
    itemId: string,
    change: { before?: RealtimeItemImage | null; after?: RealtimeItemImage | null } = {},
  ): Promise<void> {
    if (!this.deps.realtime && !this.deps.realtimeNamespace) return;
    try {
      // Nothing is listening (e.g. Cloudflare without the SITE_ROOM binding).
      if (this.deps.realtime && this.deps.realtime.isAvailable?.() === false) return;
      const { permVersion, groups } = await this.realtimeGroupsFor(collection);
      const compiled = await this.schemaService.getCompiled(collection);
      const masked = buildMaskedVariants({
        siteId: this.deps.siteId,
        permVersion,
        action,
        before: change.before ?? null,
        after: change.after ?? null,
        knownFields: compiled?.fields.map((f) => f.name) ?? [],
        withheldFields: new Set(compiled?.fields.filter((f) => f.encrypted).map((f) => f.name) ?? []),
        groups,
      });
      const event = {
        type: 'event' as const,
        plane: 'studio' as const,
        collection,
        action,
        itemId,
        // Row content travels only inside `masked.variants`, per group.
        payload: null,
        actorUserId: this.deps.userId ?? undefined,
        masked,
      };
      // Preferred path (ADR-002): runtime-agnostic provider.
      if (this.deps.realtime) {
        await this.deps.realtime.publish(this.deps.siteId, event);
        return;
      }
      // Legacy path: direct SiteRoom DO stub (Cloudflare only). Kept so callers
      // that only wire `realtimeNamespace` (e.g. the GraphQL bridge) still work.
      if (this.deps.realtimeNamespace) {
        const id = this.deps.realtimeNamespace.idFromName(this.deps.siteId);
        const stub = this.deps.realtimeNamespace.get(id);
        await stub.fetch(
          new Request('https://internal/publish', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(event),
          }),
        );
      }
    } catch (err) {
      // Realtime fan-out is non-critical — log and continue.
      console.error('[item-service] realtime publish failed', { collection, itemId, err: formatSafeError(err) });
    }
  }

  /**
   * Fan a committed item mutation out to matching event-triggered flows
   * (visual-flow-builder Req 1). Only the enqueue happens here — execution is
   * the flow-events consumer's job — and `dispatchItemEvent` never throws, so
   * flow automation can never fail a content write.
   */
  private async dispatchFlowEvent(
    collection: string,
    action: 'create' | 'update' | 'delete',
    itemId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.deps.queue) return;
    await dispatchItemEvent(
      { db: this.deps.db, siteId: this.deps.siteId, queue: this.deps.queue },
      { collection, action, itemId, payload },
    );
  }

  /**
   * Mirror an item change to any configured LumiBase Firebase Sync pipelines.
   *
   * Outbound sync is non-critical to the write path: it runs only when an
   * `encryptionKey` is configured (credentials must be decryptable) and any
   * failure is swallowed so a Firebase outage never fails a CMS write. The
   * `FirebaseSyncService` itself records per-pipeline outcomes to the sync log.
   */
  private async dispatchFirebaseSync(
    collection: string,
    action: 'create' | 'update' | 'delete',
    itemId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    if (!this.deps.encryptionKey) return;
    // Content Environments (#853): an environment never syncs out.
    if (await isEnvironmentSite(this.deps.db, this.deps.siteId)) return;
    try {
      const sync = new FirebaseSyncService({
        db: this.deps.db,
        siteId: this.deps.siteId,
        encryptionKey: this.deps.encryptionKey,
      });
      await sync.syncItemChange({ collection, action, itemId, data });
    } catch (err) {
      console.error('[item-service] firebase sync failed', { collection, itemId, err: formatSafeError(err) });
    }
  }

  /**
   * Names of the collection's encrypted fields (empty when none, or when the
   * collection is unknown). Content Environments (#853) snapshots these as
   * hashes, never in clear.
   */
  async encryptedFieldNames(collectionName: string): Promise<Set<string>> {
    const compiled = await this.schemaService.getCompiled(collectionName);
    return new Set(compiled?.fields.filter((f) => f.encrypted).map((f) => f.name) ?? []);
  }

  /**
   * Plaintext of a stored row's `data`, decrypted with THIS site's AAD and the
   * row's own wrapped DEK. Internal: no masking, no `read_decrypted` check, no
   * access audit — only for system copies between sites that never return the
   * value to a caller (Content Environments fork/promote, #853). Fails closed
   * (`DECRYPTION_FAILED`) rather than copying ciphertext.
   */
  async decryptStoredData(
    collectionName: string,
    recordId: string,
    data: Record<string, unknown>,
    dekWrapped: string | null,
  ): Promise<Record<string, unknown>> {
    return this.processCrypto(collectionName, data, 'decrypt', recordId, true, false, false, { dekWrapped });
  }

  /**
   * Encrypt plaintext `data` for storage under THIS site (AAD carries the site
   * id, so ciphertext of one site never decrypts in another). Returns the
   * wrapped DEK to store when the site writes envelope records. Companion of
   * {@link decryptStoredData}; same internal-only contract.
   */
  async encryptDataForStorage(
    collectionName: string,
    recordId: string,
    data: Record<string, unknown>,
  ): Promise<{ data: Record<string, unknown>; dekWrapped: string | null }> {
    const out: CryptoRecordOpts = {};
    const encrypted = await this.processCrypto(collectionName, data, 'encrypt', recordId, true, false, undefined, out);
    return { data: encrypted, dekWrapped: out.wrappedDek ?? null };
  }

  private async processCrypto(
    collectionName: string,
    data: Record<string, unknown>,
    mode: 'encrypt' | 'decrypt',
    recordId: string,
    internal = false,
    degraded = false,
    auditAccess?: boolean,
    opts?: CryptoRecordOpts,
  ): Promise<Record<string, unknown>> {
    if (!this.cryptoService || !this.keyProvider) return data;
    if (!data) return data;
    const compiled = opts?.compiled ?? (await this.schemaService.getCompiled(collectionName));
    if (!compiled) return data;

    const encryptedFields = compiled.fields.filter((f) => f.encrypted).map((f) => f.name);
    if (encryptedFields.length === 0) return data;

    // pii/phi fields whose decrypted reads must be audited (Req 6.1).
    const sensitiveFields = new Set(
      compiled.fields
        .filter((f) => f.classification === 'pii' || f.classification === 'phi')
        .map((f) => f.name),
    );

    let canDecrypt = internal;
    if (mode === 'decrypt' && !internal) {
      try {
        const perm = await this.perm(collectionName, 'read_decrypted');
        canDecrypt = !!perm;
      } catch {
        canDecrypt = false;
      }
    }

    // Resolve one cipher per record (Req 4.5). Writes follow the per-site
    // setting; reads are self-describing — the record's stored wrapped DEK is
    // the single source of truth, so a row keeps decrypting after the site
    // toggles modes. A missing KEK on an envelope read fails closed.
    const out = { ...data };
    let cipher: RecordCipher;
    if (mode === 'encrypt') {
      cipher = (await this.envelopeWriteEnabled())
        ? await newEnvelopeRecordCipher(this.keyProvider, this.deps.siteId, recordId)
        : sharedRecordCipher(this.cryptoService);
      if (opts) opts.wrappedDek = cipher.wrappedDek;
    } else if (opts?.dekWrapped) {
      try {
        cipher = await openEnvelopeRecordCipher(
          this.keyProvider,
          this.deps.siteId,
          recordId,
          opts.dekWrapped,
        );
      } catch (err) {
        // Unwrap failed (KEK rotated away / crypto-shredded). Fail closed for
        // every encrypted field, mirroring the per-field handling below.
        if (canDecrypt) {
          for (const f of encryptedFields) {
            if (out[f] === undefined || out[f] === null) continue;
            await this.auditDecryptionFailure(collectionName, f, recordId, err);
            if (degraded) {
              out[f] = null;
              (out as Record<string, unknown>)._decryptError = true;
            } else {
              throw new ItemServiceError('DECRYPTION_FAILED', `Failed to decrypt field "${f}".`, 500);
            }
          }
        } else {
          for (const f of encryptedFields) if (out[f] != null) out[f] = '***';
        }
        return out;
      }
    } else {
      cipher = sharedRecordCipher(this.cryptoService);
    }

    const accessedSensitive: string[] = [];
    for (const f of encryptedFields) {
      const value = out[f];
      if (value === undefined || value === null) continue;
      const ctx: CryptoContext = {
        siteId: this.deps.siteId,
        collection: collectionName,
        field: f,
        recordId,
      };
      if (mode === 'encrypt') {
        out[f] = await cipher.encrypt(value, ctx);
      } else if (canDecrypt) {
        try {
          out[f] = await cipher.decrypt(value as string, ctx);
          if (sensitiveFields.has(f)) accessedSensitive.push(f);
        } catch (err) {
          // Fail-closed (Req 1): never substitute a placeholder for a real
          // decryption failure. Audit, then either propagate (single-item) or
          // degrade the single field (list reads with the opt-in flag).
          await this.auditDecryptionFailure(collectionName, f, recordId, err);
          if (degraded) {
            out[f] = null;
            (out as Record<string, unknown>)._decryptError = true;
          } else if (err instanceof DecryptionError) {
            throw new ItemServiceError(
              'DECRYPTION_FAILED',
              `Failed to decrypt field "${f}".`,
              500,
            );
          } else {
            throw err;
          }
        }
      } else {
        out[f] = '***';
      }
    }
    // Audit successful decrypted reads of pii/phi fields (Req 6.1, 6.2). Only
    // for non-internal reads — internal decrypts (e.g. read-modify-write) are
    // not "access" by an actor. Flushed before the response returns.
    // Audit decrypted pii/phi reads. Defaults to actor reads (!internal); SAR
    // forces it on even for internal decrypts (Req 13.2).
    const doAudit = auditAccess ?? !internal;
    if (mode === 'decrypt' && doAudit && accessedSensitive.length > 0) {
      await this.writeFieldAccessLog(collectionName, [recordId], accessedSensitive);
    }
    return out;
  }

  /**
   * Append a Field_Access_Log entry for decrypted pii/phi reads (Req 6).
   * Never records decrypted values. Best-effort: a logging failure must not
   * break the read, but the write is awaited so single-item reads flush first.
   */
  private async writeFieldAccessLog(
    collection: string,
    recordIds: string[],
    fields: string[],
  ): Promise<void> {
    try {
      const actor =
        (typeof this.deps.permissionCtx?.user?.email === 'string'
          ? this.deps.permissionCtx.user.email
          : null) ??
        this.deps.userId ??
        null;
      await enqueueFieldAccessLog(
        { db: this.deps.db, siteId: this.deps.siteId, queue: this.deps.queue },
        {
          collection,
          recordIds,
          fields,
          actor,
          action: 'read_decrypted',
          requestId: null,
        },
      );
    } catch (err) {
      console.error('[item-service] field access log write failed', formatSafeError(err));
    }
  }

  /**
   * Records a `decryption_failed` audit entry. Never includes ciphertext, key
   * material, or plaintext (Req 1.2, 1.3).
   */
  private async auditDecryptionFailure(
    collection: string,
    field: string,
    recordId: string,
    err: unknown,
  ): Promise<void> {
    const keyId = err instanceof DecryptionError ? err.keyId : undefined;
    const actorEmail =
      typeof this.deps.permissionCtx?.user?.email === 'string'
        ? this.deps.permissionCtx.user.email
        : null;
    await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
      event: 'decryption_failed',
      actorEmail,
      ip: this.deps.permissionCtx?.ip ?? null,
      userAgent: this.deps.permissionCtx?.headers?.['user-agent'] ?? null,
      requestId: null,
      metadata: { siteId: this.deps.siteId, collection, field, recordId, keyId },
    });
  }

  /** Whether a collection opts into degraded reads on decryption failure (Req 1.4). */
  private degradedReadEnabled(coll: { meta?: unknown }): boolean {
    const meta = coll.meta as Record<string, unknown> | null | undefined;
    return meta?.degradedReadOnFailure === true;
  }

  /**
   * Starts a write-coalescing window (Load Guard, Req 9.1). While active,
   * per-write invalidation work (materialized-view refresh) is deferred and
   * deduplicated per collection; `flushCoalescedWrites` runs it once per
   * collection at the tool-call boundary. The harness wraps every skill
   * handler in a window so a batch of N writes to one collection costs one
   * refresh instead of N.
   */
  beginWriteCoalescing(): void {
    this.writeCoalescer = new WriteCoalescer();
  }

  /** Flushes deferred invalidations; returns the refreshed collections. */
  async flushCoalescedWrites(): Promise<string[]> {
    if (!this.writeCoalescer) return [];
    const collections = this.writeCoalescer.flush();
    this.writeCoalescer = null;
    for (const collection of collections) {
      await this.triggerMaterializeRefresh(collection);
      await this.invalidateContentCache(collection);
    }
    return collections;
  }

  /**
   * Content-integrity check for content that is live after this write (#989,
   * see modules/content-integrity). Under the site's `unpublish` policy, an
   * item carrying a download link or an off-site SEO URL goes back to draft
   * here — its revision is kept — and the returned row says so. Never throws.
   */
  private async contentIntegrityGate(
    collectionName: string,
    row: { id: string; status: string; data: unknown },
    firstPublish: boolean,
  ): Promise<void> {
    if (row.status !== 'published') return;
    const actor: ContentIntegrityActor =
      this.provenance.authorType === 'agent'
        ? { type: 'agent', runId: this.provenance.runId ?? null }
        : this.deps.cdcActor?.type === 'api_key'
          ? { type: 'api_key' }
          : this.deps.userId
            ? { type: 'user', userId: this.deps.userId }
            : { type: 'system' };
    const outcome = await checkContentIntegrity(
      { db: this.deps.db, siteId: this.deps.siteId, actor },
      { collection: collectionName, itemId: row.id, content: row.data, firstPublish },
    );
    if (!outcome.unpublish) return;
    try {
      await this.deps.db
        .update(items)
        .set({ status: 'draft', updatedAt: new Date() })
        .where(and(eq(items.siteId, this.deps.siteId), eq(items.id, row.id)));
      await this.deps.db.insert(activity).values({
        siteId: this.deps.siteId,
        action: 'integrity_unpublish',
        userId: null,
        collection: collectionName,
        itemId: row.id,
        payload: { signals: outcome.signals },
      });
      row.status = 'draft';
    } catch (err) {
      console.error('[content-integrity] unpublish failed', formatSafeError(err));
    }
  }

  /** Per-write invalidation: immediate normally, deferred while coalescing. */
  private async afterWriteInvalidation(collectionName: string): Promise<void> {
    if (this.writeCoalescer) {
      this.writeCoalescer.record(collectionName);
      return;
    }
    await this.triggerMaterializeRefresh(collectionName);
    await this.invalidateContentCache(collectionName);
  }

  /** Tag purge + ISR revalidation after published content changes (Req 8). */
  private async invalidateContentCache(collectionName: string): Promise<void> {
    await invalidateItemsTag(
      this.deps.cache,
      this.deps.siteId,
      collectionName,
      this.deps.edgeCache,
    );
    await dispatchItemRevalidation({
      db: this.deps.db,
      queue: this.deps.queue,
      siteId: this.deps.siteId,
      collection: collectionName,
    });
  }

  private async triggerMaterializeRefresh(collectionName: string): Promise<void> {
    try {
      const mcs = await this.deps.db
        .select()
        .from(materializedCollections)
        .where(
          and(
            eq(materializedCollections.siteId, this.deps.siteId),
            eq(materializedCollections.collection, collectionName)
          )
        );

      for (const mc of mcs) {
        const config: MaterializeConfig = {
          id: mc.id,
          siteId: this.deps.siteId,
          collection: mc.collection,
          target: mc.target,
          refreshStrategy: mc.refreshStrategy,
          projection: mc.projection as { fields: string[]; orderBy?: string },
          filter: mc.filter as Record<string, unknown>,
        };

        if (this.deps.queue) {
          await this.deps.queue.enqueue('materialize-refresh', 'refresh', { config });
        } else {
          await refreshPhysicalTable(this.deps.db, config);
        }
      }
    } catch (err) {
      console.error('[item-service] materialize trigger failed', { collectionName, err: formatSafeError(err) });
    }
  }

  /** True when an active content intent governs this collection (Law Zero). */
  private async isIntentGoverned(collectionName: string): Promise<boolean> {
    try {
      const [intent] = await this.deps.db
        .select({ id: contentIntents.id })
        .from(contentIntents)
        .where(
          and(
            eq(contentIntents.siteId, this.deps.siteId),
            eq(contentIntents.collection, collectionName),
            eq(contentIntents.status, 'active'),
          ),
        )
        .limit(1);
      return Boolean(intent);
    } catch {
      // Intent lookup must never block a human write.
      return false;
    }
  }

  /** Lists pinned fields for an item. */
  /**
   * Full validation of an item as it would be published (#692): its stored
   * data — or `data`, e.g. a release's pinned snapshot — against the
   * collection schema, required fields and form-layout conditions included.
   * The item must be readable by the caller. Returns the issues; `[]` = valid.
   */
  async validateForPublish(
    collectionName: string,
    id: string,
    data?: Record<string, unknown>,
  ): Promise<ValidationIssue[]> {
    const row = (await this.detail(collectionName, id)) as ItemRow;
    const subject = data ?? row.data ?? {};
    const compiled = await this.schemaService.getCompiled(collectionName);
    if (!compiled) return [];
    const layout = parseFormLayout(compiled.meta?.formLayout);
    const blockTemplates = hasBlocksFields(compiled.fields)
      ? await resolveBlockTemplates(compiled.fields, (name) => this.schemaService.getCompiled(name))
      : undefined;
    const languages = await this.validationLanguages(compiled.fields, blockTemplates);
    const result = validateItem(compiled.fields, subject, { partial: false, layout, context: subject, blockTemplates, languages });
    return result.ok ? [] : result.issues;
  }

  async listPins(collectionName: string, id: string): Promise<{ pinnedFields: string[] }> {
    const { pinnedFields } = await this.pinsOf(collectionName, id, 'read');
    return { pinnedFields: await this.readablePins(collectionName, pinnedFields) };
  }

  /** All pins of an item the caller may `action`, row rule included; 404 otherwise. */
  private async pinsOf(collectionName: string, id: string, action: 'read' | 'update') {
    const coll = await this.resolveCollection(collectionName);
    const perm = await this.perm(collectionName, action);
    const where = and(
      scopeSite(items.siteId, this.deps.siteId),
      eq(items.collectionId, coll.id),
      eq(items.id, id),
      isNull(items.deletedAt),
      this.permissions?.whereFor(perm) ?? undefined,
    );
    const [row] = await this.deps.db.select({ pinnedFields: items.pinnedFields }).from(items).where(where).limit(1);
    if (!row) throw new ItemServiceError('NOT_FOUND', `Item "${id}" not found.`, 404);
    return { coll, where, pinnedFields: Array.isArray(row.pinnedFields) ? (row.pinnedFields as string[]) : [] };
  }

  private async readablePins(collectionName: string, pinned: string[]): Promise<string[]> {
    const readable = await this.readableNames(collectionName);
    return readable ? pinned.filter((field) => readable.has(field)) : pinned;
  }

  /**
   * Releases a human pin, handing the field back to agents. Audited with
   * the releasing actor (Req 8.4).
   */
  async releasePin(collectionName: string, id: string, field: string): Promise<{ pinnedFields: string[] }> {
    // Both rights, on this very row: the answer lists what is still pinned.
    await this.pinsOf(collectionName, id, 'read');
    const { coll, where, pinnedFields } = await this.pinsOf(collectionName, id, 'update');
    if (!pinnedFields.includes(field)) {
      throw new ItemServiceError('NOT_PINNED', `Field "${field}" is not pinned.`, 404);
    }
    const next = pinnedFields.filter((f) => f !== field);
    await this.deps.db
      .update(items)
      .set({ pinnedFields: next, updatedAt: new Date(), version: nextItemVersion() })
      .where(where);
    await this.writeActivity('pin.release', coll.name, id, { field });
    return { pinnedFields: await this.readablePins(collectionName, next) };
  }

  /**
   * Whether a `patch` records a revision (#693). Callers may opt out with
   * `saveRevision: false` (autosave, machine writes); agent writes always
   * keep theirs because the revision carries their provenance.
   */
  private shouldSaveRevision(): boolean {
    return this.deps.saveRevision !== false || this.provenance.authorType === 'agent';
  }

  private async writeRevision(
    collectionId: string,
    itemId: string,
    after: Record<string, unknown>,
    before: Record<string, unknown> | null,
  ) {
    await this.deps.db.insert(revisions).values({
      siteId: this.deps.siteId,
      collectionId,
      itemId,
      delta: { before, after },
      userId: this.deps.userId ?? null,
      authorType: this.provenance.authorType,
      createdByRunId: this.provenance.runId ?? null,
      model: this.provenance.model ?? null,
      constitutionHash: this.provenance.constitutionHash ?? null,
      sources: this.provenance.sources ?? null,
      confidence: this.provenance.confidence ?? null,
    });
  }

  private async writeActivity(
    action: string,
    collectionName: string,
    itemId: string | null,
    payload: Record<string, unknown>,
  ) {
    await this.deps.db.insert(activity).values({
      siteId: this.deps.siteId,
      action,
      userId: this.deps.userId ?? null,
      collection: collectionName,
      itemId,
      payload,
    });
  }
}

/**
 * Law Zero (override-is-law) helpers. Pure functions so pin semantics can be
 * property-tested in isolation.
 */

/** Returns the patched fields that are blocked for agents by a human pin. */
export function blockedPinnedFields(
  pinnedFields: readonly string[],
  patchKeys: readonly string[],
  authorType: 'human' | 'agent',
): string[] {
  if (authorType !== 'agent') return [];
  const pinned = new Set(pinnedFields);
  return patchKeys.filter((key) => pinned.has(key));
}

/**
 * Computes the next pin set after a write. Human edits on intent-governed
 * collections pin the touched fields; agent writes never alter pins.
 */
export function computeNextPinnedFields(
  pinnedFields: readonly string[],
  patchKeys: readonly string[],
  authorType: 'human' | 'agent',
  intentGoverned: boolean,
): string[] {
  if (authorType !== 'human' || !intentGoverned) return [...pinnedFields];
  return [...new Set([...pinnedFields, ...patchKeys])];
}

export function assertWritablePermissionFields(
  perm: CompiledPermission | null,
  knownFields: string[],
  data: Record<string, unknown>,
  structural: Partial<Record<(typeof WRITABLE_STRUCTURAL_FIELDS)[number], unknown>> = {},
): void {
  if (!perm || (perm.fields.length === 1 && perm.fields[0] === '*')) return;

  const allowed = new Set(applyFieldMask(knownFields, perm.fields));
  const attempted = [
    ...Object.keys(data),
    ...Object.entries(structural)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
  ];
  const denied = attempted.filter((field) => !allowed.has(field));
  if (denied.length) {
    throw new ItemServiceError(
      'FORBIDDEN',
      `Permission does not allow writing field(s): ${denied.join(', ')}.`,
      403,
    );
  }
}

/** Whether a grant lets its holder write an item's `status`. */
function mayWriteStatus(perm: CompiledPermission, knownFields: string[]): boolean {
  if (perm.fields.length === 1 && perm.fields[0] === '*') return true;
  return applyFieldMask(knownFields, perm.fields).includes('status');
}

/**
 * Coerce and validate a scheduling window (Req 7.2). Returns Date|null for each
 * bound and throws INVALID_PUBLISH_WINDOW (422) when both are set and
 * `unpublishAt <= publishAt`.
 */
export function normalizePublishWindow(
  publishAt: string | Date | null | undefined,
  unpublishAt: string | Date | null | undefined,
): { publishAt: Date | null; unpublishAt: Date | null } {
  const toDate = (v: string | Date | null | undefined): Date | null => {
    if (v === null || v === undefined) return null;
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) {
      throw new ItemServiceError('INVALID_PUBLISH_WINDOW', 'Invalid publish/unpublish date.', 422);
    }
    return d;
  };
  const p = toDate(publishAt);
  const u = toDate(unpublishAt);
  if (p && u && u.getTime() <= p.getTime()) {
    throw new ItemServiceError(
      'INVALID_PUBLISH_WINDOW',
      'unpublishAt must be after publishAt.',
      422,
    );
  }
  return { publishAt: p, unpublishAt: u };
}

export function resolvePrimaryKey(
  strategy: PrimaryKeyStrategyInput,
  input: Record<string, unknown>,
): PrimaryKeyResolution {
  const field = strategy.field || 'id';
  const type = normalizePrimaryKeyType(strategy.type);
  const storageMode = normalizeStorageMode(strategy.storageMode);

  if (storageMode === 'jsonb' && (type === 'integer' || type === 'bigInteger')) {
    throw new ItemServiceError(
      'UNSUPPORTED_PRIMARY_KEY',
      `${type} primary keys require materialized or physical storage mode.`,
      400,
    );
  }

  if (type === 'uuid') {
    return { field, type, storageMode, id: generateUuid() };
  }

  if (type === 'string') {
    const candidate = input[field] ?? input.id;
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      throw new ItemServiceError(
        'PRIMARY_KEY_REQUIRED',
        `String primary key requires "${field}" in the item data.`,
        400,
      );
    }
    return { field, type, storageMode, id: candidate };
  }

  return { field, type, storageMode, id: undefined };
}

/**
 * Maps a unique violation on the items primary key `(site_id, id)` — a race
 * with another create, or a bulk payload that repeats an id — to the same
 * `409 ITEM_ID_EXISTS` the pre-insert check returns. Anything else: `null`.
 */
export function itemIdConflict(err: unknown, id: string | null): ItemServiceError | null {
  let code: unknown;
  let constraint: unknown;
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const rec = e as Record<string, unknown>;
    code ??= rec.code;
    constraint ??= rec.constraint_name ?? rec.constraint;
    e = rec.cause;
  }
  if (code !== '23505' || constraint !== 'lumibase_items_pkey') return null;
  return new ItemServiceError('ITEM_ID_EXISTS', id ? `Item "${id}" already exists.` : 'An item id in the payload already exists.', 409);
}

export function assertPrimaryKeyAvailable(id: string, exists: boolean): void {
  if (!exists) return;
  throw new ItemServiceError('ITEM_ID_EXISTS', `Item "${id}" already exists.`, 409);
}

function normalizePrimaryKeyType(value: string | null | undefined): PrimaryKeyType {
  switch (value) {
    case 'uuid':
    case 'integer':
    case 'bigInteger':
    case 'string':
    case 'nanoid':
      return value;
    default:
      return 'nanoid';
  }
}

function normalizeStorageMode(value: string | null | undefined): StorageMode {
  switch (value) {
    case 'materialized':
    case 'physical':
    case 'external':
    case 'jsonb':
      return value;
    default:
      return 'jsonb';
  }
}

function generateUuid(): string {
  const runtimeCrypto = (globalThis as {
    crypto?: { randomUUID?: () => `${string}-${string}-${string}-${string}-${string}` };
  }).crypto;
  if (!runtimeCrypto?.randomUUID) {
    throw new ItemServiceError('UNSUPPORTED_PRIMARY_KEY', 'UUID generation requires Web Crypto randomUUID support.', 500);
  }
  return runtimeCrypto.randomUUID();
}

/** How long one service instance reuses a collection's realtime groups. */
const REALTIME_GROUP_MEMO_MS = 2_000;

/** Reduce an item row to what the realtime row-rule decision reads (#353). */
function toRealtimeImage(row: {
  id: string;
  data: unknown;
  status: string;
  sort?: number | null;
  userCreated?: string | null;
  userUpdated?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}): RealtimeItemImage {
  return {
    id: row.id,
    data: (row.data ?? {}) as Record<string, unknown>,
    status: row.status,
    sort: row.sort ?? null,
    userCreated: row.userCreated ?? null,
    userUpdated: row.userUpdated ?? null,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

export function buildPermissionSnapshot(input: {
  id?: string;
  data: Record<string, unknown>;
  status: string;
  sort: number;
  userCreated?: string | null;
  userUpdated?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}): Record<string, unknown> {
  return {
    ...input.data,
    data: input.data,
    id: input.id,
    status: input.status,
    sort: input.sort,
    user_created: input.userCreated ?? null,
    user_updated: input.userUpdated ?? null,
    created_at: input.createdAt ?? null,
    updated_at: input.updatedAt ?? null,
  };
}

function defaultMagicContext(siteId: string): MagicContext {
  return {
    userId: null,
    siteId,
    roleId: null,
    ip: null,
    headers: {},
  };
}

function redactSql(statement: string): string {
  return statement
    .replace(/'[^']*'/g, "'?'")
    .replace(/\b\d+(\.\d+)?\b/g, '?')
    .slice(0, 500);
}

export interface RelationFieldSelection {
  alias: string;
  fields: string[];
  limit?: number;
}

export function parseRelationFieldSelections(fields: string[], deep: DeepQuery = {}): RelationFieldSelection[] {
  const byAlias = new Map<string, Set<string>>();
  const limits = new Map<string, number>();
  for (const token of fields) {
    const [alias, ...path] = token.split('.');
    if (!alias || UNSAFE_ALIASES.has(alias) || path.length === 0) continue;
    const field = path.join('.');
    if (!field) continue;
    const selected = byAlias.get(alias) ?? new Set<string>();
    selected.add(field);
    byAlias.set(alias, selected);
  }
  for (const [alias, options] of Object.entries(deep)) {
    if (!alias || UNSAFE_ALIASES.has(alias)) continue;
    const selected = byAlias.get(alias) ?? new Set<string>();
    const deepFields = options.fields?.length ? options.fields : ['*'];
    for (const field of deepFields) {
      if (field) selected.add(field);
    }
    byAlias.set(alias, selected);
    if (typeof options.limit === 'number') limits.set(alias, options.limit);
  }
  return [...byAlias.entries()].map(([alias, selected]) => ({
    alias,
    fields: [...selected],
    ...(limits.has(alias) ? { limit: limits.get(alias) } : {}),
  }));
}

export function relationAlias(rel: {
  aliasField?: string | null;
  manyField: string;
  manyCollection?: string;
  oneCollection: string;
  type?: string | null;
}): string {
  if (rel.aliasField) return rel.aliasField;
  if (rel.type === 'o2m') return rel.manyCollection ?? rel.manyField;
  if (rel.type === 'm2m') return rel.oneCollection;
  return rel.manyField.endsWith('_id') ? rel.manyField.slice(0, -3) : rel.oneCollection;
}

export function parseDeepQueryParams(searchParams: URLSearchParams): DeepQuery | undefined {
  const deep: DeepQuery = {};
  for (const [key, value] of searchParams.entries()) {
    const match = /^deep\[([^\]]+)\]\[([^\]]+)\]$/.exec(key);
    if (!match) continue;
    const [, alias, option] = match;
    if (!alias || !option) continue;
    if (UNSAFE_ALIASES.has(alias)) continue;
    const current = deep[alias] ?? {};
    if (option === 'fields') {
      current.fields = value.split(',').map((field) => field.trim()).filter(Boolean);
    } else if (option === 'limit') {
      const limit = Number.parseInt(value, 10);
      if (Number.isFinite(limit) && limit >= 0) current.limit = limit;
    }
    deep[alias] = current;
  }
  return Object.keys(deep).length > 0 ? deep : undefined;
}

/**
 * Resolve the list `filter` from query params, supporting two equivalent forms:
 *
 *   1. JSON string  — `?filter={"status":{"_eq":"published"}}`
 *   2. Bracket form  — `?filter[status][_eq]=published`
 *
 * If a JSON `filter` param is present it wins (backward-compatible). Otherwise
 * any `filter[...]` keys are folded into a nested object. Returns `undefined`
 * when no filter is supplied. Throws `SyntaxError` only for malformed JSON in
 * form (1) — callers translate that into a 400.
 *
 * Bracket values are coerced from their string form: `true`/`false` → boolean,
 * numeric strings → number, and comma-separated values under array operators
 * (`_in`, `_nin`, `_between`) → string array. Everything else stays a string.
 */
export function parseFilterQueryParams(
  searchParams: URLSearchParams,
  jsonFilter?: string,
): Record<string, unknown> | undefined {
  // Form (1): explicit JSON filter takes precedence (backward compatible).
  if (jsonFilter !== undefined && jsonFilter !== '') {
    return JSON.parse(jsonFilter) as Record<string, unknown>;
  }

  // Form (2): collect bracketed `filter[a][b]...=value` keys into a nested object.
  const root: Record<string, unknown> = {};
  let matched = false;

  for (const [key, value] of searchParams.entries()) {
    if (!key.startsWith('filter[')) continue;
    const path = parseBracketPath(key);
    if (!path) continue; // ignore a malformed key rather than 400 the whole request
    matched = true;
    setNested(root, path, coerceFilterValue(path[path.length - 1]!, value));
  }

  return matched ? root : undefined;
}

/** `filter[status][_eq]` → `['status', '_eq']`; returns null if not well-formed. */
function parseBracketPath(key: string): string[] | null {
  if (!key.startsWith('filter[')) return null;
  const segments: string[] = [];
  const re = /\[([^\]]*)\]/g;
  let m: RegExpExecArray | null;
  let lastIndex = 'filter'.length;
  while ((m = re.exec(key)) !== null) {
    if (m.index !== lastIndex) return null; // gap/garbage between segments
    if (m[1] === '') return null; // empty bracket `[]`
    segments.push(m[1]!);
    lastIndex = re.lastIndex;
  }
  if (lastIndex !== key.length) return null; // trailing garbage
  return segments.length > 0 ? segments : null;
}

function setNested(root: Record<string, unknown>, path: string[], value: unknown): void {
  let cur = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    if (typeof cur[seg] !== 'object' || cur[seg] === null) cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[path[path.length - 1]!] = value;
}

const ARRAY_OPERATORS = new Set(['_in', '_nin', '_between', '_within_bbox']);

function coerceFilterValue(operator: string, raw: string): unknown {
  if (ARRAY_OPERATORS.has(operator)) {
    return raw.split(',').map((v) => coerceScalar(v.trim()));
  }
  return coerceScalar(raw);
}

function coerceScalar(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  // Keep leading-zero / overflow-ish strings as strings; only coerce clean numbers.
  if (raw !== '' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

export function projectRelatedRow(row: ItemRow, fields: string[]): Record<string, unknown> {
  if (fields.includes('*')) {
    return {
      id: row.id,
      status: row.status,
      sort: row.sort,
      user_created: row.userCreated,
      user_updated: row.userUpdated,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
      ...(row.data ?? {}),
    };
  }
  return projectFields(row, fields);
}

export function projectFields(row: ItemRow, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.includes('.')) {
      assignNestedProjection(out, row.data ?? {}, f);
    } else if (STRUCTURAL_FIELDS.has(f)) {
      const map: Record<string, unknown> = {
        id: row.id,
        status: row.status,
        sort: row.sort,
        user_created: row.userCreated,
        user_updated: row.userUpdated,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
      };
      out[f] = map[f];
    } else {
      out[f] = row.data?.[f];
    }
  }
  return out;
}

function assignNestedProjection(out: Record<string, unknown>, source: Record<string, unknown>, token: string): void {
  const [alias, ...pathParts] = token.split('.');
  if (!alias || pathParts.length === 0) return;
  const value = source[alias];
  const path = pathParts.join('.');
  if (path === '*') {
    out[alias] = value;
    return;
  }
  if (Array.isArray(value)) {
    const previous = Array.isArray(out[alias]) ? out[alias] as unknown[] : [];
    out[alias] = value.map((item, index) => ({
      ...(isPlainRecord(previous[index]) ? previous[index] : {}),
      ...(isPlainRecord(item) ? pickNestedValue(item, path) as Record<string, unknown> : {}),
    }));
    return;
  }
  if (!isPlainRecord(value)) {
    out[alias] = value == null ? value : {};
    return;
  }
  out[alias] = {
    ...(isPlainRecord(out[alias]) ? out[alias] : {}),
    ...(pickNestedValue(value, path) as Record<string, unknown>),
  };
}

function pickNestedValue(value: unknown, path: string): unknown {
  if (!isPlainRecord(value)) return value;
  const [head, ...tail] = path.split('.');
  if (!head) return {};
  if (tail.length === 0) return { [head]: value[head] };
  const nested = pickNestedValue(value[head], tail.join('.'));
  return { [head]: nested };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function uniqueStrings(values: unknown[]): string[] {
  return [
    ...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0)),
  ];
}

function assignRelation(
  rows: ItemRow[],
  alias: string,
  resolve: (row: ItemRow) => unknown,
): void {
  for (const row of rows) {
    row.data = {
      ...(row.data ?? {}),
      [alias]: resolve(row),
    };
  }
}

function limitArray<T>(values: T[], limit: number | undefined): T[] {
  return typeof limit === 'number' ? values.slice(0, limit) : values;
}
