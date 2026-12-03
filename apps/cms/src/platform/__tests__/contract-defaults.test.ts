import { afterEach, describe, expect, it } from 'vitest';
import {
  ENTITLEMENT_DIMENSIONS,
  PLATFORM_CONTRACT_VERSION,
  type EntitlementResolver,
} from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import { DEFAULT_PLATFORM_SEAMS } from '../defaults';
import { platform, registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import type { CmsSeamContext } from '../types';

/**
 * Contract tests: every seam in its default state, i.e. what a deployment that
 * registers nothing gets. A change here is a change to the platform contract —
 * see the change policy on `PLATFORM_CONTRACT_VERSION`.
 */

const ctx: CmsSeamContext = { runtime: {} as RuntimeContext, requestId: null };
const tenant = { siteId: 'site_1', organizationId: 'org_1' };

afterEach(() => resetPlatformSeamsForTests());

describe('platform contract — default state of every seam', () => {
  it('provides exactly the documented seams', () => {
    expect(Object.keys(DEFAULT_PLATFORM_SEAMS).sort()).toEqual(
      ['entitlements', 'externalActions', 'features', 'tenantState', 'usage'],
    );
    expect(Object.keys(platform()).sort()).toEqual(Object.keys(DEFAULT_PLATFORM_SEAMS).sort());
  });

  it('entitlements: unlimited, and every action is allowed', async () => {
    const snapshot = await platform().entitlements.resolve(ctx, 'org_1');
    expect(snapshot.limits['any.dimension']).toBe('unlimited');
    for (const dimension of Object.values(ENTITLEMENT_DIMENSIONS)) {
      const decision = await platform().entitlements.authorize(ctx, {
        tenant,
        dimension,
        amount: 1_000_000,
        surface: 'rest',
      });
      expect(decision).toEqual({ allowed: true });
    }
  });

  it('usage: emit is a no-op that returns nothing, flush settles', async () => {
    const { usage } = platform();
    expect(
      usage.emit({ dimension: 'api.requests' } as unknown as Parameters<typeof usage.emit>[0]),
    ).toBeUndefined();
    await expect(usage.flush(ctx)).resolves.toBeUndefined();
  });

  it('externalActions: contributes no tools', () => {
    expect(platform().externalActions.tools()).toEqual([]);
  });

  it('tenantState: every site is active', async () => {
    await expect(platform().tenantState.getState(ctx, tenant)).resolves.toEqual({ mode: 'active' });
    await expect(
      platform().tenantState.getState(ctx, { siteId: null, organizationId: null }),
    ).resolves.toEqual({ mode: 'active' });
  });

  it('features: empty list, nothing enabled', async () => {
    await expect(platform().features.list(ctx, tenant)).resolves.toEqual([]);
    await expect(platform().features.isEnabled(ctx, tenant, 'reports')).resolves.toBe(false);
  });
});

describe('registerPlatformSeams — contract version', () => {
  const resolver: EntitlementResolver<RuntimeContext> = {
    resolve: async (_c, organizationId) => ({ organizationId, limits: {}, resolvedAt: 1 }),
    authorize: async () => ({ allowed: true }),
  };

  it('fails at startup on a different major, naming both versions', () => {
    expect(() => registerPlatformSeams({ entitlements: resolver }, { contractVersion: '99.0.0' })).toThrow(
      new RegExp(`mismatch.*"99\\.0\\.0".*${PLATFORM_CONTRACT_VERSION.replace(/\./g, '\\.')}`),
    );
  });

  it('registers nothing when it refuses, so the entry can be corrected', () => {
    expect(() => registerPlatformSeams({ entitlements: resolver }, { contractVersion: '99.0.0' })).toThrow();
    expect(platform().entitlements).toBe(DEFAULT_PLATFORM_SEAMS.entitlements);
  });

  it('refuses a malformed version', () => {
    expect(() => registerPlatformSeams({}, { contractVersion: 'latest' })).toThrow(/mismatch/);
  });

  it('accepts the current version and a newer minor of the same major', () => {
    const [major] = PLATFORM_CONTRACT_VERSION.split('.');
    registerPlatformSeams({ entitlements: resolver }, { contractVersion: `${major}.99.0` });
    expect(platform().entitlements).toBe(resolver);
  });

  it('skips the check when no version is declared', () => {
    registerPlatformSeams({ entitlements: resolver });
    expect(platform().entitlements).toBe(resolver);
  });
});
