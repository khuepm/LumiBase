import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { collections, scopeSite } from '@lumibase/database';
import { searchIndexName, SEARCH_L10N_VERSION_ATTR, SEARCH_META_ATTRS, type SearchOptions, type SearchProvider, type SearchResult } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { type CompiledPermission } from '../services/permission-service';
import {
  SEARCH_L10N_ATTRS,
  deriveTitle,
  encryptedFieldNames,
  localeSearchAttributes,
  searchLocalizationSignature,
  localizeSearchHit,
  stripSearchInternals,
  withoutEncryptedFields,
  type SearchLocalization,
} from '../services/search-document';
import { searchLocalizationFor } from '../services/search-localization';
import { LocaleRequestError, resolveLocaleRequest } from '../services/locale-resolution';
import { ORPHAN_SCAN_START, isMissingIndex, isOrphanCursor, liveItemIds, sweepOrphanedDocuments } from '../services/search-orphans';
import { SchemaService } from '../services/schema-service';
import {
  itemServiceForRequest,
  permissionServiceForRequest,
} from '../services/item-service-factory';
import { ItemServiceError, type ItemService } from '../services/item-service';
import { requireSiteAdmin } from '../middleware/site-admin';
import {
  FIELD_FORBIDDEN_CODE,
  meiliFilterAttributes,
  meiliSortAttribute,
} from '../services/filter-guard';
import { formatSafeError } from '@lumibase/contracts/utils';

/**
 * /search — full-text search endpoint powered by the SearchProvider.
 *
 * Accepts query parameters and returns ranked results from MeiliSearch
 * (or whichever search backend is configured via the runtime adapter).
 *
 * Tenant isolation: search indexes are shared infrastructure, so the physical
 * index name is always `{siteId}__{collection}` (see `searchIndexName`). The
 * `collection` parameter is also validated against the caller's own
 * collections table before it is used, so a tenant can neither name nor reach
 * another tenant's index.
 *
 * Authorization: on top of physical-index isolation, the caller must hold a
 * `read` permission on the collection. The index is a copy that can lag behind
 * the items and does not hold everything a row rule may refer to, so the ids of
 * the hits are checked against the items themselves (`ItemService.readableIds`,
 * the conditions of the items API) before anything is returned. The remaining
 * hits are masked down to the permitted field whitelist.
 *
 * Cross-collection search: when `collection` is omitted the query fans out
 * across every collection of the caller's site (one scoped search each), and
 * the hits are merged — each tagged with its `_collection`. This powers the
 * Studio global search palette. Fan-out is capped to keep the request bounded.
 */

/** Max collections fanned out in a single cross-collection search. */
const CROSS_COLLECTION_CAP = 20;

