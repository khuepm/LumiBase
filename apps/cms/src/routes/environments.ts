/**
 * Content Environments (#853) — mounted at `/api/v1/environments`.
 *
 *   GET    /                               environments of this (origin) site
 *   POST   /                               fork (202): { key, name, contentScope }
 *   GET    /:key                           detail + originChanged / changedItems
 *   DELETE /:key                           delete the environment's child site
 *   POST   /:key/retry                     resume a failed fork from its cursor
 *   POST   /:key/promote/schema            { dryRun, resolutions?, confirmRiskyChange?, migrationPlans? }
 *   POST   /:key/promote/content           { dryRun, items? }  (large apply → 202, background job)
 *   POST   /:key/merge                     { dryRun, items?, resolutions? } three-way (large apply → 202)
 *   GET    /:key/merge-runs                applied promotes / merges, newest first (summary, paged)
 *   GET    /:key/merge-runs/:id            one run with its plan and outcomes
 *   POST   /:key/merge-runs/:id/revert     undo a merge run (content only)
 *
 * Guards, outermost first:
 *   1. `content-environments` release flag (dark): 404 while off, like an
 *      unknown route (Req 14.1).
 *   2. Control-plane guard (path listed in control-plane-access-guard.ts) and
 *      `requireSiteAdmin()` on the request's site — the ORIGIN (Req 5.5, 11.4).
 *   3. Staff users only: an API key, even one with `schema:write`, is refused
 *      on every route (Req 11.5).
 *
 * The request never names a second site: the environment is loaded by
 * `(site_id = request site, key)` inside the service (Req 11.1).
 */

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { systemDbFor } from '../middleware/db';
import { databaseRoutingEnabled, resolveSiteDatabase } from '../middleware/db-routing';
import { requireSiteAdmin } from '../middleware/site-admin';
import { requireReleaseFlag } from '../modules/release-flags';
import { isFrontendAudience } from '../services/auth/token-audience';
import { EnvironmentError } from '../services/environments/errors';
import { EnvironmentService, toEnvironmentView } from '../services/environments/environment-service';
import { environmentLimitsFromEnv, type EnvironmentLimits, type EnvironmentLimitsEnv } from '../services/environments/limits';
import { CacheBackedRateLimiter, type RateLimiterProvider } from '@lumibase/runtime';
import { driveFork, type ForkDeps } from '../services/environments/fork';
import { promoteSchema } from '../services/environments/schema-promote';
import { MAX_ITEMS_PER_RUN, promoteContent } from '../services/environments/content-promote';
import { itemServiceForRequest } from '../services/item-service-factory';
import { mergeContent, publicMergeRun, revertMergeRun } from '../services/environments/merge';
import { APPLY_FIRST_RUN_BUDGET_MS, applyProgress, driveApply } from '../services/environments/apply-job';
import type { EnvironmentRow } from '../services/environments/environment-service';
import { principalRefFromAuth } from '../services/effective-capability-service';
import type { ContentPromoteDeps } from '../services/environments/content-promote';
import { environmentMergeRuns } from '@lumibase/database';
import { and, desc, eq, sql } from 'drizzle-orm';

export const environmentsRouter = new Hono<AppEnv>();

/** Time the creating request spends forking before the minute tick takes over. */
export const FIRST_RUN_BUDGET_MS = 20_000;

/** Staff user only: no API key, no anonymous or frontend-realm principal (Req 11.5). */
export const requireStaffUser = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const auth = c.get('auth');
  if (!auth?.userId || auth.apiKeyId || auth.apiKey || auth.type === 'anonymous' || isFrontendAudience(auth.raw?.aud)) {
    return c.json({ errors: [{ code: 'STAFF_USER_REQUIRED', message: 'Environments are managed by signed-in staff users, not API keys.' }] }, 403);
  }
  return next();
};

environmentsRouter.use('*', requireReleaseFlag('content-environments'));
environmentsRouter.use('*', requireStaffUser());
environmentsRouter.use('*', requireSiteAdmin());
// An environment is a child site in the shared registry plus a copy of the origin's content, written in
// one transaction on the default database. For an origin served by another database (#1110) that would
// put its content on the wrong one, so the feature is refused there.
environmentsRouter.use('*', async (c, next) => {
  if (databaseRoutingEnabled() && (await resolveSiteDatabase(c, c.get('siteId'))) !== 'default') {
    return c.json({ errors: [{ code: 'ENVIRONMENTS_UNAVAILABLE', message: 'Environments are not available for a site on its own database.' }] }, 409);
  }
  return next();
});

