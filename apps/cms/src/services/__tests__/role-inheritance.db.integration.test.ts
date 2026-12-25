import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  collections,
  fields,
  items,
  permissions as permissionsTable,
  policies,
  rolePolicies,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { rolesRouter } from '../../routes/roles';
import { ROLE_INHERITANCE_MAX_DEPTH } from '../role-inheritance';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { itemServiceForPrincipal } from '../item-service-factory';
import { PermissionService, __resetPermissionProcessCacheForTests } from '../permission-service';
import type { MagicContext } from '../permission-dsl';

/**
 * Role inheritance through `roles.parentId` — abuse cases (ADR-357, #357).
 *
 * Written before the evaluator change. Each case is a way inheritance could
 * widen access that the design rules out:
 *
 *   A1  an ancestor's `adminAccess` (role column or policy) reaching a child
 *   A2  an ancestor's `appAccess` reaching a child
 *   A3  a `parent_id` naming another site's role being followed
 *   A4  a cycle granting anything, or hanging the compile
 *   A5  the public role gaining grants through a parent
 *   A6  an inherited policy shedding its IP guard or its TFA requirement
 *   A7  a re-parent or a parent-policy change being served stale from cache
 *
 * REAL PostgreSQL, a REAL shared `MemoryCacheProvider`, REAL `ItemService` for
 * the row assertions.
 */
const SITE = 'site_357_inherit_a';
const OTHER = 'site_357_inherit_b';
const GRAND = 'role_357_grand';
const PARENT = 'role_357_parent';
const CHILD = 'role_357_child';
const FOREIGN = 'role_357_foreign';
const PUBLIC = 'role_357_public';
const USER = 'usr_357_carol';