const searchQuerySchema = z.object({
  q: z.string().min(1),
  collection: z.string().optional(),
  // Search one language (#1164 LM7): match and return translatable fields in it.
  locale: z.string().max(64).optional(),
  filter: z.string().optional(),
  sort: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const searchRouter = new Hono<AppEnv>();

/** Reserved meta attributes the Studio UI relies on; always preserved when masking. */
const SEARCH_META_KEYS: readonly string[] = [
  SEARCH_META_ATTRS.collection,
  SEARCH_META_ATTRS.title,
  SEARCH_META_ATTRS.updatedAt,
];

/** Whether the permission restricts fields at all (anything but exactly `['*']`). */
function fieldRestricted(permission: CompiledPermission): boolean {
  return !(permission.fields.length === 1 && permission.fields[0] === '*');
}

/** Whether the permission carries a row-level rule. */
function rowRestricted(permission: CompiledPermission): boolean {
  return !!permission.rule && Object.keys(permission.rule as Record<string, unknown>).length > 0;
}

/**
 * Whether a document attribute is readable under the field whitelist. Handles
 * `*` and `-field` exclusions the same way `applyFieldMask` does (a search hit
 * has no schema to resolve `*` against, so the hit's own keys stand in).
 */
function attributeReadable(permission: CompiledPermission, key: string): boolean {
  if (!fieldRestricted(permission)) return true;
  const excludes = permission.fields.filter((f) => f.startsWith('-')).map((f) => f.slice(1));
  if (excludes.includes(key)) return false;
  return permission.fields.includes('*') || permission.fields.includes(key);
}

/** Meta attributes that are not copies of item data, so always safe to name. */
const SAFE_META_ATTRS = new Set<string>(['id', SEARCH_META_ATTRS.collection, SEARCH_META_ATTRS.updatedAt]);

/**
 * The first attribute in a search `filter` / `sort` the caller may not read, or
 * null (#738). `_title` is a copy of an item field (possibly a hidden one), so a
 * field-restricted caller cannot filter or sort on it. Unquoted filter values
 * count as attributes; see `meiliFilterAttributes`. An encrypted field of the
 * collection is not readable through search by anyone.
 */
export function unreadableSearchAttribute(
  permission: CompiledPermission,
  filter: string | undefined,
  sort: string[] | undefined,
  encrypted: ReadonlySet<string> = new Set(),
): string | null {
  const refs = [...(filter ? meiliFilterAttributes(filter) : []), ...(sort ?? []).map(meiliSortAttribute)];
  for (const ref of refs) {
    // Any segment: `_flat.<field>` and `_l10n.<language>.<field>` are copies of the field.
    if (ref.split('.').some((segment) => encrypted.has(segment))) return ref;
  }
  if (!fieldRestricted(permission)) return null;
  for (const ref of refs) {
    if (SAFE_META_ATTRS.has(ref)) continue;
    const head = ref.split('.')[0] ?? ref;
    // The per-language attributes copy every field, so they are never a way around the mask.
    if (ref === SEARCH_META_ATTRS.title || INTERNAL_ATTRS.has(head) || !attributeReadable(permission, head)) return ref;
  }
  return null;
}

/**
 * Mask a search hit down to the fields the caller may read, or drop it.
 *
 * `id` and the reserved `_collection` / `_title` / `_updatedAt` meta attributes
 * are kept so the result list stays renderable; everything else must be
 * readable. `_title` is derived from the item's data (title/name/label/..., else
 * the first string field) and it is the attribute `q` is matched against. If the
 * title derived from the fields the caller CAN read differs from the stored one,
 * the stored title came from a hidden field: returning the hit would leak that
 * value and make `q` a text oracle on it (#738), so the hit is dropped.
 */
const INTERNAL_ATTRS: ReadonlySet<string> = new Set(Object.values(SEARCH_L10N_ATTRS));

export function maskSearchHit(
  hit: Record<string, unknown>,
  permission: CompiledPermission,
): Record<string, unknown> | null {
  if (!fieldRestricted(permission)) return hit;
  const masked: Record<string, unknown> = {};
  const readableData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hit)) {
    // Per-language indexing attributes hold copies of every field: never pass them on.
    if (INTERNAL_ATTRS.has(key)) continue;
    if (key === 'id' || SEARCH_META_KEYS.includes(key)) {
      masked[key] = value;
      continue;
    }
    if (attributeReadable(permission, key)) {
      masked[key] = value;
      readableData[key] = value;
    }
  }
  const id = typeof hit.id === 'string' ? hit.id : String(hit.id ?? '');
  const storedTitle = hit[SEARCH_META_ATTRS.title];
  const language = hit[SEARCH_L10N_ATTRS.language];
  if (storedTitle !== undefined && storedTitle !== deriveTitle(id, readableData, typeof language === 'string' ? language : undefined)) return null;
  return masked;
}

/**
 * The hits the caller may see: those whose item the live check finds readable
 * now, without encrypted fields, then the field mask. `dropped` counts the hits the live check removed.
 * A failing check throws: hits are never returned unchecked.
 */
async function visibleHits(
  itemService: ItemService,
  collection: string,
  hits: unknown[],
  permission: CompiledPermission,
  encrypted: ReadonlySet<string>,
  localized?: { l10n: SearchLocalization; locale: string } | null,
): Promise<{ data: Array<Record<string, unknown>>; dropped: number }> {
  if (hits.length === 0) return { data: [], dropped: 0 };
  const idOf = (hit: Record<string, unknown>): string =>
    typeof hit.id === 'string' || typeof hit.id === 'number' ? String(hit.id) : '';
  const ids = hits.map((hit) => idOf(hit as Record<string, unknown>)).filter(Boolean);
  const readable = await itemService.readableIds(collection, ids);
  const data: Array<Record<string, unknown>> = [];
  let dropped = 0;
  for (const raw of hits) {
    const hit = withoutEncryptedFields(raw as Record<string, unknown>, encrypted);
    if (!readable.has(idOf(hit))) {
      dropped += 1;
      continue;
    }
    const masked = maskSearchHit(hit, permission);
    if (!masked) continue;
    // Live check and field mask first, on the stored shape; then the reader's language.
    data.push(localized ? localizeSearchHit(hit, masked, localized.l10n, localized.locale) : stripSearchInternals(masked));
  }
  return { data, dropped };
}

