import { schema } from '@lumibase/database';
import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { recordEdgeUrl } from '@lumibase/runtime';
import type { AppEnv, Variables } from '../env';
import { scopedDbFor } from '../middleware/db';
import { prepareSiteDatabase } from '../middleware/db-routing';
import {
  canonicalDeliverEdgeUrl,
  DELIVER_APP_CACHE_TTL_SECONDS,
  deliverAppCacheKey,
  deliverAppCacheTags,
  deliveryVariantHash,
  etagMatches,
  PUBLIC_DELIVERY_VARY,
  resolveDeliveryCachePolicy,
  weakEtag,
  type DeliverAppCacheEntry,
} from '../services/delivery-cache';
import {
  assertPublicIdentifier,
  SAFE_FIELD_NAME,
} from '../services/identifier-guard';
import {
  buildNegativeCache,
  negativePageKey,
  negativeSiteKey,
  resolveNegativeTtl,
} from '../services/negative-cache';
import { buildSeo } from '../services/seo-builder';
import { isTranslatableField } from '@lumibase/contracts/schemas';
import { hasBlocksFields, resolveBlockTemplates } from '../services/blocks';
import { SchemaService } from '../services/schema-service';
import {
  LocaleRequestError,
  flattenTranslatable,
  localeCacheToken,
  localeMetaOf,
  resolveLocaleRequest,
  localeReadSource,
  type LocaleMeta,
  type LocaleRead,
} from '../services/locale-resolution';
import { PERSONALISATION_VARY } from '../modules/personalisation/context';
import {
  applyItemVariants,
  applyPageVariant,
  DEFAULT_AUDIENCE_TOKEN,
  edgeUrlWithAudience,
  resolveDeliveryAudience,
  utcDay,
  type DeliveryAudience,
} from '../modules/personalisation/delivery';
import { PersonalisationRepository } from '../modules/personalisation/repo';
import {
  NO_EXPERIMENTS,
  applyItemExperiments,
  applyPageExperiment,
  edgeUrlWithExperiments,
  experimentsHeaderValue,
  resolveDeliveryExperiments,
  EXPERIMENTS_HEADER,
  type DeliveryExperiments,
} from '../modules/experiments/delivery';
import { ExperimentRepository } from '../modules/experiments/repo';

/**
 * Delivery API — implements the "1-Roundtrip Rule" (Strict Rule #3).
 *
 * GET /api/v1/deliver/page/:site_id/:slug
 *   1. Fetch the `pages` record scoped by site_id + slug (multi-tenancy).
 *   2. Read `layoutConfig.sections` and resolve declared data dependencies.
 *   3. Parallel-fetch each section's collection data via Drizzle.
 *   4. Merge layout + data into a single JSON payload.
 */
export const deliverRouter = new Hono<AppEnv>();

const DEFAULT_SECTION_LIMIT = 10;
const MAX_SECTION_LIMIT = 50;

interface SectionConfig {
  id: string;
  component: string;
  styleConfig?: Record<string, unknown>;
  data?: Record<string, unknown>;
  /** Optional declarative data binding the resolver will hydrate. */
  source?: {
    collection: string;
    limit?: number;
    orderBy?: string;
    /**
     * Never honoured: delivery serves published items only, and page writes
     * refuse any other value (#1006). Drafts are previewed with a preview token.
     */
    status?: string;
    /** Emit a normalised `_seo` block per item (Req 14.1). */
    seo?: boolean | { jsonLdType?: string };
  };
}

interface LayoutConfig {
  sections?: SectionConfig[];
}

interface DeliveryItemRow {
  id: string;
  status: string;
  sort: number;
  data: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export function clampLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_SECTION_LIMIT;
  return Math.min(Math.max(Math.floor(limit), 1), MAX_SECTION_LIMIT);
}

function fieldExpression(name: string): SQL | undefined {
  switch (name) {
    case 'id':
      return sql`${schema.items.id}`;
    case 'status':
      return sql`${schema.items.status}`;
    case 'sort':
      return sql`${schema.items.sort}`;
    case 'created_at':
    case 'createdAt':
      return sql`${schema.items.createdAt}`;
    case 'updated_at':
    case 'updatedAt':
      return sql`${schema.items.updatedAt}`;
    default:
      if (!SAFE_FIELD_NAME.test(name)) return undefined;
      return sql`${schema.items.data}->>${name}`;
  }
}

