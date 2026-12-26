import { LocaleRequestError, localeMetaOf, resolveLocaleRequest } from '../services/locale-resolution';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import {
  ItemServiceError,
  parseDeepQueryParams,
  parseFilterQueryParams,
  bulkMaxItems,
  type ItemDetailMeta,
  type ItemWriteOptions,
} from '../services/item-service';
import { expectedVersionsFrom, formatItemEtag, parseIfMatch } from '../services/item-etag';
import type { TreeQuery } from '../services/tree-service';
import { itemServiceForRequest, permissionServiceForRequest } from '../services/item-service-factory';
import { SETTABLE_TRANSLATION_STATUSES } from '@lumibase/contracts/field';
import { ContentVersionError, ContentVersionService } from '../services/content-version-service';
import { DependentsError, DependentsService, type ResolveAction } from '../services/dependents-service';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, eq } from 'drizzle-orm';
import {
  ExportError,
  planExport,
  streamExport,
  type ExportOptions,
  type ExportRecord,
} from '../services/export-service';
import { AuditLogger } from '../modules/audit/logger';
import { isPublicationState, PUBLICATION_STATES, type PublicationState } from '../services/publication-state';
import { ItemDuplicateService } from '../services/item-duplicate';
import { ItemReorderService, isManualSort } from '../services/item-reorder';
import { SchemaService } from '../services/schema-service';
import { siteLanguageCodes } from '../services/language-registry';

/**
 * /items/:collection — generic CRUD over the items store.
 *
 * Phase B implements the full surface (list, detail, create, patch, put,
 * delete, bulk). Permission filtering wraps these handlers in Phase C.
 */

const filterSchema: z.ZodType<unknown> = z.lazy(() =>
  z.record(z.string(), z.unknown()),
);

const listQuerySchema = z.object({
  fields: z.string().optional(),
  // Locale resolution (#1164 LM6): one flat value per translatable field.
  locale: z.string().max(64).optional(),
  // `true` (registry chain, default), `false`, or a comma-separated list of languages.
  fallback: z.string().max(512).optional(),
  // `approved`: only approved translations (#1164 LM12). Needs `locale`.
  translations: z.string().max(16).optional(),
  filter: z.string().optional(),
  sort: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  status: z.string().optional(),
  // Opt out of the `count(*)` total (high-load-cache-readiness Req 5).
  // Defaults to `total_count` to preserve the historical response shape.
  meta: z.enum(['total_count', 'none']).optional(),
  // Tree navigation (#749): `?tree=children&parent=<id|null>`,
  // `?tree=subtree&parent=<id|null>`, `?tree=ancestors&node=<id>`.
  tree: z.enum(['children', 'subtree', 'ancestors']).optional(),
  parent: z.string().optional(),
  node: z.string().min(1).optional(),
  // Cohort (#688) — read by `requestItemOptions`; declared so it validates here too.
  publicationState: z.enum(PUBLICATION_STATES).optional(),
  // "Modified since publish" (#687).
  modifiedSincePublish: z.enum(['true', 'false']).optional(),
});

/** Map the tree query params to the service shape; `parent` absent/`null`/empty = roots. */
function treeQueryFrom(q: z.infer<typeof listQuerySchema>): TreeQuery | undefined | 'invalid' {
  if (!q.tree) return q.parent !== undefined || q.node !== undefined ? 'invalid' : undefined;
  if (q.tree === 'ancestors') return q.node ? { mode: 'ancestors', node: q.node } : 'invalid';
  const parent = q.parent === undefined || q.parent === '' || q.parent === 'null' ? null : q.parent;
  return { mode: q.tree, parent };
}

const scheduleSchema = {
  publishAt: z.string().datetime().nullable().optional(),
  unpublishAt: z.string().datetime().nullable().optional(),
};

const createSchema = z.object({
  data: z.record(z.string(), z.unknown()),
  status: z.string().optional(),
  sort: z.number().int().optional(),
  /** Tree collections (#749): parent item id; null/absent = root. */
  parentId: z.string().min(1).nullable().optional(),
  ...scheduleSchema,
});

const moveSchema = z.object({
  parentId: z.string().min(1).nullable(),
  position: z.number().int().min(0).optional(),
});

const patchSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  status: z.string().optional(),
  sort: z.number().int().optional(),
  ...scheduleSchema,
});

