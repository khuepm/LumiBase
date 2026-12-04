import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ENTITLEMENT_HEADER,
  EntitlementError,
  encodeLicenseKey,
  entitlementFromRequest,
  entitlementOf,
  getUiEntitlement,
  registerStudioHost,
  requireEntitlement,
  verifyLicenseKey,
  type ExtensionEntitlementState,
  type LicensePayload,
} from '../index';

const state = (over: Partial<ExtensionEntitlementState> = {}): ExtensionEntitlementState => ({
  v: 1,
  status: 'active',
  source: 'platform',
  scope: { siteId: 'site_a', extension: 'seo-pro' },
  tier: 'pro',
  expiresAt: null,
  limits: { reports: 1, pages: 50 },
  unrestricted: false,
  reason: null,
  ...over,
});

describe('entitlementOf (fail closed)', () => {
  it('absent ctx.entitlement (older CMS) grants nothing', async () => {
    const e = entitlementOf({ siteId: 'site_a' }, { extension: 'seo-pro' });
    expect(e.status).toBe('unavailable');
    expect(e.reason).toBe('HOST_UNSUPPORTED');
    expect(e.scope).toEqual({ siteId: 'site_a', extension: 'seo-pro' });
    expect(await e.has('reports')).toBe(false);
    expect(await e.limit('pages')).toBe(0);
  });

  it('malformed data grants nothing', async () => {
    const e = entitlementOf({ entitlement: { ...state(), status: 'platinum' } });
    expect(e.reason).toBe('MALFORMED');
    expect(await e.has('reports')).toBe(false);
  });

  it('host methods that throw are never called; answers come from the data', async () => {
    const hostile = { ...state(), has: () => { throw new Error('boom'); }, limit: () => { throw new Error('boom'); } };
    const e = entitlementOf({ entitlement: hostile });
    expect(await e.has('reports')).toBe(true);
    expect(await e.has('unknown')).toBe(false);
    expect(await e.limit('pages')).toBe(50);
  });

  it('present and active: tier and keys readable', async () => {
    const e = entitlementOf({ entitlement: state() });
    expect(e.entitled).toBe(true);
    expect(e.tier).toBe('pro');
  });

  it('self-hosted unrestricted grants everything', async () => {
    const e = entitlementOf({ entitlement: state({ source: 'self-hosted', unrestricted: true, limits: {}, tier: null }) });
    expect(await e.has('anything')).toBe(true);
    expect(await e.limit('x')).toBe('unlimited');
  });

  it('requireEntitlement throws a clear error', async () => {
    const e = entitlementOf({ entitlement: state({ status: 'none', reason: 'NOT_ENTITLED' }) });
    await expect(requireEntitlement(e, 'reports')).rejects.toBeInstanceOf(EntitlementError);
    await expect(requireEntitlement(e, 'reports')).rejects.toThrow(/seo-pro.*reports.*none.*NOT_ENTITLED/);
    await expect(requireEntitlement(entitlementOf({ entitlement: state() }), 'reports')).resolves.toBeUndefined();
  });
});

describe('entitlementFromRequest', () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  it('reads the host header', async () => {
    const e = entitlementFromRequest(new Request('https://x/', { headers: { [ENTITLEMENT_HEADER]: encode(state()) } }));
    expect(await e.has('reports')).toBe(true);
  });
  it('missing or garbage header grants nothing', async () => {
    expect(entitlementFromRequest(new Request('https://x/')).status).toBe('unavailable');
    const bad = entitlementFromRequest(new Request('https://x/', { headers: { [ENTITLEMENT_HEADER]: '%%%' } }));
    expect(bad.reason).toBe('MALFORMED');
  });
});

describe('getUiEntitlement', () => {
  afterEach(() => registerStudioHost(null));
  it('outside the Studio, or on an older Studio, grants nothing', async () => {
    expect((await getUiEntitlement('seo-pro')).reason).toBe('HOST_UNSUPPORTED');
    registerStudioHost({ openMediaPicker: async () => null });
    expect((await getUiEntitlement('seo-pro')).reason).toBe('HOST_UNSUPPORTED');
  });
  it('uses the host, and fails closed when it throws', async () => {
    registerStudioHost({ openMediaPicker: async () => null, getEntitlement: async () => state() });
    expect(await (await getUiEntitlement('seo-pro')).has('reports')).toBe(true);
    registerStudioHost({ openMediaPicker: async () => null, getEntitlement: async () => { throw new Error('403'); } });
    const e = await getUiEntitlement('seo-pro');
    expect(e.reason).toBe('HOST_ERROR');
    expect(await e.has('reports')).toBe(false);
  });
});

describe('verifyLicenseKey (BYOL, Ed25519)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const issue = (payload: Partial<LicensePayload> = {}) =>
    encodeLicenseKey({ v: 1, ext: 'seo-pro', iat: '2026-12-01T00:00:00Z', ...payload }, (m) => new Uint8Array(nodeSign(null, m, privateKey)));
  const opts = { publicKey: pub, extension: 'seo-pro', siteId: 'site_a', now: Date.parse('2026-12-04T00:00:00Z') };

  it('a valid key without limits unlocks the whole extension', async () => {
    const e = await verifyLicenseKey(issue({ tier: 'pro' }), opts);
    expect(e.status).toBe('active');
    expect(e.source).toBe('license-key');
    expect(e.tier).toBe('pro');
    expect(await e.has('anything')).toBe(true);
  });

  it('limits restrict to listed keys', async () => {
    const e = await verifyLicenseKey(issue({ limits: { reports: 1 } }), opts);
    expect(await e.has('reports')).toBe(true);
    expect(await e.has('export')).toBe(false);
  });

  it('refuses tampered, foreign, wrong-extension and wrong-site keys', async () => {
    const key = issue({ sites: ['site_a'] });
    const [p, body, sig] = key.split('.');
    const forged = Buffer.from(JSON.stringify({ v: 1, ext: 'seo-pro', iat: 'x', tier: 'enterprise' })).toString('base64url');
    expect((await verifyLicenseKey(`${p}.${forged}.${sig}`, opts)).reason).toBe('LICENSE_BAD_SIGNATURE');
    expect((await verifyLicenseKey(key, { ...opts, publicKey: other })).reason).toBe('LICENSE_BAD_SIGNATURE');
    expect((await verifyLicenseKey(key, { ...opts, extension: 'other' })).reason).toBe('LICENSE_WRONG_EXTENSION');
    expect((await verifyLicenseKey(key, { ...opts, siteId: 'site_b' })).reason).toBe('LICENSE_WRONG_SITE');
    expect((await verifyLicenseKey(`${p}.${body}`, opts)).reason).toBe('LICENSE_MALFORMED');
    expect((await verifyLicenseKey('', opts)).reason).toBe('LICENSE_MISSING');
    expect((await verifyLicenseKey(undefined, opts)).reason).toBe('LICENSE_MISSING');
    expect(await (await verifyLicenseKey(`${p}.${forged}.${sig}`, opts)).has('anything')).toBe(false);
  });

  it('an expired key is expired and grants nothing', async () => {
    const e = await verifyLicenseKey(issue({ exp: '2026-12-01T00:00:00Z' }), opts);
    expect(e.status).toBe('expired');
    expect(await e.has('anything')).toBe(false);
  });
});
