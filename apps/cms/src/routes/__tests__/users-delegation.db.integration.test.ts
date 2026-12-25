import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { organizationMembers, organizations, sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { usersRouter } from '../users';
import { provisionSite } from '../../services/site-provisioning';

/**
 * Top-down delegation for site members (#1067). An admin of one site manages
 * that site's members only: roles from this site, nobody who outranks the
 * site (bootstrap, organization owner/admin), and no account-wide status
 * change for someone who also belongs to another site. An organization owner
 * is not limited by any of it.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

const ORG = 'org_delegation';
const SITE_A = 'site_delegation_a';
const SITE_B = 'site_delegation_b';
const SITE_ADMIN = 'user_delegation_site_admin';
const OWNER = 'user_delegation_owner';
const MEMBER = 'user_delegation_member';
const MULTI = 'user_delegation_multi';
const ALL_USERS = [SITE_ADMIN, OWNER, MEMBER, MULTI];

interface UserRow {
  id: string;
  organizationRole: 'owner' | 'admin' | null;
  manageable: boolean;
}

describe.skipIf(!hasDbIntegrationUrl)('/users delegation (Postgres)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let roleA: { admin: string; member: string };
  let roleB: { admin: string; member: string };

  const clean = async (): Promise<void> => {
    await db.delete(sites).where(inArray(sites.id, [SITE_A, SITE_B]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.id, ALL_USERS));
  };

  /** The db the next request uses; `racing(...)` injects a concurrent write. */
  let requestDb: Database | undefined;

  /**
   * `db`, except that its next `update(users)` first runs `race` on the real
   * db: another writer landing between the route's read and its write.
   */
  function racing(race: () => Promise<unknown>): Database {
    let armed = true;
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'update') return Reflect.get(target, prop, receiver);
        return (table: unknown) => {
          if (table !== users || !armed) return target.update(table as typeof users);
          armed = false;
          const calls: Array<[PropertyKey, unknown[]]> = [];
          const recorder: object = new Proxy({}, {
            get(_, method) {
              if (method === 'then') {
                return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
                  race()
                    .then(() => calls.reduce<unknown>((builder, [m, args]) => (builder as Record<PropertyKey, (...a: unknown[]) => unknown>)[m]!(...args), target.update(users)))
                    .then(resolve, reject);
              }
              return (...args: unknown[]) => {
                calls.push([method, args]);
                return recorder;
              };
            },
          });
          return recorder;
        };
      },
    });
  }

  const call = (actor: string, method: string, path: string, body?: unknown): Promise<Response> =>
    Promise.resolve(
      app.request(`/api/v1/users${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE_A, 'x-test-actor': actor },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  const errorCode = async (res: Response): Promise<string | undefined> =>
    ((await res.json()) as { errors?: Array<{ code: string }> }).errors?.[0]?.code;

  const statusOf = async (id: string) =>
    (await db.select({ status: users.status }).from(users).where(eq(users.id, id)))[0]?.status;

  beforeAll(async () => {
    db = await connectDbIntegration('users-delegation');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', requestDb ?? db);
      c.set('systemDb', db);
      c.set('runtime', { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() } as never);
      c.set('siteId', c.req.header('X-Lumi-Site') ?? '');
      const actor = c.req.header('x-test-actor') ?? '';
      c.set('auth', { userId: actor, roles: [], raw: {} } as never);
      // Both actors pass `requireSiteAdmin`; the delegation rules are what differ.
      c.set('access', { admin: true } as never);
      await next();
    });
    app.route('/api/v1/users', usersRouter);
  });

  beforeEach(async () => {
    requestDb = undefined;
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Delegation' });
    const a = await provisionSite(db, { id: SITE_A, name: 'Site A', organizationId: ORG });
    const b = await provisionSite(db, { id: SITE_B, name: 'Site B', organizationId: ORG });
    roleA = { admin: a.administratorRoleId, member: a.memberRoleId };
    roleB = { admin: b.administratorRoleId, member: b.memberRoleId };
    await db.insert(users).values(ALL_USERS.map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    await db.insert(userSites).values([
      { userId: SITE_ADMIN, siteId: SITE_A, roleId: roleA.admin },
      { userId: OWNER, siteId: SITE_A, roleId: roleA.admin },
      { userId: MEMBER, siteId: SITE_A, roleId: roleA.member },
      { userId: MULTI, siteId: SITE_A, roleId: roleA.member },
      { userId: MULTI, siteId: SITE_B, roleId: roleB.member },
    ]);
    await db.insert(organizationMembers).values({ organizationId: ORG, userId: OWNER, role: 'owner' });
  });

  afterAll(async () => {
    if (db) await clean();
  });

  it('refuses a role from another site, on update and on invite', async () => {
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { roleId: roleB.admin });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('ROLE_NOT_IN_SITE');

    const invite = await call(OWNER, 'POST', '/invite', { email: 'new-delegation@example.test', roleId: roleB.admin });
    expect(invite.status).toBe(400);
    expect(await errorCode(invite)).toBe('ROLE_NOT_IN_SITE');
  });

  it('lets a site admin promote a member to administrator of this site', async () => {
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { roleId: roleA.admin, status: 'active' });
    expect(res.status).toBe(200);
    const [row] = await db.select({ roleId: userSites.roleId }).from(userSites)
      .where(eq(userSites.userId, MEMBER));
    expect(row?.roleId).toBe(roleA.admin);
  });

  it('keeps a site admin from changing or removing an organization owner', async () => {
    for (const [method, path, body] of [
      ['PATCH', `/${OWNER}`, { roleId: roleA.member }],
      ['PATCH', `/${OWNER}`, { status: 'suspended' }],
      ['DELETE', `/${OWNER}`, undefined],
    ] as const) {
      const res = await call(SITE_ADMIN, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await errorCode(res)).toBe('OUTRANKS_SCOPE');
    }
    expect(await statusOf(OWNER)).toBe('active');
  });

  it('keeps a site admin from changing the account status of a member of another site', async () => {
    const res = await call(SITE_ADMIN, 'PATCH', `/${MULTI}`, { status: 'suspended' });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('STATUS_OUTSIDE_SCOPE');
    expect(await statusOf(MULTI)).toBe('active');

    // The unchanged status the Studio sends with a role change is not a change.
    const roleOnly = await call(SITE_ADMIN, 'PATCH', `/${MULTI}`, { roleId: roleA.admin, status: 'active' });
    expect(roleOnly.status).toBe(200);
  });

  it('lets a site admin suspend a member of this site only', async () => {
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'suspended' });
    expect(res.status).toBe(200);
    expect(await statusOf(MEMBER)).toBe('suspended');
  });

  it('records an administrator suspension and lifts only its own (#1250, item 22)', async () => {
    const sourceOf = async (id: string) =>
      (await db.select({ suspendedBy: users.suspendedBy }).from(users).where(eq(users.id, id)))[0]?.suspendedBy;

    expect((await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'suspended' })).status).toBe(200);
    expect(await sourceOf(MEMBER)).toBe('admin');
    expect((await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'active' })).status).toBe(200);
    expect(await statusOf(MEMBER)).toBe('active');
    expect(await sourceOf(MEMBER)).toBeNull();

    // A directory sync's suspension is not the administrator's to lift.
    await db.update(users).set({ status: 'suspended', suspendedBy: 'directory_sync' }).where(eq(users.id, MEMBER));
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'active' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { errors: Array<{ code: string; suspendedBy?: string }> };
    expect(body.errors[0]).toMatchObject({ code: 'SUSPENSION_SOURCE_MISMATCH', suspendedBy: 'directory_sync' });
    expect(await statusOf(MEMBER)).toBe('suspended');
    expect(await sourceOf(MEMBER)).toBe('directory_sync');

    // Re-saving the unchanged status (the Studio sends it with a role change) is not a lift.
    expect((await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { roleId: roleA.member, status: 'suspended' })).status).toBe(200);
    expect(await sourceOf(MEMBER)).toBe('directory_sync');

    // A suspension written before the column existed (no source) is the administrator's.
    await db.update(users).set({ status: 'suspended', suspendedBy: null }).where(eq(users.id, MEMBER));
    expect((await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'active' })).status).toBe(200);
    expect(await statusOf(MEMBER)).toBe('active');
  });

  it('suspending compare-and-sets: a directory sync suspension landing first keeps its source', async () => {
    const sourceOf = async () => (await db.select({ suspendedBy: users.suspendedBy }).from(users).where(eq(users.id, MEMBER)))[0]?.suspendedBy;
    requestDb = racing(() => db.update(users).set({ status: 'suspended', suspendedBy: 'directory_sync' }).where(eq(users.id, MEMBER)));
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'suspended' });
    // The account is suspended, as asked; the first source stays.
    expect(res.status).toBe(200);
    expect(await statusOf(MEMBER)).toBe('suspended');
    expect(await sourceOf()).toBe('directory_sync');
  });

  it('lifting compare-and-sets: an account re-suspended by an anomaly in between stays suspended', async () => {
    await db.update(users).set({ status: 'suspended', suspendedBy: 'admin' }).where(eq(users.id, MEMBER));
    requestDb = racing(() => db.update(users).set({ status: 'suspended', suspendedBy: 'anomaly' }).where(eq(users.id, MEMBER)));
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'active' });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('SUSPENSION_SOURCE_MISMATCH');
    expect(await statusOf(MEMBER)).toBe('suspended');
  });

  it('a status change compare-and-sets on the status it read', async () => {
    // Read `active`; a concurrent writer moves the account to `invited` first.
    requestDb = racing(() => db.update(users).set({ status: 'invited' }).where(eq(users.id, MEMBER)));
    const res = await call(SITE_ADMIN, 'PATCH', `/${MEMBER}`, { status: 'suspended' });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('INVALID_STATE');
    expect(await statusOf(MEMBER)).toBe('invited');
  });

  it('does not limit an organization owner', async () => {
    expect((await call(OWNER, 'PATCH', `/${MULTI}`, { status: 'suspended' })).status).toBe(200);
    expect(await statusOf(MULTI)).toBe('suspended');
    expect((await call(OWNER, 'PATCH', `/${SITE_ADMIN}`, { roleId: roleA.member })).status).toBe(200);
  });

  it('lists the organization role and what the caller may manage', async () => {
    const asSiteAdmin = (await (await call(SITE_ADMIN, 'GET', '')).json()) as { data: UserRow[] };
    const owner = asSiteAdmin.data.find((u) => u.id === OWNER);
    expect(owner?.organizationRole).toBe('owner');
    expect(owner?.manageable).toBe(false);
    expect(asSiteAdmin.data.find((u) => u.id === MEMBER)?.manageable).toBe(true);

    const asOwner = (await (await call(OWNER, 'GET', '')).json()) as { data: UserRow[] };
    expect(asOwner.data.every((u) => u.manageable)).toBe(true);
  });
});
