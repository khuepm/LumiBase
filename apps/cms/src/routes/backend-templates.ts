import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireSiteAdmin } from '../middleware/site-admin';
import { AuditLogger } from '../modules/audit/logger';
import { itemServiceForRequest } from '../services/item-service-factory';
import {
  BackendTemplateCatalogService,
  CatalogError,
  type CaptureItemReader,
} from '../services/backend-templates/catalog-service';
import { resolveBuildMetadata } from './system';
import { TemplatePlanInputSchema } from '@lumibase/contracts/backend-templates';
import { scopedDbFor } from '../middleware/db';
import { prepareSiteDatabase } from '../middleware/db-routing';
import { isSiteAdmin } from '../middleware/site-admin';
import { BackendTemplatePlanner, PlanError } from '../services/backend-templates/planner';
import { BackendTemplateInstaller, InstallError } from '../services/backend-templates/installer';
import { createSeedWriter } from '../services/backend-templates/seed-writer';
import type { BackendTemplateToolContext } from '../services/backend-templates/agent-tools';
import { PermissionService } from '../services/permission-service';
import type { MagicContext } from '../services/permission-dsl';
import type { Database } from '@lumibase/database';

/**
 * `/api/v1/backend-templates` — the site's private template catalog (#902,
 * epic #900 BT02).
 *
 * Site admins only in v1 (`requireSiteAdmin`): authoring, publishing and
 * capturing a template reads or describes the whole schema of the site.
 * Seed capture additionally reads items through the caller's own item
 * permissions. Every route is scoped to the request's site; another site's
 * templates are not found, whatever id or slug is guessed.
 *
 * Planning and installing a template are separate routes (#903, #904).
 */
export const backendTemplatesRouter = new Hono<AppEnv>();
backendTemplatesRouter.use('*', requireSiteAdmin());

const service = (c: Context<AppEnv>) =>
  new BackendTemplateCatalogService({ db: c.get('db'), siteId: c.get('siteId'), userId: c.get('auth').userId ?? null });

const validation = (issues: z.ZodIssue[]) => ({
  errors: issues.map((issue) => ({ code: 'VALIDATION', message: issue.message, path: issue.path.map(String) })),
});

function fail(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof CatalogError) {
    const errors = err.details?.errors?.length
      ? err.details.errors.map((e) => ({ code: e.code, message: e.message, path: e.path }))
      : [{ code: err.code, message: err.message, ...(err.details?.missing ? { missing: err.details.missing } : {}) }];
    return c.json({ errors }, err.status);
  }
  throw err;
}

async function audit(c: Context<AppEnv>, event: string, metadata: Record<string, unknown>) {
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    siteId: c.get('siteId'),
    event,
    actorEmail: c.get('auth').email ?? null,
    metadata: { ...metadata, actorUserId: c.get('auth').userId ?? null },
    requestId: c.get('requestId') ?? null,
  });
}

/** A document is a JSON object, or raw JSON text (checked for duplicate keys). */
const documentSchema = z.union([z.record(z.string(), z.unknown()), z.string().min(2)]);

backendTemplatesRouter.get('/', async (c) => {
  const limit = Number(c.req.query('limit') ?? 50);
  const offset = Number(c.req.query('offset') ?? 0);
  if (!Number.isInteger(limit) || !Number.isInteger(offset)) return c.json({ errors: [{ code: 'VALIDATION', message: 'limit and offset are integers.' }] }, 400);
  const result = await service(c).list({ limit, offset });
  return c.json(result);
});

backendTemplatesRouter.get('/official', (c) => c.json({ data: service(c).listOfficial() }));

backendTemplatesRouter.post('/', async (c) => {
  const parsed = z.object({ document: documentSchema }).strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validation(parsed.error.issues), 400);
  try {
    const created = await service(c).createDraft(parsed.data.document);
    await audit(c, 'backend_template_created', { templateId: created.id, slug: created.slug });
    return c.json({ data: created }, 201);
  } catch (err) {
    return fail(c, err);
  }
});

const captureSchema = z.object({
  collections: z.array(z.string().min(1)).min(1).max(100),
  slug: z.string().min(1).max(64),
  displayName: z.string().trim().min(1).max(120),
  templateVersion: z.string().max(128).optional(),
  description: z.string().max(4000).optional(),
  seed: z.object({
    pack: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
    collections: z.array(z.string().min(1)).min(1).max(100),
    maxRecordsPerCollection: z.number().int().min(1).max(1000).optional(),
  }).strict().optional(),
}).strict();

