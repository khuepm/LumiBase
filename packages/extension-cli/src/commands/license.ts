import { createPrivateKey, sign as nodeSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { encodeLicenseKey, type EntitlementLimitValue, type LicensePayload } from '@lumibase/extension-sdk';

/**
 * Issue a signed license key for a paid extension (#664, bring-your-own-license).
 *
 *   lumibase-ext license --key ./keys/<id>.key.pem --ext <extension-name>
 *       [--tier pro] [--sub "Acme Ltd"] [--sites site_a,site_b]
 *       [--exp 2027-12-31T00:00:00Z] [--limits '{"reports":"unlimited","pages":500}']
 *
 * Signs offline with the same Ed25519 key pair as `lumibase-ext keygen` /
 * `sign`. Prints the key; the site admin pastes it into the extension's
 * `licenseKey` config, and the extension checks it with `verifyLicenseKey()`
 * from `@lumibase/extension-sdk` against the PUBLIC key it ships.
 */
export function buildLicensePayload(args: Map<string, string | boolean>, now: Date = new Date()): LicensePayload {
  const ext = args.get('ext');
  if (typeof ext !== 'string' || ext.length === 0) throw new Error('license requires --ext <extension-name>');
  const payload: LicensePayload = { v: 1, ext, iat: now.toISOString() };
  const tier = args.get('tier');
  if (typeof tier === 'string') payload.tier = tier;
  const sub = args.get('sub');
  if (typeof sub === 'string') payload.sub = sub;
  const sites = args.get('sites');
  if (typeof sites === 'string') payload.sites = sites.split(',').map((s) => s.trim()).filter(Boolean);
  const exp = args.get('exp');
  if (typeof exp === 'string') {
    if (Number.isNaN(Date.parse(exp))) throw new Error('--exp must be an ISO-8601 date');
    payload.exp = new Date(exp).toISOString();
  }
  const limits = args.get('limits');
  if (typeof limits === 'string') {
    const parsed: unknown = JSON.parse(limits);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--limits must be a JSON object');
    for (const value of Object.values(parsed)) {
      if (value !== 'unlimited' && !(typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
        throw new Error('--limits values must be non-negative numbers or "unlimited"');
      }
    }
    payload.limits = parsed as Record<string, EntitlementLimitValue>;
  }
  return payload;
}

export function signLicense(payload: LicensePayload, privateKeyPem: string): string {
  const privateKey = createPrivateKey(privateKeyPem);
  // Ed25519 is one-shot: no digest name.
  return encodeLicenseKey(payload, (message) => new Uint8Array(nodeSign(null, message, privateKey)));
}

export function license(args: Map<string, string | boolean>): void {
  const keyPath = args.get('key');
  if (typeof keyPath !== 'string') throw new Error('license requires --key <path to .key.pem>');
  const payload = buildLicensePayload(args);
  process.stdout.write(`${signLicense(payload, readFileSync(keyPath, 'utf8'))}\n`);
}
