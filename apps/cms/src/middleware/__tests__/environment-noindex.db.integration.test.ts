import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { sql } from 'drizzle-orm';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { deliverPathSiteId } from '../../modules/activation/delivery-mark';
import { deliverRouter } from '../../routes/deliver';
import { provisionSite } from '../../services/site-provisioning';
import {
  ENVIRONMENT_MARKER_KEY,
  ENVIRONMENT_SITE_CACHE_MAX_ENTRIES,
  environmentOriginOf,
  forgetEnvironmentSite,
} from '../../services/environments/isolation';
import { withEnvironmentNoindex } from '../environment-noindex';

/**
 * Finding 3 (#853 security hardening): the noindex middleware runs after the
 * public delivery handler. It must not turn a caller-chosen, non-existent
 * site id into a database query, and a flood of distinct ids must not flush
 * the cached answer for real sites.
 */

const ENV_SITE = 'site_env_noindex_child';
const ADMIN = 'usr_env_noindex_admin';

/** Counts SELECTs against `lumibase_settings` made through this handle. */
function countingDb(db: Database): { db: Database; settingsReads: () => number } {
  let n = 0;
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'select') {
        return (...args: Parameters<Database['select']>) => {
          const builder = target.select(...args);
          const from = builder.from.bind(builder);
          (builder as { from: unknown }).from = (table: unknown, ...rest: unknown[]) => {
            if (table === settings) n++;
            return (from as (t: unknown, ...r: unknown[]) => unknown)(table, ...rest);
          };
          return builder;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { db: proxy, settingsReads: () => n };
}

describe.skipIf(!hasDbIntegrationUrl)('environment noindex on public delivery (DB integration)', () => {
  let db: Database;

  function app(handle: Database) {
    const cache = new MemoryCacheProvider();
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {};
      c.set('db', handle);
      c.set('runtime', { cache } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.use('/api/v1/deliver/*', withEnvironmentNoindex(deliverPathSiteId));
    a.route('/api/v1/deliver', deliverRouter);
    return a;
  }

  beforeAll(async () => {
    db = await connectDbIntegration('environments-noindex');
  });

  beforeEach(async () => {
    forgetEnvironmentSite();
    await db.delete(sites).where(inArray(sites.id, [ENV_SITE])).catch(() => undefined);
    await db.insert(users).values({ id: ADMIN, email: 'env-noindex@x.dev', status: 'active' }).onConflictDoNothing();
    const organizationId = ((await db.execute(sql`SELECT id FROM lumibase_organizations WHERE slug = 'default'`)) as unknown as Array<{ id: string }>)[0]!.id;
    await provisionSite(db, { id: ENV_SITE, name: 'noindex child', organizationId, creatorUserId: ADMIN });
    await db.insert(settings).values({ siteId: ENV_SITE, key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: 'site_x', key: 'staging' }, scope: 'system' });
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, ENV_SITE)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, ADMIN)).catch(() => undefined);
    forgetEnvironmentSite();
  });

  it('unknown site ids answer 404 without a settings query', async () => {
    const counted = countingDb(db);
    const a = app(counted.db);
    for (let i = 0; i < 20; i++) {
      const res = await a.request(`/api/v1/deliver/llms.txt/site_bogus_${i}_${Date.now()}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('x-robots-tag')).toBeNull();
    }
    expect(counted.settingsReads()).toBe(0);
  });

  it('positive control: a served response of an environment site is noindex', async () => {
    const res = await app(db).request(`/api/v1/deliver/llms.txt/${ENV_SITE}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  it('a flood of distinct ids does not flush a real, recently used site', async () => {
    const counted = countingDb(db);
    expect(await environmentOriginOf(counted.db, ENV_SITE)).toBe('site_x');
    const reads = counted.settingsReads();
    // Fill the cache past its bound while the real site keeps being used.
    for (let i = 0; i < ENVIRONMENT_SITE_CACHE_MAX_ENTRIES + 10; i++) {
      await environmentOriginOf({ select: (() => ({ from: () => ({ where: async () => [] }) })) as unknown as Database['select'] }, `site_flood_${i}`);
      if (i % 1_000 === 0) await environmentOriginOf(counted.db, ENV_SITE);
    }
    expect(await environmentOriginOf(counted.db, ENV_SITE)).toBe('site_x');
    expect(counted.settingsReads()).toBe(reads);
  });
});