backendTemplatesRouter.post('/capture', async (c) => {
  const parsed = captureSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validation(parsed.error.issues), 400);
  const version = resolveBuildMetadata(c.env).version;
  const cmsVersionRange = /^\d+\.\d+\.\d+/.test(version) ? `>=${version.match(/^\d+\.\d+\.\d+/)![0]}` : '*';
  // Seed capture reads with the caller's own item permissions; schema-only reads no item.
  const reader: CaptureItemReader | undefined = parsed.data.seed
    ? {
        list: async (collection, limit) => {
          const items = itemServiceForRequest(c);
          const page = await items.list(collection, { limit, withTotal: false });
          return page.data as Array<Record<string, unknown>>;
        },
      }
    : undefined;
  try {
    const created = await service(c).capture({ ...parsed.data, cmsVersionRange }, reader);
    await audit(c, 'backend_template_captured', {
      templateId: created.id,
      slug: created.slug,
      collections: parsed.data.collections,
      seedCollections: parsed.data.seed?.collections ?? [],
    });
    return c.json({ data: created }, 201);
  } catch (err) {
    if (err instanceof CatalogError) return fail(c, err);
    const status = (err as { status?: unknown }).status;
    if (status === 403 || status === 404) {
      // The caller may not read those items: nothing was stored.
      return c.json({ errors: [{ code: 'FORBIDDEN', message: 'You cannot read the items of a collection selected for seed capture.' }] }, 403);
    }
    throw err;
  }
});

backendTemplatesRouter.get('/:id', async (c) => {
  try {
    return c.json({ data: await service(c).get(c.req.param('id')) });
  } catch (err) {
    return fail(c, err);
  }
});

backendTemplatesRouter.patch('/:id', async (c) => {
  const parsed = z.object({ document: documentSchema, draftRevision: z.number().int().min(1) }).strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validation(parsed.error.issues), 400);
  try {
    return c.json({ data: await service(c).updateDraft(c.req.param('id'), parsed.data.document, parsed.data.draftRevision) });
  } catch (err) {
    return fail(c, err);
  }
});

backendTemplatesRouter.post('/:id/validate', async (c) => {
  try {
    const result = await service(c).validateDraft(c.req.param('id'));
    return result.ok ? c.json({ data: { valid: true, digest: result.digest } }) : c.json({ data: { valid: false, errors: result.errors } });
  } catch (err) {
    return fail(c, err);
  }
});

backendTemplatesRouter.post('/:id/publish', async (c) => {
  const parsed = z.object({ draftRevision: z.number().int().min(1).optional() }).strict()
    .safeParse((await c.req.json().catch(() => ({}))) ?? {});
  if (!parsed.success) return c.json(validation(parsed.error.issues), 400);
  try {
    const result = await service(c).publish(c.req.param('id'), parsed.data.draftRevision);
    if (result.created) {
      await audit(c, 'backend_template_published', {
        templateId: c.req.param('id'),
        templateVersion: result.revision.templateVersion,
        digest: result.revision.digest,
      });
    }
    return c.json({ data: result.revision, meta: { created: result.created } }, result.created ? 201 : 200);
  } catch (err) {
    return fail(c, err);
  }
});

backendTemplatesRouter.get('/:id/revisions/:version', async (c) => {
  try {
    const { revision, document } = await service(c).getRevision(c.req.param('id'), c.req.param('version'));
    return c.json({ data: { ...revision, document } });
  } catch (err) {
    return fail(c, err);
  }
});

// ── Plans (#903) ───────────────────────────────────────────────────────────

/**
 * The same request, seen as if it targeted `siteId` (for a separate source-site check).
 *
 * Everything the middleware resolved FOR THE TARGET SITE is hidden here, or
 * the check would answer for the wrong site (epic #900 review): `access` is
 * the target's compiled permission bundle — `resolveSiteAdminAccess` trusts
 * `access.admin`, so passing it through made every target admin an "admin" of
 * any source site — and `auth.roleId` is the target-site role. A user is
 * resolved again from their own membership in `siteId`. Writes (`set`) stay
 * on this view and never leak into the real request.
 */
