import { describe, expect, it } from 'vitest';
import { CF_BEACON_SRC, cfBeaconConfig, cfBeaconTag, injectCfBeacon, resolveCfBeaconToken } from './cf-beacon';

const TOKEN = '9c5df9a6053a4038897cb91c143cc109';
const HTML = '<!doctype html><html><body><div id="root"></div></body></html>';

describe('Cloudflare Web Analytics beacon (#1045)', () => {
  it('is off without a valid token', () => {
    expect(resolveCfBeaconToken(undefined)).toBeNull();
    expect(resolveCfBeaconToken('  ')).toBeNull();
    expect(resolveCfBeaconToken(`${TOKEN.slice(0, 30)}'>`)).toBeNull();
    expect(resolveCfBeaconToken(TOKEN.toUpperCase())).toBeNull();
    expect(injectCfBeacon(HTML, undefined)).toBe(HTML);
    expect(injectCfBeacon(HTML, 'not-a-token')).toBe(HTML);
  });

  it('accepts a trimmed 32-hex token', () => {
    expect(resolveCfBeaconToken(` ${TOKEN}\n`)).toBe(TOKEN);
  });

  it('injects the beacon before </body>', () => {
    const out = injectCfBeacon(HTML, TOKEN);
    expect(out).toContain(`src="${CF_BEACON_SRC}"`);
    expect(out).toContain(`data-cf-beacon='{"token":"${TOKEN}"}'`);
    expect(out.indexOf('beacon.min.js')).toBeLessThan(out.indexOf('</body>'));
  });

  it('refuses to build markup from an invalid token', () => {
    expect(() => cfBeaconConfig('x')).toThrow(/32 lowercase hex/);
    expect(() => cfBeaconTag(`${TOKEN.slice(0, 30)}'>`)).toThrow(/32 lowercase hex/);
  });
});