/**
 * Search options for one collection in `locale` (#1164 LM7): the query is
 * matched against the caller's readable fields only, translatable and blocks
 * fields through the text indexed for that language. A collection with no
 * translatable content is searched as before.
 */
async function localizedSearch(
  schemaService: SchemaService,
  db: AppEnv['Variables']['db'],
  siteId: string,
  collection: string,
  locale: string | null,
  permission: CompiledPermission,
): Promise<{ l10n: SearchLocalization; locale: string; attributesToSearchOn: string[]; signature: string } | null> {
  if (!locale) return null;
  const compiled = await schemaService.getCompiled(collection);
  if (!compiled) return null;
  const l10n = await searchLocalizationFor(db, siteId, compiled.fields, (name) => schemaService.getCompiled(name));
  if (!l10n) return null;
  return {
    l10n,
    locale,
    signature: searchLocalizationSignature(l10n),
    attributesToSearchOn: localeSearchAttributes(
      l10n,
      compiled.fields.map((f) => f.name),
      locale,
      (field) => attributeReadable(permission, field),
    ),
  };
}

/** The collection's encrypted fields. A schema that cannot be read fails the search: nothing is returned unchecked. */
async function encryptedFieldsOf(schemaService: SchemaService, collection: string): Promise<Set<string>> {
  const compiled = await schemaService.getCompiled(collection);
  if (!compiled) throw new Error(`The schema of collection "${collection}" is not available.`);
  return encryptedFieldNames(compiled.fields);
}

const EMPTY_RESULT = { hits: [], totalHits: 0, processingTimeMs: 0 };