export function asSite(c: Context<AppEnv>, siteId: string, db: Database): Context<AppEnv> {
  const local = new Map<string, unknown>();
  const hidden = new Set(['access', 'siteAdminVia']);
  return new Proxy(c, {
    get(target, prop) {
      if (prop === 'get') {
        return (key: string) => {
          if (key === 'siteId') return siteId;
          if (key === 'db') return db;
          if (local.has(key)) return local.get(key);
          if (hidden.has(key)) return undefined;
          if (key === 'auth') {
            const auth = target.get('auth');
            return auth?.userId ? { ...auth, roleId: undefined } : auth;
          }
          return target.get(key as never);
        };
      }
      if (prop === 'set') {
        return (key: string, value: unknown) => {
          local.set(key, value);
        };
      }
      // Hono's Context keeps private fields: read them on the real object.
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/**
 * Whether the caller administers `siteId`, another site than the request's
 * (a private source catalog). With a database resolver registered (#1110,
 * B246) that site's database is resolved first: a failure rejects with
 * `DatabaseUnavailableError` (503), never the default database.
 */
export async function isSourceSiteAdmin(c: Context<AppEnv>, siteId: string): Promise<boolean> {
  await prepareSiteDatabase(c, siteId);
  return isSiteAdmin(asSite(c, siteId, scopedDbFor(c, siteId)));
}

/** The db of another site than the request's, resolved first (#1110, B246). */
export async function sourceSiteDb(c: Context<AppEnv>, siteId: string): Promise<Database> {
  await prepareSiteDatabase(c, siteId);
  return scopedDbFor(c, siteId);
}

export function plannerFor(c: Context<AppEnv>): BackendTemplatePlanner {
  return new BackendTemplatePlanner({
    db: c.get('db'),
    siteId: c.get('siteId'),
    userId: c.get('auth').userId ?? null,
    dbForSite: (siteId) => sourceSiteDb(c, siteId),
    // The source catalog is authorized on its own: being admin of the target
    // grants nothing on another site's private templates.
    canReadSourceCatalog: (siteId) => isSourceSiteAdmin(c, siteId),
    cmsVersion: resolveBuildMetadata(c.env).version,
  });
}

function planFail(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof PlanError) {
    const errors = err.details.errors?.length
      ? err.details.errors.map((e) => ({ code: e.code, message: e.message, path: e.path }))
      : [{
          code: err.code,
          message: err.message,
          ...(err.details.conflicts ? { conflicts: err.details.conflicts } : {}),
          ...(err.details.candidates ? { candidates: err.details.candidates } : {}),
        }];
    return c.json({ errors, ...(err.details.report ? { meta: { report: err.details.report } } : {}) }, err.status);
  }
  throw err;
}

backendTemplatesRouter.post('/plans', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (body && typeof body === 'object' && !('targetSiteId' in body)) {
    return c.json({ errors: [{ code: 'MISSING_INPUT', message: 'targetSiteId is required: name the site to install into.', path: ['targetSiteId'] }] }, 400);
  }
  const parsed = TemplatePlanInputSchema.safeParse(body);
  if (!parsed.success) return c.json(validation(parsed.error.issues), 400);
  try {
    const { plan, report } = await plannerFor(c).plan(parsed.data);
    await audit(c, 'backend_template_planned', {
      planId: plan.id, slug: plan.slug, templateVersion: plan.templateVersion, digest: plan.digest,
      sourceKind: plan.sourceKind, sourceSiteId: plan.sourceSiteId, seedPack: plan.seedPack,
    });
    return c.json({
      data: { id: plan.id, status: plan.status, expiresAt: plan.expiresAt, targetFingerprint: plan.targetFingerprint, report },
    }, 201);
  } catch (err) {
    return planFail(c, err);
  }
});

backendTemplatesRouter.get('/plans/:planId', async (c) => {
  try {
    const plan = await plannerFor(c).get(c.req.param('planId'));
    return c.json({
      data: {
        id: plan.id, status: plan.status, expiresAt: plan.expiresAt, targetFingerprint: plan.targetFingerprint,
        report: plan.inventory,
      },
    });
  } catch (err) {
    return planFail(c, err);
  }
});

/** Re-checks expiry, target fingerprint and runtime; a stale plan is closed. */
backendTemplatesRouter.post('/plans/:planId/verify', async (c) => {
  try {
    const plan = await plannerFor(c).verify(c.req.param('planId'));
    return c.json({ data: { id: plan.id, status: plan.status, fresh: true } });
  } catch (err) {
    return planFail(c, err);
  }
});

// ── Installations (#904) ───────────────────────────────────────────────────

export function installerFor(c: Context<AppEnv>): BackendTemplateInstaller {
  const runtime = c.get('runtime') as Partial<AppEnv['Variables']['runtime']> | undefined;
  return new BackendTemplateInstaller({
    db: c.get('db'),
    siteId: c.get('siteId'),
    userId: c.get('auth').userId ?? null,
    cache: runtime?.cache,
    edgeCache: runtime?.edgeCache,
    queue: runtime?.queue,
    // Authorization is checked again under the install lock: an admin
    // demoted between plan and apply is refused before any write.
    authorize: () => isSiteAdmin(c),
    // A template from another site's private catalog: the source read access
    // the planner checked is checked again under the lock (review P1).
    authorizeSource: (sourceSiteId) => isSourceSiteAdmin(c, sourceSiteId),
    // Seed packs (#905): written through the CALLER's ItemService bound to the
    // install transaction — their item permissions and validation apply —
    // with every outward effect off until commit (no queue → no flows or
    // webhooks, no search, realtime, cache or extension hooks).
    seed: createSeedWriter((tx) => itemServiceForRequest(c, {
      db: tx,
      cache: undefined,
      edgeCache: undefined,
      search: undefined,
      queue: undefined,
      realtime: undefined,
      realtimeNamespace: undefined,
      extensionEnv: undefined,
      suppressExtensionHooks: true,
    })),
    requestId: c.get('requestId') ?? null,
  });
}

function installFail(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof InstallError) return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status);
  return planFail(c, err);
}

