import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { FeatureGate, TenantRef } from '@lumibase/contracts/platform';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { systemFeaturesRouter } from '../../routes/system-features';
import { siteOwnerDb } from '../../test-utils/site-owner-db';
import { DEFAULT_PLATFORM_SEAMS, defaultFeatureGate } from '../defaults';
import { MAX_LISTED_FEATURES, featureEnabledFor, listFeaturesFor } from '../features';
import { isPlatformSeamRegistered, platform, registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import type { CmsSeamContext } from '../types';

/**
 * Feature gate seam and the discovery endpoint.
 *
 * What these tests pin down:
 *  1. nothing registered → the list is empty, `isEnabled` is false, no lookup;
 *  2. the endpoint reports the registered gate's list for the request's own
 *     site, cleaned up (well-formed names, no duplicates, sorted, bounded);
 *  3. a gate that fails is read as "nothing enabled", never as an error.
 */

const OWNERS = { site_a: 'org_1', site_b: 'org_2' };
const ENV = {} as AppEnv['Bindings'];

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

function buildApp() {
  const { db, lookups } = siteOwnerDb(OWNERS);
  const cache = new MemoryCacheProvider();
  const getEntry = vi.spyOn(cache, 'getEntry');
  const runtime = { cache } as unknown as RuntimeContext;
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('requestId', 'req_test');
    c.set('runtime', runtime);
    c.set('db', db);
    const siteId = c.req.header('x-lumi-site');
    if (siteId) c.set('siteId', siteId);
    await next();
  });
  app.route('/api/v1/system', systemFeaturesRouter);
  app.get('/probe/:feature', async (c) =>
    c.json({ data: { enabled: await featureEnabledFor(c, c.req.param('feature')) } }));
  return { app, lookups, cacheReads: () => getEntry.mock.calls.length, runtime };
}

const features = (app: Hono<AppEnv>, siteId = 'site_a') =>
  app.request('/api/v1/system/features', { headers: { 'x-lumi-site': siteId } }, ENV);

function gateFor(table: Record<string, unknown>) {
  const calls: { ctx: CmsSeamContext; tenant: TenantRef; feature?: string }[] = [];
  const gate: FeatureGate<RuntimeContext> = {
    list: async (ctx, tenant) => {
      calls.push({ ctx, tenant });
      const answer = table[tenant.siteId ?? ''];
      return (typeof answer === 'function' ? answer() : answer ?? []) as readonly string[];
    },
    isEnabled: async (ctx, tenant, feature) => {
      calls.push({ ctx, tenant, feature });
      const answer = table[tenant.siteId ?? ''];
      if (typeof answer === 'function') return answer() as boolean;
      return Array.isArray(answer) && answer.includes(feature);
    },
  };
  return { gate, calls };
}

describe('feature gate — nothing registered', () => {
  it('the default gate lists nothing and enables nothing, from shared settled values', async () => {
    expect(isPlatformSeamRegistered('features')).toBe(false);
    expect(platform().features).toBe(defaultFeatureGate);
    expect(DEFAULT_PLATFORM_SEAMS.features).toBe(defaultFeatureGate);
    const ctx: CmsSeamContext = { runtime: {} as RuntimeContext, requestId: null };
    const tenant = { siteId: 'site_a', organizationId: 'org_1' };
    expect(defaultFeatureGate.list(ctx, tenant)).toBe(defaultFeatureGate.list(ctx, { siteId: 'site_b', organizationId: null }));
    expect(await defaultFeatureGate.list(ctx, tenant)).toEqual([]);
    expect(await defaultFeatureGate.isEnabled(ctx, tenant, 'anything')).toBe(false);
  });

  it('the endpoint answers an empty list without any lookup', async () => {
    const harness = buildApp();
    const res = await features(harness.app);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { features: [] } });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(harness.lookups).toEqual([]);
    expect(harness.cacheReads()).toBe(0);
  });

  it('featureEnabledFor is false for every name without any lookup', async () => {
    const harness = buildApp();
    for (const name of ['reports', 'collections', 'ai', 'anything.at.all']) {
      const res = await harness.app.request(`/probe/${name}`, { headers: { 'x-lumi-site': 'site_a' } }, ENV);
      expect(await res.json()).toEqual({ data: { enabled: false } });
    }
    expect(harness.lookups).toEqual([]);
  });
});

