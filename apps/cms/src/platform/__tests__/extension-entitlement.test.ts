import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  bindExtensionEntitlement,
  type EntitlementResolver,
  type ExtensionEntitlementGrant,
  type ExtensionEntitlementState,
  type LimitValue,
} from '@lumibase/contracts/platform';
import { entitlementOf, parseEntitlementState } from '@lumibase/extension-sdk';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { siteOwnerDb } from '../../test-utils/site-owner-db';
import {
  contextlessExtensionEntitlementLookup,
  extensionEntitlementFor,
} from '../extension-entitlement';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import type { CmsSeamContext } from '../types';

/**
 * `extensionEntitlementFor` (#664):
 *  1. nothing registered → self-hosted, everything granted, no lookup at all;
 *  2. a resolver's `extension()` answer is scoped to (site, extension) and
 *     asked once per request;
 *  3. without `extension()`, the snapshot's `extensions.<name>` keys decide;
 *  4. a failing or malformed resolver fails CLOSED (`unavailable`), unlike the
 *     request gates;
 *  5. the SDK reads exactly what the host produces.
 */

const OWNERS = { site_a: 'org_1', site_b: 'org_2' };

function harness() {
  const { db, lookups } = siteOwnerDb(OWNERS);
  const runtime = { cache: new MemoryCacheProvider() } as unknown as RuntimeContext;
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('requestId', 'req_test');
    c.set('runtime', runtime);
    c.set('db', db);
    const siteId = c.req.header('x-lumi-site');
    if (siteId) c.set('siteId', siteId);
    await next();
  });
  app.get('/ent/:names', async (c) => {
    const names = c.req.param('names').split(',');
    const out: ExtensionEntitlementState[] = [];
    for (const name of names) out.push(await extensionEntitlementFor(c, name));
    return c.json({ data: out });
  });
  const ask = async (site: string, names: string) =>
    ((await (await app.request(`/ent/${names}`, { headers: { 'x-lumi-site': site } })).json()) as { data: ExtensionEntitlementState[] }).data;
  return { ask, lookups };
}

function register(resolver: Partial<EntitlementResolver<CmsSeamContext['runtime']>>) {
  registerPlatformSeams({
    entitlements: {
      resolve: async (_ctx, organizationId) => ({ organizationId, limits: {}, resolvedAt: 0 }),
      authorize: async () => ({ allowed: true }),
      ...resolver,
    } as EntitlementResolver<CmsSeamContext['runtime']>,
  });
}

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

describe('extension entitlement — self-hosted default', () => {
  it('is active and unrestricted with no organization lookup', async () => {
    const { ask, lookups } = harness();
    const [e] = await ask('site_a', 'seo-pro');
    expect(e).toMatchObject({ status: 'active', source: 'self-hosted', unrestricted: true, scope: { siteId: 'site_a', extension: 'seo-pro' } });
    expect(lookups).toEqual([]);
    expect(await bindExtensionEntitlement(e!).has('anything')).toBe(true);
  });
});

describe('extension entitlement — resolver with extension()', () => {
  it('passes tenant and extension, memoises per request, and scopes by site', async () => {
    const calls: Array<{ site: string | null; org: string | null; ext: string }> = [];
    register({
      extension: async (_ctx, req) => {
        calls.push({ site: req.tenant.siteId, org: req.tenant.organizationId, ext: req.extension });
        const grant: ExtensionEntitlementGrant =
          req.tenant.siteId === 'site_a' && req.extension === 'seo-pro'
            ? { status: 'active', tier: 'pro', limits: { reports: 1 } }
            : { status: 'none' };
        return grant;
      },
    });
    const { ask } = harness();
    const [a, again, other] = await ask('site_a', 'seo-pro,seo-pro,forms');
    expect(a).toMatchObject({ status: 'active', tier: 'pro', source: 'platform', limits: { reports: 1 } });
    expect(again).toEqual(a);
    expect(other!.status).toBe('none');
    expect(calls).toEqual([
      { site: 'site_a', org: 'org_1', ext: 'seo-pro' },
      { site: 'site_a', org: 'org_1', ext: 'forms' },
    ]);
    // A new request asks again (no cross-request cache), and site_b gets its own answer.
    const [b] = await ask('site_b', 'seo-pro');
    expect(b).toMatchObject({ status: 'none', scope: { siteId: 'site_b' } });
    expect(calls.at(-1)).toEqual({ site: 'site_b', org: 'org_2', ext: 'seo-pro' });
  });

  it('null means not entitled; revoked is passed through', async () => {
    register({ extension: async (_ctx, req) => (req.extension === 'gone' ? { status: 'revoked' } : null) });
    const { ask } = harness();
    const [none, revoked] = await ask('site_a', 'seo-pro,gone');
    expect(none!.status).toBe('none');
    expect(revoked!.status).toBe('revoked');
  });

  it('fails closed when the resolver throws or answers garbage', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    register({
      extension: async (_ctx, req) => {
        if (req.extension === 'boom') throw new Error('down');
        return { status: 'gold' } as unknown as ExtensionEntitlementGrant;
      },
    });
    const { ask } = harness();
    const [boom, garbage] = await ask('site_a', 'boom,garbage');
    for (const e of [boom!, garbage!]) {
      expect(e).toMatchObject({ status: 'unavailable', reason: 'RESOLVER_FAILED' });
      expect(await bindExtensionEntitlement(e).has('anything')).toBe(false);
    }
    expect(error).toHaveBeenCalledTimes(2);
  });
});

describe('extension entitlement — snapshot-only resolver', () => {
  it('derives from extensions.<name> keys of the organization snapshot', async () => {
    register({
      resolve: async (_ctx, organizationId) => ({
        organizationId,
        limits: (organizationId === 'org_1'
          ? { 'extensions.seo-pro': 1, 'extensions.seo-pro.reports': 'unlimited' }
          : {}) as Record<string, LimitValue>,
        resolvedAt: 0,
      }),
    });
    const { ask } = harness();
    const [a] = await ask('site_a', 'seo-pro');
    expect(a).toMatchObject({ status: 'active', limits: { reports: 'unlimited' } });
    const [b] = await ask('site_b', 'seo-pro');
    expect(b).toMatchObject({ status: 'none', reason: 'NOT_ENTITLED' });
  });
});

describe('contextless lookup', () => {
  it('self-hosted stays active; with a resolver it is unavailable', async () => {
    expect((await contextlessExtensionEntitlementLookup('site_a')('x')).status).toBe('active');
    register({});
    expect(await contextlessExtensionEntitlementLookup('site_a')('x')).toMatchObject({ status: 'unavailable', reason: 'NO_REQUEST_CONTEXT' });
  });
});

describe('SDK parity', () => {
  it('the SDK reads every state the host produces, with the same answers', async () => {
    register({ extension: async () => ({ status: 'grace', tier: 'pro', expiresAt: '2027-01-01T00:00:00Z', limits: { a: 2, b: 0 } }) });
    const { ask } = harness();
    const [state] = await ask('site_a', 'seo-pro');
    expect(parseEntitlementState(state)).toEqual(state);
    const host = bindExtensionEntitlement(state!);
    const sdk = entitlementOf({ entitlement: host });
    for (const key of ['a', 'b', 'c']) {
      expect(await sdk.has(key)).toBe(await host.has(key));
      expect(await sdk.limit(key)).toBe(await host.limit(key));
    }
    expect(sdk.entitled).toBe(host.entitled);
  });
});
