import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { getTableColumns, type Table } from 'drizzle-orm';
import { identityPools, policies, refreshTokens, roles, sites, userSites, users, type Database } from '@lumibase/database';
import type { AuthEvent, IdentityService } from '@lumibase/contracts/platform';
import type { AppEnv } from '../../env';
import { WhereMemoryDb, type MemoryRow } from '../../test-utils/where-memory-db';

/**
 * The identity service facade (`@lumibase/cms/identity`). The scoping queries
 * run against a fake that EVALUATES `where` clauses, so a lookup missing its
 * site or pool condition shows up as a leak; the collaborators that already
 * have their own tests (password policy, hashing, deletion, audit writer,
 * event publisher) are recorded instead.
 */

const h = vi.hoisted(() => ({
  audit: [] as Array<{ event: string; actorEmail: string | null; metadata: Record<string, unknown> }>,
  events: [] as Array<{ event: unknown; siteId: unknown }>,
  entitlement: { allowed: true } as Record<string, unknown>,
  asked: [] as Array<Record<string, unknown>>,
  passwordFailure: null as null | { code: string; message: string; rules: unknown[] },
  metadata: [] as Array<{ siteId: string; userId: string; patch: unknown }>,
  deletions: [] as Array<{ userId: string; statuses: unknown }>,
  memory: null as unknown,
  sessionDbsUnavailable: false,
  migratedChecks: [] as string[],
  breached: false,
  beforeFindByEmail: null as null | (() => void),
}));

vi.mock('../request', () => ({
  authorizeEntitlement: async (_c: unknown, req: Record<string, unknown>) => {
    h.asked.push(req);
    return h.entitlement;
  },
}));
vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write(entry: { event: string; actorEmail: string | null; metadata: Record<string, unknown> }) {
      h.audit.push(entry);
      return Promise.resolve();
    }
  },
}));
vi.mock('../../services/auth/auth-events', () => ({
  emitAuthEvent: (_c: unknown, event: unknown, siteId: unknown) => {
    h.events.push({ event, siteId });
  },
}));
vi.mock('../../services/auth/password-policy', () => ({
  checkNewPassword: async () => h.passwordFailure,
  checkMigratedPassword: async (_c: unknown, password: string) => {
    h.migratedChecks.push(password);
    return h.breached
      ? { code: 'PASSWORD_POLICY', message: 'Password policy not met: not_breached.', rules: [{ rule: 'not_breached', ok: false }] }
      : null;
  },
}));
vi.mock('../../services/auth/password', () => ({
  hashPassword: async (plain: string) => `hashed:${plain.length}`,
  targetPasswordPolicy: () => 1,
}));
vi.mock('../../services/auth/frontend-role', () => ({
  ensureSubscriberRole: async (_db: unknown, siteId: string) => `subscriber-${siteId}`,
}));
vi.mock('../../services/auth/user-metadata', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auth/user-metadata')>()),
  writeUserMetadata: async (_db: unknown, siteId: string, userId: string, patch: unknown) => {
    h.metadata.push({ siteId, userId, patch });
    return { public: {}, private: {} };
  },
}));
vi.mock('../../services/auth/session-databases', () => ({
  sessionDatabases: async (c: { get(k: string): unknown }) => {
    // A routed site database that cannot be resolved (DatabaseUnavailableError).
    if (h.sessionDbsUnavailable) throw new Error('site database unavailable');
    return [c.get('db')];
  },
}));
vi.mock('../../services/auth/identity-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/identity-pool')>();
  return {
    ...actual,
    findUserByEmail: async (...args: Parameters<typeof actual.findUserByEmail>) => {
      h.beforeFindByEmail?.();
      return actual.findUserByEmail(...args);
    },
  };
});
vi.mock('../../modules/account-filter/service', () => ({ noteRequestMembers: async () => undefined }));
vi.mock('../../services/account-deletion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/account-deletion')>()),
  findDeletionBlockers: async () => [],
  executeAccountDeletion: async (_db: unknown, userId: string, _now: Date, statuses: unknown) => {
    h.deletions.push({ userId, statuses });
    const row = (h.memory as WhereMemoryDb).rows(users).find((u) => u.id === userId);
    if (row) row.status = 'deleted';
    return { revokedRefreshTokens: 0, removedPasskeys: 0, removedTotp: false, removedRecoveryCodes: 0, revokedApiKeys: [] };
  },
}));

const { identityService, IDENTITY_SERVICE_VERSION, identityErrorBody } = await import('../identity');

// ─── fake database ────────────────────────────────────────────────────────────

let memory: WhereMemoryDb;
let seq = 0;

function property(table: Table, column: string): string {
  return Object.entries(getTableColumns(table)).find(([, c]) => c.name === column)![0];
}

/** The where-evaluating fake plus `insert … returning` and a pass-through transaction. */
function database(): Database {
  const base = memory.asDatabase() as unknown as Record<string, unknown>;
  const self: Record<string, unknown> = {
    ...base,
    insert: (table: Table) => ({
      values: (row: MemoryRow) => {
        const now = new Date(0);
        const full: MemoryRow = { id: `gen_${++seq}`, createdAt: now, updatedAt: now, ...row };
        memory.seed(table, full);
        return Object.assign(Promise.resolve(), {
          returning: async (fields?: Record<string, { name: string }>) => [
            fields ? Object.fromEntries(Object.entries(fields).map(([k, col]) => [k, full[property(table, col.name)]])) : { ...full },
          ],
        });
      },
    }),
    transaction: async (fn: (tx: unknown) => unknown) => fn(self),
  };
  return self as unknown as Database;
}