describe('feature gate — discovery endpoint with a registered gate', () => {
  it('lists the features of the request\'s own site, sorted and without duplicates', async () => {
    const { gate, calls } = gateFor({ site_a: ['reports', 'audit.export', 'reports'], site_b: ['acme:forms'] });
    registerPlatformSeams({ features: gate });
    const harness = buildApp();
    expect(await (await features(harness.app, 'site_a')).json()).toEqual({
      data: { features: ['audit.export', 'reports'] },
    });
    expect(await (await features(harness.app, 'site_b')).json()).toEqual({ data: { features: ['acme:forms'] } });
    expect(calls.map((call) => call.tenant)).toEqual([
      { siteId: 'site_a', organizationId: 'org_1' },
      { siteId: 'site_b', organizationId: 'org_2' },
    ]);
    expect(calls[0]!.ctx.requestId).toBe('req_test');
    expect(calls[0]!.ctx.runtime).toBe(harness.runtime);
  });

  it('drops anything that is not a well-formed feature name', async () => {
    registerPlatformSeams({
      features: gateFor({
        site_a: ['reports', 'Reports', '<script>alert(1)</script>', '', 'a b', 42, null, { name: 'x' }, 'x'.repeat(65)],
      }).gate,
    });
    expect(await (await features(buildApp().app)).json()).toEqual({ data: { features: ['reports'] } });
  });

  it('featureEnabledFor answers false for a malformed name without asking the gate', async () => {
    const { gate, calls } = gateFor({ site_a: ['reports'] });
    registerPlatformSeams({ features: gate });
    const harness = buildApp();
    for (const name of ['Reports', '%3Cscript%3E', 'a%20b', 'x'.repeat(65)]) {
      const res = await harness.app.request(`/probe/${name}`, { headers: { 'x-lumi-site': 'site_a' } }, ENV);
      expect(await res.json(), name).toEqual({ data: { enabled: false } });
    }
    expect(calls).toEqual([]);
    const ok = await harness.app.request('/probe/reports', { headers: { 'x-lumi-site': 'site_a' } }, ENV);
    expect(await ok.json()).toEqual({ data: { enabled: true } });
    expect(calls).toHaveLength(1);
  });

  it('bounds the list', async () => {
    const many = Array.from({ length: MAX_LISTED_FEATURES + 50 }, (_, n) => `feature-${String(n).padStart(4, '0')}`);
    registerPlatformSeams({ features: gateFor({ site_a: many }).gate });
    const body = await (await features(buildApp().app)).json() as { data: { features: string[] } };
    expect(body.data.features).toHaveLength(MAX_LISTED_FEATURES);
    expect(body.data.features[0]).toBe('feature-0000');
  });

  it('answers per site: one site\'s features never appear for another', async () => {
    registerPlatformSeams({ features: gateFor({ site_a: ['reports'] }).gate });
    const harness = buildApp();
    expect(await (await features(harness.app, 'site_b')).json()).toEqual({ data: { features: [] } });
    const probe = async (siteId: string) =>
      (await harness.app.request('/probe/reports', { headers: { 'x-lumi-site': siteId } }, ENV)).json();
    expect(await probe('site_a')).toEqual({ data: { enabled: true } });
    expect(await probe('site_b')).toEqual({ data: { enabled: false } });
  });

  it('serves GET only', async () => {
    registerPlatformSeams({ features: gateFor({ site_a: ['reports'] }).gate });
    const { app } = buildApp();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.request('/api/v1/system/features', { method, headers: { 'x-lumi-site': 'site_a' } }, ENV);
      expect(res.status, method).toBe(404);
    }
  });
});

describe('feature gate — a failing gate is read as nothing enabled', () => {
  const broken: [string, () => unknown][] = [
    ['throws', () => { throw new Error('feature store down'); }],
    ['answers null', () => null],
    ['answers a string', () => 'reports'],
    ['answers an object', () => ({ reports: true })],
  ];
  for (const [label, answer] of broken) {
    it(`a gate that ${label}: empty list, isEnabled false, 200, and the failure is logged`, async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      registerPlatformSeams({ features: gateFor({ site_a: answer }).gate });
      const harness = buildApp();
      const res = await features(harness.app);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { features: [] } });
      const probe = await harness.app.request('/probe/reports', { headers: { 'x-lumi-site': 'site_a' } }, ENV);
      expect(await probe.json()).toEqual({ data: { enabled: false } });
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls[0]![1]).toMatchObject({ seam: 'features', operation: 'list' });
      expect(error.mock.calls[1]![1]).toMatchObject({ seam: 'features', operation: 'isEnabled' });
    });
  }

  it('the helpers never reject', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    registerPlatformSeams({
      features: {
        list: () => Promise.reject(new Error('down')),
        isEnabled: () => Promise.reject(new Error('down')),
      },
    });
    const app = new Hono<AppEnv>();
    app.get('/', async (c) => {
      c.set('siteId', 'site_a');
      return c.json({ list: await listFeaturesFor(c), enabled: await featureEnabledFor(c, 'reports') });
    });
    expect(await (await app.request('/', {}, ENV)).json()).toEqual({ list: [], enabled: false });
  });
});