export function buildSort(orderBy?: string, localized?: { fields: ReadonlySet<string>; locale: string }) {
  if (!orderBy) return [desc(schema.items.updatedAt)];
  const direction = orderBy.startsWith('-') ? 'desc' : 'asc';
  const field = orderBy.replace(/^-/, '');
  // A translatable field sorts by its value in the requested language (#1164 LM6).
  const expression =
    localized?.fields.has(field) && SAFE_FIELD_NAME.test(field)
      ? sql`${schema.items.data}->${field}->>${localized.locale}`
      : fieldExpression(field);
  if (!expression) return [desc(schema.items.updatedAt)];
  return direction === 'desc' ? [desc(expression)] : [asc(expression)];
}

/**
 * SQL predicate restricting results to the current Publish_Window (Req 7.5):
 * `publishAt` is unset or in the past AND `unpublishAt` is unset or in the
 * future. Items with a future `publishAt` or an elapsed `unpublishAt` are
 * excluded even when `status='published'`.
 */
function publishWindowClause(): SQL | undefined {
  const now = new Date();
  return and(
    or(isNull(schema.items.publishAt), lte(schema.items.publishAt, now)),
    or(isNull(schema.items.unpublishAt), gt(schema.items.unpublishAt, now)),
  );
}

/**
 * Fields a public page must never carry: encrypted fields (stored as
 * ciphertext) and anything classified pii/phi. Delivery has no caller to
 * decrypt for or to authorise, so these are left out rather than masked.
 */
async function withheldFieldNames(db: Variables['db'], collectionId: string): Promise<string[]> {
  const rows = await db
    .select({ name: schema.fields.name, encrypted: schema.fields.encrypted, classification: schema.fields.classification })
    .from(schema.fields)
    .where(eq(schema.fields.collectionId, collectionId));
  return (Array.isArray(rows) ? rows : [])
    .filter((f) => f && typeof f.name === 'string' && (f.encrypted === true || f.classification === 'pii' || f.classification === 'phi'))
    .map((f) => f.name);
}

function withoutFields(row: DeliveryItemRow, names: string[]): DeliveryItemRow {
  if (names.length === 0 || !row.data || typeof row.data !== 'object' || Array.isArray(row.data)) return row;
  const data = { ...(row.data as Record<string, unknown>) };
  for (const name of names) delete data[name];
  return { ...row, data };
}

function serializeItem(
  row: DeliveryItemRow,
  seo?: { jsonLdType?: string },
): Record<string, unknown> {
  const data =
    row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : {};

  const out: Record<string, unknown> = {
    ...data,
    id: row.id,
    status: row.status,
    sort: row.sort,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };

  if (seo) {
    const block = buildSeo(out, { jsonLdType: seo.jsonLdType });
    if (block) out._seo = block;
  }

  return out;
}

/**
 * Public provenance projection (C2PA-inspired). Deliberately excludes
 * internal data such as run inputs or prompt material — only the lineage
 * facts a downstream consumer needs to attribute the content.
 */
interface ItemProvenanceView {
  authorType: string;
  model: string | null;
  confidence: number | null;
  constitutionHash: string | null;
  sources: unknown;
  revisedAt: Date;
}

async function loadProvenance(
  db: Variables['db'],
  siteId: string,
  itemIds: string[],
): Promise<Map<string, ItemProvenanceView>> {
  const result = new Map<string, ItemProvenanceView>();
  if (itemIds.length === 0) return result;

  const rows = await db
    .select({
      itemId: schema.revisions.itemId,
      authorType: schema.revisions.authorType,
      model: schema.revisions.model,
      confidence: schema.revisions.confidence,
      constitutionHash: schema.revisions.constitutionHash,
      sources: schema.revisions.sources,
      createdAt: schema.revisions.createdAt,
    })
    .from(schema.revisions)
    .where(
      and(
        eq(schema.revisions.siteId, siteId),
        inArray(schema.revisions.itemId, itemIds),
        eq(schema.revisions.staged, false),
      ),
    )
    .orderBy(desc(schema.revisions.createdAt));

  for (const row of rows) {
    // Rows are newest-first; keep only the latest revision per item.
    if (result.has(row.itemId)) continue;
    result.set(row.itemId, {
      authorType: row.authorType,
      model: row.model,
      confidence: row.confidence,
      constitutionHash: row.constitutionHash,
      sources: row.sources,
      revisedAt: row.createdAt,
    });
  }
  return result;
}