export function forkDepsFor(c: Context<AppEnv>): ForkDeps {
  const runtime = c.get('runtime');
  return {
    db: systemDbFor(c),
    keyProvider: runtime?.keys,
    encryptionKey: c.env?.ENCRYPTION_KEY || (typeof process !== 'undefined' ? process.env.ENCRYPTION_KEY : undefined),
  };
}

/** Platform ceilings for this deployment (`ENVIRONMENTS_*`, see services/environments/limits.ts). */
export function environmentLimitsFor(c: Context<AppEnv>): EnvironmentLimits {
  return environmentLimitsFromEnv(c.env as unknown as EnvironmentLimitsEnv | undefined);
}

/** The runtime rate limiter; a cache-backed one when the runtime has none (tests, minimal runtimes). */
function rateLimiterFor(c: Context<AppEnv>): RateLimiterProvider | undefined {
  const runtime = c.get('runtime');
  if (runtime?.rateLimiter) return runtime.rateLimiter;
  return runtime?.cache ? new CacheBackedRateLimiter(runtime.cache) : undefined;
}

export function environmentServiceFor(c: Context<AppEnv>): EnvironmentService {
  return new EnvironmentService({
    db: c.get('db'),
    systemDb: systemDbFor(c),
    siteId: c.get('siteId'),
    userId: c.get('auth')!.userId!,
    cache: c.get('runtime')?.cache,
    limits: environmentLimitsFor(c),
    rateLimiter: rateLimiterFor(c),
  });
}

export function environmentError(c: Context<AppEnv>, err: unknown) {
  if (err instanceof EnvironmentError) {
    const retryAfter = (err.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if (err.status === 429 && typeof retryAfter === 'number') c.header('Retry-After', String(retryAfter));
    return c.json({ errors: [{ code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }] }, err.status);
  }
  throw err;
}

function validation(c: Context<AppEnv>, error: z.ZodError) {
  return c.json({ errors: error.issues.map((i) => ({ code: 'VALIDATION', message: `${i.path.join('.') || 'body'}: ${i.message}` })) }, 400);
}

const contentScopeSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }).strict(),
  z.object({ mode: z.literal('all') }).strict(),
  z.object({ mode: z.literal('collections'), collections: z.array(z.string().min(1).max(100)).min(1).max(200) }).strict(),
]);

const createSchema = z
  .object({
    key: z.string().min(2).max(40),
    name: z.string().trim().min(1).max(120),
    contentScope: contentScopeSchema.default({ mode: 'none' }),
  })
  .strict();

environmentsRouter.get('/', async (c) => {
  return c.json({ data: await environmentServiceFor(c).list() });
});

environmentsRouter.post('/', async (c) => {
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validation(c, parsed.error);
  try {
    const env = await environmentServiceFor(c).create(parsed.data);
    runDetached(
      c,
      driveFork(forkDepsFor(c), env.id, FIRST_RUN_BUDGET_MS).catch((err) =>
        console.error('[environments] first fork run failed', { environmentId: env.id, err: formatSafeError(err) }),
      ),
    );
    return c.json({ data: toEnvironmentView(env) }, 202);
  } catch (err) {
    return environmentError(c, err);
  }
});

environmentsRouter.get('/:key', async (c) => {
  try {
    return c.json({ data: await environmentServiceFor(c).get(c.req.param('key')) });
  } catch (err) {
    return environmentError(c, err);
  }
});

environmentsRouter.delete('/:key', async (c) => {
  try {
    await environmentServiceFor(c).delete(c.req.param('key'));
    return c.json({ data: null });
  } catch (err) {
    return environmentError(c, err);
  }
});

environmentsRouter.post('/:key/retry', async (c) => {
  try {
    const env = await environmentServiceFor(c).retry(c.req.param('key'));
    runDetached(
      c,
      driveFork(forkDepsFor(c), env.id, FIRST_RUN_BUDGET_MS).catch((err) =>
        console.error('[environments] fork retry failed', { environmentId: env.id, err: formatSafeError(err) }),
      ),
    );
    return c.json({ data: toEnvironmentView(env) }, 202);
  } catch (err) {
    return environmentError(c, err);
  }
});

const schemaPromoteSchema = z
  .object({
    dryRun: z.boolean().default(true),
    resolutions: z
      .array(z.object({ kind: z.enum(['collection', 'field', 'relation']), key: z.string().min(1).max(300), take: z.enum(['origin', 'environment']) }).strict())
      .max(1000)
      .optional(),
    confirmRiskyChange: z.boolean().optional(),
    migrationPlans: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  })
  .strict();