const installSchema = z.object({
  planId: z.string().min(1).max(64),
  idempotencyKey: z.string().min(1).max(128),
}).strict();

backendTemplatesRouter.post('/installations', async (c) => {
  const parsed = installSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(validation(parsed.error.issues), 400);
  try {
    const { installation, replayed } = await installerFor(c).install(parsed.data);
    return c.json({ data: installation, meta: { replayed } }, replayed ? 200 : 201);
  } catch (err) {
    return installFail(c, err);
  }
});

backendTemplatesRouter.get('/installations/:installationId', async (c) => {
  try {
    return c.json({ data: await installerFor(c).get(c.req.param('installationId')) });
  } catch (err) {
    return installFail(c, err);
  }
});

// ── Agent tools (#906) ─────────────────────────────────────────────────────

/**
 * The context the backend template agent tools run in, for this request: the
 * same services, checks and outward-effect rules as the REST routes above.
 * Used by the MCP route and by the approval decision routes, so an approved
 * install runs with exactly what parked it.
 */
export function backendTemplateToolsFor(c: Context<AppEnv>): BackendTemplateToolContext {
  let callerAdmin: Promise<boolean> | undefined;
  const version = resolveBuildMetadata(c.env).version;
  return {
    catalog: (userId) => new BackendTemplateCatalogService({ db: c.get('db'), siteId: c.get('siteId'), userId: userId ?? c.get('auth').userId ?? null }),
    planner: () => plannerFor(c),
    installer: ({ userId, authorize, authorizeSource, seed }) => {
      const runtime = c.get('runtime') as Partial<AppEnv['Variables']['runtime']> | undefined;
      return new BackendTemplateInstaller({
        db: c.get('db'),
        siteId: c.get('siteId'),
        userId: userId ?? c.get('auth').userId ?? null,
        cache: runtime?.cache,
        edgeCache: runtime?.edgeCache,
        queue: runtime?.queue,
        authorize,
        authorizeSource,
        seed: createSeedWriter(seed),
        requestId: c.get('requestId') ?? null,
      });
    },
    callerIsAdmin: () => (callerAdmin ??= isSiteAdmin(c)),
    // No cache: a requester demoted a second ago must be refused now.
    isAdmin: async (principal, siteId) => {
      if (!siteId || siteId === c.get('siteId')) {
        return (await new PermissionService({ db: c.get('db'), ctx: principal }).bundle()).admin === true;
      }
      // Another site (a private source catalog): the same USER, resolved in
      // that site from scratch — roles, policies and API keys are per site,
      // so nothing of the target-site context is carried over.
      const ctx: MagicContext = { userId: principal.userId, siteId, roleId: null, ip: principal.ip, headers: principal.headers };
      if (!ctx.userId) return false;
      return (await new PermissionService({ db: await sourceSiteDb(c, siteId), ctx }).bundle()).admin === true;
    },
    seedItems: (tx: Database, principal) => itemServiceForRequest(c, {
      db: tx,
      cache: undefined,
      edgeCache: undefined,
      search: undefined,
      queue: undefined,
      realtime: undefined,
      realtimeNamespace: undefined,
      extensionEnv: undefined,
      suppressExtensionHooks: true,
    }).withPermissionContext(principal),
    captureReader: () => ({
      list: async (collection, limit) => {
        const page = await itemServiceForRequest(c).list(collection, { limit, withTotal: false });
        return page.data as Array<Record<string, unknown>>;
      },
    }),
    captureVersionRange: /^\d+\.\d+\.\d+/.test(version) ? `>=${version.match(/^\d+\.\d+\.\d+/)![0]}` : '*',
    audit: (event, metadata) => audit(c, event, metadata),
  };
}
