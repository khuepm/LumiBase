import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { identityPools, sites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';

/**
 * #1202 — the bootstrap-admin identity pool API. The DB is a scripted fake:
 * each `select` resolves to the next queued result, writes are recorded.
 */

const h = vi.hoisted(() => ({
  bootstrap: true,
  audit: [] as Array<{ event: string; metadata: unknown }>,
  entitlement: { allowed: true } as Record<string, unknown>,
  asked: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../platform/request', () => ({
  authorizeEntitlement: async (_c: unknown, req: Record<string, unknown>) => {
    h.asked.push(req);
    return h.entitlement;
  },
}));

vi.mock('../../middleware/bootstrap-admin', () => ({ isBootstrapAdmin: async () => h.bootstrap }));
vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write(entry: { event: string; metadata: unknown }) {
      h.audit.push(entry);
      return Promise.resolve();
    }
  },
}));

const { adminIdentityPoolsRouter } = await import('../admin-identity-pools');

interface Fake {
  selects: unknown[][];
  inserts: Array<{ table: unknown; value: unknown }>;
  updates: Array<{ table: unknown; patch: Record<string, unknown> }>;
  updateError?: unknown;
  returning: unknown[];
}

let fake: Fake;

function fakeDb(): Database {
  const chain = (result: () => unknown[]) => {
    const self: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'orderBy', 'innerJoin', 'leftJoin']) self[m] = () => self;
    self.then = (ok: (v: unknown[]) => unknown, err?: (e: unknown) => unknown) => Promise.resolve().then(result).then(ok, err);
    return self;
  };
  return {
    select: () => chain(() => fake.selects.shift() ?? []),
    insert: (table: unknown) => ({
      values: (value: Record<string, unknown>) => ({
        returning: async () => {
          fake.inserts.push({ table, value });
          return [{ id: 'pool_new', createdAt: new Date(0), updatedAt: new Date(0), policy: {}, ...value }];
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => {
          if (fake.updateError) return Promise.reject(fake.updateError);
          fake.updates.push({ table, patch });
          return Object.assign(Promise.resolve(), { returning: async () => fake.returning });
        },
      }),
    }),
  } as unknown as Database;
}

function app(): Hono<AppEnv> {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    const db = fakeDb();
    c.set('db', db);
    c.set('systemDb', db);
    c.set('siteId', 'site-a');
    c.set('auth', { userId: 'boot', email: 'boot@example.test', roles: [], raw: {} } as never);
    await next();
  });
  a.route('/admin/identity-pools', adminIdentityPoolsRouter);
  return a;
}

