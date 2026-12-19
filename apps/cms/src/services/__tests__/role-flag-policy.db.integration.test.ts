import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  apiKeyRoles,
  apiKeys,
  policies,
  rolePolicies,
  roles,
  sites,
  userPolicies,
  userRoles,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { policiesRouter } from '../../routes/policies';
import { rolesRouter } from '../../routes/roles';
import { AccessExportService } from '../access-export';
import {
  PermissionService,
  __resetPermissionProcessCacheForTests,
  effectiveElevation,
} from '../permission-service';
import type { MagicContext } from '../permission-dsl';
import { elevationOfRoles, policyBindingsOfRoles } from '../role-flag-policy';

/**
 * Policies are the one source of `admin` / `appAccess` (#358).
 *
 * REAL PostgreSQL with migration 0088 applied, so the role-flag trigger runs.
 * The suite pins, for principals built every way a principal can be built:
 *
 *   - the evaluator's answer equals what the role columns say, in BOTH
 *     directions (nobody gains, nobody loses), without the evaluator reading
 *     a role column;
 *   - a flag is granted only if an active, directly held policy carries it
 *     (property test over random role/policy assignments);
 *   - the managed flag policy cannot be edited, re-attached, detached or
 *     exported, and survives a writer that deletes its binding.
 */
const SITE = 'site_358_flags_a';
const OTHER = 'site_358_flags_b';
const USER = 'usr_358_dana';

