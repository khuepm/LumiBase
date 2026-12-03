// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchServerSetupState,
  fetchSignedInAdminPath,
  forgetServer,
  getRecentServers,
  getShellAdminPath,
  normalizeAdminPath,
  normalizeServerUrl,
  probeLumiBaseServer,
  rememberServer,
  setShellAdminPath,
} from '../shell-server';

function respond(status: number, body: unknown): typeof fetch {
  return vi.fn(async () => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(text, { status });
  }) as unknown as typeof fetch;
}

afterEach(() => localStorage.clear());

describe('normalizeServerUrl', () => {
  it.each([
    ['cms.example.com', 'https://cms.example.com'],
    ['  https://cms.example.com/  ', 'https://cms.example.com'],
    ['http://localhost:1989', 'http://localhost:1989'],
    ['http://127.0.0.1:1989/', 'http://127.0.0.1:1989'],
    ['https://example.com/lumibase/', 'https://example.com/lumibase'],
  ])('%s → %s', (input, url) => {
    expect(normalizeServerUrl(input)).toEqual({ ok: true, url });
  });

  it('refuses plain http off this device, so credentials never travel in clear text', () => {
    expect(normalizeServerUrl('http://cms.example.com')).toEqual({ ok: false, reason: 'insecure' });
    expect(normalizeServerUrl('http://192.168.1.10:1989')).toEqual({ ok: false, reason: 'insecure' });
  });

  it('rejects empty, odd schemes and query strings', () => {
    expect(normalizeServerUrl('  ')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeServerUrl('ftp://cms.example.com')).toEqual({ ok: false, reason: 'unsupported-scheme' });
    expect(normalizeServerUrl('https://cms.example.com/?x=1')).toEqual({ ok: false, reason: 'invalid' });
    expect(normalizeServerUrl('https://user:pw@cms.example.com')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('probeLumiBaseServer', () => {
  it('accepts a LumiBase health document', async () => {
    const fetchImpl = respond(200, { status: 'healthy', services: {} });
    await expect(probeLumiBaseServer('https://cms.example.com', { fetchImpl })).resolves.toEqual({
      ok: true,
      status: 'healthy',
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://cms.example.com/health', expect.objectContaining({ redirect: 'manual' }));
  });

  it('reports degraded servers as reachable but degraded', async () => {
    await expect(
      probeLumiBaseServer('https://x', { fetchImpl: respond(200, { status: 'degraded' }) }),
    ).resolves.toEqual({ ok: true, status: 'degraded' });
  });

  it('flags an access gateway instead of accepting it', async () => {
    await expect(probeLumiBaseServer('https://x', { fetchImpl: respond(403, 'Forbidden') })).resolves.toMatchObject({
      ok: false,
      reason: 'protected',
      httpStatus: 403,
    });
    await expect(
      probeLumiBaseServer('https://x', {
        fetchImpl: vi.fn(async () => ({ type: 'opaqueredirect', status: 0, ok: false }) as Response) as unknown as typeof fetch,
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'protected' });
  });

  it('rejects a site that answers 200 but is not LumiBase', async () => {
    await expect(
      probeLumiBaseServer('https://x', { fetchImpl: respond(200, '<!doctype html><title>Studio</title>') }),
    ).resolves.toMatchObject({ ok: false, reason: 'not-lumibase' });
    await expect(probeLumiBaseServer('https://x', { fetchImpl: respond(200, { hello: 1 }) })).resolves.toMatchObject({
      ok: false,
      reason: 'not-lumibase',
    });
    await expect(probeLumiBaseServer('https://x', { fetchImpl: respond(404, 'nope') })).resolves.toMatchObject({
      ok: false,
      reason: 'not-lumibase',
    });
  });

  it('separates server errors, network errors and timeouts', async () => {
    await expect(probeLumiBaseServer('https://x', { fetchImpl: respond(503, {}) })).resolves.toMatchObject({
      reason: 'server-error',
      httpStatus: 503,
    });
    const broken = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    await expect(probeLumiBaseServer('https://x', { fetchImpl: broken })).resolves.toEqual({
      ok: false,
      reason: 'unreachable',
    });
    const hanging = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    ) as unknown as typeof fetch;
    await expect(probeLumiBaseServer('https://x', { fetchImpl: hanging, timeoutMs: 5 })).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    });
  });
});

describe('probeLumiBaseServer offline', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports offline without waiting when the device has no network', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetchImpl = respond(200, { status: 'healthy' });
    await expect(probeLumiBaseServer('https://x', { fetchImpl })).resolves.toEqual({ ok: false, reason: 'offline' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('fetchServerSetupState', () => {
  it('reads the wizard state and tolerates failures', async () => {
    await expect(fetchServerSetupState('https://x', { fetchImpl: respond(200, { state: 'initialized' }) })).resolves.toBe(
      'initialized',
    );
    await expect(fetchServerSetupState('https://x', { fetchImpl: respond(500, {}) })).resolves.toBeNull();
    await expect(fetchServerSetupState('https://x', { fetchImpl: respond(200, { state: 'weird' }) })).resolves.toBeNull();
  });
});

describe('recent servers', () => {
  it('keeps most-recent-first, de-duplicated, capped at five', () => {
    for (const n of [1, 2, 3, 4, 5, 6]) rememberServer(`https://s${n}`);
    rememberServer('https://s3');
    expect(getRecentServers()).toEqual(['https://s3', 'https://s6', 'https://s5', 'https://s4', 'https://s2']);
    forgetServer('https://s6');
    expect(getRecentServers()).not.toContain('https://s6');
  });

  it('survives corrupt storage', () => {
    localStorage.setItem('lumibase.shell.recentServers', '{not json');
    expect(getRecentServers()).toEqual([]);
  });
});

describe('admin path', () => {
  it.each([
    ['/lumi-7f3a9c', '/lumi-7f3a9c'],
    ['lumi-7f3a9c', '/lumi-7f3a9c'],
    ['  /Lumi-7F3A9C/  ', '/lumi-7f3a9c'],
    ['https://cms.example.com/lumi-7f3a9c/login', '/lumi-7f3a9c'],
  ])('normalizes %s', (input, out) => {
    expect(normalizeAdminPath(input)).toBe(out);
  });

  it.each(['', '/ab', '/-bad-', 'https://cms.example.com', '/has space'])('rejects %s', (input) => {
    expect(normalizeAdminPath(input)).toBeNull();
  });

  it('is stored per server', () => {
    setShellAdminPath('https://a', '/admin-aaaa');
    setShellAdminPath('https://b', '/admin-bbbb');
    expect(getShellAdminPath('https://a')).toBe('/admin-aaaa');
    expect(getShellAdminPath('https://b')).toBe('/admin-bbbb');
    setShellAdminPath('https://a', null);
    expect(getShellAdminPath('https://a')).toBeNull();
    setShellAdminPath('https://c', '../evil');
    expect(getShellAdminPath('https://c')).toBeNull();
  });

  it('reads the real path with a session', async () => {
    const fetchImpl = respond(200, { data: { adminPath: '/real-path' } });
    await expect(fetchSignedInAdminPath('https://a', 'tok', 'main', { fetchImpl })).resolves.toBe('/real-path');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://a/api/v1/me/admin-path',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer tok', 'X-Lumi-Site': 'main' }) }),
    );
    await expect(fetchSignedInAdminPath('https://a', 'tok', 'main', { fetchImpl: respond(401, {}) })).resolves.toBeNull();
  });
});