/** The engine refused `attributesToSearchOn`: the index has no document with that leaf yet. */
function isMissingSearchAttribute(err: unknown): boolean {
  const e = err as { message?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  return /invalid_search_attributes_to_search_on|is not searchable/i.test(
    `${String(e?.message ?? '')} ${String(e?.code ?? '')} ${String(e?.cause?.code ?? '')}`,
  );
}

/**
 * Run one search. In a language, a collection whose index was built before
 * per-language search (or before that language was enabled) has no text for
 * it: the answer is no hits and `stale`, not an error, until it is reindexed.
 */
async function runSearch(
  search: SearchProvider,
  index: string,
  q: string,
  options: SearchOptions,
  localized: { attributesToSearchOn: string[]; signature: string } | null,
): Promise<{ result: SearchResult<Record<string, unknown>>; stale: boolean }> {
  if (!localized) return { result: await search.search(index, q, options), stale: false };
  // The caller can read no searchable field of this collection.
  if (localized.attributesToSearchOn.length === 0) return { result: EMPTY_RESULT, stale: false };
  let result: SearchResult<Record<string, unknown>>;
  try {
    result = await search.search(index, q, { ...options, attributesToSearchOn: localized.attributesToSearchOn });
  } catch (err) {
    if (!isMissingSearchAttribute(err)) throw err;
    return { result: EMPTY_RESULT, stale: true };
  }
  return { result, stale: await hasStaleDocuments(search, index, localized.signature) };
}

/**
 * Whether the index holds a document indexed under another language setup
 * (QA 2026-12-19 LM-07). Once one document has the per-language leaves the
 * engine stops refusing the search, so the older documents are found by
 * their `_l10nv` signature instead. An index whose settings predate the
 * signature cannot be asked; it is reported fresh, and the next write
 * configures it.
 */
async function hasStaleDocuments(search: SearchProvider, index: string, signature: string): Promise<boolean> {
  try {
    const { totalHits } = await search.search(index, '', {
      filter: `${SEARCH_L10N_VERSION_ATTR} NOT EXISTS OR ${SEARCH_L10N_VERSION_ATTR} != ${JSON.stringify(signature)}`,
      limit: 0,
    });
    return totalHits > 0;
  } catch (err) {
    console.warn('[search] could not check the index for documents to reindex', { index, err: formatSafeError(err) });
    return false;
  }
}

/** Stale documents read per round, and the most rounds, when the index cannot be enumerated. */
const ORPHAN_BATCH = 1000;
const ORPHAN_ROUNDS = 10;

/**
 * The end of a reindex with an engine whose documents cannot be listed
 * (`SearchProvider.documentIds`): remove the documents still indexed under
 * another language setup whose item is not live. It reaches those documents
 * only, and as many as the engine returns to one query, so the scan it stands
 * in for is reported `partial`. Returns how many were removed.
 */
async function removeStaleOrphans(
  search: SearchProvider,
  db: AppEnv['Variables']['db'],
  siteId: string,
  schemaService: SchemaService,
  collection: string,
): Promise<number> {
  const compiled = await schemaService.getCompiled(collection);
  if (!compiled) return 0;
  const l10n = await searchLocalizationFor(db, siteId, compiled.fields, (name) => schemaService.getCompiled(name));
  if (!l10n) return 0;
  const signature = searchLocalizationSignature(l10n);
  const index = searchIndexName(siteId, collection);
  const filter = `${SEARCH_L10N_VERSION_ATTR} NOT EXISTS OR ${SEARCH_L10N_VERSION_ATTR} != ${JSON.stringify(signature)}`;
  let removed = 0;
  let offset = 0;
  for (let round = 0; round < ORPHAN_ROUNDS; round++) {
    const { hits } = await search.search(index, '', { filter, limit: ORPHAN_BATCH, offset, attributesToRetrieve: ['id'] });
    const ids = hits.map((hit) => String(hit.id)).filter(Boolean);
    if (ids.length === 0) break;
    const live = await liveItemIds(db, siteId, collection, ids);
    const orphans = ids.filter((id) => !live.has(id));
    if (orphans.length > 0) await search.delete(index, orphans);
    removed += orphans.length;
    // Live documents still waiting for the indexer stay in the result: skip past them.
    offset += ids.length - orphans.length;
    if (ids.length < ORPHAN_BATCH) break;
  }
  return removed;
}

searchRouter.get('/', async (c) => {
  const parsed = searchQuerySchema.safeParse(
    Object.fromEntries(new URL(c.req.url).searchParams),
  );
  if (!parsed.success) {
    return c.json(
      {
        errors: parsed.error.issues.map((i) => ({
          code: 'VALIDATION',
          message: i.message,
          path: i.path.map(String),
        })),
      },
      400,
    );
  }

  const { q, collection, filter, sort, limit = 20, offset = 0 } = parsed.data;

  // A language the site does not serve is refused before the engine is asked.
  let locale: string | null = null;
  try {
    locale = (await resolveLocaleRequest(c.get('db'), c.get('siteId'), { locale: parsed.data.locale }))?.locale ?? null;
  } catch (err) {
    if (!(err instanceof LocaleRequestError)) throw err;
    return c.json({ errors: [{ code: err.code, message: err.message }] }, 400);
  }

  const runtime = c.get('runtime');
  const search = runtime.search;
  const siteId = c.get('siteId');
  const db = c.get('db');

  if (!search) {
    return c.json(
      {
        errors: [
          { code: 'SERVICE_UNAVAILABLE', message: 'Search service is not available.' },
        ],
      },
      503,
    );
  }

  const searchOptions = {
    filter: filter || undefined,
    sort: sort ? sort.split(',') : undefined,
    limit,
    offset,
  };

  const permissionService = permissionServiceForRequest(c);
  const schemaService = new SchemaService({ db, siteId, cache: runtime.cache });
  const itemService = itemServiceForRequest(c);

  try {
    // ── Cross-collection: fan out across every collection of the site ──────
    //
    // Authorization is enforced PER collection: only collections the caller can
    // `read` are searched, and each collection's hits go through the
    // live check and are masked to its field whitelist. A collection the caller
    // cannot read is silently skipped (it must not even reveal its existence).
    if (!collection) {
      const siteCollections = await db
        .select({ name: collections.name })
        .from(collections)
        .where(scopeSite(collections.siteId, siteId))
        .limit(CROSS_COLLECTION_CAP + 1);

      const truncated = siteCollections.length > CROSS_COLLECTION_CAP;
      const names = siteCollections.slice(0, CROSS_COLLECTION_CAP).map((r) => r.name);

      const searched: string[] = [];
      const needsReindex: string[] = [];
      const failed: string[] = [];
      let answered = 0;
      const perCollection = await Promise.all(
        names.map(async (name) => {
          const perm = await permissionService.canAccess(name, 'read');
          if (!perm) return []; // caller can't read this collection — skip it
          try {
            const encrypted = await encryptedFieldsOf(schemaService, name);
            // A filter/sort naming a field this caller cannot read in this
            // collection skips it too, decided without looking at its data (#738).
            if (unreadableSearchAttribute(perm, searchOptions.filter, searchOptions.sort, encrypted) !== null) return [];
            searched.push(name);
            const localized = await localizedSearch(schemaService, db, siteId, name, locale, perm);
            const { result: r, stale } = await runSearch(search, searchIndexName(siteId, name), q, searchOptions, localized);
            if (stale) needsReindex.push(name);
            const { data } = await visibleHits(itemService, name, r.hits, perm, encrypted, localized);
            answered += 1;
            return data.map((hit) => ({ _collection: name, ...hit }));
          } catch (err) {
            // One collection must not fail the whole query. A collection that was
            // never indexed has no hits; any other failure (engine or live check)
            // leaves the answer incomplete, and the caller is told so.
            if (isMissingIndex(err)) {
              answered += 1;
            } else {
              failed.push(name);
              console.warn('[search] collection left out of a cross-collection search', {
                siteId,
                collection: name,
                err: formatSafeError(err),
              });
            }
            return [];
          }
        }),
      );

      // Every collection that was tried failed: that is no empty result. With
      // nothing to try (no readable collection, or all skipped) it is one.
      if (failed.length > 0 && answered === 0) {
        return c.json(
          { errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'Search service encountered an error.' }] },
          503,
        );
      }

      const merged = perCollection.flat();
      if (truncated) {
        console.warn('[search] cross-collection fan-out capped', {
          siteId,
          cap: CROSS_COLLECTION_CAP,
        });
      }
      return c.json({
        data: merged.slice(0, limit),
        meta: {
          totalHits: merged.length,
          query: q,
          collections: searched,
          truncated,
          ...(locale ? { locale } : {}),
          ...(needsReindex.length > 0 ? { reindexRequired: needsReindex.sort() } : {}),
          ...(failed.length > 0 ? { failedCollections: failed.sort() } : {}),
          liveChecked: true,
          limit,
          offset,
        },
      });
    }

    // ── Single collection ──────────────────────────────────────────────────
    // Authorization: require collection `read` permission for the caller.
    const permission = await permissionService.canAccess(collection, 'read');
    if (!permission) {
      return c.json(
        { errors: [{ code: 'FORBIDDEN', message: `Action "read" on "${collection}" is not allowed.` }] },
        403,
      );
    }

    // Tenant isolation: the requested collection MUST belong to the caller's
    // site. Without this a caller could pass an arbitrary collection name and
    // (combined with index naming) probe other tenants' data.
    const [coll] = await db
      .select({ name: collections.name })
      .from(collections)
      .where(and(scopeSite(collections.siteId, siteId), eq(collections.name, collection)))
      .limit(1);
    if (!coll) {
      return c.json(
        {
          errors: [{ code: 'NOT_FOUND', message: `Collection "${collection}" not found.` }],
        },
        404,
      );
    }

    // Readable-field guard (#738): refuse a filter/sort on a hidden attribute
    // before the engine sees it, with the same code and status whatever the data.
    const encrypted = await encryptedFieldsOf(schemaService, collection);
    const unreadable = unreadableSearchAttribute(permission, searchOptions.filter, searchOptions.sort, encrypted);
    if (unreadable !== null) {
      return c.json(
        {
          errors: [
            {
              code: FIELD_FORBIDDEN_CODE,
              message: `Attribute "${unreadable}" cannot be used in a search filter or sort.`,
            },
          ],
        },
        403,
      );
    }

    const localized = await localizedSearch(schemaService, db, siteId, collection, locale, permission);
    const { result, stale } = await runSearch(search, searchIndexName(siteId, collection), q, searchOptions, localized);
    const { data, dropped } = await visibleHits(itemService, collection, result.hits, permission, encrypted, localized);
    // The engine's total counts every matching document, including rows the
    // rule hides and hits matched on a hidden field: a count oracle (#738).
    // A restricted caller gets the number of hits it can actually see.
    const restricted = fieldRestricted(permission) || rowRestricted(permission);
    return c.json({
      data,
      meta: {
        totalHits: restricted ? data.length : Math.max(data.length, result.totalHits - dropped),
        processingTimeMs: result.processingTimeMs,
        collection,
        query: q,
        limit,
        offset,
        ...(locale ? { locale } : {}),
        ...(stale ? { reindexRequired: [collection] } : {}),
        liveChecked: true,
      },
    });
  } catch (err) {
    console.error('[search] error', formatSafeError(err));
    return c.json(
      {
        errors: [
          { code: 'SERVICE_UNAVAILABLE', message: 'Search service encountered an error.' },
        ],
      },
      503,
    );
  }
});