environmentsRouter.post('/:key/promote/schema', async (c) => {
  const parsed = schemaPromoteSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return validation(c, parsed.error);
  try {
    const service = environmentServiceFor(c);
    const { env } = await service.loadPair(c.req.param('key'));
    const result = await promoteSchema(
      { db: c.get('db'), systemDb: systemDbFor(c), userId: c.get('auth')!.userId!, cache: c.get('runtime')?.cache },
      env,
      parsed.data,
    );
    return c.json({ data: result });
  } catch (err) {
    return environmentError(c, err);
  }
});

const mergeRunsQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    before: z.string().min(1).max(64).optional(),
  });

/**
 * Applied runs, newest first, a page at a time (`?limit=1..100`, default 20;
 * `?before=<runId>` for the next page, `meta.nextCursor`). Only the listed
 * columns are read, and undo data is stripped by the database (finding 4):
 * a page never reads per-item replaced values or base snapshots.
 */
environmentsRouter.get('/:key/merge-runs', async (c) => {
  const query = mergeRunsQuery.safeParse(c.req.query());
  if (!query.success) return validation(c, query.error);
  try {
    const service = environmentServiceFor(c);
    const env = await service.load(c.req.param('key'));
    const db = c.get('db');
    const where = [eq(environmentMergeRuns.siteId, service.originSiteId), eq(environmentMergeRuns.environmentId, env.id)];
    if (query.data.before) {
      const [anchor] = await db
        .select({ id: environmentMergeRuns.id })
        .from(environmentMergeRuns)
        .where(and(...where, eq(environmentMergeRuns.id, query.data.before)))
        .limit(1);
      if (!anchor) return c.json({ errors: [{ code: 'VALIDATION', message: 'before: unknown run.' }] }, 400);
      // Compared in SQL: a JS Date would drop the microseconds of `started_at`.
      where.push(sql`(${environmentMergeRuns.startedAt}, ${environmentMergeRuns.id}) < (
        select a.started_at, a.id from lumibase_environment_merge_runs a
        where a.site_id = ${service.originSiteId} and a.id = ${anchor.id}
      )`);
    }
    const rows = await db
      .select({
        id: environmentMergeRuns.id,
        siteId: environmentMergeRuns.siteId,
        environmentId: environmentMergeRuns.environmentId,
        kind: environmentMergeRuns.kind,
        status: environmentMergeRuns.status,
        // Summary only: the per-item plan and outcomes (up to 2 000 each) are
        // on GET /:key/merge-runs/:id.
        plan: sql<Record<string, unknown>>`${environmentMergeRuns.plan} - 'items' - 'entries'`,
        revertible: sql<boolean>`exists (
          select 1 from jsonb_array_elements(${environmentMergeRuns.outcomes}) e(v) where jsonb_exists(e.v, 'revert')
        )`,
        counts: environmentMergeRuns.counts,
        error: environmentMergeRuns.error,
        startedBy: environmentMergeRuns.startedBy,
        startedAt: environmentMergeRuns.startedAt,
        finishedAt: environmentMergeRuns.finishedAt,
        cursor: environmentMergeRuns.cursor,
      })
      .from(environmentMergeRuns)
      .where(and(...where))
      .orderBy(desc(environmentMergeRuns.startedAt), desc(environmentMergeRuns.id))
      .limit(query.data.limit + 1);
    const page = rows.slice(0, query.data.limit).map(({ cursor, ...r }) => ({ ...r, progress: applyProgress({ ...r, cursor }) }));
    const nextCursor = rows.length > query.data.limit ? page[page.length - 1]!.id : null;
    return c.json({ data: page, meta: { limit: query.data.limit, nextCursor } });
  } catch (err) {
    return environmentError(c, err);
  }
});

/** One run in full: plan and outcomes, undo data stripped by the database. */
environmentsRouter.get('/:key/merge-runs/:id', async (c) => {
  try {
    const service = environmentServiceFor(c);
    const env = await service.load(c.req.param('key'));
    const [run] = await c
      .get('db')
      .select({
        id: environmentMergeRuns.id,
        siteId: environmentMergeRuns.siteId,
        environmentId: environmentMergeRuns.environmentId,
        kind: environmentMergeRuns.kind,
        status: environmentMergeRuns.status,
        plan: environmentMergeRuns.plan,
        outcomes: sql<unknown[]>`coalesce((
          select jsonb_agg((e.v - 'revert' - 'versionAfter') || jsonb_build_object('revertible', jsonb_exists(e.v, 'revert')) order by e.ord)
          from jsonb_array_elements(${environmentMergeRuns.outcomes}) with ordinality as e(v, ord)
        ), '[]'::jsonb)`,
        counts: environmentMergeRuns.counts,
        error: environmentMergeRuns.error,
        startedBy: environmentMergeRuns.startedBy,
        startedAt: environmentMergeRuns.startedAt,
        finishedAt: environmentMergeRuns.finishedAt,
        cursor: environmentMergeRuns.cursor,
      })
      .from(environmentMergeRuns)
      .where(and(eq(environmentMergeRuns.siteId, service.originSiteId), eq(environmentMergeRuns.environmentId, env.id), eq(environmentMergeRuns.id, c.req.param('id'))))
      .limit(1);
    if (!run) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Merge run not found.' }] }, 404);
    const { cursor, ...rest } = run;
    return c.json({ data: { ...rest, progress: applyProgress({ ...rest, cursor }) } });
  } catch (err) {
    return environmentError(c, err);
  }
});