/** Run `fn` with the service of `siteId`, inside a real Hono request context. */
async function as<T>(siteId: string, fn: (s: IdentityService) => Promise<T>): Promise<T> {
  let result: T | undefined;
  let failure: unknown;
  const app = new Hono<AppEnv>();
  app.get('/', async (c) => {
    const db = database();
    c.set('db', db);
    c.set('systemDb', db);
    c.set('siteId', siteId);
    c.set('auth', { userId: 'host', email: 'operator@example.test', roles: [], raw: {} } as never);
    try {
      result = await fn(identityService(c));
    } catch (err) {
      failure = err;
    }
    return c.json({});
  });
  await app.request('/');
  if (failure) throw failure;
  return result as T;
}

const NOW = new Date(0);

function seedSite(id: string, poolId: string | null) {
  memory.seed(sites, { id, organizationId: 'org', name: id, endUserPoolId: poolId });
}

function seedPool(id: string) {
  memory.seed(identityPools, { id, name: `Pool ${id}`, policy: {}, createdAt: NOW, updatedAt: NOW });
}

function seedUser(id: string, poolId: string, siteId: string, extra: MemoryRow = {}) {
  memory.seed(users, {
    id,
    poolId,
    email: `${id}@example.test`,
    firstName: null,
    lastName: null,
    status: 'active',
    passwordHash: 'h',
    tokenVersion: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  });
  memory.seed(userSites, { userId: id, siteId, roleId: `subscriber-${siteId}` });
}

const userRow = (id: string) => memory.rows(users).find((u) => u.id === id)!;
const siteRow = (id: string) => memory.rows(sites).find((s) => s.id === id)!;

beforeEach(() => {
  memory = new WhereMemoryDb();
  h.memory = memory;
  seq = 0;
  h.audit.length = 0;
  h.events.length = 0;
  h.asked.length = 0;
  h.metadata.length = 0;
  h.deletions.length = 0;
  h.entitlement = { allowed: true };
  h.passwordFailure = null;
  h.sessionDbsUnavailable = false;
  h.migratedChecks.length = 0;
  h.breached = false;
  h.beforeFindByEmail = null;
  memory.seed(roles, { id: 'subscriber-site-a', siteId: 'site-a', appAccess: false });
  memory.seed(roles, { id: 'editor-a', siteId: 'site-a', appAccess: true });
  // What the role-flag trigger (migration 0086) writes for a flagged role.
  memory.seed(policies, { id: 'role_flags_editor-a', siteId: 'site-a', managedRoleId: 'editor-a', adminAccess: false, appAccess: true });
  memory.seed(roles, { id: 'member-a', siteId: 'site-a', appAccess: false });
});

// ─── pools ────────────────────────────────────────────────────────────────────

describe('pools', () => {
  it('create gives the site its own pool, asks identity.enabled and audits both writes', async () => {
    seedSite('site-a', null);
    const created = await as('site-a', (s) => s.pools.create({ name: 'Customers', policy: { session: { accessTtlSeconds: 600 } } }));
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('create failed');
    expect(created.data).toMatchObject({ name: 'Customers', policy: { session: { accessTtlSeconds: 600 } } });
    expect(siteRow('site-a').endUserPoolId).toBe(created.data.id);
    expect(h.asked).toEqual([{ siteId: 'site-a', dimension: 'identity.enabled', surface: 'rest' }]);
    expect(h.audit.map((a) => a.event)).toEqual(['identity_pool_created', 'site_identity_pool_changed']);
    expect(h.audit[0]!.actorEmail).toBe('operator@example.test');
    expect(h.audit[1]!.metadata).toMatchObject({ siteId: 'site-a', previous: null, current: created.data.id, via: 'identity-service' });

    expect(await as('site-a', (s) => s.pools.list())).toEqual([created.data]);
    expect(await as('site-a', (s) => s.pools.get(created.data.id))).toEqual(created.data);
  });

  it('refuses a second pool, a site with default-pool end users, a denied entitlement and bad input', async () => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
    const again = await as('site-a', (s) => s.pools.create({ name: 'Second' }));
    expect(again).toMatchObject({ ok: false, error: { code: 'SITE_HAS_POOL', status: 409 } });

    seedSite('site-b', null);
    seedUser('end-b', '__default__', 'site-b');
    const stranded = await as('site-b', (s) => s.pools.create({ name: 'B' }));
    expect(stranded).toMatchObject({ ok: false, error: { code: 'SITE_HAS_END_USERS', details: { members: 1 } } });

    seedSite('site-c', null);
    h.entitlement = { allowed: false, code: 'LIMIT_EXCEEDED', dimension: 'identity.enabled', limit: 0, retryable: false };
    const denied = await as('site-c', (s) => s.pools.create({ name: 'C' }));
    expect(denied).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED', status: 403, details: { dimension: 'identity.enabled', limit: 0 } } });
    if (!denied.ok) expect(identityErrorBody(denied.error).errors[0]).toMatchObject({ code: 'LIMIT_EXCEEDED', limit: 0 });

    const invalid = await as('site-c', (s) => s.pools.create({ name: '' }));
    expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION', status: 400 } });

    expect(memory.rows(identityPools).map((p) => p.id)).toEqual(['pool-a']);
    expect(siteRow('site-b').endUserPoolId).toBeNull();
    expect(siteRow('site-c').endUserPoolId).toBeNull();
    expect(h.audit).toHaveLength(0);
  });

  it('a staff member of the default pool does not block a pool', async () => {
    seedSite('site-a', null);
    seedUser('staff-a', '__default__', 'site-a');
    userSitesRow('staff-a', 'site-a').roleId = 'editor-a';
    expect((await as('site-a', (s) => s.pools.create({ name: 'A' }))).ok).toBe(true);
  });

  it('update renames and re-policies the site pool', async () => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
    const updated = await as('site-a', (s) => s.pools.update('pool-a', { name: 'Renamed', policy: { lockout: { userMaxFailedAttempts: 3 } } }));
    expect(updated).toMatchObject({ ok: true, data: { id: 'pool-a', name: 'Renamed', policy: { lockout: { userMaxFailedAttempts: 3 } } } });
    expect(h.audit[0]).toMatchObject({ event: 'identity_pool_updated', metadata: { poolId: 'pool-a', previous: { name: 'Pool pool-a' } } });
  });

  it('detach is refused while the pool has members on the site, then clears the site pool', async () => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
    seedUser('end-a', 'pool-a', 'site-a');
    expect(await as('site-a', (s) => s.pools.detach('pool-a'))).toMatchObject({
      ok: false,
      error: { code: 'POOL_IN_USE', details: { members: 1 } },
    });
    expect(siteRow('site-a').endUserPoolId).toBe('pool-a');

    memory.rows(userSites).length = 0;
    expect(await as('site-a', (s) => s.pools.detach('pool-a'))).toEqual({ ok: true, data: { siteId: 'site-a', poolId: null } });
    expect(siteRow('site-a').endUserPoolId).toBeNull();
    expect(memory.rows(identityPools)).toHaveLength(1);
    expect(h.audit.at(-1)).toMatchObject({ event: 'site_identity_pool_changed', metadata: { previous: 'pool-a', current: null } });
  });
});

