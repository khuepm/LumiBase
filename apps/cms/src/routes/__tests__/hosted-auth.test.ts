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

function seed(opts: { enabled?: boolean; returnUrl?: string } = {}) {
  const mini = createMiniDb();
  mini.seed(sites, [
    { id: 'wordai', organizationId: 'org', name: 'WordAI', defaultLanguage: 'vi', branding: { brandColor: '#112233' } },
    { id: 'other', organizationId: 'org', name: 'Other', branding: {} },
  ]);
  mini.seed(siteDomains, [
    { siteId: 'wordai', hostname: 'wordai.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
  ]);
  mini.seed(settings, [
    { siteId: 'wordai', key: 'auth.hostedPages', value: { enabled: opts.enabled ?? true, ...(opts.returnUrl ? { returnUrl: opts.returnUrl } : {}) } },
  ]);
  state.db = mini.db as Database;
  state.systemDb = null;
}

function app(env: Partial<AppEnv['Bindings']> = {}) {
  const a = new Hono<AppEnv>();
  a.use('*', withSecurityHeaders());
  a.use('*', async (c, next) => {
    c.set('runtime', { cache: new MemoryCacheProvider() } as unknown as AppEnv['Variables']['runtime']);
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
    expect((await app(env).request('/api/v1/hosted-auth/verify-email?site=wordai', { headers: { host: 'cms.example.com' } })).status).toBe(200);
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
