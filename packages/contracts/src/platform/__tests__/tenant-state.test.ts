import { describe, expect, it } from 'vitest';
import {
  TENANT_MODES,
  TENANT_STATE_ERROR_CODES,
  isTenantMode,
  tenantStateDenialBody,
  type TenantStateGuard,
} from '../index';

describe('tenant state contract', () => {
  it('lists the three modes, least to most restrictive', () => {
    expect(TENANT_MODES).toEqual(['active', 'read_only', 'suspended']);
  });

  it('recognises a mode and nothing else', () => {
    for (const mode of TENANT_MODES) expect(isTenantMode(mode)).toBe(true);
    for (const value of ['ACTIVE', 'readonly', '', null, undefined, 1, {}, ['active']]) {
      expect(isTenantMode(value)).toBe(false);
    }
  });

  it('builds one refusal body per restricted mode', () => {
    expect(tenantStateDenialBody({ mode: 'read_only' })).toEqual({
      errors: [{ code: 'TENANT_READ_ONLY', message: 'This site is read-only; changes are not accepted.' }],
    });
    expect(tenantStateDenialBody({ mode: 'suspended' })).toEqual({
      errors: [{ code: 'TENANT_SUSPENDED', message: 'This site is suspended.' }],
    });
    expect(TENANT_STATE_ERROR_CODES).toEqual({ readOnly: 'TENANT_READ_ONLY', suspended: 'TENANT_SUSPENDED' });
  });

  it('carries a reasonCode only when one is given', () => {
    expect(tenantStateDenialBody({ mode: 'suspended', reasonCode: 'maintenance' }).errors[0]).toEqual({
      code: 'TENANT_SUSPENDED',
      message: 'This site is suspended.',
      reasonCode: 'maintenance',
    });
    expect(Object.keys(tenantStateDenialBody({ mode: 'suspended', reasonCode: undefined }).errors[0])).toEqual([
      'code',
      'message',
    ]);
  });

  it('a guard is satisfied by a single async method', async () => {
    const guard: TenantStateGuard<{ name: string }> = {
      getState: async (_ctx, tenant) => ({ mode: tenant.siteId === 'site_a' ? 'read_only' : 'active' }),
    };
    const ctx = { runtime: { name: 'test' }, requestId: null };
    expect(await guard.getState(ctx, { siteId: 'site_a', organizationId: null })).toEqual({ mode: 'read_only' });
    expect(await guard.getState(ctx, { siteId: 'site_b', organizationId: 'org_1' })).toEqual({ mode: 'active' });
  });
});