function userSitesRow(userId: string, siteId: string) {
  return memory.rows(userSites).find((m) => m.userId === userId && m.siteId === siteId)!;
}

// ─── users ────────────────────────────────────────────────────────────────────

describe('users', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
  });

  it('provision with a password creates an active account in the site pool with metadata', async () => {
    const res = await as('site-a', (s) =>
      s.users.provision({ email: 'new@example.test', password: 'correct horse battery', firstName: 'Ada', publicMetadata: { plan: 'x' } }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('provision failed');
    expect(res.data).toMatchObject({
      email: 'new@example.test',
      poolId: 'pool-a',
      status: 'active',
      hasPassword: true,
      firstName: 'Ada',
      roleId: 'subscriber-site-a',
    });
    expect(JSON.stringify(res.data)).not.toContain('hashed');
    expect(userSitesRow(res.data.id, 'site-a')).toBeDefined();
    expect(h.metadata).toEqual([{ siteId: 'site-a', userId: res.data.id, patch: { publicMetadata: { plan: 'x' } } }]);
    expect(h.events).toEqual([{ event: { type: 'user.created', userId: res.data.id, method: 'password' }, siteId: 'site-a' }]);
    expect(h.audit[0]).toMatchObject({ event: 'user_registered', metadata: { userId: res.data.id, poolId: 'pool-a', selfService: false } });
  });

  it('provision without a password is a passwordless account; a duplicate email is refused', async () => {
    const res = await as('site-a', (s) => s.users.provision({ email: 'nopass@example.test', roleId: 'member-a' }));
    expect(res).toMatchObject({ ok: true, data: { hasPassword: false, roleId: 'member-a' } });
    expect((h.events[0]!.event as AuthEvent & { method: string }).method).toBe('invite');

    const dup = await as('site-a', (s) => s.users.provision({ email: 'NoPass@example.test' }));
    expect(dup).toMatchObject({ ok: false, error: { code: 'EMAIL_TAKEN', status: 409 } });
  });

  it('provision refuses a Studio role, a weak password, bad metadata and a site without a pool', async () => {
    expect(await as('site-a', (s) => s.users.provision({ email: 'x@example.test', roleId: 'editor-a' }))).toMatchObject({
      ok: false,
      error: { code: 'ROLE_NOT_ALLOWED' },
    });
    h.passwordFailure = { code: 'PASSWORD_POLICY', message: 'Too short.', rules: [{ rule: 'minLength', ok: false }] };
    expect(await as('site-a', (s) => s.users.provision({ email: 'x@example.test', password: 'a' }))).toMatchObject({
      ok: false,
      error: { code: 'PASSWORD_POLICY', status: 400, details: { rules: [{ rule: 'minLength' }] } },
    });
    h.passwordFailure = null;
    const huge = { blob: 'x'.repeat(9_000) };
    expect(await as('site-a', (s) => s.users.provision({ email: 'x@example.test', privateMetadata: huge }))).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    seedSite('site-nopool', null);
    expect(await as('site-nopool', (s) => s.users.provision({ email: 'x@example.test' }))).toMatchObject({
      ok: false,
      error: { code: 'NO_IDENTITY_POOL' },
    });
    expect(memory.rows(users)).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('get and findByEmail read the end user of the site pool', async () => {
    seedUser('end-a', 'pool-a', 'site-a');
    expect(await as('site-a', (s) => s.users.get('end-a'))).toMatchObject({ id: 'end-a', poolId: 'pool-a' });
    expect(await as('site-a', (s) => s.users.findByEmail('END-A@example.test'))).toMatchObject({ id: 'end-a' });
    expect(await as('site-a', (s) => s.users.findByEmail('nobody@example.test'))).toBeNull();
  });

  it('disable suspends and ends every session; enable restores; both are idempotent', async () => {
    seedUser('end-a', 'pool-a', 'site-a');
    memory.seed(refreshTokens, { id: 'rt1', userId: 'end-a', siteId: 'site-a', revokedAt: null });

    const disabled = await as('site-a', (s) => s.users.disable('end-a'));
    expect(disabled).toMatchObject({ ok: true, data: { status: 'suspended' } });
    expect(userRow('end-a').tokenVersion).toBe(1);
    expect(memory.rows(refreshTokens)[0]!.revokedAt).toBeInstanceOf(Date);
    expect(h.events.map((e) => e.event)).toEqual([{ type: 'session.revoked', userId: 'end-a', scope: 'all', reason: 'access_lost' }]);
    expect(h.audit.at(-1)).toMatchObject({ event: 'user_status_changed', metadata: { previous: 'active', current: 'suspended' } });

    expect(await as('site-a', (s) => s.users.disable('end-a'))).toMatchObject({ ok: true, data: { status: 'suspended' } });
    expect(userRow('end-a').tokenVersion).toBe(1);

    expect(await as('site-a', (s) => s.users.enable('end-a', { source: 'admin' }))).toMatchObject({ ok: true, data: { status: 'active' } });
    expect(await as('site-a', (s) => s.users.enable('end-a', { source: 'admin' }))).toMatchObject({ ok: true, data: { status: 'active' } });
  });

  it('disable changes nothing when the session databases cannot be resolved, so a retry still ends every session', async () => {
    seedUser('end-1', 'pool-a', 'site-a');
    h.sessionDbsUnavailable = true;
    await expect(as('site-a', (s) => s.users.disable('end-1'))).rejects.toThrow(/unavailable/);
    // Not suspended with sessions alive: an idempotent retry would answer ok
    // without revoking, and enable would revive every old session.
    expect(userRow('end-1')).toMatchObject({ status: 'active', tokenVersion: 0 });
    expect(h.audit).toHaveLength(0);

    h.sessionDbsUnavailable = false;
    expect(await as('site-a', (s) => s.users.disable('end-1'))).toMatchObject({ ok: true, data: { status: 'suspended' } });
    expect(userRow('end-1')).toMatchObject({ status: 'suspended', tokenVersion: 1 });
  });

  it('enable does not skip email verification', async () => {
    seedUser('pending', 'pool-a', 'site-a', { status: 'invited' });
    expect(await as('site-a', (s) => s.users.enable('pending', { source: 'admin' }))).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } });
    expect(userRow('pending').status).toBe('invited');
  });

  it('revokeSessions bumps the token generation and revokes refresh tokens', async () => {
    seedUser('end-a', 'pool-a', 'site-a');
    memory.seed(refreshTokens, { id: 'rt1', userId: 'end-a', siteId: 'site-a', revokedAt: null });
    expect(await as('site-a', (s) => s.users.revokeSessions('end-a'))).toEqual({ ok: true, data: { userId: 'end-a', revoked: true } });
    expect(userRow('end-a').tokenVersion).toBe(1);
    expect(userRow('end-a').status).toBe('active');
    expect(memory.rows(refreshTokens)[0]!.revokedAt).toBeInstanceOf(Date);
    expect(h.events.map((e) => e.event)).toEqual([{ type: 'session.revoked', userId: 'end-a', scope: 'all', reason: 'sign_out' }]);
    expect(h.audit.at(-1)).toMatchObject({ event: 'sessions_revoked', metadata: { userId: 'end-a', scope: 'all' } });
  });

  it('delete runs the account deletion from any non-terminal state; deleted is terminal', async () => {
    seedUser('end-a', 'pool-a', 'site-a', { status: 'suspended' });
    expect(await as('site-a', (s) => s.users.delete('end-a'))).toEqual({ ok: true, data: { userId: 'end-a', deleted: true } });
    expect(h.deletions).toEqual([{ userId: 'end-a', statuses: ['active', 'invited', 'suspended'] }]);
    expect(h.audit.at(-1)).toMatchObject({ event: 'account_deleted', metadata: { userId: 'end-a', selfService: false } });
    expect(h.events.map((e) => e.event)).toEqual([{ type: 'session.revoked', userId: 'end-a', scope: 'all', reason: 'access_lost' }]);

    for (const op of ['delete', 'disable', 'enable', 'revokeSessions'] as const) {
      expect(await as<unknown>('site-a', (s) => op === 'enable' ? s.users.enable('end-a', { source: 'admin' }) : s.users[op]('end-a'))).toMatchObject({ ok: false, error: { code: 'ACCOUNT_DELETED' } });
    }
  });
});

