import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { identityPools, roles, sites, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { createMiniDb, type MiniDb } from '../../test-utils/mini-drizzle-db';
import { rolesRouter } from '../roles';
import { AccessService } from '../../services/access-service';
import {
  pooledStudioRoleConflict,
  roleHasPooledMembers,
  siteHasPooledStudioMember,
} from '../../services/auth/identity-pool';

/**
 * #1202 review — a pooled account (outside the default pool) is an end user
 * and never holds a Studio-capable membership, whichever admin path writes it.
 */

let mini: MiniDb;

beforeEach(() => {
  mini = createMiniDb();
  mini.seed(identityPools, [
    { id: '__default__', name: 'Default', policy: {} },
    { id: 'pool_1', name: 'Shop', policy: {} },
  ]);
  mini.seed(sites, [{ id: 'shop', organizationId: 'o', name: 'Shop', endUserPoolId: 'pool_1' }]);
  mini.seed(roles, [
    { id: 'editor', siteId: 'shop', name: 'Editor', appAccess: true },
    { id: 'reader', siteId: 'shop', name: 'Reader', appAccess: false },
  ]);
  mini.seed(users, [
    { id: 'staff', poolId: '__default__', email: 'staff@x.test', status: 'active' },
    { id: 'end', poolId: 'pool_1', email: 'end@x.test', status: 'active' },
  ]);
  mini.seed(userSites, [
    { userId: 'staff', siteId: 'shop', roleId: 'editor' },
    { userId: 'end', siteId: 'shop', roleId: 'reader' },
  ]);
});

const db = () => mini.db as Database;

function app(): Hono<AppEnv> {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('db', db());
    c.set('systemDb', db());
    c.set('siteId', 'shop');
    c.set('runtime', { cache: new MemoryCacheProvider() } as never);
    await next();
  });
  a.route('/roles', rolesRouter);
  return a;
}

const send = (method: string, path: string, body: unknown) =>
  app().request(`/roles${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const membership = (userId: string) => mini.rows(userSites).find((m) => m.userId === userId)!;

describe('helpers', () => {
  it('flags only a Studio role for a pooled account', async () => {
    expect(await pooledStudioRoleConflict(db(), 'end', 'shop', 'editor')).toBe(true);
    expect(await pooledStudioRoleConflict(db(), 'end', 'shop', 'reader')).toBe(false);
    expect(await pooledStudioRoleConflict(db(), 'end', 'shop', null)).toBe(false);
    expect(await pooledStudioRoleConflict(db(), 'staff', 'shop', 'editor')).toBe(false);
  });

  it('knows which roles pooled accounts hold, and whether any holds a Studio role', async () => {
    expect(await roleHasPooledMembers(db(), 'shop', 'reader')).toBe(true);
    expect(await roleHasPooledMembers(db(), 'shop', 'editor')).toBe(false);
    expect(await siteHasPooledStudioMember(db(), 'shop')).toBe(false);
    membership('end').roleId = 'editor';
    expect(await siteHasPooledStudioMember(db(), 'shop')).toBe(true);
  });
});

describe('POST /roles/:id/users', () => {
  it('refuses a Studio role for a pooled account with 409 POOLED_ACCOUNT_STUDIO_ROLE', async () => {
    const res = await send('POST', '/editor/users', { userId: 'end' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('POOLED_ACCOUNT_STUDIO_ROLE');
    expect(membership('end').roleId).toBe('reader');
  });

  it('still assigns a Studio role to a default-pool (staff) account', async () => {
    expect((await send('POST', '/editor/users', { userId: 'staff' })).status).toBe(201);
  });
});

describe('PATCH /roles/:id', () => {
  it('refuses to turn on Studio access for a role a pooled account holds', async () => {
    const res = await send('PATCH', '/reader', { appAccess: true });
    expect(res.status).toBe(409);
    expect(mini.rows(roles).find((r) => r.id === 'reader')!.appAccess).toBe(false);
  });

  it('allows other edits of that role', async () => {
    expect((await send('PATCH', '/reader', { name: 'Readers' })).status).toBe(200);
  });
});

describe('AccessService.updateUser (AI / service path)', () => {
  it('refuses a Studio role for a pooled account and leaves the membership as it was', async () => {
    const service = new AccessService({ db: db(), siteId: 'shop' } as never);
    await expect(service.updateUser('end', { roleId: 'editor' })).rejects.toThrow('POOLED_ACCOUNT_STUDIO_ROLE');
    expect(membership('end').roleId).toBe('reader');
  });
});
