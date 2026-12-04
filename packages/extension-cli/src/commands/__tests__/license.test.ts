import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyLicenseKey } from '@lumibase/extension-sdk';
import { buildLicensePayload, signLicense } from '../license';

describe('lumibase-ext license', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('issues a key the SDK verifies (keygen key pair)', async () => {
    const payload = buildLicensePayload(
      new Map<string, string | boolean>([
        ['ext', 'seo-pro'], ['tier', 'pro'], ['sites', 'site_a, site_b'], ['exp', '2027-12-31'], ['limits', '{"reports":"unlimited"}'],
      ]),
      new Date('2026-12-04T00:00:00Z'),
    );
    expect(payload).toMatchObject({ v: 1, ext: 'seo-pro', sites: ['site_a', 'site_b'], exp: '2027-12-31T00:00:00.000Z' });
    const key = signLicense(payload, keyPem);
    const e = await verifyLicenseKey(key, { publicKey: pub, extension: 'seo-pro', siteId: 'site_b', now: Date.parse('2026-12-04T00:00:00Z') });
    expect(e.status).toBe('active');
    expect(e.tier).toBe('pro');
    expect(await e.has('reports')).toBe(true);
    expect(await e.has('export')).toBe(false);
  });

  it('rejects bad arguments', () => {
    expect(() => buildLicensePayload(new Map())).toThrow(/--ext/);
    expect(() => buildLicensePayload(new Map([['ext', 'x'], ['exp', 'soon']]))).toThrow(/--exp/);
    expect(() => buildLicensePayload(new Map([['ext', 'x'], ['limits', '{"a":-1}']]))).toThrow(/--limits/);
  });
});
