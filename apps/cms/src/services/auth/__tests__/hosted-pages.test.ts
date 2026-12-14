import { describe, expect, it } from 'vitest';
import { settings, siteDomains, type Database } from '@lumibase/database';
import { createMiniDb } from '../../../test-utils/mini-drizzle-db';
import {
  HOSTED_PAGES_OFF,
  loadHostedPagesPolicy,
  normalizeReturnUrl,
  parseHostedPagesSetting,
  validateHostedPagesSetting,
} from '../hosted-pages-settings';
import {
  buildHostedAuthUrl,
  hostedAuthLink,
  pickHostedAuthHost,
  resolveHostedAuthOrigin,
} from '../hosted-pages-url';
import { assertSettingWritable, SettingWriteError } from '../../settings-write-guard';

describe('auth.hostedPages setting', () => {
  it.each([undefined, null, 'on', 1, [], {}, { enabled: 'yes' }, { enabled: true, extra: 1 }])(
    'absent or malformed %j reads as disabled',
    (value) => {
      expect(parseHostedPagesSetting(value)).toEqual(HOSTED_PAGES_OFF);
    },
  );

  it('reads a full setting', () => {
    expect(parseHostedPagesSetting({ enabled: true, returnUrl: 'wordai://auth/callback', appName: ' WordAI ' })).toEqual({
      enabled: true,
      returnUrl: 'wordai://auth/callback',
      appName: 'WordAI',
    });
  });

  it.each([
    'wordai://auth/callback',
    'com.example.app:/oauth',
    'https://app.example.com/done',
    'http://localhost:5173/done',
    'http://127.0.0.1:8080/',
  ])('accepts the return URL %s', (url) => {
    expect(normalizeReturnUrl(url)).not.toBeNull();
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<b>x</b>',
    'vbscript:x',
    'file:///etc/passwd',
    'http://example.com/done',
    'https://user:pass@example.com/',
    'not a url',
    '/relative/path',
    'wordai://auth/ callback',
    'ms-msdt:/id PCWDiagnostic',
    'ms-msdt://x',
    'search-ms://query=x',
    'search-ms:query=x',
    'intent://scan/#Intent;scheme=zxing;end',
    'ms-settings://privacy',
    'chrome-extension://abc/page.html',
    'mailto://x@example.com',
    'wordai:callback',
    'x:/a',
    `https://example.com/${'a'.repeat(600)}`,
  ])('refuses the return URL %s', (url) => {
    expect(normalizeReturnUrl(url)).toBeNull();
    expect(validateHostedPagesSetting({ enabled: true, returnUrl: url }).ok).toBe(false);
  });

  it('drops the fragment of a return URL', () => {
    expect(normalizeReturnUrl('https://app.example.com/done#x')).toBe('https://app.example.com/done');
  });

  it('refuses an empty or too long app name', () => {
    expect(validateHostedPagesSetting({ enabled: true, appName: '  ' }).ok).toBe(false);
    expect(validateHostedPagesSetting({ enabled: true, appName: 'x'.repeat(61) }).ok).toBe(false);
  });

  it('the settings store refuses an invalid value', () => {
    expect(() => assertSettingWritable('auth.hostedPages', { enabled: true, returnUrl: 'javascript:x' }))
      .toThrow(SettingWriteError);
    expect(() => assertSettingWritable('auth.hostedPages', { enabled: true, returnUrl: 'wordai://cb' })).not.toThrow();
  });

  it('loads the site row, scoped by site; a read failure reads as disabled', async () => {
    const mini = createMiniDb();
    mini.seed(settings, [
      { siteId: 'site-a', key: 'auth.hostedPages', value: { enabled: true } },
      { siteId: 'site-b', key: 'auth.hostedPages', value: { enabled: false } },
    ]);
    expect((await loadHostedPagesPolicy(mini.db as Database, 'site-a')).enabled).toBe(true);
    expect((await loadHostedPagesPolicy(mini.db as Database, 'site-b')).enabled).toBe(false);
    expect((await loadHostedPagesPolicy(mini.db as Database, 'site-c')).enabled).toBe(false);
    const broken = { select: () => { throw new Error('db down'); } } as unknown as Database;
    expect(await loadHostedPagesPolicy(broken, 'site-a')).toEqual(HOSTED_PAGES_OFF);
  });
});

describe('hosted page links', () => {
  it('prefers the primary domain, then a free subdomain, then any', () => {
    expect(pickHostedAuthHost([
      { hostname: 'a.example.com', kind: 'custom', isPrimary: false },
      { hostname: 'acme.lumibase.dev', kind: 'subdomain', isPrimary: false },
      { hostname: 'b.example.com', kind: 'custom', isPrimary: true },
    ])).toBe('b.example.com');
    expect(pickHostedAuthHost([
      { hostname: 'a.example.com', kind: 'custom', isPrimary: false },
      { hostname: 'acme.lumibase.dev', kind: 'subdomain', isPrimary: false },
    ])).toBe('acme.lumibase.dev');
    expect(pickHostedAuthHost([{ hostname: 'a.example.com', kind: 'custom', isPrimary: false }])).toBe('a.example.com');
    expect(pickHostedAuthHost([])).toBeNull();
  });

  it('puts the token in the fragment, never the query', () => {
    const url = new URL(buildHostedAuthUrl('https://wordai.lumibase.dev', 'verify-email', 'wordai', 'tok.en'));
    expect(url.pathname).toBe('/api/v1/hosted-auth/verify-email');
    expect(url.searchParams.get('site')).toBe('wordai');
    expect(url.searchParams.has('token')).toBe(false);
    expect(new URLSearchParams(url.hash.slice(1)).get('token')).toBe('tok.en');
  });

  it('serves from an active site domain, else the instance origin', async () => {
    const mini = createMiniDb();
    mini.seed(siteDomains, [
      { siteId: 'wordai', hostname: 'pending.example.com', kind: 'custom', status: 'pending_dns', isPrimary: false, verification: {} },
      { siteId: 'wordai', hostname: 'wordai.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: false, verification: {} },
      { siteId: 'other', hostname: 'other.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
    ]);
    const db = mini.db as Database;
    expect(await resolveHostedAuthOrigin(db, 'wordai', {})).toBe('https://wordai.lumibase.dev');
    expect(await resolveHostedAuthOrigin(db, 'nodomain', { LUMIBASE_PUBLIC_URL: 'https://api.example.com/x' }))
      .toBe('https://api.example.com');
    expect(await resolveHostedAuthOrigin(db, 'nodomain', { LUMIBASE_PUBLIC_URL: 'ftp://x' })).toBeNull();
  });

  it('links only when the site turned the pages on', async () => {
    const mini = createMiniDb();
    mini.seed(siteDomains, [
      { siteId: 'wordai', hostname: 'wordai.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
      { siteId: 'off', hostname: 'off.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
    ]);
    mini.seed(settings, [{ siteId: 'wordai', key: 'auth.hostedPages', value: { enabled: true } }]);
    const db = mini.db as Database;
    const link = await hostedAuthLink({ db, siteId: 'wordai', env: {}, page: 'reset-password', token: 't' });
    expect(link).toBe('https://wordai.lumibase.dev/api/v1/hosted-auth/reset-password?site=wordai#token=t');
    expect(await hostedAuthLink({ db, siteId: 'off', env: {}, page: 'reset-password', token: 't' })).toBeNull();
  });
});