describe.skipIf(!hasDbIntegrationUrl)('#357 role inheritance — DB integration', () => {
  let db: Database;
  let cache: MemoryCacheProvider;

  beforeAll(async () => {
    db = await connectDbIntegration('role-inheritance');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER])).catch(() => undefined);
    await db.delete(users).where(eq(users.id, USER)).catch(() => undefined);
  });

  async function policy(siteId: string, name: string, extra: Partial<typeof policies.$inferInsert> = {}) {
    const [row] = await db
      .insert(policies)
      .values({ siteId, name, adminAccess: false, appAccess: false, ...extra })
      .returning({ id: policies.id });
    return row!.id;
  }

  async function grant(siteId: string, policyId: string, collection: string, action = 'read') {
    await db.insert(permissionsTable).values({ siteId, policyId, collection, action, fields: ['*'] });
  }

  async function collection(siteId: string, name: string) {
    const [row] = await db.insert(collections).values({ siteId, name, label: name }).returning();
    await db.insert(fields).values({ siteId, collectionId: row!.id, name: 'title', type: 'string', interface: 'input' });
    await db.insert(items).values({ siteId, collectionId: row!.id, status: 'draft', data: { title: `${name} row` } });
  }

  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    __resetPermissionProcessCacheForTests();
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(users).where(eq(users.id, USER));
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: '357 A' },
      { organizationId: org, id: OTHER, name: '357 B' },
    ]);
    await db.insert(users).values({ id: USER, email: 'audit-357-carol@example.dev' });
    await db.insert(roles).values([
      { id: GRAND, siteId: SITE, name: '357 Grand', adminAccess: false, appAccess: false },
      { id: PARENT, siteId: SITE, name: '357 Parent', adminAccess: false, appAccess: false, parentId: GRAND },
      { id: CHILD, siteId: SITE, name: '357 Child', adminAccess: false, appAccess: false, parentId: PARENT },
      { id: FOREIGN, siteId: OTHER, name: '357 Foreign', adminAccess: true, appAccess: true },
    ]);
    await db.insert(userSites).values({ userId: USER, siteId: SITE, roleId: CHILD });
    for (const name of ['grand_docs', 'parent_docs', 'child_docs', 'secret']) await collection(SITE, name);
    await collection(OTHER, 'secret');

    const grandPolicy = await policy(SITE, '357 grand reader');
    await grant(SITE, grandPolicy, 'grand_docs');
    await db.insert(rolePolicies).values({ roleId: GRAND, policyId: grandPolicy, priority: 0 });
    const parentPolicy = await policy(SITE, '357 parent reader');
    await grant(SITE, parentPolicy, 'parent_docs');
    await db.insert(rolePolicies).values({ roleId: PARENT, policyId: parentPolicy, priority: 0 });
    const childPolicy = await policy(SITE, '357 child reader');
    await grant(SITE, childPolicy, 'child_docs');
    await db.insert(rolePolicies).values({ roleId: CHILD, policyId: childPolicy, priority: 0 });
  });

  const ctxFor = (extra: Partial<MagicContext> = {}): MagicContext => ({
    siteId: SITE,
    userId: USER,
    roleId: null,
    ip: null,
    headers: {},
    ...extra,
  });

  const bundleFor = (extra: Partial<MagicContext> = {}) =>
    new PermissionService({ db, cache, ctx: ctxFor(extra) }).bundle();

  async function rows(name: string, extra: Partial<MagicContext> = {}) {
    const service = itemServiceForPrincipal({ db, siteId: SITE, userId: USER, cache }, ctxFor(extra));
    return service.list(name, {}).then(
      (result) => result.data.length,
      (error: unknown) => (error as { code?: string }).code ?? 'ERROR',
    );
  }

  it('a child reads what its parent and grandparent grant, plus its own', async () => {
    const bundle = await bundleFor();
    expect(Object.keys(bundle.byKey).sort()).toEqual([
      'child_docs::read',
      'grand_docs::read',
      'parent_docs::read',
    ]);
    expect(bundle.inheritedRoles).toEqual([
      { id: PARENT, name: '357 Parent', depth: 1, via: CHILD },
      { id: GRAND, name: '357 Grand', depth: 2, via: CHILD },
    ]);
    // Only the directly held role is the principal's role.
    expect(bundle.roles.map((r) => r.id)).toEqual([CHILD]);
    expect(bundle.byKey['grand_docs::read']!.sources[0]!.inheritedFrom).toEqual([GRAND]);
    expect(bundle.byKey['child_docs::read']!.sources[0]!.inheritedFrom).toBeUndefined();
    expect(await rows('grand_docs')).toBe(1);
    expect(await rows('secret')).toBe('FORBIDDEN');
  });

  it('inheritance does not flow downward: a parent gains nothing from its child', async () => {
    await db.update(userSites).set({ roleId: PARENT }).where(eq(userSites.userId, USER));
    const bundle = await bundleFor();
    expect(Object.keys(bundle.byKey).sort()).toEqual(['grand_docs::read', 'parent_docs::read']);
  });

  it('A1: adminAccess on an ancestor role column does not reach the child', async () => {
    await db.update(roles).set({ adminAccess: true }).where(eq(roles.id, PARENT));
    const bundle = await bundleFor();
    expect(bundle.admin).toBe(false);
    expect(await rows('secret')).toBe('FORBIDDEN');
  });

  it('A1: adminAccess on an ancestor policy does not reach the child', async () => {
    const adminPolicy = await policy(SITE, '357 parent admin', { adminAccess: true, appAccess: true });
    await db.insert(rolePolicies).values({ roleId: GRAND, policyId: adminPolicy, priority: 0 });
    const bundle = await bundleFor();
    expect(bundle.admin).toBe(false);
    expect(bundle.appAccess).toBe(false);
    expect(await rows('secret')).toBe('FORBIDDEN');
    // The same policy attached to the child directly IS admin: the flag is
    // refused because of how it arrived, not because it stopped working.
    await db.insert(rolePolicies).values({ roleId: CHILD, policyId: adminPolicy, priority: 0 });
    __resetPermissionProcessCacheForTests();
    cache = new MemoryCacheProvider();
    expect((await bundleFor()).admin).toBe(true);
  });

  it('A2: appAccess on an ancestor (column or policy) does not reach the child', async () => {
    await db.update(roles).set({ appAccess: true }).where(eq(roles.id, PARENT));
    const studio = await policy(SITE, '357 studio', { appAccess: true });
    await db.insert(rolePolicies).values({ roleId: PARENT, policyId: studio, priority: 0 });
    expect((await bundleFor()).appAccess).toBe(false);
  });

  it('A3: a parent_id naming another site\'s admin role is not followed', async () => {
    const foreignPolicy = await policy(OTHER, '357 foreign reader', { adminAccess: true });
    await grant(OTHER, foreignPolicy, 'secret');
    await db.insert(rolePolicies).values({ roleId: FOREIGN, policyId: foreignPolicy, priority: 0 });
    // No foreign key on parent_id: this write succeeds at the SQL level.
    await db.update(roles).set({ parentId: FOREIGN }).where(eq(roles.id, CHILD));
    const bundle = await bundleFor();
    expect(bundle.admin).toBe(false);
    expect(Object.keys(bundle.byKey)).toEqual(['child_docs::read']);
    expect(bundle.inheritedRoles).toBeUndefined();
    expect(await rows('secret')).toBe('FORBIDDEN');
  });

  it('A4: a cycle inherits nothing and still compiles', async () => {
    await db.update(roles).set({ parentId: CHILD }).where(eq(roles.id, GRAND));
    const bundle = await bundleFor();
    expect(Object.keys(bundle.byKey)).toEqual(['child_docs::read']);
    expect(bundle.inheritedRoles).toBeUndefined();
    expect(await rows('parent_docs')).toBe('FORBIDDEN');
  });

  it('A5: the public role never inherits, even when a parent is written by hand', async () => {
    await db.insert(roles).values({
      id: PUBLIC,
      siteId: SITE,
      name: 'Public',
      key: 'public',
      systemKey: 'public',
      adminAccess: false,
      appAccess: false,
      parentId: PARENT,
    });
    const bundle = await new PermissionService({ db, cache, ctx: ctxFor({ userId: null, roleId: PUBLIC }) }).bundle();
    expect(bundle.byKey).toEqual({});
    expect(bundle.inheritedRoles).toBeUndefined();
  });

  it('A6: an inherited policy keeps its IP guard', async () => {
    const guarded = await policy(SITE, '357 guarded', { ipAllow: ['10.35.7.1'] });
    await grant(SITE, guarded, 'secret');
    await db.insert(rolePolicies).values({ roleId: PARENT, policyId: guarded, priority: 0 });
    expect(await rows('secret', { ip: '10.35.7.1' })).toBe(1);
    expect(await rows('secret', { ip: '10.35.7.2' })).toBe('FORBIDDEN');
    expect(await rows('secret')).toBe('FORBIDDEN');
  });

  it('A6: enforceTfa on an inherited policy still requires TFA', async () => {
    const tfa = await policy(SITE, '357 tfa', { enforceTfa: true });
    await db.insert(rolePolicies).values({ roleId: GRAND, policyId: tfa, priority: 0 });
    expect((await bundleFor()).tfaRequired).toBe(true);
  });

  it('A7: re-parenting and parent policy changes take effect on the next request', async () => {
    expect(await rows('parent_docs')).toBe(1);
    // Detach the child from the tree, bumping the version as the route does.
    await db.update(roles).set({ parentId: null }).where(eq(roles.id, CHILD));
    await PermissionService.bumpVersion(cache, SITE);
    expect(await rows('parent_docs')).toBe('FORBIDDEN');
    expect(await rows('grand_docs')).toBe('FORBIDDEN');
    expect(await rows('child_docs')).toBe(1);

    // Re-attach, then revoke the grandparent's policy.
    await db.update(roles).set({ parentId: PARENT }).where(eq(roles.id, CHILD));
    await PermissionService.bumpVersion(cache, SITE);
    expect(await rows('grand_docs')).toBe(1);
    await db.delete(rolePolicies).where(eq(rolePolicies.roleId, GRAND));
    await PermissionService.bumpVersion(cache, SITE);
    expect(await rows('grand_docs')).toBe('FORBIDDEN');
    expect(await rows('parent_docs')).toBe(1);
  });

  it('a policy held directly and through an ancestor keeps its direct standing', async () => {
    const shared = await policy(SITE, '357 shared studio', { appAccess: true });
    await db.insert(rolePolicies).values([
      { roleId: PARENT, policyId: shared, priority: 0 },
      { roleId: CHILD, policyId: shared, priority: 0 },
    ]);
    const bundle = await bundleFor();
    expect(bundle.appAccess).toBe(true);
    expect(bundle.policies.find((p) => p.id === shared)?.inheritedFrom).toBeUndefined();
  });

  it('the child\'s own presets win over an ancestor\'s on the same permission', async () => {
    const parentCreate = await policy(SITE, '357 parent create');
    const childCreate = await policy(SITE, '357 child create');
    await db.insert(permissionsTable).values([
      { siteId: SITE, policyId: parentCreate, collection: 'child_docs', action: 'create', fields: ['*'], presets: { status: 'from_parent', owner: 'parent' } },
      { siteId: SITE, policyId: childCreate, collection: 'child_docs', action: 'create', fields: ['*'], presets: { status: 'from_child' } },
    ]);
    await db.insert(rolePolicies).values([
      { roleId: PARENT, policyId: parentCreate, priority: 0 },
      // A LOWER priority number than anything on the parent: order must come
      // from the tree, not from comparing priorities across roles.
      { roleId: CHILD, policyId: childCreate, priority: -100 },
    ]);
    const bundle = await bundleFor();
    expect(bundle.byKey['child_docs::create']!.presets).toEqual({ status: 'from_child', owner: 'parent' });
  });

  // ---------- write-time refusals (routes/roles.ts) ----------

  function app() {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('runtime', { cache } as never);
      c.set('auth', { type: 'user', userId: USER, email: 'audit-357-carol@example.dev', roles: [], raw: {} });
      await next();
    });
    hono.route('/', rolesRouter);
    return hono;
  }

  const send = (method: string, path: string, body?: unknown) =>
    app().request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const errorCode = async (res: Response) => ((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code;

  it('PATCH refuses a parent that would close a cycle', async () => {
    const res = await send('PATCH', `/${GRAND}`, { parentId: CHILD });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('ROLE_PARENT_CYCLE');
    const self = await send('PATCH', `/${CHILD}`, { parentId: CHILD });
    expect(await errorCode(self)).toBe('ROLE_PARENT_SELF');
  });

  it('PATCH and POST refuse a parent from another site', async () => {
    const patch = await send('PATCH', `/${CHILD}`, { parentId: FOREIGN });
    expect(patch.status).toBe(400);
    expect(await errorCode(patch)).toBe('ROLE_PARENT_NOT_FOUND');
    const post = await send('POST', '/', { name: '357 New', parentId: FOREIGN });
    expect(post.status).toBe(400);
    expect(await errorCode(post)).toBe('ROLE_PARENT_NOT_FOUND');
  });

  it('refuses a parent on the public role', async () => {
    const post = await send('POST', '/', { name: '357 Pub', systemKey: 'public', parentId: PARENT });
    expect(post.status).toBe(400);
    expect(await errorCode(post)).toBe('ROLE_PARENT_PUBLIC');
    await db.insert(roles).values({ id: PUBLIC, siteId: SITE, name: 'Public', systemKey: 'public', adminAccess: false, appAccess: false });
    const patch = await send('PATCH', `/${PUBLIC}`, { parentId: PARENT });
    expect(await errorCode(patch)).toBe('ROLE_PARENT_PUBLIC');
  });

  it('refuses a chain deeper than the limit', async () => {
    let parent = CHILD; // CHILD already has 2 ancestors
    let last: Response | null = null;
    for (let depth = 3; depth <= ROLE_INHERITANCE_MAX_DEPTH + 1; depth += 1) {
      last = await send('POST', '/', { name: `357 Deep ${depth}`, parentId: parent });
      if (last.status !== 201) break;
      parent = ((await last.json()) as { data: { id: string } }).data.id;
    }
    expect(last!.status).toBe(400);
    expect(await errorCode(last!)).toBe('ROLE_PARENT_TOO_DEEP');
  });

  it('a sound parent is accepted, and deleting a parent detaches its children', async () => {
    const ok = await send('PATCH', `/${CHILD}`, { parentId: GRAND });
    expect(ok.status).toBe(200);
    const del = await send('DELETE', `/${GRAND}`);
    expect(del.status).toBe(204);
    const left = await db.select({ id: roles.id, parentId: roles.parentId }).from(roles).where(inArray(roles.id, [CHILD, PARENT]));
    expect(left.every((r) => r.parentId === null)).toBe(true);
  });
});