// ─── tenant isolation ─────────────────────────────────────────────────────────

describe('tenant isolation', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
    seedSite('site-b', 'pool-b');
    seedPool('pool-b');
    seedUser('end-a', 'pool-a', 'site-a');
    memory.seed(refreshTokens, { id: 'rt-a', userId: 'end-a', siteId: 'site-a', revokedAt: null });
  });

  it('a pool of site A is unreachable from site B', async () => {
    expect(await as('site-b', (s) => s.pools.get('pool-a'))).toBeNull();
    expect((await as('site-b', (s) => s.pools.list())).map((p) => p.id)).toEqual(['pool-b']);
    expect(await as('site-b', (s) => s.pools.update('pool-a', { name: 'stolen' }))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await as('site-b', (s) => s.pools.detach('pool-a'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(memory.rows(identityPools).find((p) => p.id === 'pool-a')!.name).toBe('Pool pool-a');
    expect(siteRow('site-a').endUserPoolId).toBe('pool-a');
  });

  it('an end user of site A is unreachable from site B', async () => {
    expect(await as('site-b', (s) => s.users.get('end-a'))).toBeNull();
    expect(await as('site-b', (s) => s.users.findByEmail('end-a@example.test'))).toBeNull();
    for (const op of ['disable', 'enable', 'revokeSessions', 'delete', 'hardDelete'] as const) {
      expect(await as<unknown>('site-b', (s) => op === 'enable' ? s.users.enable('end-a', { source: 'admin' }) : s.users[op]('end-a'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', status: 404 } });
    }
    expect(userRow('end-a')).toMatchObject({ status: 'active', tokenVersion: 0 });
    expect(memory.rows(refreshTokens)[0]!.revokedAt).toBeNull();
    expect(h.deletions).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
  });

  it('the same address provisioned on site B is a separate account in pool B', async () => {
    const res = await as('site-b', (s) => s.users.provision({ email: 'end-a@example.test' }));
    expect(res).toMatchObject({ ok: true, data: { poolId: 'pool-b' } });
    if (res.ok) expect(res.data.id).not.toBe('end-a');
  });

  it('a member of site B in pool A (a shared pool) is not reachable from site A without a membership there', async () => {
    seedUser('other', 'pool-a', 'site-b');
    expect(await as('site-a', (s) => s.users.get('other'))).toBeNull();
  });

  it('a shared pool: site A cannot change an account that is also a member of site B, nor the pool itself', async () => {
    // pool-a is assigned to site C too; `shared` signs in on both A and C.
    seedSite('site-c', 'pool-a');
    seedUser('shared', 'pool-a', 'site-a');
    memory.seed(userSites, { userId: 'shared', siteId: 'site-c', roleId: 'subscriber-site-c' });
    memory.seed(refreshTokens, { id: 'rt-c', userId: 'shared', siteId: 'site-c', revokedAt: null });

    // Reads stay: it is site A's end user too.
    expect(await as('site-a', (s) => s.users.get('shared'))).toMatchObject({ id: 'shared' });
    for (const op of ['disable', 'revokeSessions', 'delete', 'hardDelete'] as const) {
      expect(await as<unknown>('site-a', (s) => s.users[op]('shared'))).toMatchObject({
        ok: false,
        error: { code: 'SHARED_WITH_OTHER_SITES', status: 409 },
      });
    }
    userRow('shared').status = 'suspended';
    expect(await as('site-a', (s) => s.users.enable('shared', { source: 'admin' }))).toMatchObject({ ok: false, error: { code: 'SHARED_WITH_OTHER_SITES' } });
    expect(userRow('shared')).toMatchObject({ status: 'suspended', tokenVersion: 0 });
    expect(memory.rows(refreshTokens).find((t) => t.id === 'rt-c')!.revokedAt).toBeNull();
    expect(h.deletions).toHaveLength(0);

    // The pool's name and policy are site C's too.
    expect(await as('site-a', (s) => s.pools.update('pool-a', { name: 'renamed by A' }))).toMatchObject({
      ok: false,
      error: { code: 'SHARED_WITH_OTHER_SITES', status: 409 },
    });
    expect(memory.rows(identityPools).find((p) => p.id === 'pool-a')!.name).toBe('Pool pool-a');
    expect(h.events).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
  });

  it('default-pool accounts are never reachable, even when they are members of the site', async () => {
    seedUser('staff-a', '__default__', 'site-a');
    expect(await as('site-a', (s) => s.users.get('staff-a'))).toBeNull();
    expect(await as('site-a', (s) => s.users.findByEmail('staff-a@example.test'))).toBeNull();
    expect(await as('site-a', (s) => s.users.disable('staff-a'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    seedSite('site-nopool', null);
    seedUser('end-default', '__default__', 'site-nopool');
    expect(await as('site-nopool', (s) => s.users.get('end-default'))).toBeNull();
    expect(await as('site-nopool', (s) => s.pools.list())).toEqual([]);
    expect(await as('site-nopool', (s) => s.pools.get('__default__'))).toBeNull();
  });
});

// ─── migration (#1250, item 16) ─────────────────────────────────────────────────

describe('users.setInitialPassword', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
  });

  const migrate = (userId: string, password = 'imported-secret', siteId = 'site-a') =>
    as(siteId, (s) => s.users.setInitialPassword(userId, { password, origin: 'migration' }));

  it('sets the first password: hash at the target policy, password_changed_at, no session bump, audit without plaintext', async () => {
    seedUser('mig', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null, tokenVersion: 3 });
    const res = await migrate('mig', 'pässwörd-from-elsewhere');
    expect(res).toEqual({ ok: true, data: { userId: 'mig', set: true } });
    const row = userRow('mig');
    // The mocked hasher encodes the length: the stored value is the hash, never the plaintext.
    expect(row.passwordHash).toBe(`hashed:${'pässwörd-from-elsewhere'.length}`);
    expect(row.passwordChangedAt).toBeInstanceOf(Date);
    expect(row.tokenVersion).toBe(3);
    expect(h.events).toEqual([]);
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({ event: 'user.password_set', metadata: { userId: 'mig', origin: 'migration', via: 'identity-service' } });
    expect(JSON.stringify(h.audit)).not.toContain('pässwörd');
    expect(await as('site-a', (s) => s.users.get('mig'))).toMatchObject({ hasPassword: true });
  });

  it('two concurrent calls: exactly one sets the password', async () => {
    seedUser('mig', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null });
    const results = await Promise.all([migrate('mig', 'first-one'), migrate('mig', 'second-one')]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => !r.ok && r.error)).toEqual([
      expect.objectContaining({ code: 'PASSWORD_ALREADY_SET', status: 409 }),
    ]);
    expect(h.audit.filter((a) => a.event === 'user.password_set')).toHaveLength(1);
  });

  it('never overwrites: an account with a password, or one whose password was set and then nulled', async () => {
    seedUser('has', 'pool-a', 'site-a');
    seedUser('nulled', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: new Date(1000) });
    expect(await migrate('has')).toMatchObject({ ok: false, error: { code: 'PASSWORD_ALREADY_SET', status: 409 } });
    expect(await migrate('nulled')).toMatchObject({ ok: false, error: { code: 'PASSWORD_ALREADY_SET', status: 409 } });
    expect(userRow('has').passwordHash).toBe('h');
    expect(userRow('nulled').passwordHash).toBeNull();
    expect(h.audit).toHaveLength(0);
  });

  it('an unknown account, another pool or another site answers NOT_FOUND', async () => {
    seedSite('site-b', 'pool-b');
    seedPool('pool-b');
    seedUser('other', 'pool-b', 'site-b', { passwordHash: null, passwordChangedAt: null });
    seedUser('staff', '__default__', 'site-a', { passwordHash: null, passwordChangedAt: null });
    expect(await migrate('nobody')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', status: 404 } });
    expect(await migrate('other')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', status: 404 } });
    expect(await migrate('staff')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', status: 404 } });
    expect(userRow('other').passwordHash).toBeNull();
    expect(userRow('staff').passwordHash).toBeNull();
  });

  it('suspended, deleted or locked accounts answer INVALID_STATE; invited ones are allowed', async () => {
    seedUser('susp', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null, status: 'suspended' });
    seedUser('gone', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null, status: 'deleted' });
    seedUser('locked', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null, lockedUntil: new Date(Date.now() + 60_000) });
    seedUser('inv', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null, status: 'invited' });
    expect(await migrate('susp')).toMatchObject({ ok: false, error: { code: 'INVALID_STATE', status: 409, details: { status: 'suspended' } } });
    expect(await migrate('gone')).toMatchObject({ ok: false, error: { code: 'INVALID_STATE', details: { status: 'deleted' } } });
    expect(await migrate('locked')).toMatchObject({ ok: false, error: { code: 'INVALID_STATE', details: { status: 'locked' } } });
    expect(await migrate('inv')).toMatchObject({ ok: true });
    expect(userRow('inv').status).toBe('invited');
  });

  it('skips the strength rules but applies the breach check; refuses bad input without echoing it', async () => {
    seedUser('mig', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null });
    h.breached = true;
    const breached = await migrate('mig', 'a');
    expect(breached).toMatchObject({ ok: false, error: { code: 'PASSWORD_POLICY', status: 400, details: { reason: 'breached' } } });
    expect(h.migratedChecks).toEqual(['a']);
    expect(userRow('mig').passwordHash).toBeNull();
    h.breached = false;

    const empty = await migrate('mig', '');
    expect(empty).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    const long = await migrate('mig', 'é'.repeat(513)); // 1026 bytes
    expect(long).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(JSON.stringify(long)).not.toContain('éé');
    const wrongOrigin = await as('site-a', (s) => s.users.setInitialPassword('mig', { password: 'x', origin: 'reset' as 'migration' }));
    expect(wrongOrigin).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    // A one-character migrated password is accepted: strength is not checked.
    expect(await migrate('mig', 'a')).toMatchObject({ ok: true });
  });

  it('refuses an account another site of a shared pool also has', async () => {
    seedSite('site-b', 'pool-a');
    seedUser('both', 'pool-a', 'site-a', { passwordHash: null, passwordChangedAt: null });
    memory.seed(userSites, { userId: 'both', siteId: 'site-b', roleId: null });
    expect(await migrate('both')).toMatchObject({ ok: false, error: { code: 'SHARED_WITH_OTHER_SITES', status: 409 } });
    expect(userRow('both').passwordHash).toBeNull();
  });
});

