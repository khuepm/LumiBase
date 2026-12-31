import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAndValidateOutboundUrl, validateOutboundUrl } from '../services/ssrf-guard';
import { getHandler, registerHandler, runFlow, type FlowGraph } from '../services/flow-service';
import { ExtensionVerifierService } from '../services/extension-verifier';

/**
 * Outbound bounds for tenant-supplied URLs (security hardening, extension and
 * flow tools). Every `fetch` is a stub; nothing leaves the process.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('SSRF guard: addresses that embed a private IPv4', () => {
  const blocked = [
    'http://[::ffff:127.0.0.1]:1989/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:10.0.0.5]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::7f00:1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://100.64.0.1/',
    'http://0.0.0.1/',
    'http://198.18.0.1/',
    'http://224.0.0.1/',
    'http://[ff02::1]/',
  ];
  it.each(blocked)('refuses %s', async (url) => {
    expect(validateOutboundUrl(url).allowed).toBe(false);
    expect((await resolveAndValidateOutboundUrl(url, { resolve: null })).allowed).toBe(false);
  });

  it('refuses a public name that resolves to a mapped private address', async () => {
    const verdict = await resolveAndValidateOutboundUrl('https://rebind.example/', { resolve: async () => ['::ffff:169.254.169.254'] });
    expect(verdict.allowed).toBe(false);
  });

  it('positive control: public addresses still pass', async () => {
    for (const url of ['https://example.com/', 'http://8.8.8.8/', 'http://[2001:4860:4860::8888]/', 'http://[::ffff:8.8.8.8]/']) {
      expect(validateOutboundUrl(url).allowed).toBe(true);
    }
  });
});

describe('flow `http` operation', () => {
  const http = getHandler('http')!;
  const ctx = () => ({ input: {}, steps: {}, env: {} });

  it('does not follow a redirect to an internal address', async () => {
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) =>
      init?.redirect === 'manual'
        ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
        : new Response('metadata-secret', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    // The hop is checked like the first URL: the step fails, the metadata
    // address is never fetched (it used to "succeed" with the 302 and do nothing).
    await expect(http(ctx(), { url: 'https://93.184.216.34/' }, { id: 'n', key: 'http' })).rejects.toThrow(/blocked/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]?.redirect).toBe('manual');
  });

  it('checks the resolved address of a hostname (DNS rebinding)', async () => {
    const fetchMock = vi.fn(async () => new Response('x'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      http({ input: {}, steps: {}, env: { _resolveHost: async () => ['10.0.0.7'] } }, { url: 'https://rebind.example/' }, { id: 'n', key: 'http' }),
    ).rejects.toThrow(/blocked/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caps the response body it reads and stores', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(97));
        if (pulled > 10_000) controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(endless, { status: 200 })));
    const out = (await http(ctx(), { url: 'https://93.184.216.34/' }, { id: 'n', key: 'http' })) as { body: string; truncated?: boolean };
    expect(out.body.length).toBeLessThanOrEqual(1024 * 1024);
    expect(out.truncated).toBe(true);
    // The stream was cancelled, not drained (64 KiB × 10 000 = 640 MB).
    expect(pulled).toBeLessThan(100);
  });

  it('positive control: a small JSON answer comes back whole', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    const out = (await http(ctx(), { url: 'https://93.184.216.34/' }, { id: 'n', key: 'http' })) as { status: number; body: string; truncated?: boolean };
    expect(out).toMatchObject({ status: 200, ok: true, body: '{"ok":true}' });
    expect(out.truncated).toBeFalsy();
  });
});

describe('flow run bounds', () => {
  it('refuses a graph with more nodes than a run may take', async () => {
    const nodes = Array.from({ length: 1_000 }, (_, i) => ({ id: `n${i}`, key: 'transform', options: {}, next: i < 999 ? `n${i + 1}` : undefined }));
    const result = await runFlow({ nodes } as FlowGraph, {});
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/nodes/);
    expect(Object.keys(result.steps)).toHaveLength(0);
  });

  it('stops a run without a caller deadline at the platform deadline', async () => {
    vi.useFakeTimers();
    // Active work (not `sleep`): each node holds the worker one minute.
    registerHandler('test:busy-minute', (ctx) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ done: true }), 60_000);
      (ctx.env['_signal'] as AbortSignal).addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    }));
    const nodes = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, key: 'test:busy-minute', next: i < 19 ? `s${i + 1}` : undefined }));
    const pending = runFlow({ nodes } as FlowGraph, {});
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const result = await pending;
    expect(result.status).toBe('error');
    // 20 one-minute nodes would hold the worker 20 minutes; the budget is 5.
    expect(Object.keys(result.steps).filter((k) => k.startsWith('s') && !(result.steps[k] as { error?: string })?.error).length).toBeLessThanOrEqual(5);
  });
});

describe('extension bundle verification fetch', () => {
  const meta = { bundleUrl: 'https://93.184.216.34/b.js', bundleSha256: 'aa', signature: 's', publisherKeyId: 'k', signatureAlg: 'ed25519' };

  it('does not follow redirects, has a timeout and does not buffer an unbounded body', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
        if (pulled > 1_000) controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(endless, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const verifier = new ExtensionVerifierService({} as never, {} as never);
    const result = await verifier.verifyByMetadata('x', meta as never);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('bundle-unavailable');
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // 1 000 MiB would have been buffered; the cap stops well before.
    expect(pulled).toBeLessThan(40);
  });

  it.each([
    ['an HTTP error', async () => new Response('busy', { status: 503 })],
    ['a network failure', async () => { throw new TypeError('fetch failed'); }],
  ])('reports %s as an unavailable bundle, not a bad signature', async (_name, impl) => {
    vi.stubGlobal('fetch', vi.fn(impl));
    const result = await new ExtensionVerifierService({} as never, {} as never).verifyByMetadata('x', meta as never);
    expect(result).toMatchObject({ ok: false, reason: 'bundle-unavailable', isOfficial: false });
  });
});
