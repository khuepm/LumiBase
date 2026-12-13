/**
 * Identity pool admin surface (#1202). Mounted at `/api/v1/admin/identity-pools`
 * under `withAuth` (control plane + Studio access wall apply via the
 * `/api/v1/admin` prefix).
 *
 *   GET    /                  → `{ data: IdentityPool[] }`
 *   POST   /                  body `{ name, policy? }`  → 201 `{ data: IdentityPool }`
 *   PATCH  /:id               body `{ name?, policy? }` → `{ data: IdentityPool }`
 *   PUT    /sites/:siteId     body `{ poolId: string | null }` → `{ data: { siteId, poolId } }`
 *
 * Pools are instance-level (like `users`), so every route is bootstrap-admin
 * only (a person, not an API key), exactly like the instance password policy
 * and email identity mode. The default pool exists from migration 0080 and
 * carries no policy of its own: its rules ARE the instance policy.
 *
 * Changing a site's pool is refused with 409 `POOL_IN_USE` while the site has
 * end-user members in another non-default pool: the database refuses it too
 * (trigger `sites_end_user_pool_trg`, migration 0080), this only answers first
 * with a clear code.
 */

import { Hono, type Context } from 'hono';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { DEFAULT_IDENTITY_POOL_ID, identityPools, sites, userSites, users } from '@lumibase/database';
import {
  CreateIdentityPoolSchema,
  SetSiteIdentityPoolSchema,
  UpdateIdentityPoolSchema,
  parseIdentityPoolPolicy,
} from '@lumibase/contracts/schemas';

import type { AppEnv } from '../env';
import { systemDbFor } from '../middleware/db';
import { isBootstrapAdmin } from '../middleware/bootstrap-admin';
import { AuditLogger } from '../modules/audit/logger';

export const adminIdentityPoolsRouter = new Hono<AppEnv>();

type PoolRow = typeof identityPools.$inferSelect;

function toView(row: PoolRow) {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.id === DEFAULT_IDENTITY_POOL_ID,
    policy: parseIdentityPoolPolicy(row.policy),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function forbidden(c: Context<AppEnv>) {
  return c.json(
    { errors: [{ code: 'FORBIDDEN', message: 'Only the bootstrap admin can manage identity pools.' }] },
    403,
  );
}

function validation(c: Context<AppEnv>, issues: ReadonlyArray<{ message: string; path: PropertyKey[] }>) {
  return c.json(
    { errors: issues.map((i) => ({ code: 'VALIDATION', message: i.message, path: i.path.map(String) })) },
    400,
  );
}

function notFound(c: Context<AppEnv>, what: 'pool' | 'site') {
  return c.json(
    { errors: [{ code: 'NOT_FOUND', message: what === 'pool' ? 'Identity pool not found.' : 'Site not found.' }] },
    404,
  );
}

async function audit(c: Context<AppEnv>, event: string, metadata: Record<string, unknown>) {
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event,
    actorEmail: c.get('auth')?.email ?? null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata,
  });
}

/** True when `err` is the pool-compatibility refusal of migration 0080. */
function isPoolCompatibilityViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const rec = e as Record<string, unknown>;
    if (rec.code === '23514' && rec.constraint_name === 'user_sites_pool_compatible') return true;
    e = rec.cause;
  }
  return false;
}

adminIdentityPoolsRouter.use('*', async (c, next) => {
  if (!(await isBootstrapAdmin(c))) return forbidden(c);
  return next();
});

adminIdentityPoolsRouter.get('/', async (c) => {
  const rows = await systemDbFor(c).select().from(identityPools).orderBy(asc(identityPools.createdAt), asc(identityPools.id));
  return c.json({ data: rows.map(toView) });
});