const bulkSchema = z.object({
  op: z.enum(['create', 'update', 'delete']),
  items: z.array(z.record(z.string(), z.unknown())),
});

/**
 * Per-request read/write options carried on the query string, so every
 * handler picks them up through `buildService` without changing its body:
 *
 * - `publicationState=live|preview|all` (#688) on reads — the cohort applies to
 *   the list, the single-item read and nested relation expansion. Anonymous
 *   callers are clamped to `live` by `itemServiceForRequest`.
 * - `saveRevision=false` (#693) on PATCH/PUT — skip the revision row for
 *   autosave / machine writes.
 */
export function requestItemOptions(
  c: Context<AppEnv>,
): { publicationState?: PublicationState; saveRevision?: boolean } {
  const out: { publicationState?: PublicationState; saveRevision?: boolean } = {};
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    const state = c.req.query('publicationState');
    if (state !== undefined) {
      if (!isPublicationState(state)) {
        throw new ItemServiceError(
          'VALIDATION',
          'publicationState must be one of: live, preview, all.',
          400,
        );
      }
      out.publicationState = state;
    }
  }
  if (method === 'PATCH' || method === 'PUT') {
    const save = c.req.query('saveRevision');
    if (save !== undefined) {
      if (save !== 'true' && save !== 'false') {
        throw new ItemServiceError('VALIDATION', 'saveRevision must be true or false.', 400);
      }
      out.saveRevision = save === 'true';
    }
  }
  return out;
}

const buildService = (c: Context<AppEnv>) => itemServiceForRequest(c, requestItemOptions(c));

const toError = (err: unknown) => {
  if (err instanceof LocaleRequestError) {
    return { status: err.status, body: { errors: [{ code: err.code, message: err.message }] } };
  }
  if (err instanceof ItemServiceError && err.issues?.length) {
    // `issues` names each field and, for a translatable field, the language (#1164).
    return { status: err.status, body: { errors: [{ code: err.code, message: err.message, issues: err.issues }] } };
  }
  if (err instanceof ItemServiceError || err instanceof ContentVersionError) {
    return { status: err.status, body: { errors: [{ code: err.code, message: err.message }] } };
  }
  console.error('[items] unexpected error', formatSafeError(err));
  return {
    status: 500 as const,
    body: { errors: [{ code: 'INTERNAL', message: 'Unhandled item error.' }] },
  };
};

export const itemsRouter = new Hono<AppEnv>();