async function hydrateSection(
  db: Variables['db'],
  siteId: string,
  section: SectionConfig,
  withProvenance = false,
  read: LocaleRead | null = null,
) {
  const base = {
    id: section.id,
    component: section.component,
    styleConfig: section.styleConfig ?? {},
    data: section.data ?? {},
  };

  if (!section.source?.collection) return base;

  const [collection] = await db
    .select()
    .from(schema.collections)
    .where(
      and(
        eq(schema.collections.siteId, siteId),
        eq(schema.collections.name, section.source.collection),
      ),
    )
    .limit(1);

  if (!collection) {
    return {
      ...base,
      data: { ...base.data, items: [] },
      sourceError: {
        code: 'SOURCE_COLLECTION_NOT_FOUND',
        collection: section.source.collection,
      },
    };
  }

  // Locale resolution (#1164 LM6): the collection's fields say which values are language maps.
  const localized = read ? await localizedCollection(db, siteId, section.source.collection) : null;

  const rows = await db
    .select({
      id: schema.items.id,
      status: schema.items.status,
      sort: schema.items.sort,
      data: schema.items.data,
      translationStatus: schema.items.translationStatus,
      createdAt: schema.items.createdAt,
      updatedAt: schema.items.updatedAt,
    })
    .from(schema.items)
    .where(
      and(
        eq(schema.items.siteId, siteId),
        eq(schema.items.collectionId, collection.id),
        // Public delivery serves published items only. `source.status` is not
        // honoured: a page is readable by anyone, so it must never become a
        // way to publish drafts.
        eq(schema.items.status, 'published'),
        isNull(schema.items.deletedAt),
        // Publish_Window filter (Req 7.5): only items currently in window.
        publishWindowClause(),
      ),
    )
    // Manual-sort collections (#690) default to their editor-defined order.
    .orderBy(
      ...(!section.source.orderBy && (collection.meta as Record<string, unknown> | null)?.manualSort === true
        ? [asc(schema.items.sort), asc(schema.items.createdAt), asc(schema.items.id)]
        : buildSort(section.source.orderBy, read && localized ? { fields: localized.translatable, locale: read.locale } : undefined)),
    )
    .limit(clampLimit(section.source.limit));

  const seoOption = section.source.seo
    ? { jsonLdType: typeof section.source.seo === 'object' ? section.source.seo.jsonLdType : undefined }
    : undefined;
  const withheld = rows.length > 0 ? await withheldFieldNames(db, collection.id) : [];
  if (read && localized) {
    for (const row of rows) {
      const source = localeReadSource(localized.fields, row.data as Record<string, unknown>, read, (row as { translationStatus?: unknown }).translationStatus);
      row.data = flattenTranslatable(localized.fields, source, read, row.id, localized.blockTemplates);
    }
  }
  // The status is used to resolve the read; it is not part of the payload.
  for (const row of rows) delete (row as { translationStatus?: unknown }).translationStatus;
  const items = rows.map((row) => serializeItem(withoutFields(row as DeliveryItemRow, withheld), seoOption));

  if (withProvenance) {
    const provenance = await loadProvenance(
      db,
      siteId,
      rows.map((row) => row.id),
    );
    for (const item of items) {
      const view = provenance.get(item['id'] as string);
      if (view) item['_provenance'] = view;
    }
  }

  return {
    ...base,
    data: {
      ...base.data,
      items,
    },
  };
}

/** Fields of a section's collection, for flattening its items to one language. */
async function localizedCollection(db: Variables['db'], siteId: string, collection: string) {
  const schemaService = new SchemaService({ db, siteId });
  const compiled = await schemaService.getCompiled(collection);
  if (!compiled) return null;
  return {
    fields: compiled.fields,
    translatable: new Set(compiled.fields.filter((f) => isTranslatableField(f)).map((f) => f.name)),
    blockTemplates: hasBlocksFields(compiled.fields)
      ? await resolveBlockTemplates(compiled.fields, (name) => schemaService.getCompiled(name))
      : undefined,
  };
}