adminIdentityPoolsRouter.post('/', async (c) => {
  const parsed = CreateIdentityPoolSchema.safeParse(await c.req.json().catch(() => ({ __invalid: true })));
  if (!parsed.success) return validation(c, parsed.error.issues);
  const [row] = await systemDbFor(c)
    .insert(identityPools)
    .values({ name: parsed.data.name, policy: parsed.data.policy })
    .returning();
  if (!row) throw new Error('identity pool insert returned no row');
  await audit(c, 'identity_pool_created', { poolId: row.id, name: row.name, policy: parsed.data.policy });
  return c.json({ data: toView(row) }, 201);
});

adminIdentityPoolsRouter.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const parsed = UpdateIdentityPoolSchema.safeParse(await c.req.json().catch(() => ({ __invalid: true })));
  if (!parsed.success) return validation(c, parsed.error.issues);
  // The default pool's rules are the instance policy; it has no overrides.
  if (id === DEFAULT_IDENTITY_POOL_ID && parsed.data.policy !== undefined) {
    return c.json(
      {
        errors: [{
          code: 'DEFAULT_POOL_POLICY',
          message: 'The default pool follows the instance policy. Change the instance password and lockout policy instead.',
        }],
      },
      409,
    );
  }
  const db = systemDbFor(c);
  const [previous] = await db.select().from(identityPools).where(eq(identityPools.id, id)).limit(1);
  if (!previous) return notFound(c, 'pool');
  const [row] = await db
    .update(identityPools)
    .set({
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.policy !== undefined ? { policy: parsed.data.policy } : {}),
      updatedAt: new Date(),
    })
    .where(eq(identityPools.id, id))
    .returning();
  if (!row) return notFound(c, 'pool');
  await audit(c, 'identity_pool_updated', {
    poolId: id,
    previous: { name: previous.name, policy: parseIdentityPoolPolicy(previous.policy) },
    current: { name: row.name, policy: parseIdentityPoolPolicy(row.policy) },
  });
  return c.json({ data: toView(row) });
});

adminIdentityPoolsRouter.put('/sites/:siteId', async (c) => {
  const siteId = c.req.param('siteId');
  const parsed = SetSiteIdentityPoolSchema.safeParse(await c.req.json().catch(() => ({ __invalid: true })));
  if (!parsed.success) return validation(c, parsed.error.issues);
  // Null is the only spelling of "the default pool" on a site.
  const poolId = parsed.data.poolId === DEFAULT_IDENTITY_POOL_ID ? null : parsed.data.poolId;
  const db = systemDbFor(c);

  const [site] = await db.select({ id: sites.id, poolId: sites.endUserPoolId }).from(sites).where(eq(sites.id, siteId)).limit(1);
  if (!site) return notFound(c, 'site');
  if (poolId) {
    const [pool] = await db.select({ id: identityPools.id }).from(identityPools).where(eq(identityPools.id, poolId)).limit(1);
    if (!pool) return notFound(c, 'pool');
  }
  if ((site.poolId ?? null) === poolId) return c.json({ data: { siteId, poolId } });

  // End users of the current pool would be stranded: refuse before the write.
  const target = poolId ?? DEFAULT_IDENTITY_POOL_ID;
  const [stranded] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(userSites)
    .innerJoin(users, eq(users.id, userSites.userId))
    .where(and(eq(userSites.siteId, siteId), ne(users.poolId, DEFAULT_IDENTITY_POOL_ID), ne(users.poolId, target)));
  const strandedCount = Number(stranded?.n ?? 0);
  const inUse = () =>
    c.json(
      {
        errors: [{
          code: 'POOL_IN_USE',
          message: 'This site has end-user members in its current identity pool. Remove them before changing the pool.',
          members: strandedCount,
        }],
      },
      409,
    );
  if (strandedCount > 0) return inUse();

  try {
    await db.update(sites).set({ endUserPoolId: poolId, updatedAt: new Date() }).where(eq(sites.id, siteId));
  } catch (err) {
    // A member joined between the check and the write: the trigger refuses.
    if (isPoolCompatibilityViolation(err)) return inUse();
    throw err;
  }
  await audit(c, 'site_identity_pool_changed', { siteId, previous: site.poolId ?? null, current: poolId });
  return c.json({ data: { siteId, poolId } });
});
