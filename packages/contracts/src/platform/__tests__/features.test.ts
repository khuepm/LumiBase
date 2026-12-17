import { describe, expect, it } from 'vitest';
import { FEATURE_NAME_MAX_LENGTH, isFeatureName, type FeatureGate } from '../index';

describe('feature gate contract', () => {
  it('accepts lower-case, dot- or colon-separated names', () => {
    for (const name of ['reports', 'reports.export', 'acme:reports', 'a1', 'multi-word_name.v2']) {
      expect(isFeatureName(name), name).toBe(true);
    }
    expect(isFeatureName('a'.repeat(FEATURE_NAME_MAX_LENGTH))).toBe(true);
  });

  it('refuses anything that could not be a name', () => {
    for (const value of [
      '', 'Reports', 'reports export', '.reports', 'reports.', 'reports..export', 'reports/export',
      '<script>', 'a'.repeat(FEATURE_NAME_MAX_LENGTH + 1), null, undefined, 1, {}, ['reports'],
    ]) {
      expect(isFeatureName(value), String(value)).toBe(false);
    }
  });

  it('a gate is satisfied by two async methods', async () => {
    const enabled = new Set(['reports']);
    const gate: FeatureGate<{ name: string }> = {
      list: async () => [...enabled],
      isEnabled: async (_ctx, _tenant, feature) => enabled.has(feature),
    };
    const ctx = { runtime: { name: 'test' }, requestId: null };
    const tenant = { siteId: 'site_a', organizationId: null };
    expect(await gate.list(ctx, tenant)).toEqual(['reports']);
    expect(await gate.isEnabled(ctx, tenant, 'reports')).toBe(true);
    expect(await gate.isEnabled(ctx, tenant, 'other')).toBe(false);
  });
});