/**
 * Public llms.txt index per site (content-os task 4.3; Req 4.5).
 *
 * Follows the llms.txt convention (H1 title, blockquote summary, H2 link
 * sections) so LLM crawlers and agents can discover what the site publishes
 * and where the machine-readable surfaces live. Only public facts are
 * listed: visible non-system collections and published pages — never drafts,
 * hidden collections or internal agent state.
 */
deliverRouter.get('/llms.txt/:site_id', async (c) => {
  const siteId = c.req.param('site_id');
  const shape = assertPublicIdentifier('siteId', siteId);
  if (!shape.ok) {
    return c.text('Site not found.', 404);
  }

  // The site comes from the path, not `withTenant`; scope to it (B130).
  await prepareSiteDatabase(c, siteId);
  const db = scopedDbFor(c, siteId);
  const cache = c.get('runtime')?.cache;
  const ttl = resolveNegativeTtl(c.env);
  const neg =
    cache && ttl > 0
      ? buildNegativeCache(cache, ttl, {
          onNegativeHit: () => {
            void import('./metrics').then((m) => m.cacheNegativeHitsTotal.inc());
          },
          onNegativeWrite: () => {
            void import('./metrics').then((m) => m.cacheNegativeWritesTotal.inc());
          },
        })
      : null;

  const site = await (neg
    ? neg.resolve(negativeSiteKey(siteId), async () => {
        const [row] = await db
          .select({ id: schema.sites.id, name: schema.sites.name, domain: schema.sites.domain })
          .from(schema.sites)
          .where(eq(schema.sites.id, siteId))
          .limit(1);
        return row ?? null;
      })
    : (async () => {
        const [row] = await db
          .select({ id: schema.sites.id, name: schema.sites.name, domain: schema.sites.domain })
          .from(schema.sites)
          .where(eq(schema.sites.id, siteId))
          .limit(1);
        return row ?? null;
      })());

  if (!site) {
    return c.text('Site not found.', 404);
  }

  const [cols, publishedPages] = await Promise.all([
    db
      .select({
        name: schema.collections.name,
        label: schema.collections.label,
        note: schema.collections.note,
      })
      .from(schema.collections)
      .where(
        and(
          eq(schema.collections.siteId, siteId),
          eq(schema.collections.hidden, false),
          eq(schema.collections.system, false),
        ),
      )
      .orderBy(asc(schema.collections.name)),
    db
      .select({ slug: schema.pages.slug, title: schema.pages.title })
      .from(schema.pages)
      .where(eq(schema.pages.siteId, siteId))
      .orderBy(asc(schema.pages.slug))
      .limit(100),
  ]);

  const base = `/api/v1/deliver`;
  const lines: string[] = [
    `# ${site.name}`,
    '',
    `> Content published by ${site.name} via LumiBase, an Edge-native headless CMS. Pages are served as a single JSON payload; append \`?provenance=true\` for C2PA-style authorship lineage on every item.`,
    '',
    '## Pages',
    '',
    ...(publishedPages.length > 0
      ? publishedPages.map((p) => `- [${p.title}](${base}/page/${site.id}/${p.slug}): page delivery JSON`)
      : ['- No public pages yet.']),
    '',
    '## Collections',
    '',
    ...(cols.length > 0
      ? cols.map((col) => `- ${col.label ?? col.name} (\`${col.name}\`)${col.note ? `: ${col.note}` : ''}`)
      : ['- No public collections yet.']),
    '',
    '## Optional',
    '',
    `- [Provenance](${base}/page/${site.id}/{slug}?provenance=true): per-item authorType, model and confidence`,
    '',
  ];

  return c.text(lines.join('\n'), 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    // `max-age` (not `s-maxage`) — this one is browser-cacheable too, so it
    // needs the tenant-input declaration just as much as the page route (#390).
    'Cache-Control': 'public, max-age=300',
    Vary: PUBLIC_DELIVERY_VARY,
  });
});

function sectionCollections(layoutConfig: unknown): string[] {
  const layout = (layoutConfig ?? {}) as LayoutConfig;
  const names = new Set<string>();
  for (const section of layout.sections ?? []) {
    const collection = section.source?.collection;
    if (typeof collection === 'string' && collection.length > 0) {
      names.add(collection);
    }
  }
  return [...names];
}

