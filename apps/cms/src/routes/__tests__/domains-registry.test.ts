import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { siteDomains, type Database } from '@lumibase/database';
import { createMiniDb } from '../../test-utils/mini-drizzle-db';
import type { AppEnv } from '../../env';

/**
 * `site_domains` is the hostname → site registry (control plane): the domains
 * routes write it on the default database, never on the request's (possibly
 * routed, #1110) site database, where the hostname lookup would not see it.
 */
const state = vi.hoisted(() => ({ systemDb: null as unknown }));
vi.mock('../../middleware/db', () => ({ systemDbFor: () => state.systemDb }));
vi.mock('../../middleware/site-admin', () => ({
  requireSiteAdmin: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

const { domainsRouter } = await import('../domains');
const { lookupActiveDomainSite } = await import('../../services/domains/host-lookup');

function app(siteDb: Database) {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('siteId', 'site-a');
    c.set('db', siteDb);
    c.set('runtime', { cache: new MemoryCacheProvider() } as unknown as AppEnv['Variables']['runtime']);
    await next();
  });
  a.route('/domains', domainsRouter);
  return a;
}

describe('domains routes write the registry on the default database', () => {
  it('a routed site’s new domain is found by the hostname lookup', async () => {
    const defaultDb = createMiniDb();
    const siteDb = createMiniDb();
    state.systemDb = defaultDb.db;
    const res = await app(siteDb.db as Database).request('/domains', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'subdomain', hostname: 'acme' }),
    }, {});
    expect(res.status).toBe(201);
    expect(await lookupActiveDomainSite(defaultDb.db as Database, 'acme.lumibase.dev')).toBe('site-a');
    expect(await (siteDb.db as Database).select().from(siteDomains)).toEqual([]);
  });
});
