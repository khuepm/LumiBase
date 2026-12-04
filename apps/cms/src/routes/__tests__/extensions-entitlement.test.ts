import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntitlementResolver, ExtensionEntitlementGrant } from '@lumibase/contracts/platform';
import { entitlementFromRequest } from '@lumibase/extension-sdk';
import type { AppEnv } from '../../env';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import type { CmsSeamContext } from '../../platform/types';

/**
 * #664 on the endpoint surface and the Studio read route:
 *  - a revoked/expired endpoint extension is not loaded and answers 403
 *    EXTENSION_NOT_ENTITLED;
 *  - otherwise the handler receives its entitlement in a host-set header,
 *    and a caller cannot forge that header;
 *  - `GET /extensions/entitlements/:name` answers for the active site only,
 *    404 for an extension not installed there.
 */

const h = vi.hoisted(() => ({ loads: 0, header: null as string | null, installed: true }));

vi.mock('../../services/permission-service', () => ({
  PermissionService: vi.fn().mockImplementation(function () {
    return { canAccess: async () => ({ rule: null }) };
  }),
}));

vi.mock('../../services/domains/site-organization-cache', () => ({
  siteOrganizationId: async (_db: unknown, _cache: unknown, siteId: string) => (siteId === 'site-a' ? 'org_1' : 'org_2'),
}));

vi.mock('../../extensions/sandbox', () => ({
  ExtensionSandbox: vi.fn().mockImplementation(function () {
    return {
      load: async () => {
        h.loads += 1;
        return {
          handler(app: Hono) {
            app.all('*', async (c) => {
              h.header = c.req.header('x-lumi-extension-entitlement') ?? null;
              const e = entitlementFromRequest(c.req.raw, 'seo-pro');
              return c.json({ status: e.status, reports: await e.has('reports') });
            });
          },
        };
      },
    };
  }),
}));

const { extensionsRouter } = await import('../extensions');

function app(siteId = 'site-a') {
  const row = { name: 'seo-pro', type: 'endpoint', bundleUrl: 'https://ext.example/seo.js', capabilities: [], isOfficial: false };
  const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => (h.installed ? [row] : []) }) }) }) };
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('auth', { userId: 'usr_admin', roles: ['admin'], raw: {} });
    c.set('siteId', siteId);
    c.set('db', db as never);
    c.set('runtime', { cache: {} } as never);
    await next();
  });
  a.route('/api/v1/extensions', extensionsRouter);
  return { request: (path: string, init: RequestInit = {}) => a.request(path, init, {} as never) };
}

function grantBySite(grants: Record<string, ExtensionEntitlementGrant>) {
  const calls: string[] = [];
  registerPlatformSeams({
    entitlements: {
      resolve: async (_c, organizationId) => ({ organizationId, limits: {}, resolvedAt: 0 }),
      authorize: async () => ({ allowed: true }),
      extension: async (_c, req) => {
        calls.push(`${req.tenant.siteId}/${req.tenant.organizationId}/${req.extension}`);
        return grants[req.tenant.siteId ?? ''] ?? null;
      },
    } as EntitlementResolver<CmsSeamContext['runtime']>,
  });
  return calls;
}

beforeEach(() => {
  h.loads = 0;
  h.header = null;
  h.installed = true;
});
afterEach(() => resetPlatformSeamsForTests());

describe('endpoint extension entitlement', () => {
  it('self-hosted: the handler runs and sees everything granted', async () => {
    const res = await app().request('/api/v1/extensions/seo-pro/run');
    expect(await res.json()).toEqual({ status: 'active', reports: true });
  });

  it('active: the handler reads its grants; a forged header is replaced', async () => {
    grantBySite({ 'site-a': { status: 'active', limits: { reports: 1 } } });
    const forged = Buffer.from(JSON.stringify({ v: 1, status: 'active', source: 'platform', scope: { siteId: 'site-a', extension: 'seo-pro' }, tier: 'x', expiresAt: null, limits: { everything: 1 }, unrestricted: true, reason: null })).toString('base64url');
    const res = await app().request('/api/v1/extensions/seo-pro/run', { headers: { 'x-lumi-extension-entitlement': forged } });
    expect(await res.json()).toEqual({ status: 'active', reports: true });
    expect(h.header).not.toBe(forged);
    expect(JSON.parse(Buffer.from(h.header!, 'base64url').toString())).toMatchObject({ unrestricted: false, limits: { reports: 1 } });
  });

  it('none: runs, nothing granted', async () => {
    grantBySite({ 'site-a': { status: 'none' } });
    const res = await app().request('/api/v1/extensions/seo-pro/run');
    expect(await res.json()).toEqual({ status: 'none', reports: false });
  });

  it('revoked or expired: 403, bundle never loaded', async () => {
    for (const grant of [{ status: 'revoked' }, { status: 'active', expiresAt: '2020-01-01T00:00:00Z' }] as ExtensionEntitlementGrant[]) {
      resetPlatformSeamsForTests();
      grantBySite({ 'site-a': grant });
      const res = await app().request('/api/v1/extensions/seo-pro/run');
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; extension: string; retryable: boolean }> };
      expect(body.errors[0]).toMatchObject({ code: 'EXTENSION_NOT_ENTITLED', extension: 'seo-pro', retryable: false });
    }
    expect(h.loads).toBe(0);
  });
});

describe('GET /extensions/entitlements/:name (Studio UI)', () => {
  it('answers for the active site only', async () => {
    const calls = grantBySite({ 'site-a': { status: 'active', tier: 'pro' }, 'site-b': { status: 'none' } });
    const a = await app('site-a').request('/api/v1/extensions/entitlements/seo-pro');
    expect(a.status).toBe(200);
    expect(a.headers.get('cache-control')).toBe('no-store');
    expect(((await a.json()) as { data: unknown }).data).toMatchObject({ status: 'active', tier: 'pro', scope: { siteId: 'site-a', extension: 'seo-pro' } });
    const b = await app('site-b').request('/api/v1/extensions/entitlements/seo-pro');
    expect(((await b.json()) as { data: unknown }).data).toMatchObject({ status: 'none', scope: { siteId: 'site-b' } });
    expect(calls).toEqual(['site-a/org_1/seo-pro', 'site-b/org_2/seo-pro']);
    expect(h.loads).toBe(0);
  });

  it('404 for an extension not installed on the site', async () => {
    h.installed = false;
    const res = await app().request('/api/v1/extensions/entitlements/seo-pro');
    expect(res.status).toBe(404);
  });
});