/** Personalisation inputs for {@link buildPagePayload} (#762). */
interface PayloadPersonalisation {
  repo: PersonalisationRepository;
  audience: DeliveryAudience;
}

type PagePayload = Awaited<ReturnType<typeof buildPagePayload>>;

/** Set `X-Lumi-Experiments` from what the payload says was applied (#763). */
function experimentsHeader(c: Context<AppEnv>, body: { experiments?: Array<{ key: string; arm: string }> } | undefined) {
  const value = experimentsHeaderValue(body?.experiments);
  if (value) c.header(EXPERIMENTS_HEADER, value);
}

/**
 * Hydrate every section of a page into the delivery payload. With an
 * audience, the page's published variant replaces its title / layout first,
 * and item variants are merged over the hydrated items.
 */
async function buildPagePayload(
  db: Variables['db'],
  siteId: string,
  pageRow: { id: string; title: string; slug: string; layoutConfig: unknown },
  withProvenance: boolean,
  personal?: PayloadPersonalisation,
  experiments: DeliveryExperiments = NO_EXPERIMENTS,
  read: LocaleRead | null = null,
) {
  const audienceId = personal?.audience.audience?.id;
  const pageVariant = audienceId
    ? (await personal!.repo.publishedVariants('page', [pageRow.id], audienceId))[0]
    : undefined;
  // An experiment arm wins over an audience variant on the same page (#763).
  const page = applyPageExperiment(applyPageVariant(pageRow, pageVariant), experiments);
  const layout = (page.layoutConfig ?? {}) as LayoutConfig;
  const sections = layout.sections ?? [];
  const resolved = await Promise.all(
    sections.map((section) => hydrateSection(db, siteId, section, withProvenance, read)),
  );
  const payload: {
    page: { title: string; slug: string };
    sections: typeof resolved;
    personalisation?: { audience: string | null; variants: string[] };
    experiments?: Array<{ key: string; arm: string }>;
    locale?: LocaleMeta;
  } = {
    page: {
      title: page.title,
      slug: page.slug,
    },
    sections: resolved,
  };
  if (personal?.audience.active) {
    const itemVariants = audienceId ? await applyItemVariants(personal.repo, payload, audienceId) : [];
    payload.personalisation = {
      audience: personal.audience.audience?.key ?? null,
      variants: [...(pageVariant ? [pageVariant.id] : []), ...itemVariants],
    };
  }
  if (experiments.active) {
    const applied = applyItemExperiments(payload, experiments, pageRow.id);
    if (applied.length > 0) payload.experiments = applied;
  }
  if (read) {
    // An audience variant or an experiment arm may have put a language map
    // back over a flattened field; flatten those items once more. (A flat JSON
    // value whose keys are all language codes is the one shape this second
    // pass can misread; it only runs when a variant or an arm is active.)
    if (personal?.audience.active || experiments.active) {
      for (let i = 0; i < sections.length; i += 1) {
        const collection = sections[i]?.source?.collection;
        const items = (payload.sections[i]?.data as { items?: unknown } | undefined)?.items;
        if (!collection || !Array.isArray(items)) continue;
        const localized = await localizedCollection(db, siteId, collection);
        if (!localized) continue;
        const translatableOnly = localized.fields.filter((f) => localized.translatable.has(f.name));
        for (let j = 0; j < items.length; j += 1) {
          const item = items[j] as Record<string, unknown>;
          items[j] = flattenTranslatable(translatableOnly, item, read, String(item['id'] ?? ''));
        }
      }
    }
    payload.locale = localeMetaOf(read);
  }
  return payload;
}

/**
 * Cheap site-level content fingerprint used as the ETag source
 * (high-load-cache-readiness Req 1.2/1.3; design §3.2). One aggregate query
 * instead of hydrating every section, so an `If-None-Match` revalidation can
 * be answered with 304 without touching per-section item queries.
 *
 * Trade-offs (deliberate — correctness over hit-rate):
 *  - `maxUpdatedAt` is site-wide, so ANY item write in the site rotates the
 *    ETag of every page. Never stale, only a lower 304 hit-rate.
 *  - `visibleCount` counts items currently inside their Publish_Window, so a
 *    scheduled publish/unpublish (which changes visibility without touching
 *    any row) also rotates the ETag. An item entering and another leaving the
 *    window in the same instant cancels out; that residue is bounded by the
 *    shared-cache `s-maxage` staleness budget.
 */