describe('users.provision — idempotent on externalId', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
  });

  it('a replay returns the account the first call created and changes nothing', async () => {
    const first = await as('site-a', (s) => s.users.provision({ email: 'ext@example.test', externalId: 'idp|42' }));
    expect(first).toMatchObject({ ok: true, data: { externalId: 'idp|42', hasPassword: false } });
    const again = await as('site-a', (s) =>
      s.users.provision({ email: 'EXT@example.test', externalId: 'idp|42', password: 'ignored-on-replay', firstName: 'Nope' }),
    );
    expect(again).toEqual(first);
    expect(memory.rows(users).filter((u) => u.externalId === 'idp|42')).toHaveLength(1);
    expect(h.events).toHaveLength(1);
  });

  it('the same externalId with another email, or out of this site\'s reach, is EXTERNAL_ID_TAKEN', async () => {
    await as('site-a', (s) => s.users.provision({ email: 'ext@example.test', externalId: 'idp|42' }));
    expect(await as('site-a', (s) => s.users.provision({ email: 'other@example.test', externalId: 'idp|42' }))).toMatchObject({
      ok: false,
      error: { code: 'EXTERNAL_ID_TAKEN', status: 409 },
    });
    seedSite('site-b', 'pool-a');
    expect(await as('site-b', (s) => s.users.provision({ email: 'ext@example.test', externalId: 'idp|42' }))).toMatchObject({
      ok: false,
      error: { code: 'EXTERNAL_ID_TAKEN' },
    });
  });

  it('an account with the same externalId committed after the replay check is returned, not EMAIL_TAKEN', async () => {
    seedUser('ext-raced', 'pool-a', 'site-a', { email: 'raced@example.test', externalId: null });
    // The concurrent winner "commits" between the replay check and the email check.
    h.beforeFindByEmail = () => {
      userRow('ext-raced').externalId = 'idp|7';
    };
    const res = await as('site-a', (s) => s.users.provision({ email: 'raced@example.test', externalId: 'idp|7' }));
    expect(res).toMatchObject({ ok: true, data: { id: 'ext-raced', externalId: 'idp|7' } });
  });

  it('without externalId provision is unchanged: a duplicate email is EMAIL_TAKEN', async () => {
    await as('site-a', (s) => s.users.provision({ email: 'dup@example.test' }));
    expect(await as('site-a', (s) => s.users.provision({ email: 'dup@example.test' }))).toMatchObject({
      ok: false,
      error: { code: 'EMAIL_TAKEN' },
    });
  });
});