itemsRouter.get('/:collection', async (c) => {
  const searchParams = new URL(c.req.url).searchParams;
  const parsed = listQuerySchema.safeParse(Object.fromEntries(searchParams));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  let filter: never | undefined;
  try {
    // Accepts both `?filter={json}` and `?filter[field][_op]=value` forms.
    filter = parseFilterQueryParams(searchParams, parsed.data.filter) as never | undefined;
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Invalid filter: expected JSON or filter[field][_op]=value syntax.' }] }, 400);
  }
  const tree = treeQueryFrom(parsed.data);
  if (tree === 'invalid') {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Tree query: use tree=children|subtree with parent, or tree=ancestors with node.' }] }, 400);
  }
  try {
    const fields = parsed.data.fields ? parsed.data.fields.split(',') : undefined;
    const deep = parseDeepQueryParams(searchParams);
    const sort = parsed.data.sort ? parsed.data.sort.split(',') : undefined;
    const locale = await resolveLocaleRequest(c.get('db'), c.get('siteId'), parsed.data);
    const result = await buildService(c).list(c.req.param('collection'), {
      locale,
      fields,
      deep,
      filter,
      sort,
      limit: parsed.data.limit,
      offset: parsed.data.offset,
      status: parsed.data.status,
      withTotal: parsed.data.meta !== 'none',
      tree,
      modifiedSincePublish: parsed.data.modifiedSincePublish === 'true',
    });
    // `meta.locale` says which language each fallen-back field came from.
    if (locale) return c.json({ ...result, meta: { ...result.meta, locale: localeMetaOf(locale) } });
    return c.json(result);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.post('/:collection', async (c) => {
  const parsed = createSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).create(c.req.param('collection'), parsed.data);
    return c.json({ data }, 201);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.post('/:collection/bulk', async (c) => {
  const parsed = bulkSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).bulk(
      c.req.param('collection'),
      parsed.data.op,
      parsed.data.items,
      { bulkMax: bulkMaxItems(c.env as unknown as Record<string, string | undefined>) },
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// ---------- Export (#727) ----------
// Registered before `/:collection/:id` so `export` is never read as an item id.

const exportQuerySchema = z.object({
  format: z.enum(['csv', 'json']).default('csv'),
  fields: z.string().optional(),
  locales: z.string().optional(),
  // One value per translatable field, resolved as on reads (#1362, #1164 LM6).
  locale: z.string().max(64).optional(),
  fallback: z.string().max(512).optional(),
  translations: z.string().max(16).optional(),
  relations: z.enum(['id', 'slug', 'embed']).default('id'),
  filter: z.string().optional(),
  sort: z.string().optional(),
  status: z.string().optional(),
});

const csvList = (v: string | undefined) =>
  v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

/**
 * GET /items/:collection/export — stream the collection as CSV or JSON.
 * Uses the caller's `read` permission (row filters and field masks apply), the
 * same filter/sort syntax as the list endpoint, and the extensions'
 * `items.export.before` hook per row.
 */
itemsRouter.get('/:collection/export', async (c) => {
  const collection = c.req.param('collection');
  const searchParams = new URL(c.req.url).searchParams;
  const parsed = exportQuerySchema.safeParse(Object.fromEntries(searchParams));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  let filter: ExportOptions['filter'];
  try {
    filter = parseFilterQueryParams(searchParams, parsed.data.filter) as ExportOptions['filter'];
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Invalid filter: expected JSON or filter[field][_op]=value syntax.' }] }, 400);
  }
  let locale: Awaited<ReturnType<typeof resolveLocaleRequest>>;
  try {
    locale = await resolveLocaleRequest(c.get('db'), c.get('siteId'), parsed.data);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
  // A fresh fallback record per page, so a long export does not collect one per item.
  const localeForPage = () => (locale ? { ...locale, fallbacks: new Map<string, Record<string, string>>() } : undefined);
  const options: ExportOptions = {
    format: parsed.data.format,
    fields: csvList(parsed.data.fields),
    locales: csvList(parsed.data.locales),
    ...(locale ? { locale: { locale: locale.locale, fallback: locale.chain.slice(1), ...(locale.approvedOnly ? { approvedOnly: true } : {}) } } : {}),
    relations: parsed.data.relations,
    filter,
    sort: csvList(parsed.data.sort),
    status: parsed.data.status,
  };

  const svc = buildService(c);
  let plan;
  let transform: Awaited<ReturnType<typeof svc.exportRowTransformer>>;
  try {
    const meta = await svc.describeForExport(collection);
    plan = planExport({
      collection,
      schemaFields: meta.fields,
      relations: meta.relations,
      siteLocales: await siteLanguageCodes(c.get('db'), c.get('siteId')),
      options,
    });
    // Relation reads are checked lazily during expansion, i.e. mid-stream;
    // check them now so a missing grant is a 403, not a 200 + header (#855).
    await svc.assertExportRelationsReadable(plan.expand);
    // Probe once, with the plan's `deep`, so a bad filter/sort or a failing
    // expansion is an error now, not a broken stream later.
    await svc.list(collection, {
      filter,
      sort: options.sort,
      status: options.status,
      deep: plan.deep,
      limit: 1,
      withTotal: false,
      locale: localeForPage(),
    });
    transform = await svc.exportRowTransformer(collection);
  } catch (err) {
    if (err instanceof ExportError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 400);
    }
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }

  const auth = c.get('auth');
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event: 'items_exported',
    actorEmail: auth?.email ?? null,
    targetEmail: null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: {
      collection,
      format: plan.format,
      fields: plan.fields,
      locales: plan.locales,
      ...(plan.locale ? { locale: plan.locale.locale } : {}),
      relations: plan.relations,
      filtered: Boolean(filter),
      apiKeyId: auth?.apiKeyId ?? null,
    },
  });

  const body = streamExport(plan, options, {
    list: async (params) => (await svc.list(collection, { ...params, locale: localeForPage() })).data as never,
    transform: transform
      ? async (record) => {
          const out = (await transform!(record as unknown as Record<string, unknown>)) as Partial<ExportRecord>;
          // A hook that returns a malformed item keeps the original row rather
          // than breaking the stream half-way.
          const ok = typeof out?.data === 'object' && out.data !== null && !Array.isArray(out.data);
          return ok ? ({ ...record, ...out } as ExportRecord) : record;
        }
      : undefined,
  });
  const stamp = new Date().toISOString().slice(0, 10);
  const safeName = collection.replace(/[^A-Za-z0-9_-]/g, '_');
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': plan.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${safeName}${plan.locale ? `-${plan.locale.locale}` : ''}-${stamp}.${plan.format}"`,
      'cache-control': 'no-store',
    },
  });
});

itemsRouter.get('/:collection/:id', async (c) => {
  const searchParams = new URL(c.req.url).searchParams;
  const fields = c.req.query('fields')?.split(',');
  const deep = parseDeepQueryParams(searchParams);
  try {
    const locale = await resolveLocaleRequest(c.get('db'), c.get('siteId'), {
      locale: c.req.query('locale'),
      fallback: c.req.query('fallback'),
      translations: c.req.query('translations'),
    });
    const meta: ItemDetailMeta = { locale };
    const data = await buildService(c).detail(c.req.param('collection'), c.req.param('id'), fields, deep, meta);
    // A flattened read is not the basis of a write, so it carries no ETag for If-Match.
    if (locale) return c.json({ data, meta: { locale: localeMetaOf(locale) } });
    setItemEtag(c, meta.version);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/**
 * Write precondition from `If-Match` (content-environments Req 6). Absent →
 * no precondition; `*` → any version; otherwise the listed strong tags.
 */
const writeOptionsFrom = (c: Context<AppEnv>): ItemWriteOptions => ({
  expectedVersions: expectedVersionsFrom(parseIfMatch(c.req.header('if-match'))),
});

const setItemEtag = (c: Context<AppEnv>, version: unknown) => {
  if (typeof version === 'number') c.header('ETag', formatItemEtag(version));
};

itemsRouter.patch('/:collection/:id', async (c) => {
  const parsed = patchSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).patch(c.req.param('collection'), c.req.param('id'), parsed.data, writeOptionsFrom(c));
    setItemEtag(c, (data as { version?: unknown }).version);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/**
 * GET /items/:collection/:id/translation-status — workflow status of the
 * item's translations per field and language, and the languages the caller
 * may write (#1164 LM12).
 */
itemsRouter.get('/:collection/:id/translation-status', async (c) => {
  try {
    return c.json({ data: await buildService(c).translationStatus(c.req.param('collection'), c.req.param('id')) });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

const translationStatusSchema = z.object({
  language: z.string().min(2).max(35),
  status: z.enum(SETTABLE_TRANSLATION_STATUSES),
  fields: z.array(z.string().min(1)).max(500).optional(),
});

/**
 * PATCH /items/:collection/:id/translation-status — mark the item's values in
 * one language as `machine`, `draft`, `review` or `approved` (#1164 LM12).
 */
itemsRouter.patch('/:collection/:id/translation-status', async (c) => {
  const parsed = translationStatusSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    return c.json({ data: await buildService(c).setTranslationStatus(c.req.param('collection'), c.req.param('id'), parsed.data) });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/**
 * POST /items/:collection/:id/move — move an item and its subtree under
 * `parentId` (null = root), optionally at `position` among the new siblings
 * (#749). Requires `update` on the item and `read` on the new parent; cycles
 * and depth overflows are 409.
 */
/**
 * POST /items/:collection/:id/duplicate — save-as-copy (#689). The copy is a
 * draft written through `create` (permissions, validation, hooks, revision);
 * unique fields get a `-copy` suffix; `relations` picks how links are copied.
 */
const duplicateSchema = z.object({
  relations: z.enum(['none', 'reference', 'deep']).optional(),
  translations: z.boolean().optional(),
  locale: z.string().min(1).optional(),
  overrides: z.record(z.string(), z.unknown()).optional(),
});

itemsRouter.post('/:collection/:id/duplicate', async (c) => {
  const parsed = duplicateSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const siteId = c.get('siteId');
    const result = await new ItemDuplicateService({
      db: c.get('db'),
      siteId,
      userId: c.get('auth')?.userId ?? null,
      items: buildService(c),
      schema: new SchemaService({ db: c.get('db'), siteId, cache: c.get('runtime').cache }),
    }).duplicate(c.req.param('collection'), c.req.param('id'), parsed.data);
    return c.json({ data: result.item, meta: { sourceId: result.sourceId, related: result.related } }, 201);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/**
 * POST /items/:collection/:id/reorder — manual ordering (#690) on a
 * `meta.manualSort` collection. Body `{ after: id | null }` (null = first) or
 * `{ before: id }`. One write in the common case; no revision is recorded.
 */
const reorderSchema = z.union([
  z.object({ after: z.string().min(1).nullable() }).strict(),
  z.object({ before: z.string().min(1) }).strict(),
]);

itemsRouter.post('/:collection/:id/reorder', async (c) => {
  const parsed = reorderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be { after: id | null } or { before: id }.' }] }, 400);
  }
  try {
    const collection = c.req.param('collection');
    const schema = new SchemaService({ db: c.get('db'), siteId: c.get('siteId'), cache: c.get('runtime').cache });
    const compiled = await schema.getCompiled(collection);
    if (!compiled) return c.json({ errors: [{ code: 'NOT_FOUND', message: `Collection "${collection}" not found.` }] }, 404);
    if (!isManualSort(compiled.meta)) {
      return c.json({ errors: [{ code: 'MANUAL_SORT_DISABLED', message: `Collection "${collection}" does not use manual ordering.` }] }, 400);
    }
    const data = await new ItemReorderService({
      db: c.get('db'),
      siteId: c.get('siteId'),
      items: itemServiceForRequest(c, { saveRevision: false }),
    }).reorder(collection, compiled.id, c.req.param('id'), parsed.data);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.post('/:collection/:id/move', async (c) => {
  const parsed = moveSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).move(c.req.param('collection'), c.req.param('id'), parsed.data);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.put('/:collection/:id', async (c) => {
  const parsed = createSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildService(c).replace(c.req.param('collection'), c.req.param('id'), parsed.data, writeOptionsFrom(c));
    setItemEtag(c, (data as { version?: unknown }).version);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

function buildDependents(c: Context<AppEnv>): DependentsService {
  const auth = c.get('auth');
  // Request path: DependentsService gets the caller's PermissionService (the
  // authority for its read/update/delete gates) and a permission-carrying
  // ItemService factory rebindable to the batch transaction, so delegated
  // deletes enforce the caller's per-item RBAC — never a system bypass.
  return new DependentsService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    userId: auth?.userId ?? null,
    permissions: permissionServiceForRequest(c),
    itemServiceFactory: (db) => itemServiceForRequest(c, { db }),
  });
}

// DependentsError carries a stable code + HTTP status (403 FORBIDDEN, etc.).
const dependentsError = (err: unknown) =>
  err instanceof DependentsError
    ? { status: err.status, body: { errors: [{ code: err.code, message: err.message }] } }
    : toError(err);

itemsRouter.delete('/:collection/:id', async (c) => {
  const collection = c.req.param('collection');
  const id = c.req.param('id');
  try {
    // Require delete on the target before revealing dependents, then block the
    // delete if a `restrict` relation still has dependents (Req 3).
    const report = await buildDependents(c).report(collection, id, { requireTarget: 'delete' });
    if (report.blocking) {
      return c.json({ errors: [{ code: 'DEPENDENT_RECORDS_EXIST', dependents: report.dependents }] }, 409);
    }
    await buildService(c).softDelete(collection, id);
    return c.body(null, 204);
  } catch (err) {
    const { status, body } = dependentsError(err);
    return c.json(body, status as 400);
  }
});

// Preflight: what references this item? (Req 2) — requires read on the target.
itemsRouter.get('/:collection/:id/dependents', async (c) => {
  try {
    const report = await buildDependents(c).report(c.req.param('collection'), c.req.param('id'), {
      requireTarget: 'read',
    });
    return c.json({ data: report });
  } catch (err) {
    const { status, body } = dependentsError(err);
    return c.json(body, status as 400);
  }
});

// Batch-resolve a relation's dependents before re-deleting. (Req 5-7)
const resolveSchema = z.object({
  action: z.enum(['set_null', 'delete', 'reassign']),
  relation: z.string().min(1),
  newTargetId: z.string().optional(),
  hard: z.boolean().optional(),
});
itemsRouter.post('/:collection/:id/resolve-dependents', async (c) => {
  const parsed = resolveSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid body.' }] }, 422);
  }
  try {
    const result = await buildDependents(c).applyResolution(
      c.req.param('collection'),
      c.req.param('id'),
      parsed.data.action as ResolveAction,
      parsed.data.relation,
      { newTargetId: parsed.data.newTargetId, hard: parsed.data.hard },
    );
    return c.json({ data: result });
  } catch (err) {
    if (err instanceof DependentsError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/**
 * GET /items/:collection/:id/revisions/compare?from=<revisionId|empty>&to=<revisionId|current>
 * — field-level comparison of two snapshots (#686). `from` defaults to the
 * empty state, `to` to the live item. Values are decrypted and field-masked
 * like a normal read.
 */
const compareQuerySchema = z.object({
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
});

itemsRouter.get('/:collection/:id/revisions/compare', async (c) => {
  const parsed = compareQuerySchema.safeParse({ from: c.req.query('from'), to: c.req.query('to') });
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'from/to must be revision ids, "empty" or "current".' }] }, 400);
  }
  const from = !parsed.data.from || parsed.data.from === 'empty' ? null : parsed.data.from;
  const to = !parsed.data.to || parsed.data.to === 'current' ? 'current' : parsed.data.to;
  try {
    const data = await buildService(c).compareRevisions(c.req.param('collection'), c.req.param('id'), from, to);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

/**
 * POST /items/:collection/:id/revisions/:revisionId/restore — restore some
 * fields (`{ fields: [...] }`) or all of them (empty body) from a revision
 * (#686). Written through PATCH, so a new revision with provenance results.
 */
const restoreFieldsSchema = z.object({ fields: z.array(z.string().min(1)).min(1).max(500).optional() });

itemsRouter.post('/:collection/:id/revisions/:revisionId/restore', async (c) => {
  const parsed = restoreFieldsSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'fields must be a non-empty array of field names.' }] }, 400);
  }
  try {
    const data = await buildService(c).restoreRevisionFields(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('revisionId'),
      parsed.data.fields,
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.get('/:collection/:id/revisions', async (c) => {
  try {
    const data = await buildService(c).listRevisions(
      c.req.param('collection'),
      c.req.param('id'),
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.post('/:collection/:id/revert/:revisionId', async (c) => {
  try {
    const data = await buildService(c).revertRevision(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('revisionId'),
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// Law Zero pins — fields locked against agent writes by a human edit.
itemsRouter.get('/:collection/:id/pins', async (c) => {
  try {
    const data = await buildService(c).listPins(c.req.param('collection'), c.req.param('id'));
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.delete('/:collection/:id/pins/:field', async (c) => {
  try {
    const data = await buildService(c).releasePin(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('field'),
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

// ── Content versions — named parallel draft branches of an item. ──────────────

const buildVersionService = (c: Context<AppEnv>) =>
  new ContentVersionService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    userId: c.get('auth')?.userId ?? null,
    items: buildService(c),
  });

const versionCreateSchema = z.object({ key: z.string().min(1), name: z.string().min(1) });
const versionPatchSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  name: z.string().min(1).optional(),
});

itemsRouter.get('/:collection/:id/versions', async (c) => {
  try {
    const data = await buildVersionService(c).list(c.req.param('collection'), c.req.param('id'));
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.post('/:collection/:id/versions', async (c) => {
  const parsed = versionCreateSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildVersionService(c).create(
      c.req.param('collection'),
      c.req.param('id'),
      parsed.data.key,
      parsed.data.name,
    );
    return c.json({ data }, 201);
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.get('/:collection/:id/versions/:key', async (c) => {
  try {
    const data = await buildVersionService(c).get(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('key'),
    );
    if (!data) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Version not found' }] }, 404);
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.patch('/:collection/:id/versions/:key', async (c) => {
  const parsed = versionPatchSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  try {
    const data = await buildVersionService(c).update(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('key'),
      parsed.data,
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.delete('/:collection/:id/versions/:key', async (c) => {
  try {
    await buildVersionService(c).remove(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('key'),
    );
    return c.json({ data: null });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.get('/:collection/:id/versions/:key/compare', async (c) => {
  try {
    const data = await buildVersionService(c).compare(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('key'),
    );
    return c.json({ data });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});

itemsRouter.post('/:collection/:id/versions/:key/promote', async (c) => {
  try {
    const { item, mainDiverged } = await buildVersionService(c).promote(
      c.req.param('collection'),
      c.req.param('id'),
      c.req.param('key'),
    );
    return c.json({ data: item, meta: { mainDiverged } });
  } catch (err) {
    const { status, body } = toError(err);
    return c.json(body, status as 400);
  }
});
