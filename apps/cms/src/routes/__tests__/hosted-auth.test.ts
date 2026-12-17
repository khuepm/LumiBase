import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { settings, siteDomains, sites, type Database } from '@lumibase/database';
import { createMiniDb } from '../../test-utils/mini-drizzle-db';
import type { AppEnv } from '../../env';

const state = vi.hoisted(() => ({ db: null as unknown, systemDb: null as unknown }));
vi.mock('../../middleware/db', () => ({
  scopedDbFor: () => state.db,
  systemDbFor: () => state.systemDb ?? state.db,
}));
vi.mock('../../middleware/db-routing', () => ({ prepareSiteDatabase: async () => undefined }));

const { hostedAuthRouter, returnLink } = await import('../hosted-auth');
const { withSecurityHeaders } = await import('../../middleware/security-headers');

function seed(opts: { enabled?: boolean; returnUrl?: string; appName?: string } = {}) {
  const mini = createMiniDb();
  mini.seed(sites, [
    { id: 'wordai', organizationId: 'org', name: 'WordAI', defaultLanguage: 'vi', branding: { brandColor: '#112233' } },
    { id: 'other', organizationId: 'org', name: 'Other', branding: {} },
  ]);
  mini.seed(siteDomains, [
    { siteId: 'wordai', hostname: 'wordai.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
    // Claimed before labels were reserved: must never route.
    { siteId: 'other', hostname: 'api.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: false, verification: {} },
  ]);
  mini.seed(settings, [
    { siteId: 'wordai', key: 'auth.hostedPages', value: { enabled: opts.enabled ?? true, ...(opts.returnUrl ? { returnUrl: opts.returnUrl } : {}), ...(opts.appName ? { appName: opts.appName } : {}) } },
  ]);
  state.db = mini.db as Database;
  state.systemDb = null;
}

function app(opts: { ip?: string; blocked?: boolean } = {}, env: Partial<AppEnv['Bindings']> = {}) {
  const a = new Hono<AppEnv>();
  a.use('*', withSecurityHeaders());
  a.use('*', async (c, next) => {
    const rateLimiter = {
      consume: async () => ({ allowed: !opts.blocked, remaining: 0, resetAt: Math.ceil(Date.now() / 1000) + 60 }),
    };
    c.set('runtime', { cache: new MemoryCacheProvider(), rateLimiter } as unknown as AppEnv['Variables']['runtime']);
    if (opts.ip) c.set('ip', opts.ip);
    await next();
  });
  a.route('/api/v1/hosted-auth', hostedAuthRouter);
  return { request: (path: string, init?: RequestInit) => a.request(path, init, env) };
}

describe('hosted auth pages', () => {
  beforeEach(() => seed());

  it('serves the verify page on the site host, in the site language', async () => {
    const res = await app().request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'wordai.lumibase.dev' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('<html lang="vi">');
    expect(html).toContain('Xác nhận email');
    expect(html).toContain('--brand:#112233');
    expect(html).toContain('src="/api/v1/hosted-auth/hosted-auth.js"');
    // No inline executable script: the baseline CSP allows only 'self'.
    expect(html).not.toMatch(/<script(?![^>]*(type="application\/json"|src=))/);
    expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
  });

  it('resolves the site from ?site= on a shared host', async () => {
    const res = await app().request('/api/v1/hosted-auth/reset-password?site=wordai', { headers: { host: 'api.lumibase.dev' } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="lb-form"');
    expect(html).toContain('"site":"wordai"');
  });

  it('a site host never serves another site page', async () => {
    const res = await app().request('/api/v1/hosted-auth/verify-email?site=other', { headers: { host: 'wordai.lumibase.dev' } });
    expect(res.status).toBe(400);
  });

  it('answers 404 when the site has not turned the pages on, or does not exist', async () => {
    expect((await app().request('/api/v1/hosted-auth/verify-email?site=other', { headers: { host: 'api.lumibase.dev' } })).status).toBe(404);
    expect((await app().request('/api/v1/hosted-auth/verify-email?site=nope', { headers: { host: 'api.lumibase.dev' } })).status).toBe(404);
    seed({ enabled: false });
    expect((await app().request('/api/v1/hosted-auth/verify-email', { headers: { host: 'wordai.lumibase.dev' } })).status).toBe(404);
  });

  it('a platform host never routes to a site, even with an old domain row', async () => {
    const res = await app().request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'api.lumibase.dev' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"site":"wordai"');
  });

  it('the 404 is the same English page whether the site exists or not', async () => {
    seed({ enabled: false });
    const off = await app().request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'api.lumibase.dev' } });
    const unknown = await app().request('/api/v1/hosted-auth/verify-email?site=nope', { headers: { host: 'api.lumibase.dev' } });
    expect(off.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await off.text()).toBe(await unknown.text());
  });

  it('a database error answers 5xx, not 404', async () => {
    const failing = new Proxy({}, { get: () => () => { throw new Error('db down'); } });
    state.db = failing;
    const res = await app().request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'api.lumibase.dev' } });
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it('limits ?site= lookups per client IP', async () => {
    const res = await app({ ip: '203.0.113.7', blocked: true }).request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'api.lumibase.dev' } });
    expect(res.status).toBe(429);
    // The site host itself is a cache hit after the first visit; not limited here.
    expect((await app({ ip: '203.0.113.7' }).request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'api.lumibase.dev' } })).status).toBe(200);
  });

  it('keeps $ patterns in the app name literal', async () => {
    seed({ returnUrl: 'wordai://cb', appName: "A$&B$'C" });
    const html = await (await app().request('/api/v1/hosted-auth/reset-password', { headers: { host: 'wordai.lumibase.dev' } })).text();
    expect(html).toContain('Mở A$&amp;B$&#39;C');
  });

  it('answers 400 with no site at all', async () => {
    expect((await app().request('/api/v1/hosted-auth/verify-email', { headers: { host: 'api.lumibase.dev' } })).status).toBe(400);
    expect((await app().request('/api/v1/hosted-auth/verify-email?site=..%2Fx', { headers: { host: 'api.lumibase.dev' } })).status).toBe(400);
  });

  it('renders the return button with the event and escapes it', async () => {
    seed({ returnUrl: 'wordai://auth/callback?x="1"' });
    const html = await (await app().request('/api/v1/hosted-auth/reset-password', { headers: { host: 'wordai.lumibase.dev' } })).text();
    expect(html).toContain('href="wordai://auth/callback?x=%221%22&amp;event=password_reset"');
    expect(html).toContain('Mở WordAI');
  });

  it('serves the page script', async () => {
    const res = await app().request('/api/v1/hosted-auth/hosted-auth.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    const js = await res.text();
    expect(js).toContain("'/auth/verify-email'");
    expect(js).toContain('history.replaceState');
    expect(js).toContain("$('lb-retry')");
  });

  it('returnLink adds the event', () => {
    expect(returnLink('wordai://cb', 'email_verified')).toBe('wordai://cb?event=email_verified');
    expect(returnLink(null, 'email_verified')).toBeNull();
  });

  it('honours ?site= only on a shared host', async () => {
    // A host that is no site domain and not shared serves no page.
    expect((await app().request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'evil.example.com' } })).status).toBe(400);
    // The instance public origin is shared.
    const env = { LUMIBASE_PUBLIC_URL: 'https://cms.example.com/' };
    expect((await app({}, env).request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'cms.example.com' } })).status).toBe(200);
    // So is a local development host.
    expect((await app().request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'localhost:1989' } })).status).toBe(200);
  });

  it('a site domain the lookup cannot place never serves the site the query names', async () => {
    // Site `other` has the pages on too, so a fall-through would render it.
    const mini = createMiniDb();
    mini.seed(sites, [
      { id: 'wordai', organizationId: 'org', name: 'WordAI', branding: {} },
      { id: 'other', organizationId: 'org', name: 'Other', branding: {} },
    ]);
    mini.seed(siteDomains, [
      { siteId: 'wordai', hostname: 'wordai.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
    ]);
    mini.seed(settings, [
      { siteId: 'other', key: 'auth.hostedPages', value: { enabled: true } },
    ]);
    state.db = mini.db as Database;
    // The default database holds no row for the host (as when a domain was
    // written to a routed site's own database before #1222).
    state.systemDb = createMiniDb().db as Database;
    const res = await app().request('/api/v1/hosted-auth/reset-password?site=other', { headers: { host: 'wordai.lumibase.dev' } });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('"site":"other"');
  });
});