// ─── suspension source (#1250, item 22) ───────────────────────────────────────

describe('users.disable / enable — suspension source', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
    seedUser('end-a', 'pool-a', 'site-a');
  });

  it('disable records admin by default, or the source given; enable clears it', async () => {
    expect(await as('site-a', (s) => s.users.disable('end-a'))).toMatchObject({ ok: true, data: { status: 'suspended', suspendedBy: 'admin' } });
    expect(userRow('end-a').suspendedBy).toBe('admin');
    expect(h.audit.at(-1)).toMatchObject({ event: 'user_status_changed', metadata: { previous: 'active', current: 'suspended', source: 'admin' } });
    expect(await as('site-a', (s) => s.users.enable('end-a', { source: 'admin' }))).toMatchObject({ ok: true, data: { status: 'active', suspendedBy: null } });
    expect(userRow('end-a').suspendedBy).toBeNull();
    expect(h.audit.at(-1)).toMatchObject({ metadata: { previous: 'suspended', current: 'active', source: 'admin' } });

    expect(await as('site-a', (s) => s.users.disable('end-a', { source: 'directory_sync' }))).toMatchObject({
      ok: true,
      data: { suspendedBy: 'directory_sync' },
    });
  });

  it('a directory sync cannot lift an administrator\'s suspension, and nothing changes', async () => {
    await as('site-a', (s) => s.users.disable('end-a', { source: 'admin' }));
    const auditBefore = h.audit.length;
    const res = await as('site-a', (s) => s.users.enable('end-a', { source: 'directory_sync' }));
    expect(res).toMatchObject({ ok: false, error: { code: 'SUSPENSION_SOURCE_MISMATCH', status: 409, details: { suspendedBy: 'admin' } } });
    expect(userRow('end-a')).toMatchObject({ status: 'suspended', suspendedBy: 'admin' });
    expect(h.audit).toHaveLength(auditBefore);
  });

  it('an administrator cannot lift a directory or anomaly suspension either: each source lifts its own', async () => {
    for (const source of ['directory_sync', 'anomaly'] as const) {
      userRow('end-a').status = 'active';
      userRow('end-a').suspendedBy = null;
      await as('site-a', (s) => s.users.disable('end-a', { source }));
      expect(await as('site-a', (s) => s.users.enable('end-a', { source: 'admin' }))).toMatchObject({
        ok: false,
        error: { code: 'SUSPENSION_SOURCE_MISMATCH', details: { suspendedBy: source } },
      });
      expect(await as('site-a', (s) => s.users.enable('end-a', { source }))).toMatchObject({ ok: true, data: { status: 'active' } });
    }
  });

  it('a second disable keeps the first source (the ban stays the administrator\'s)', async () => {
    await as('site-a', (s) => s.users.disable('end-a', { source: 'admin' }));
    expect(await as('site-a', (s) => s.users.disable('end-a', { source: 'directory_sync' }))).toMatchObject({
      ok: true,
      data: { status: 'suspended', suspendedBy: 'admin' },
    });
    expect(userRow('end-a').suspendedBy).toBe('admin');
  });

  it('a suspension without a recorded source (older app version) reads and lifts as admin', async () => {
    userRow('end-a').status = 'suspended';
    userRow('end-a').suspendedBy = null;
    expect(await as('site-a', (s) => s.users.get('end-a'))).toMatchObject({ suspendedBy: 'admin' });
    expect(await as('site-a', (s) => s.users.enable('end-a', { source: 'directory_sync' }))).toMatchObject({
      ok: false,
      error: { code: 'SUSPENSION_SOURCE_MISMATCH' },
    });
    expect(await as('site-a', (s) => s.users.enable('end-a', { source: 'admin' }))).toMatchObject({ ok: true });
  });

  it('refuses an unknown source', async () => {
    expect(await as('site-a', (s) => s.users.disable('end-a', { source: 'someone' as never }))).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await as('site-a', (s) => s.users.enable('end-a', {} as never))).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(userRow('end-a').status).toBe('active');
  });

  it('the source write is confined to this site: site B cannot disable or enable site A\'s end user', async () => {
    seedSite('site-b', 'pool-b');
    seedPool('pool-b');
    await as('site-a', (s) => s.users.disable('end-a', { source: 'directory_sync' }));
    expect(await as('site-b', (s) => s.users.enable('end-a', { source: 'directory_sync' }))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(userRow('end-a')).toMatchObject({ status: 'suspended', suspendedBy: 'directory_sync' });
  });
});