const contentPromoteSchema = z
  .object({
    dryRun: z.boolean().default(true),
    items: z
      .array(z.object({ collection: z.string().min(1).max(100), itemId: z.string().min(1).max(200) }).strict())
      .max(MAX_ITEMS_PER_RUN)
      .optional(),
  })
  .strict();

environmentsRouter.post('/:key/promote/content', async (c) => {
  const parsed = contentPromoteSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return validation(c, parsed.error);
  try {
    const service = environmentServiceFor(c);
    const { env } = await service.loadPair(c.req.param('key'));
    const deps = contentDepsFor(c);
    const result = await promoteContent(deps, env, parsed.data);
    if (result.async) return handOff(c, deps, env, result);
    return c.json({ data: result });
  } catch (err) {
    return environmentError(c, err);
  }
});

/**
 * A large apply answers 202 with its run id and progress; this request drives
 * the first chunks in the background, the minute tick the rest (apply-job.ts).
 * Follow it on `GET /:key/merge-runs/:id`.
 */
function handOff(c: Context<AppEnv>, deps: ContentPromoteDeps, env: EnvironmentRow, result: { mergeRunId?: string }) {
  const runId = result.mergeRunId!;
  runDetached(
    c,
    driveApply(deps, env, runId, { budgetMs: APPLY_FIRST_RUN_BUDGET_MS }).catch((err) =>
      console.error('[environments] apply first run failed', { environmentId: env.id, mergeRunId: runId, err: formatSafeError(err) }),
    ),
  );
  return c.json({ data: result }, 202);
}

function contentDepsFor(c: Context<AppEnv>): ContentPromoteDeps {
  const runtime = c.get('runtime');
  return {
    principal: principalRefFromAuth(c.get('auth'), c.get('siteId')) ?? undefined,
    db: c.get('db'),
    systemDb: systemDbFor(c),
    userId: c.get('auth')!.userId!,
    keyProvider: runtime?.keys,
    encryptionKey: forkDepsFor(c).encryptionKey,
    limits: environmentLimitsFor(c),
    cache: runtime?.cache,
    // The caller's own origin ItemService: RBAC, validation, editorial gate,
    // pinned fields and hooks apply exactly as for a normal edit (Req 8.7).
    // Revisions name the environment and the run as their source (Req 12.3).
    originItems: ({ environmentId, mergeRunId }) =>
      itemServiceForRequest(c, {
        provenance: { authorType: 'human', sources: [{ type: 'environment', environmentId, mergeRunId }] },
      }),
  };
}

const resolutionSchema = z.union([z.literal('origin'), z.literal('environment'), z.object({ custom: z.unknown() }).strict()]);

const mergeSchema = contentPromoteSchema.extend({
  resolutions: z.record(z.string().max(301), z.record(z.string().max(200), resolutionSchema)).optional(),
});

environmentsRouter.post('/:key/merge', async (c) => {
  const parsed = mergeSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return validation(c, parsed.error);
  try {
    const { env } = await environmentServiceFor(c).loadPair(c.req.param('key'));
    const deps = contentDepsFor(c);
    const result = await mergeContent(deps, env, parsed.data);
    if (result.async) return handOff(c, deps, env, result);
    return c.json({ data: result.outcomes ? { ...result, outcomes: publicMergeRun({ outcomes: result.outcomes }).outcomes } : result });
  } catch (err) {
    return environmentError(c, err);
  }
});

environmentsRouter.post('/:key/merge-runs/:id/revert', async (c) => {
  try {
    const { env } = await environmentServiceFor(c).loadPair(c.req.param('key'));
    return c.json({ data: await revertMergeRun(contentDepsFor(c), env, c.req.param('id')) });
  } catch (err) {
    return environmentError(c, err);
  }
});