const call = (method: string, path: string, body?: unknown) =>
  app().request(`/admin/identity-pools${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

type Body = { data?: Record<string, unknown> & Array<Record<string, unknown>>; errors?: Array<{ code: string; members?: number }> };

beforeEach(() => {
  h.bootstrap = true;
  h.audit.length = 0;
  h.asked.length = 0;
  h.entitlement = { allowed: true };
  fake = { selects: [], inserts: [], updates: [], returning: [] };
});

describe('access', () => {
  it('is bootstrap-admin only', async () => {
    h.bootstrap = false;
    for (const [m, p] of [['GET', ''], ['POST', ''], ['PATCH', '/pool_1'], ['PUT', '/sites/site-a']] as const) {
      const res = await call(m, p, m === 'GET' ? undefined : { name: 'x', poolId: null });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Body).errors![0]!.code).toBe('FORBIDDEN');
    }
    expect(fake.inserts).toHaveLength(0);
    expect(fake.updates).toHaveLength(0);
  });
});

describe('pools', () => {
  it('lists pools and marks the default one', async () => {
    fake.selects.push([
      { id: '__default__', name: 'Default', policy: {}, createdAt: new Date(0), updatedAt: new Date(0) },
      { id: 'pool_1', name: 'Shop', policy: { lockout: { userMaxFailedAttempts: 3 } }, createdAt: new Date(0), updatedAt: new Date(0) },
    ]);
    const body = (await (await call('GET', '')).json()) as Body;
    expect(body.data!.map((p) => [p.id, p.isDefault])).toEqual([['__default__', true], ['pool_1', false]]);
    expect(body.data![1]!.policy).toEqual({ lockout: { userMaxFailedAttempts: 3 } });
  });

  it('creates a pool with a policy and audits it', async () => {
    const res = await call('POST', '', { name: 'Shop', policy: { password: { minLength: 16 } } });
    expect(res.status).toBe(201);
    expect(fake.inserts[0]).toMatchObject({ table: identityPools, value: { name: 'Shop', policy: { password: { minLength: 16 } } } });
    expect(h.audit[0]!.event).toBe('identity_pool_created');
  });

  it('refuses a policy that would relax the instance floor, and unknown keys', async () => {
    expect((await call('POST', '', { name: 'Lax', policy: { password: { minLength: 4 } } })).status).toBe(400);
    expect((await call('POST', '', { name: 'Lax', policy: { lockout: { userMaxFailedAttempts: 500 } } })).status).toBe(400);
    expect((await call('POST', '', { name: 'Odd', policy: { mfa: true } })).status).toBe(400);
    expect(fake.inserts).toHaveLength(0);
  });

  it('refuses a policy on the default pool', async () => {
    const res = await call('PATCH', '/__default__', { policy: { password: { minLength: 20 } } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Body).errors![0]!.code).toBe('DEFAULT_POOL_POLICY');
  });

  it('renames the default pool, updates a pool policy, 404 on an unknown pool', async () => {
    fake.selects.push([{ id: 'pool_1', name: 'Shop', policy: {} }]);
    fake.returning = [{ id: 'pool_1', name: 'Shop', policy: { session: { accessTtlSeconds: 600 } }, createdAt: new Date(0), updatedAt: new Date(0) }];
    const ok = await call('PATCH', '/pool_1', { policy: { session: { accessTtlSeconds: 600 } } });
    expect(ok.status).toBe(200);
    expect(h.audit[0]!.event).toBe('identity_pool_updated');
    expect((await call('PATCH', '/nope', { name: 'X' })).status).toBe(404);
  });
});

describe('PUT /sites/:siteId', () => {
  it('asks identity.enabled before giving a site a pool, and answers 403 when refused', async () => {
    h.entitlement = { allowed: false, code: 'LIMIT_EXCEEDED', dimension: 'identity.enabled', limit: 0, retryable: false };
    fake.selects.push([{ id: 'site-a', poolId: null }], [{ id: 'pool_1' }], [{ n: 0 }], [{ n: 0 }]);
    const res = await call('PUT', '/sites/site-a', { poolId: 'pool_1' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as Body).errors?.[0]).toMatchObject({ code: 'LIMIT_EXCEEDED', dimension: 'identity.enabled', limit: 0, retryable: false });
    expect(h.asked[0]).toMatchObject({ siteId: 'site-a', dimension: 'identity.enabled', surface: 'rest' });
    expect(fake.updates).toHaveLength(0);
  });

  it('never asks when the site goes back to the default pool', async () => {
    h.entitlement = { allowed: false, code: 'LIMIT_EXCEEDED', dimension: 'identity.enabled', limit: 0, retryable: false };
    fake.selects.push([{ id: 'site-a', poolId: 'pool_1' }], [{ n: 0 }]);
    const res = await call('PUT', '/sites/site-a', { poolId: null });
    expect(res.status).toBe(200);
    expect(h.asked).toHaveLength(0);
  });

  it('assigns a pool to a site with no stranded members', async () => {
    fake.selects.push([{ id: 'site-a', poolId: null }], [{ id: 'pool_1' }], [{ n: 0 }], [{ n: 0 }]);
    const res = await call('PUT', '/sites/site-a', { poolId: 'pool_1' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Body).data).toEqual({ siteId: 'site-a', poolId: 'pool_1' });
    expect(fake.updates[0]).toMatchObject({ table: sites, patch: { endUserPoolId: 'pool_1' } });
    expect(h.audit[0]).toMatchObject({ event: 'site_identity_pool_changed', metadata: { previous: null, current: 'pool_1' } });
  });

  it('answers 409 POOL_IN_USE while end users of another pool are members', async () => {
    fake.selects.push([{ id: 'site-a', poolId: 'pool_1' }], [{ id: 'pool_2' }], [{ n: 3 }]);
    const res = await call('PUT', '/sites/site-a', { poolId: 'pool_2' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Body).errors![0]).toMatchObject({ code: 'POOL_IN_USE', members: 3 });
    expect(fake.updates).toHaveLength(0);
  });

  it('answers 409 SITE_HAS_END_USERS with a count when the site already has default-pool end users', async () => {
    fake.selects.push([{ id: 'site-a', poolId: null }], [{ id: 'pool_1' }], [{ n: 0 }], [{ n: 4 }]);
    const res = await call('PUT', '/sites/site-a', { poolId: 'pool_1' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Body).errors![0]).toMatchObject({ code: 'SITE_HAS_END_USERS', members: 4 });
    expect(fake.updates).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
  });

  it('does not count end users when the site goes back to the default pool', async () => {
    // Only the stranded-members count is read; no end-user query is queued.
    fake.selects.push([{ id: 'site-a', poolId: 'pool_1' }], [{ n: 0 }]);
    const res = await call('PUT', '/sites/site-a', { poolId: null });
    expect(res.status).toBe(200);
    expect(fake.updates[0]).toMatchObject({ table: sites, patch: { endUserPoolId: null } });
  });

  it('turns the database refusal (member joined meanwhile) into the same 409', async () => {
    fake.selects.push([{ id: 'site-a', poolId: 'pool_1' }], [{ n: 0 }]);
    fake.updateError = Object.assign(new Error('refused'), { cause: { code: '23514', constraint_name: 'user_sites_pool_compatible' } });
    const res = await call('PUT', '/sites/site-a', { poolId: null });
    expect(res.status).toBe(409);
  });

  it('treats the default pool id as null, and is a no-op when unchanged', async () => {
    fake.selects.push([{ id: 'site-a', poolId: null }]);
    const res = await call('PUT', '/sites/site-a', { poolId: '__default__' });
    expect(((await res.json()) as Body).data).toEqual({ siteId: 'site-a', poolId: null });
    expect(fake.updates).toHaveLength(0);
  });

  it('404 for an unknown site or pool', async () => {
    fake.selects.push([]);
    expect((await call('PUT', '/sites/nope', { poolId: null })).status).toBe(404);
    fake.selects.push([{ id: 'site-a', poolId: null }], []);
    expect((await call('PUT', '/sites/site-a', { poolId: 'nope' })).status).toBe(404);
  });
});