const reindexSchema = z.object({
  collection: z.string().min(1),
  cursor: z.string().min(1).nullish(),
  limit: z.number().int().min(1).max(500).optional(),
});

/**
 * Send a page of a collection to the search index again (#1164 LM7). Needed
 * after the site's languages or fallback chains change, and once for content
 * indexed before per-language search. Site admins only. Call again with
 * `nextCursor` until it is `null`.
 *
 * After the last item the scan for documents without a live item starts, on
 * the same cursor: the first page in the same request, then one page per
 * request. `removed` counts what a request removed; the last answer says in
 * `orphanScan` whether the whole index was checked.
 */
searchRouter.post('/reindex', requireSiteAdmin(), async (c) => {
  const parsed = reindexSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const runtime = c.get('runtime');
  if (!runtime.search && !runtime.queue) {
    return c.json({ errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'Search service is not available.' }] }, 503);
  }
  try {
    const { collection, limit } = parsed.data;
    const db = c.get('db');
    const siteId = c.get('siteId');
    const { search } = runtime;
    // On every call, the document scan included: the index name is built from it.
    const [coll] = await db
      .select({ id: collections.id })
      .from(collections)
      .where(and(scopeSite(collections.siteId, siteId), eq(collections.name, collection)))
      .limit(1);
    if (!coll) return c.json({ errors: [{ code: 'NOT_FOUND', message: `Collection "${collection}" not found.` }] }, 404);
    const scanning = isOrphanCursor(parsed.data.cursor);
    const page: { indexed: number; failed?: number; nextCursor: string | null } = scanning
      ? { indexed: 0, nextCursor: null }
      : await itemServiceForRequest(c).reindexSearch(collection, { cursor: parsed.data.cursor ?? null, limit });
    // Not one item of the page was accepted: stay on this page instead of walking the collection.
    if (page.indexed === 0 && page.failed) {
      return c.json({
        errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'No item of this page could be sent to the search index. Call again with the same cursor.' }],
      }, 503);
    }
    if (page.nextCursor !== null) return c.json({ data: { collection, ...page } });

    try {
      if (search?.documentIds) {
        const sweep = await sweepOrphanedDocuments(
          { search: search as typeof search & Required<Pick<typeof search, 'documentIds'>>, db, siteId },
          collection,
          isOrphanCursor(parsed.data.cursor) ? parsed.data.cursor : ORPHAN_SCAN_START,
          limit ?? 500,
        );
        return c.json({ data: { collection, ...page, ...sweep } });
      }
      const removed = search
        ? await removeStaleOrphans(search, db, siteId, new SchemaService({ db, siteId, cache: runtime.cache }), collection)
        : 0;
      return c.json({ data: { collection, ...page, removed, orphanScan: 'partial' } });
    } catch (err) {
      // Not a success: documents without a live item may still be there.
      console.error('[search] could not remove orphaned documents after reindex', { siteId, collection, err: formatSafeError(err) });
      return c.json({
        errors: [{
          code: 'SERVICE_UNAVAILABLE',
          message: 'The search engine could not be checked for documents of deleted items. Call again with the same cursor.',
        }],
      }, 503);
    }
  } catch (err) {
    if (err instanceof ItemServiceError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});