async function contentFingerprint(db: Variables['db'], siteId: string) {
  const [row] = await db
    .select({
      maxUpdatedAt: sql<string | null>`max(${schema.items.updatedAt})`,
      visibleCount: sql<number>`count(*) filter (where ${schema.items.status} = 'published' and ${schema.items.deletedAt} is null and (${schema.items.publishAt} is null or ${schema.items.publishAt} <= now()) and (${schema.items.unpublishAt} is null or ${schema.items.unpublishAt} > now()))::int`,
    })
    .from(schema.items)
    .where(eq(schema.items.siteId, siteId));
  return row ?? { maxUpdatedAt: null, visibleCount: 0 };
}

deliverRouter.get('/page/:site_id/:slug', async (c) => {
  const { site_id: siteId, slug } = c.req.param();

  // Shared caches must never mix tenants: the site is in the URL here, but
  // other API surfaces route on these headers (design §15.4; #390).
  c.header('Vary', PUBLIC_DELIVERY_VARY);

  // Tier 1 — shape guard (Req 19.1): reject before any DB / cache op.
  // Same 404 body as a real miss so the endpoint is not an oracle.
  const siteShape = assertPublicIdentifier('siteId', siteId);
  const slugShape = assertPublicIdentifier('slug', slug);
  if (!siteShape.ok || !slugShape.ok) {
    c.header('Cache-Control', 'no-store');
    // MUST stay byte-identical to the real-miss 404 below (design §14.6,
    // dod-review §2c "404 không thành oracle") — a distinct body would tell a
    // prober which identifiers are well-formed.
    return c.json({ error: 'Page not found.' }, 404);
  }

  // The site comes from the path, not `withTenant`; scope to it (B130).
  await prepareSiteDatabase(c, siteId);
  const db = scopedDbFor(c, siteId);
  // Locale resolution (#1164 LM6), before any cache tier: a language the site
  // does not serve is an error, never a new cache variant.
  let localeRead: LocaleRead | null = null;
  try {
    localeRead = await resolveLocaleRequest(db, siteId, {
      locale: c.req.query('locale'),
      fallback: c.req.query('fallback'),
      translations: c.req.query('translations'),
    });
  } catch (err) {
    if (!(err instanceof LocaleRequestError)) throw err;
    c.header('Cache-Control', 'no-store');
    // The public answer does not list the site's languages.
    return c.json({ errors: [{ code: err.code, message: 'The requested locale or fallback is not served by this site.' }] }, 400);
  }
  const localeToken = localeCacheToken(localeRead);
  /** A fresh copy per build: `fallbacks` is filled while the payload is built. */
  const freshLocale = (): LocaleRead | null => (localeRead ? { ...localeRead, fallbacks: new Map() } : null);
  const withProvenance = c.req.query('provenance') === 'true';
  const hasCredentials = Boolean(c.req.header('authorization'));
  const isPreview = c.req.query('preview') === 'true' || c.req.query('draft') === 'true';

  const policy = resolveDeliveryCachePolicy({
    hasCredentials,
    env: c.env,
  });

  const runtime = c.get('runtime');
  const edgeCache = runtime?.edgeCache;

  // Personalisation (#762): resolve the audience before any cache tier, so
  // every tier is keyed by it. Sites without audiences pay one cached lookup.
  const personalRepo = new PersonalisationRepository(db, siteId);
  const personal: DeliveryAudience = await resolveDeliveryAudience({
    repo: personalRepo,
    cache: runtime?.cache,
    headers: c.req.raw.headers,
    url: new URL(c.req.url),
  }).catch(() => ({
    active: false,
    audience: null,
    ctx: { country: null, locale: null, utm: {}, attrs: {}, consent: { personalization: false, analytics: false } },
    token: DEFAULT_AUDIENCE_TOKEN,
  }));
  // A/B experiments (#763): assign arms before any cache tier too.
  const experimentRepo = new ExperimentRepository(db, siteId);
  const experiments: DeliveryExperiments = await resolveDeliveryExperiments({
    repo: experimentRepo,
    cache: runtime?.cache,
    headers: c.req.raw.headers,
    slug,
    analyticsConsent: personal.ctx.consent.analytics,
  }).catch(() => NO_EXPERIMENTS);
  if (personal.active || experiments.active) {
    // Downstream shared caches key by URL + Vary; the audience and arm inputs are headers.
    c.header(
      'Vary',
      [PUBLIC_DELIVERY_VARY, ...PERSONALISATION_VARY, ...(experiments.active ? ['X-Lumi-Visitor'] : [])].join(', '),
    );
  }
  if (personal.active) c.header('X-Lumi-Variant', personal.token);
  /** Count one exposure (analytics consent only), after the response. */
  const recordExposure = () => {
    if (!personal.active || !personal.ctx.consent.analytics) return;
    const task = personalRepo.recordExposure(utcDay(), 'page', slug, personal.token).catch(() => undefined);
    try {
      c.executionCtx.waitUntil(task);
    } catch {
      void task;
    }
  };
  const payloadPersonal = personal.active ? { repo: personalRepo, audience: personal } : undefined;

  // One key per real variant, shared by match/put and the purge index (#622 B2).
  const canonicalEdgeUrl = canonicalDeliverEdgeUrl(c.req.url, localeToken);
  const audienceEdgeUrl = personal.active ? edgeUrlWithAudience(canonicalEdgeUrl, personal.token) : canonicalEdgeUrl;
  const edgeUrl = experiments.active ? edgeUrlWithExperiments(audienceEdgeUrl, experiments.token) : audienceEdgeUrl;
  const edgeRequest = new Request(edgeUrl, { method: 'GET' });
  // Preview reads (`?preview=true`, `?draft=true`) bypass every shared cache in
  // both directions: they must show a save at once, and their response must
  // not become the copy the next visitor gets.
  const useDeliverCache = policy.cacheable && !isPreview;
  const appCache = useDeliverCache ? runtime?.cache : undefined;
  const variantHash = await deliveryVariantHash({
    // The resolved chain, not the raw parameters: `fr-ca` and `fr-CA` share a copy.
    locale: localeToken,
    lang: c.req.query('lang'),
    provenance: withProvenance ? 'true' : undefined,
    audience: personal.active ? personal.token : undefined,
    experiments: experiments.active ? experiments.token : undefined,
  });
  const appCacheKey =
    appCache && useDeliverCache ? deliverAppCacheKey(siteId, slug, variantHash) : null;

  /**
   * Record this URL in the tag→edge-URL index so a later tag purge can reach
   * the edge copy (#392). On the app-cache-hit path the page row is not
   * hydrated, so only the site-level tag is known there; the fresh-build path
   * below passes the section collections too. A URL indexed under fewer tags
   * still gets purged by `deliver:<site>`, just not by a single collection.
   */
  const indexEdgeUrl = async (collections: string[] = []) => {
    if (!edgeCache) return;
    await recordEdgeUrl(appCache, deliverAppCacheTags(siteId, collections), edgeUrl, {
      ttl: DELIVER_APP_CACHE_TTL_SECONDS,
    });
  };

  /**
   * Label the response so a CDN that supports tag purge can act on it (#392).
   *
   * Emitted on public responses only: the tags carry `siteId`, and a
   * credentialed response is `private, no-store` anyway — no shared cache
   * should be holding it, so nothing should be labelling it either.
   */
  const tagResponse = (collections: string[] = []) => {
    if (!policy.cacheable) return;
    c.header('Cache-Tag', deliverAppCacheTags(siteId, collections).join(','));
  };

  // Tier 1b — HTTP edge cache (Req 1.6): only for cacheable public traffic.
  if (useDeliverCache && edgeCache) {
    const cached = await edgeCache.match(edgeRequest);
    if (cached) {
      // The edge key carries no request headers, so revalidation is answered
      // here rather than relying on the cache to honour If-None-Match.
      const cachedEtag = cached.headers.get('etag');
      if (cachedEtag && etagMatches(c.req.header('if-none-match'), cachedEtag)) {
        const headers = new Headers(cached.headers);
        headers.delete('content-length');
        headers.delete('content-type');
        recordExposure();
        return new Response(null, { status: 304, headers });
      }
      recordExposure();
      return cached;
    }
  }

  // Tier 2a — application cache (Req 8.2): full page payload + ETag metadata.
  if (appCache && appCacheKey) {
    const cached = await appCache.get<DeliverAppCacheEntry>(appCacheKey);
    if (cached) {
      c.header('ETag', cached.etag);
      c.header('Cache-Control', policy.cacheControl);
      tagResponse();
      if (etagMatches(c.req.header('if-none-match'), cached.etag)) {
        // A 304 answers one client's conditional request. The edge is keyed by
        // URL alone, so storing it would hand an empty 304 to the next client
        // that has nothing cached (#622 B1).
        recordExposure();
        return c.body(null, 304);
      }
      recordExposure();
      experimentsHeader(c, cached.body as PagePayload);
      const response = c.json(cached.body);
      if (edgeCache) {
        await edgeCache.put(edgeRequest, response.clone());
        await indexEdgeUrl();
      }
      return response;
    }
  }

  // Tier 2b — tombstone (Req 19.5/19.8): never serve negative cache to
  // credentialed / preview traffic (same boundary as Req 1.4).
  const allowTombstone = !hasCredentials && !isPreview;
  const cache = runtime?.cache;
  const ttl = resolveNegativeTtl(c.env);
  const neg =
    allowTombstone && cache && ttl > 0
      ? buildNegativeCache(cache, ttl, {
          onNegativeHit: () => {
            void import('./metrics').then((m) => m.cacheNegativeHitsTotal.inc());
          },
          onNegativeWrite: () => {
            void import('./metrics').then((m) => m.cacheNegativeWritesTotal.inc());
          },
        })
      : null;

  const loadPage = async () => {
    const [row] = await db
      .select()
      .from(schema.pages)
      .where(and(eq(schema.pages.siteId, siteId), eq(schema.pages.slug, slug)))
      .limit(1);
    return row ?? null;
  };

  const page = neg
    ? await neg.resolve(negativePageKey(siteId, slug), loadPage)
    : await loadPage();

  if (!page) {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: 'Page not found.' }, 404);
  }

  if (!policy.cacheable) {
    c.header('Cache-Control', policy.cacheControl);
    recordExposure();
    const uncached = await buildPagePayload(db, siteId, page, withProvenance, payloadPersonal, experiments, freshLocale());
    experimentsHeader(c, uncached);
    return c.json(uncached);
  }

  if (isPreview) {
    c.header('Cache-Control', 'no-store');
    return c.json(await buildPagePayload(db, siteId, page, withProvenance, undefined, NO_EXPERIMENTS, freshLocale()));
  }

  const fingerprint = await contentFingerprint(db, siteId);
  const etag = await weakEtag([
    siteId,
    slug,
    withProvenance,
    // The resolved language chain: another language is another representation.
    ...(localeToken ? [`locale:${localeToken}`] : []),
    page.updatedAt,
    fingerprint.maxUpdatedAt,
    fingerprint.visibleCount,
    // A variant edit or a different audience must never revalidate as 304.
    ...(personal.active ? [personal.token, await personalRepo.variantsFingerprint()] : []),
    // Likewise an arm change or a different assignment (#763).
    ...(experiments.active ? [experiments.token, await experimentRepo.fingerprint()] : []),
  ]);

  c.header('ETag', etag);
  c.header('Cache-Control', policy.cacheControl);
  tagResponse(sectionCollections(page.layoutConfig));
  if (etagMatches(c.req.header('if-none-match'), etag)) {
    // Never into the shared edge cache — see the app-cache branch (#622 B1).
    recordExposure();
    return c.body(null, 304);
  }

  recordExposure();
  const body = await buildPagePayload(db, siteId, page, withProvenance, payloadPersonal, experiments, freshLocale());
  experimentsHeader(c, body);
  if (appCache && appCacheKey) {
    try {
      await appCache.set(appCacheKey, JSON.stringify({ body, etag } satisfies DeliverAppCacheEntry), {
        ttl: DELIVER_APP_CACHE_TTL_SECONDS,
        tags: deliverAppCacheTags(siteId, sectionCollections(page.layoutConfig)),
      });
    } catch {
      // App-cache write is best-effort — never fail the read path.
    }
  }

  const response = c.json(body);
  if (edgeCache) {
    await edgeCache.put(edgeRequest, response.clone());
    await indexEdgeUrl(sectionCollections(page.layoutConfig));
  }
  return response;
});
