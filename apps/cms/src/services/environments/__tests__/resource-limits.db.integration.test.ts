import { and, eq, inArray, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collections, environments, fields, organizations, settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { nanoid } from 'nanoid';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { environmentsRouter } from '../../../routes/environments';
import { settingsRouter } from '../../../routes/settings';
import { adminRouter } from '../../../routes/admin';
import { resetReleaseFlagStateForTests } from '../../../modules/release-flags/service';
import { ConfigService } from '../../config-service';
import { ItemService } from '../../item-service';
import { provisionSite } from '../../site-provisioning';
import { driveFork } from '../fork';
import { ENVIRONMENT_MARKER_KEY, forgetEnvironmentSite } from '../isolation';
import { keyProvider } from './helpers';

/**
 * Security hardening of Content Environments (#853, PR #1105) on real
 * Postgres — findings 1 (site-writable fork caps), 2 (check-then-insert cap,
 * no fork rate bound) and 6 (fork phases outside the item cap).
 *
 * Every test here failed on the branch before the fix; the positive controls
 * (a site may still tighten a limit, a fork within every limit still works)
 * pass on both.
 */

const ORG = 'org_env_limits';
const ORIGIN = 'site_env_limits_origin';
const SIBLING = 'site_env_limits_sibling';
const ADMIN = 'usr_env_limits_admin';

const admin = (): AuthPrincipal => ({ type: 'user', userId: ADMIN, email: 'env-limits@x.dev', roles: [], raw: {} });

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — resource limits (DB integration)', () => {
  let db: Database;
  let cache: CacheProvider;
  let env: Record<string, string>;

  function app(siteId = ORIGIN) {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = { LUMIBASE_RELEASE_FLAGS: 'content-environments=on', ...env };
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('auth', admin());
      c.set('runtime', { cache, keys: keyProvider } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/environments', environmentsRouter);
    a.route('/settings', settingsRouter);
    a.route('/admin', adminRouter);
    a.onError((err, c) => c.json({ errors: [{ code: 'INTERNAL', message: String(err) }] }, 500));
    return a;
  }

  async function call(method: string, path: string, body?: unknown, siteId = ORIGIN) {
    const res = await app(siteId).request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as { data?: { id: string; siteId: string }; errors?: Array<{ code: string; message?: string }> } };
  }

  async function settle(siteIds: string[] = [ORIGIN, SIBLING]) {
    // Let every detached first-run fork finish so a delete is never refused as busy.
    for (let i = 0; i < 200; i++) {
      const busy = await db
        .select({ id: environments.id })
        .from(environments)
        .where(and(inArray(environments.siteId, siteIds), eq(environments.status, 'forking')));
      if (busy.length === 0) break;
      for (const b of busy) await driveFork({ db, keyProvider }, b.id, 5_000);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async function cleanup() {
    await settle().catch(() => undefined);
    const children = await db.select({ id: environments.environmentSiteId }).from(environments).where(inArray(environments.siteId, [ORIGIN, SIBLING]));
    await db.delete(sites).where(inArray(sites.id, [ORIGIN, SIBLING, ...children.map((c) => c.id)])).catch(() => undefined);
    await db.delete(sites).where(eq(sites.organizationId, ORG)).catch(() => undefined);
    forgetEnvironmentSite();
  }

  beforeAll(async () => {
    db = await connectDbIntegration('environments-limits');
  });

  afterAll(async () => {
    if (!db) return;
    await cleanup();
    await db.delete(organizations).where(eq(organizations.id, ORG)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, ADMIN)).catch(() => undefined);
  });

  beforeEach(async () => {
    env = {};
    cache = new MemoryCacheProvider();
    resetReleaseFlagStateForTests();
    await cleanup();
    await db.insert(users).values({ id: ADMIN, email: 'env-limits@x.dev', status: 'active' }).onConflictDoNothing();
    await db.insert(organizations).values({ id: ORG, slug: 'env-limits-org', name: 'Env limits' }).onConflictDoNothing();
    for (const id of [ORIGIN, SIBLING]) {
      await provisionSite(db, { id, name: id, organizationId: ORG, creatorUserId: ADMIN });
      await db.insert(settings).values({ siteId: id, key: 'release.flags', value: { 'content-environments': true } });
    }
    const [posts] = await db.insert(collections).values({ siteId: ORIGIN, name: 'posts', label: 'Posts' }).returning();
    await db.insert(fields).values({ siteId: ORIGIN, collectionId: posts!.id, name: 'title', type: 'string', interface: 'input' });
    const svc = new ItemService({ db, siteId: ORIGIN, keyProvider });
    for (let i = 0; i < 4; i++) await svc.create('posts', { data: { title: `p${i}` } });
  });

  const active = async (siteId = ORIGIN) =>
    (await db.select({ id: environments.id }).from(environments).where(and(eq(environments.siteId, siteId), ne(environments.status, 'archived')))).length;

  // ── Finding 1 ──────────────────────────────────────────────────────────────

  it('F1: a site admin cannot raise environments.maxPerSite through the settings API', async () => {
    const res = await call('POST', '/settings', { key: 'environments.maxPerSite', value: { value: 100_000 } });
    expect(res.status).toBe(400);
    expect(res.json.errors?.[0]?.code).toBe('SETTING_LIMIT_EXCEEDS_PLATFORM');
    const raised = await call('POST', '/settings', { key: 'environments.maxItemsPerFork', value: { value: 10_000_000 } });
    expect(raised.status).toBe(400);
  });

  it('F1: a stored site value above the platform ceiling never lifts it (maxPerSite)', async () => {
    // A row written before the write check (or by a writer that bypassed it).
    await db.insert(settings).values({ siteId: ORIGIN, key: 'environments.maxPerSite', value: { value: 100_000 } });
    for (const key of ['a1', 'a2', 'a3']) expect((await call('POST', '/environments', { key, name: key })).status).toBe(202);
    const fourth = await call('POST', '/environments', { key: 'a4', name: 'a4' });
    expect(fourth.status).toBe(409);
    expect(fourth.json.errors?.[0]?.code).toBe('ENVIRONMENT_LIMIT_REACHED');
  });

  it('F1: maxItemsPerFork comes from the platform; a site value cannot raise it', async () => {
    env.ENVIRONMENTS_MAX_ITEMS_PER_FORK = '2';
    await db.insert(settings).values({ siteId: ORIGIN, key: 'environments.maxItemsPerFork', value: { value: 1_000_000 } });
    const res = await call('POST', '/environments', { key: 'big', name: 'big', contentScope: { mode: 'all' } });
    expect(res.status).toBe(409);
    expect(res.json.errors?.[0]?.code).toBe('ENVIRONMENT_TOO_LARGE');
  });

  it('F1: other settings writers (config service / agent skill) cannot raise a limit or touch the marker', async () => {
    const config = new ConfigService({ db, siteId: ORIGIN });
    await expect(config.upsertSetting({ key: 'environments.maxPerSite', value: { value: 100_000 } })).rejects.toMatchObject({ code: 'SETTING_LIMIT_EXCEEDS_PLATFORM' });
    await expect(config.upsertSetting({ key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: 'x' } })).rejects.toMatchObject({ code: 'SETTING_RESERVED' });
    await expect(config.deleteSetting(ENVIRONMENT_MARKER_KEY)).rejects.toMatchObject({ code: 'SETTING_RESERVED' });
  });

  it('F1: a restore bundle neither forges the marker nor raises a limit; ordinary settings still restore', async () => {
    const bundle = [
      { type: 'settings', data: { key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: SIBLING, key: 'forged' }, scope: 'system' } },
      { type: 'settings', data: { key: 'environments.maxPerSite', value: { value: 100_000 }, scope: 'site' } },
      { type: 'settings', data: { key: 'site.theme', value: { color: 'green' }, scope: 'site' } },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n');
    const res = await app().request('/admin/restore', { method: 'POST', headers: { 'content-type': 'application/x-ndjson' }, body: bundle });
    expect(res.status).toBe(200);
    const keys = (await db.select({ key: settings.key }).from(settings).where(eq(settings.siteId, ORIGIN))).map((r) => r.key);
    expect(keys).toContain('site.theme');
    expect(keys).not.toContain(ENVIRONMENT_MARKER_KEY);
    expect(keys).not.toContain('environments.maxPerSite');
  });

  it('F1 positive control: a site may still TIGHTEN its limits', async () => {
    const ok = await call('POST', '/settings', { key: 'environments.maxPerSite', value: { value: 1 } });
    expect(ok.status).toBe(200);
    expect((await call('POST', '/environments', { key: 'only', name: 'only' })).status).toBe(202);
    const second = await call('POST', '/environments', { key: 'second', name: 'second' });
    expect(second.status).toBe(409);
    expect(second.json.errors?.[0]?.code).toBe('ENVIRONMENT_LIMIT_REACHED');

    // The notifications toggle stays an ordinary admin setting (not reserved).
    expect((await call('POST', '/settings', { key: 'environments.sideEffects.notifications', value: { value: true } })).status).toBe(200);
  });

  it('F1: the organization ceiling counts environments of every site in the org', async () => {
    env.ENVIRONMENTS_MAX_PER_ORGANIZATION = '2';
    expect((await call('POST', '/environments', { key: 'o1', name: 'o1' })).status).toBe(202);
    expect((await call('POST', '/environments', { key: 's1', name: 's1' }, SIBLING)).status).toBe(202);
    const third = await call('POST', '/environments', { key: 'o2', name: 'o2' });
    expect(third.status).toBe(409);
    expect(third.json.errors?.[0]?.code).toBe('ENVIRONMENT_ORGANIZATION_LIMIT_REACHED');
  });

  // ── Finding 2 ──────────────────────────────────────────────────────────────

  it('F2: concurrent creates with distinct keys never exceed the cap', async () => {
    env.ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR = '100';
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => call('POST', '/environments', { key: `race-${i}`, name: `r${i}` })));
    const accepted = results.filter((r) => r.status === 202);
    expect(accepted).toHaveLength(3);
    expect(results.filter((r) => r.status === 409).every((r) => r.json.errors?.[0]?.code === 'ENVIRONMENT_LIMIT_REACHED')).toBe(true);
    expect(await active()).toBe(3);
  });

  it('F2: create → delete → create is rate bounded per site', async () => {
    env.ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR = '2';
    for (const key of ['c1', 'c2']) {
      expect((await call('POST', '/environments', { key, name: key })).status).toBe(202);
      await settle();
      expect((await call('DELETE', `/environments/${key}`)).status).toBe(200);
    }
    const third = await call('POST', '/environments', { key: 'c3', name: 'c3' });
    expect(third.status).toBe(429);
    expect(third.json.errors?.[0]?.code).toBe('ENVIRONMENT_RATE_LIMITED');
    expect(await active()).toBe(0);
    // Another site has its own budget.
    expect((await call('POST', '/environments', { key: 'c1', name: 'c1' }, SIBLING)).status).toBe(202);
  });

  it('F2: the fork rate is bounded per organization too, across its sites', async () => {
    env.ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR = '10';
    env.ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR = '3';
    for (const [key, site] of [['a1', ORIGIN], ['b1', SIBLING], ['a2', ORIGIN]] as const) {
      expect((await call('POST', '/environments', { key, name: key }, site)).status).toBe(202);
      await settle();
      expect((await call('DELETE', `/environments/${key}`, undefined, site)).status).toBe(200);
    }
    // Each site is far below its own hourly budget, the organization is not.
    const fourth = await call('POST', '/environments', { key: 'b2', name: 'b2' }, SIBLING);
    expect(fourth.status).toBe(429);
    expect(fourth.json.errors?.[0]).toMatchObject({ code: 'ENVIRONMENT_RATE_LIMITED' });
    expect(fourth.json.errors?.[0]?.message).toContain('organization');
    expect(await active(SIBLING)).toBe(0);
  });

  it('F2: without a rate limiter a fork is refused (fails closed), and nothing is provisioned', async () => {
    const { EnvironmentService } = await import('../environment-service');
    const svc = new EnvironmentService({ db, systemDb: db, siteId: ORIGIN, userId: ADMIN });
    await expect(svc.create({ key: 'nolimiter', name: 'n', contentScope: { mode: 'none' } })).rejects.toMatchObject({ code: 'ENVIRONMENT_RATE_LIMITED' });
    expect(await active()).toBe(0);
  });

  it('F2: a create refused by the organization cap does not spend the rate budget', async () => {
    env.ENVIRONMENTS_MAX_PER_ORGANIZATION = '1';
    env.ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR = '2';
    expect((await call('POST', '/environments', { key: 's1', name: 's1' }, SIBLING)).status).toBe(202);
    for (let i = 0; i < 3; i++) expect((await call('POST', '/environments', { key: `o${i}`, name: 'o' })).json.errors?.[0]?.code).toBe('ENVIRONMENT_ORGANIZATION_LIMIT_REACHED');
    await settle();
    expect((await call('DELETE', '/environments/s1', undefined, SIBLING)).status).toBe(200);
    expect((await call('POST', '/environments', { key: 'o9', name: 'o' })).status).toBe(202);
  });

  // ── Finding 6 ──────────────────────────────────────────────────────────────

  it('F6: file metadata and schema rows are counted before a fork starts', async () => {
    env.ENVIRONMENTS_MAX_FILES_PER_FORK = '1';
    const { files } = await import('@lumibase/database');
    await db.insert(files).values([
      { siteId: ORIGIN, filenameDisk: `l/${nanoid()}.png`, filenameDownload: 'a.png', mime: 'image/png', filesize: 1 },
      { siteId: ORIGIN, filenameDisk: `l/${nanoid()}.png`, filenameDownload: 'b.png', mime: 'image/png', filesize: 1 },
    ]);
    const tooManyFiles = await call('POST', '/environments', { key: 'f1', name: 'f1', contentScope: { mode: 'none' } });
    expect(tooManyFiles.status).toBe(409);
    expect(tooManyFiles.json.errors?.[0]?.code).toBe('ENVIRONMENT_TOO_LARGE');

    env.ENVIRONMENTS_MAX_FILES_PER_FORK = '100';
    env.ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK = '1';
    const tooMuchSchema = await call('POST', '/environments', { key: 'f2', name: 'f2', contentScope: { mode: 'none' } });
    expect(tooMuchSchema.status).toBe(409);
    expect(tooMuchSchema.json.errors?.[0]?.code).toBe('ENVIRONMENT_TOO_LARGE');
    expect(await active()).toBe(0);
  });

  it('positive control: a fork inside every limit still completes and copies content', async () => {
    const res = await call('POST', '/environments', { key: 'ok', name: 'ok', contentScope: { mode: 'all' } });
    expect(res.status).toBe(202);
    await settle();
    const [row] = await db.select().from(environments).where(and(eq(environments.siteId, ORIGIN), eq(environments.key, 'ok')));
    expect(row?.status).toBe('ready');
    const { items } = await import('@lumibase/database');
    expect((await db.select({ id: items.id }).from(items).where(eq(items.siteId, row!.environmentSiteId))).length).toBe(4);
  });
});