describe.skipIf(!hasDbIntegrationUrl)('#358 policy-only elevation — DB integration', () => {
  let db: Database;
  let cache: MemoryCacheProvider;

  beforeAll(async () => {
    db = await connectDbIntegration('role-flag-policy');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER])).catch(() => undefined);
    await db.delete(users).where(eq(users.id, USER)).catch(() => undefined);
  });

  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    __resetPermissionProcessCacheForTests();
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(users).where(eq(users.id, USER));
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: '358 A' },
      { organizationId: org, id: OTHER, name: '358 B' },
    ]);
    await db.insert(users).values({ id: USER, email: 'audit-358-dana@example.dev' });
  });

  const ctx = (extra: Partial<MagicContext> = {}): MagicContext => ({
    siteId: SITE,
    userId: null,
    roleId: null,
    ip: null,
    headers: {},
    ...extra,
  });

  async function bundle(extra: Partial<MagicContext>) {
    cache = new MemoryCacheProvider();
    __resetPermissionProcessCacheForTests();
    return new PermissionService({ db, cache, ctx: ctx(extra) }).bundle();
  }

  let seq = 0;
  async function role(adminAccess: boolean, appAccess: boolean, siteId = SITE) {
    seq += 1;
    const [row] = await db
      .insert(roles)
      .values({ siteId, name: `358 role ${seq}`, adminAccess, appAccess })
      .returning({ id: roles.id });
    return row!.id;
  }

  async function policy(extra: Partial<typeof policies.$inferInsert> = {}, siteId = SITE) {
    seq += 1;
    const [row] = await db
      .insert(policies)
      .values({ siteId, name: `358 policy ${seq}`, adminAccess: false, appAccess: false, ...extra })
      .returning({ id: policies.id });
    return row!.id;
  }

  const FLAG_PAIRS: Array<[boolean, boolean]> = [
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ];

  it.each(FLAG_PAIRS)(
    'a role with adminAccess=%s appAccess=%s gives exactly those flags, however it is held',
    async (adminAccess, appAccess) => {
      const roleId = await role(adminAccess, appAccess);
      const expected = { admin: adminAccess, appAccess };

      // Membership role.
      await db.insert(userSites).values({ userId: USER, siteId: SITE, roleId });
      expect(await bundle({ userId: USER })).toMatchObject(expected);
      await db.delete(userSites).where(eq(userSites.userId, USER));

      // Secondary role.
      await db.insert(userRoles).values({ userId: USER, siteId: SITE, roleId });
      expect(await bundle({ userId: USER })).toMatchObject(expected);
      await db.delete(userRoles).where(eq(userRoles.userId, USER));

      // Direct role (share link / public realm shape).
      expect(await bundle({ roleId })).toMatchObject(expected);

      // API key role.
      const [key] = await db
        .insert(apiKeys)
        .values({ siteId: SITE, name: '358 key', prefix: 'lbk_358', tokenHash: `hash_${roleId}` })
        .returning({ id: apiKeys.id });
      await db.insert(apiKeyRoles).values({ apiKeyId: key!.id, siteId: SITE, roleId });
      expect(await bundle({ apiKey: { id: key!.id } })).toMatchObject(expected);
    },
  );

  it('follows a later change to the role columns in both directions', async () => {
    const roleId = await role(false, false);
    await db.insert(userSites).values({ userId: USER, siteId: SITE, roleId });
    expect(await bundle({ userId: USER })).toMatchObject({ admin: false, appAccess: false });

    await db.update(roles).set({ adminAccess: true, appAccess: true }).where(eq(roles.id, roleId));
    expect(await bundle({ userId: USER })).toMatchObject({ admin: true, appAccess: true });

    // Revocation must not leave a policy behind that keeps granting.
    await db.update(roles).set({ adminAccess: false }).where(eq(roles.id, roleId));
    expect(await bundle({ userId: USER })).toMatchObject({ admin: false, appAccess: true });
    await db.update(roles).set({ appAccess: false }).where(eq(roles.id, roleId));
    expect(await bundle({ userId: USER })).toMatchObject({ admin: false, appAccess: false });
    expect(await db.select({ id: policies.id }).from(policies).where(eq(policies.managedRoleId, roleId))).toEqual([]);
  });

  it('admin survives a writer that deletes the managed policy or its binding', async () => {
    const roleId = await role(true, true);
    await db.insert(userSites).values({ userId: USER, siteId: SITE, roleId });

    // What `replace-managed` import does to the bindings of a touched role.
    await db.delete(rolePolicies).where(eq(rolePolicies.roleId, roleId));
    expect(await bundle({ userId: USER })).toMatchObject({ admin: true, appAccess: true });

    // What an agent skill or manual SQL could do to the policy itself.
    await db.delete(policies).where(eq(policies.managedRoleId, roleId));
    expect(await bundle({ userId: USER })).toMatchObject({ admin: true, appAccess: true });
  });

  it('a role column in another site grants nothing here', async () => {
    const foreign = await role(true, true, OTHER);
    // A membership row cannot name a foreign role through the API; written
    // directly it still must not elevate, because the policy is site-scoped.
    await db.insert(userRoles).values({ userId: USER, siteId: SITE, roleId: foreign });
    expect(await bundle({ userId: USER })).toMatchObject({ admin: false, appAccess: false });
  });

  it('property: a flag is granted iff an active, directly held policy carries it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ admin: fc.boolean(), app: fc.boolean(), held: fc.boolean() }), { minLength: 1, maxLength: 3 }),
        fc.array(
          fc.record({
            admin: fc.boolean(),
            app: fc.boolean(),
            via: fc.constantFrom('role', 'user', 'none'),
            expired: fc.boolean(),
          }),
          { maxLength: 3 },
        ),
        async (roleSpecs, policySpecs) => {
          await db.delete(roles).where(eq(roles.siteId, SITE));
          await db.delete(policies).where(eq(policies.siteId, SITE));
          await db.delete(userSites).where(eq(userSites.userId, USER));
          await db.delete(userRoles).where(eq(userRoles.userId, USER));

          const held: string[] = [];
          for (const spec of roleSpecs) {
            const id = await role(spec.admin, spec.app);
            if (spec.held) {
              held.push(id);
              await db.insert(userRoles).values({ userId: USER, siteId: SITE, roleId: id });
            }
          }
          for (const spec of policySpecs) {
            const id = await policy({
              adminAccess: spec.admin,
              appAccess: spec.app,
              ...(spec.expired ? { validUntil: new Date(Date.now() - 86_400_000) } : {}),
            });
            if (spec.via === 'user') await db.insert(userPolicies).values({ userId: USER, siteId: SITE, policyId: id });
            if (spec.via === 'role' && held[0]) await db.insert(rolePolicies).values({ roleId: held[0], policyId: id });
          }

          const got = await bundle({ userId: USER });

          // The documented source, computed independently of the evaluator:
          // every policy the principal holds directly, minus inactive ones.
          const bindings = await policyBindingsOfRoles(db, SITE, held);
          const direct = await db.select({ policyId: userPolicies.policyId }).from(userPolicies).where(eq(userPolicies.userId, USER));
          const ids = [...new Set([...bindings.map((b) => b.policyId), ...direct.map((d) => d.policyId)])];
          const rows = ids.length
            ? await db.select().from(policies).where(and(eq(policies.siteId, SITE), inArray(policies.id, ids)))
            : [];
          const active = rows.filter((p) => !p.validUntil || p.validUntil > new Date());
          const expected = effectiveElevation(active);

          expect({ admin: got.admin, appAccess: got.appAccess }).toEqual(expected);
          // And that source agrees with the legacy rule (role column OR policy)
          // for every generated case: the migration changed no outcome.
          const heldSpecs = roleSpecs.filter((s) => s.held);
          const attached = policySpecs.filter((s) => !s.expired && (s.via === 'user' || (s.via === 'role' && held[0])));
          expect(expected).toEqual({
            admin: heldSpecs.some((s) => s.admin) || attached.some((s) => s.admin),
            appAccess: heldSpecs.some((s) => s.app) || attached.some((s) => s.app),
          });
        },
      ),
      { numRuns: 25 },
    );
  });

  // ---------- screens and routes ----------

  it('elevationOfRoles reports a flagged role with no other policy', async () => {
    const admin = await role(true, false);
    const plain = await role(false, false);
    const viaPolicy = await role(false, false);
    const studio = await policy({ appAccess: true });
    await db.insert(rolePolicies).values({ roleId: viaPolicy, policyId: studio });

    expect((await elevationOfRoles(db, SITE, [admin])).map((p) => [p.adminAccess, p.appAccess])).toEqual([[true, false]]);
    expect(await elevationOfRoles(db, SITE, [plain])).toEqual([]);
    expect((await elevationOfRoles(db, SITE, [viaPolicy])).map((p) => p.id)).toEqual([studio]);
    // Asked from another site, the same role confers nothing.
    expect(await elevationOfRoles(db, OTHER, [admin])).toEqual([]);
  });

  function app() {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('runtime', { cache } as never);
      c.set('auth', { type: 'user', userId: USER, email: 'audit-358-dana@example.dev', roles: [], raw: {} });
      await next();
    });
    hono.route('/roles', rolesRouter);
    hono.route('/policies', policiesRouter);
    return hono;
  }

  const send = (method: string, path: string, body?: unknown) =>
    app().request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const code = async (res: Response) => ((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code;

  it('refuses every hand edit of a managed policy and points at the role', async () => {
    const adminRole = await role(true, true);
    const other = await role(false, false);
    const [managed] = await db.select({ id: policies.id }).from(policies).where(eq(policies.managedRoleId, adminRole));
    const id = managed!.id;

    for (const res of [
      await send('PATCH', `/policies/${id}`, { adminAccess: false }),
      await send('DELETE', `/policies/${id}`),
      await send('POST', `/policies/${id}/permissions`, { collection: 'posts', action: 'read' }),
      await send('POST', `/policies/${id}/users`, { userId: USER }),
      await send('POST', `/roles/${other}/policies`, { policyId: id }),
      await send('DELETE', `/roles/${adminRole}/policies/${id}`),
    ]) {
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('ROLE_FLAG_POLICY_MANAGED');
    }
    // Nothing changed, nobody else got the admin policy.
    expect((await db.select().from(policies).where(eq(policies.id, id)))[0]).toMatchObject({ adminAccess: true, appAccess: true });
    expect(await bundle({ roleId: other })).toMatchObject({ admin: false, appAccess: false });
    expect(await db.select().from(userPolicies).where(eq(userPolicies.policyId, id))).toEqual([]);
  });

  it('the role route is still how the flags are changed', async () => {
    const roleId = await role(false, true);
    const res = await send('PATCH', `/roles/${roleId}`, { adminAccess: true });
    expect(res.status).toBe(200);
    expect(await bundle({ roleId })).toMatchObject({ admin: true, appAccess: true });
  });

  it('an admin role may still take a granular policy (the managed policy is not a conflict)', async () => {
    const adminRole = await role(true, true);
    const granular = await policy();
    const res = await send('POST', `/roles/${adminRole}/policies`, { policyId: granular });
    expect(res.status).toBe(201);
  });

  it('export leaves managed policies out; the role flags carry the information', async () => {
    const adminRole = await role(true, true);
    await db.update(roles).set({ key: 'exported-admin' }).where(eq(roles.id, adminRole));
    const kept = await policy({ key: 'kept' });
    await db.insert(rolePolicies).values({ roleId: adminRole, policyId: kept });

    const manifest = await new AccessExportService({ db, siteId: SITE }).export();
    expect(manifest.policies.map((p) => p.key)).toEqual(['kept']);
    expect(manifest.bindings.rolePolicies).toHaveLength(1);
    expect(manifest.roles.find((r) => r.key === 'exported-admin')).toMatchObject({ adminAccess: true, appAccess: true });
    // Sanity: the managed policy does exist.
    expect(await db.select({ id: policies.id }).from(policies).where(and(eq(policies.siteId, SITE), isNotNull(policies.managedRoleId)))).toHaveLength(1);
  });
});
