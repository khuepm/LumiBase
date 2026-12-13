import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Database } from '@lumibase/database';

import type { AppEnv } from '../../env';
import { scimRouter } from '../scim';

/**
 * SCIM `/Users` writes and the email identity contract (#862).
 *
 * `users` is instance-global. `POST /Users` creates new accounts only: an
 * address that resolves to any existing account answers `409 uniqueness`, so
 * a site's SCIM token never puts someone else's account into its site (#862
 * linked it instead, without its owner's consent). PUT/PATCH/DELETE never
 * rewrite an account that reaches beyond the site. `userName` is trimmed and
 * validated so a padded address is never stored (and then missed by every
 * lookup).
 *
 * The DB is a table-keyed fake: canned rows per table, captured writes.
 */

const SITE = 'site_a';
const TOKEN = 'scim-test-token';

interface UserRow {
  id: string;
  email: string;
  externalId: string | null;
  firstName: string | null;
  lastName: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  /** Projection read by `isInviteBindable` (#856). */
  hasPassword?: boolean;
}

interface Writes {
  inserts: Array<{ table: string; values: Record<string, unknown> }>;
  updates: Array<{ table: string; values: Record<string, unknown> }>;
}

function makeFakeDb(opts: {
  existingUser?: UserRow;
  memberOfSite?: boolean;
  /** The account is also a member of another site. */
  onOtherSite?: boolean;
  /** The account belongs to an organization (inherited owner/admin reach). */
  inOrganization?: boolean;
  sitePool?: string;
}) {
  const writes: Writes = { inserts: [], updates: [] };
  /** Every predicate a `users` read was given, for the pool assertions (#1202). */
  const userWheres: unknown[] = [];

  function rowsFor(name: string, projection: Record<string, unknown> | undefined): unknown[] {
    // `reachesBeyondSite` reads other sites' memberships as `{ siteId }`.
    if (name === 'lumibase_user_sites' && projection && Object.keys(projection).join() === 'siteId') {
      return opts.onOtherSite ? [{ siteId: 'site_b' }] : [];
    }
    switch (name) {
      case 'lumibase_organization_members':
        return opts.inOrganization ? [{ organizationId: 'org_1' }] : [];
      case 'lumibase_scim_tokens':
        return [{ id: 'tok_1', siteId: SITE, label: 'okta', expiresAt: null, revokedAt: null }];
      case 'lumibase_system_state':
        return [{ mode: 'exact' }];
      case 'lumibase_users':
        return opts.existingUser ? [opts.existingUser] : [];
      case 'lumibase_user_sites':
        return opts.memberOfSite ? [{ userId: opts.existingUser?.id }] : [];
      case 'lumibase_sites':
        return [{ endUserPoolId: opts.sitePool ?? null }];
      default:
        return [];
    }
  }

  const api = {
    select(projection?: Record<string, unknown>) {
      return {
        from(table: unknown) {
          const name = getTableName(table as never);
          const chain = {
            innerJoin: () => chain,
            where(predicate: unknown) {
              if (name === 'lumibase_users') userWheres.push(predicate);
              return { limit: async () => rowsFor(name, projection) };
            },
          };
          return chain;
        },
      };
    },
    insert(table: unknown) {
      const name = getTableName(table as never);
      return {
        values(values: Record<string, unknown>) {
          writes.inserts.push({ table: name, values });
          const row = { id: 'usr_new', createdAt: new Date(), updatedAt: new Date(), ...values };
          const done = Promise.resolve([] as unknown[]);
          return {
            returning: async () => [row],
            onConflictDoNothing: async () => [],
            then: done.then.bind(done),
          };
        },
      };
    },
    update(table: unknown) {
      const name = getTableName(table as never);
      return {
        set(values: Record<string, unknown>) {
          writes.updates.push({ table: name, values });
          return {
            where() {
              const done = Promise.resolve([] as unknown[]);
              return {
                returning: async () => (opts.existingUser ? [{ ...opts.existingUser, ...values }] : []),
                then: done.then.bind(done),
              };
            },
          };
        },
      };
    },
  };

  const db = {
    ...api,
    async transaction<T>(cb: (tx: unknown) => Promise<T>): Promise<T> {
      return cb(api);
    },
  } as unknown as Database;

  return { db, writes, userWheres };
}