// ─── change role (#1250, item 23) ─────────────────────────────────────────────

describe('users.changeRole', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
    seedUser('end-a', 'pool-a', 'site-a');
    memory.seed(refreshTokens, { id: 'rt1', userId: 'end-a', siteId: 'site-a', revokedAt: null });
  });

  it('moves the membership to another end-user role, bumps the token generation and audits', async () => {
    const res = await as('site-a', (s) => s.users.changeRole('end-a', 'member-a'));
    expect(res).toMatchObject({ ok: true, data: { id: 'end-a', roleId: 'member-a' } });
    expect(userSitesRow('end-a', 'site-a')!.roleId).toBe('member-a');
    // Old access tokens carry the old role: they stop working.
    expect(userRow('end-a').tokenVersion).toBe(1);
    // Refresh tokens stay; a renewal re-resolves the role.
    expect(memory.rows(refreshTokens)[0]!.revokedAt).toBeNull();
    expect(h.audit.at(-1)).toMatchObject({
      event: 'user_role_changed',
      metadata: { userId: 'end-a', previous: 'subscriber-site-a', current: 'member-a', siteId: 'site-a', via: 'identity-service' },
    });
  });

  it('the role it already has changes nothing', async () => {
    expect(await as('site-a', (s) => s.users.changeRole('end-a', 'subscriber-site-a'))).toMatchObject({ ok: true, data: { roleId: 'subscriber-site-a' } });
    expect(userRow('end-a').tokenVersion).toBe(0);
    expect(h.audit).toHaveLength(0);
  });

  it('refuses a Studio role, another site\'s role or an unknown role, nothing changed', async () => {
    memory.seed(roles, { id: 'member-b', siteId: 'site-b', appAccess: false });
    for (const roleId of ['editor-a', 'member-b', 'nope']) {
      expect(await as('site-a', (s) => s.users.changeRole('end-a', roleId))).toMatchObject({ ok: false, error: { code: 'ROLE_NOT_ALLOWED', status: 400 } });
    }
    expect(await as('site-a', (s) => s.users.changeRole('end-a', ''))).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(userSitesRow('end-a', 'site-a')!.roleId).toBe('subscriber-site-a');
    expect(userRow('end-a').tokenVersion).toBe(0);
    expect(h.audit).toHaveLength(0);
  });

  it('is site and pool scoped: another site\'s end user, a staff account and a deleted account', async () => {
    seedSite('site-b', 'pool-b');
    seedPool('pool-b');
    memory.seed(roles, { id: 'member-b', siteId: 'site-b', appAccess: false });
    expect(await as('site-b', (s) => s.users.changeRole('end-a', 'member-b'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    seedUser('staff-a', '__default__', 'site-a');
    expect(await as('site-a', (s) => s.users.changeRole('staff-a', 'member-a'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    userRow('end-a').status = 'deleted';
    expect(await as('site-a', (s) => s.users.changeRole('end-a', 'member-a'))).toMatchObject({ ok: false, error: { code: 'ACCOUNT_DELETED' } });
    expect(userSitesRow('end-a', 'site-a')!.roleId).toBe('subscriber-site-a');
  });

  it('only this site\'s membership changes when the account is also a member of another site', async () => {
    seedSite('site-c', 'pool-a');
    memory.seed(roles, { id: 'member-c', siteId: 'site-c', appAccess: false });
    memory.seed(userSites, { userId: 'end-a', siteId: 'site-c', roleId: 'member-c' });
    expect(await as('site-a', (s) => s.users.changeRole('end-a', 'member-a'))).toMatchObject({ ok: true });
    expect(userSitesRow('end-a', 'site-c')!.roleId).toBe('member-c');
  });
});

// ─── email verified signal (#1250, item 4) ────────────────────────────────────

describe('email verified signal in the view', () => {
  beforeEach(() => {
    seedSite('site-a', 'pool-a');
    seedPool('pool-a');
  });

  it('reads emailVerified from email_verified_at; never proven is false', async () => {
    const at = new Date('2026-01-02T03:04:05Z');
    seedUser('proven', 'pool-a', 'site-a', { emailVerifiedAt: at });
    seedUser('unproven', 'pool-a', 'site-a', { emailVerifiedAt: null });
    expect(await as('site-a', (s) => s.users.get('proven'))).toMatchObject({ emailVerified: true, emailVerifiedAt: at, suspendedBy: null });
    expect(await as('site-a', (s) => s.users.get('unproven'))).toMatchObject({ emailVerified: false, emailVerifiedAt: null });
  });

  it('a provisioned account has not proven its address', async () => {
    const res = await as('site-a', (s) => s.users.provision({ email: 'host@example.test' }));
    expect(res).toMatchObject({ ok: true, data: { emailVerified: false, emailVerifiedAt: null } });
  });
});

// ─── versioned surface ────────────────────────────────────────────────────────

describe('versioned surface', () => {
  it('names the version on every service', async () => {
    seedSite('site-a', null);
    expect(await as('site-a', async (s) => [s.version, s.siteId])).toEqual([IDENTITY_SERVICE_VERSION, 'site-a']);
    expect(IDENTITY_SERVICE_VERSION).toBe(3);
  });

  it('a request without a site is refused at creation', async () => {
    const app = new Hono<AppEnv>();
    let error: unknown;
    app.get('/', (c) => {
      try {
        identityService(c);
      } catch (err) {
        error = err;
      }
      return c.json({});
    });
    await app.request('/');
    expect(String(error)).toMatch(/resolved site/);
  });
});
