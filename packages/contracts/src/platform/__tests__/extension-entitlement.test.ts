import { describe, expect, it } from 'vitest';
import {
  bindExtensionEntitlement,
  entitlementLimit,
  extensionEntitlementDeniedBody,
  isDisablingStatus,
  parseExtensionEntitlementState,
  selfHostedEntitlement,
  stateFromGrant,
  stateFromSnapshotLimits,
  toExtensionEntitlementState,
  unavailableEntitlement,
} from '../extension-entitlement';

const scope = { siteId: 'site_a', extension: 'seo-pro' };
const NOW = Date.parse('2026-12-04T00:00:00Z');

describe('extension entitlement semantics', () => {
  it('self-hosted (no resolver) grants every key, unlimited', async () => {
    const e = bindExtensionEntitlement(selfHostedEntitlement(scope));
    expect(e.status).toBe('active');
    expect(e.source).toBe('self-hosted');
    expect(e.entitled).toBe(true);
    expect(await e.has('anything')).toBe(true);
    expect(await e.limit('pages')).toBe('unlimited');
  });

  it('with a resolver, unknown keys are not granted (fail closed)', async () => {
    const state = stateFromGrant({ status: 'active', tier: 'pro', limits: { reports: 1, pages: 50 } }, scope, NOW)!;
    const e = bindExtensionEntitlement(state);
    expect(e.tier).toBe('pro');
    expect(await e.has('reports')).toBe(true);
    expect(await e.has('unknown')).toBe(false);
    expect(await e.limit('pages')).toBe(50);
    expect(await e.limit('unknown')).toBe(0);
  });

  it('a zero value is not granted', async () => {
    const e = bindExtensionEntitlement(stateFromGrant({ status: 'active', limits: { reports: 0 } }, scope, NOW)!);
    expect(await e.has('reports')).toBe(false);
  });

  it('nothing is granted unless active or grace', async () => {
    for (const status of ['none', 'expired', 'revoked'] as const) {
      const e = bindExtensionEntitlement(stateFromGrant({ status, limits: { reports: 'unlimited' } }, scope, NOW)!);
      expect(e.entitled).toBe(false);
      expect(await e.has('reports')).toBe(false);
      expect(await e.limit('reports')).toBe(0);
    }
    const grace = bindExtensionEntitlement(stateFromGrant({ status: 'grace', limits: { reports: 1 } }, scope, NOW)!);
    expect(await grace.has('reports')).toBe(true);
  });

  it('an active grant past expiresAt reads as expired; grace does not', () => {
    const past = '2026-12-01T00:00:00Z';
    expect(stateFromGrant({ status: 'active', expiresAt: past }, scope, NOW)!.status).toBe('expired');
    expect(stateFromGrant({ status: 'grace', expiresAt: past }, scope, NOW)!.status).toBe('grace');
    const future = stateFromGrant({ status: 'active', expiresAt: '2027-01-01T00:00:00Z' }, scope, NOW)!;
    expect(future.status).toBe('active');
    expect(future.expiresAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it('malformed grants are rejected', () => {
    for (const bad of [null, 'yes', {}, { status: 'unavailable' }, { status: 'lol' }, { status: 'active', limits: { a: -1 } }, { status: 'active', limits: [] }, { status: 'active', expiresAt: 'soon' }, { status: 'active', tier: 3 }]) {
      expect(stateFromGrant(bad, scope, NOW)).toBeNull();
    }
  });

  it('derives from snapshot own keys only', async () => {
    const limits = { 'extensions.seo-pro': 1, 'extensions.seo-pro.reports': 'unlimited' as const, 'extensions.other.x': 1, sites: 3 };
    const e = bindExtensionEntitlement(stateFromSnapshotLimits(limits, scope));
    expect(e.status).toBe('active');
    expect(e.limits).toEqual({ reports: 'unlimited' });
    expect(await e.has('x')).toBe(false);
    const none = stateFromSnapshotLimits({ 'extensions.seo-pro': 0 }, scope);
    expect(none.status).toBe('none');
    // A proxy snapshot with no own keys (the "unlimited" default) grants nothing.
    const proxy = new Proxy({}, { get: () => 'unlimited' });
    expect(stateFromSnapshotLimits(proxy, scope).status).toBe('none');
  });

  it('unavailable grants nothing and does not disable', async () => {
    const e = bindExtensionEntitlement(unavailableEntitlement(scope, 'RESOLVER_FAILED'));
    expect(await e.has('reports')).toBe(false);
    expect(isDisablingStatus(e.status)).toBe(false);
    expect(isDisablingStatus('revoked')).toBe(true);
    expect(isDisablingStatus('expired')).toBe(true);
  });

  it('round-trips through structured data and rejects tampering', () => {
    const state = stateFromGrant({ status: 'active', tier: 'pro', limits: { a: 1 } }, scope, NOW)!;
    const bound = bindExtensionEntitlement(state);
    const wire = JSON.parse(JSON.stringify(toExtensionEntitlementState(bound)));
    expect(parseExtensionEntitlementState(wire)).toEqual(state);
    expect(structuredClone(toExtensionEntitlementState(bound))).toEqual(state);
    expect(parseExtensionEntitlementState({ ...wire, v: 2 })).toBeNull();
    expect(parseExtensionEntitlementState({ ...wire, status: 'gold' })).toBeNull();
    expect(parseExtensionEntitlementState({ ...wire, scope: { siteId: 'x' } })).toBeNull();
    expect(parseExtensionEntitlementState({ ...wire, limits: { a: 'many' } })).toBeNull();
  });

  it('bound view is frozen', () => {
    const e = bindExtensionEntitlement(stateFromGrant({ status: 'active', limits: { a: 1 } }, scope, NOW)!);
    expect(Object.isFrozen(e)).toBe(true);
    expect(Object.isFrozen(e.limits)).toBe(true);
    expect(entitlementLimit(e, 'a')).toBe(1);
  });

  it('denied body names the extension and status', () => {
    const body = extensionEntitlementDeniedBody(stateFromGrant({ status: 'revoked' }, scope, NOW)!);
    expect(body.errors[0]).toMatchObject({ code: 'EXTENSION_NOT_ENTITLED', extension: 'seo-pro', status: 'revoked', retryable: false });
  });
});