function buildApp(db: Database): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/scim/v2', scimRouter);
  return app;
}

function post(app: Hono<AppEnv>, body: unknown) {
  return app.request('/scim/v2/Users', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
}

/** Another site's SSO JIT / SCIM account: IdP externalId, no password, no social identity. */
const foreignUser: UserRow = {
  id: 'usr_other_site',
  email: 'alice@example.com',
  externalId: 'okta|other',
  firstName: 'Alice',
  lastName: 'Other',
  status: 'active',
  createdAt: new Date('2025-01-01T00:00:00Z'),
  updatedAt: new Date('2025-01-01T00:00:00Z'),
};

/** Another site's password account past email verification — bindable (#856). */
const provenForeignUser: UserRow = { ...foreignUser, id: 'usr_other_site', hasPassword: true };

describe('SCIM POST /Users — no cross-tenant account enumeration (#862)', () => {
  it('creates the account and membership when no account resolves', async () => {
    const { db, writes } = makeFakeDb({});
    const res = await post(buildApp(db), { userName: 'new@example.com' });

    expect(res.status).toBe(201);
    expect(writes.inserts.map((w) => w.table)).toEqual(
      expect.arrayContaining(['lumibase_users', 'lumibase_user_sites']),
    );
  });

  it("never puts another site's proven account into this site: 409, nothing written", async () => {
    const { db, writes } = makeFakeDb({ existingUser: provenForeignUser, memberOfSite: false });
    const res = await post(buildApp(db), { userName: 'Alice@Example.com', name: { givenName: 'Mallory' } });

    // Its owner never agreed to join, and the row (profile included) must not
    // come back to this site's IdP.
    expect(res.status).toBe(409);
    expect(((await res.json()) as { scimType: string; id?: string }).id).toBeUndefined();
    expect(writes.inserts).toHaveLength(0);
    expect(writes.updates.filter((w) => w.table === 'lumibase_users')).toHaveLength(0);
  });

  it('does not bind an unproven account from another site, answering the same generic 409 as a member (#856)', async () => {
    const unproven = makeFakeDb({ existingUser: foreignUser, memberOfSite: false });
    const member = makeFakeDb({ existingUser: provenForeignUser, memberOfSite: true });

    const resUnproven = await post(buildApp(unproven.db), { userName: 'alice@example.com' });
    const resMember = await post(buildApp(member.db), { userName: 'alice@example.com' });

    expect(resUnproven.status).toBe(409);
    expect(unproven.writes.inserts).toHaveLength(0);
    // Byte-identical to the "already a member here" answer: the body does not
    // say the account exists on another site or that it is unverified.
    expect(await resUnproven.text()).toBe(await resMember.text());
  });

  it('keeps 409 uniqueness for an account already a member of this site', async () => {
    const { db, writes } = makeFakeDb({ existingUser: foreignUser, memberOfSite: true });
    const res = await post(buildApp(db), { userName: 'alice@example.com' });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { scimType: string }).scimType).toBe('uniqueness');
    expect(writes.inserts.filter((w) => w.table === 'lumibase_user_sites')).toHaveLength(0);
  });
});

describe('SCIM PUT/PATCH/DELETE never rewrite an account that reaches beyond the site', () => {
  const patchEmail = (db: Database) =>
    buildApp(db).request('/scim/v2/Users/usr_other_site', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ Operations: [{ op: 'replace', path: 'userName', value: 'mallory@example.com' }] }),
    });

  it.each([
    ['a member of another site', { onOtherSite: true }],
    ['an organization member (inherited owner/admin reach)', { inOrganization: true }],
  ])('PATCH userName on %s leaves the global account alone', async (_label, reach) => {
    const { db, writes } = makeFakeDb({ existingUser: foreignUser, memberOfSite: true, ...reach });
    await patchEmail(db);
    expect(writes.updates.filter((w) => w.table === 'lumibase_users')).toHaveLength(0);
  });

  it('DELETE on an organization member does not suspend the global account', async () => {
    const { db, writes } = makeFakeDb({ existingUser: foreignUser, memberOfSite: true, inOrganization: true });
    await buildApp(db)
      .request('/scim/v2/Users/usr_other_site', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
    expect(writes.updates.filter((w) => w.table === 'lumibase_users')).toHaveLength(0);
  });
});

describe('SCIM userName is trimmed and validated (#862)', () => {
  it('stores a padded userName trimmed', async () => {
    const { db, writes } = makeFakeDb({});
    const res = await post(buildApp(db), { userName: '  new@example.com\t' });

    expect(res.status).toBe(201);
    expect(writes.inserts.find((w) => w.table === 'lumibase_users')?.values.email).toBe('new@example.com');
  });

  it.each([['   '], ['not-an-email'], ['a b@example.com'], ['@example.com'], [42]])(
    'rejects userName %j with 400 invalidValue',
    async (userName) => {
      const { db, writes } = makeFakeDb({});
      const res = await post(buildApp(db), { userName });

      expect(res.status).toBe(400);
      expect(((await res.json()) as { scimType?: string }).scimType).toBe('invalidValue');
      expect(writes.inserts.filter((w) => w.table === 'lumibase_users')).toHaveLength(0);
    },
  );

  it('trims userName on PATCH replace', async () => {
    const { db, writes } = makeFakeDb({ existingUser: foreignUser, memberOfSite: true });
    const res = await buildApp(db).request('/scim/v2/Users/usr_other_site', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ Operations: [{ op: 'replace', path: 'userName', value: ' alice2@example.com ' }] }),
    });

    expect(res.status).toBe(200);
    expect(writes.updates.find((w) => w.table === 'lumibase_users')?.values.email).toBe('alice2@example.com');
  });

  it('rejects an invalid userName on PUT', async () => {
    const { db, writes } = makeFakeDb({ existingUser: foreignUser, memberOfSite: true });
    const res = await buildApp(db).request('/scim/v2/Users/usr_other_site', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ userName: '   ' }),
    });

    expect(res.status).toBe(400);
    expect(writes.updates.filter((w) => w.table === 'lumibase_users')).toHaveLength(0);
  });
});

describe('SCIM provisioning and identity pools (#1202)', () => {
  const lookupParams = (where: unknown) => new PgDialect().sqlToQuery(where as SQL).params;

  it('a site without a pool reads and writes the default pool, without naming it', async () => {
    const { db, writes, userWheres } = makeFakeDb({});
    const res = await post(buildApp(db), { userName: 'bob@example.com' });
    expect(res.status).toBe(201);
    expect(lookupParams(userWheres[0])[0]).toBe('__default__');
    const insert = writes.inserts.find((w) => w.table === 'lumibase_users')!;
    expect(insert.values).not.toHaveProperty('poolId');
  });

  it("a pooled site provisions into the site's pool and only looks there", async () => {
    const { db, writes, userWheres } = makeFakeDb({ sitePool: 'pool_1' });
    const res = await post(buildApp(db), { userName: 'bob@example.com' });
    expect(res.status).toBe(201);
    expect(lookupParams(userWheres[0])[0]).toBe('pool_1');
    expect(writes.inserts.find((w) => w.table === 'lumibase_users')!.values.poolId).toBe('pool_1');
  });

  it('GET /Users/:id on a pooled site is confined to the site pool', async () => {
    const { db, userWheres } = makeFakeDb({ sitePool: 'pool_1' });
    await buildApp(db).request('/scim/v2/Users/usr_x', { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(userWheres.length).toBeGreaterThan(0);
    expect(userWheres.every((w) => lookupParams(w).includes('pool_1'))).toBe(true);
  });
});
