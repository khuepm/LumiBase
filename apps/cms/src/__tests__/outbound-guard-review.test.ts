import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PinnedOutboundTransport } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import * as ssrfGuard from '../services/ssrf-guard';
import {
  configureOutboundGuard,
  guardedFetch,
  parseOutboundAllowlist,
  resolveAndValidateOutboundUrl,
  validateOutboundUrl,
} from '../services/ssrf-guard';
import { getHandler, registerHandler, runFlow, type FlowGraph } from '../services/flow-service';
import { ExtensionVerifierService } from '../services/extension-verifier';
import { ExtensionSandbox } from '../extensions/sandbox';
import { ctxDispatcher } from '../extensions/host/process-host';
import { loadSiteExtensionMcp } from '../extensions/mcp-extension-tools';

/**
 * Review findings on the outbound bounds (B2 DNS rebinding, B3 operator
 * allowlist, trailing dots, IPv6 transition forms, redirects, the run
 * deadline, the extension fetch paths). Every `fetch` is a stub and every
 * resolver is fake; nothing leaves the process.
 */

afterEach(() => {
  // Optional call: lets this file run against a guard without the wiring (before/after evidence).
  (ssrfGuard as { configureOutboundGuard?: typeof configureOutboundGuard }).configureOutboundGuard?.({});
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A transport that records the address it was told to connect to. */
function fakeTransport(answers: string[][] | (() => Promise<string[]>)) {
  const connects: { url: string; address: string; addresses: readonly string[]; init: RequestInit }[] = [];
  let calls = 0;
  const resolve = vi.fn(async () => {
    if (typeof answers === 'function') return answers();
    return answers[Math.min(calls++, answers.length - 1)]!;
  });
  const transport: PinnedOutboundTransport = {
    resolve,
    fetch: vi.fn(async (url: URL, init: RequestInit, addresses: readonly string[]) => {
      connects.push({ url: url.href, address: addresses[0]!, addresses, init });
      return new Response('pinned', { status: 200 });
    }),
  };
  return { transport, connects, resolve };
}

describe('B2: DNS rebinding on Node (fail closed, connect to the vetted address)', () => {
  it('refuses a hostname whose resolution fails', async () => {
    const verdict = await resolveAndValidateOutboundUrl('https://down.example/', { resolve: async () => { throw new Error('ENOTFOUND'); } });
    expect(verdict.allowed).toBe(false);
  });

  it('refuses a hostname that resolves to no address', async () => {
    const verdict = await resolveAndValidateOutboundUrl('https://empty.example/', { resolve: async () => [] });
    expect(verdict.allowed).toBe(false);
  });

  it('check-then-different-answer: connects to the address it checked, never re-resolves', async () => {
    // A rebinding DNS server: public on the first answer, metadata afterwards.
    const { transport, connects, resolve } = fakeTransport([['93.184.216.34'], ['169.254.169.254']]);
    configureOutboundGuard({ transport });
    const globalFetch = vi.fn(async () => new Response('re-resolved'));
    vi.stubGlobal('fetch', globalFetch);
    const res = await guardedFetch('https://rebind.example/data');
    expect(await res.text()).toBe('pinned');
    expect(connects).toEqual([expect.objectContaining({ url: 'https://rebind.example/data', addresses: ['93.184.216.34'] })]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('with the runtime transport, a resolver failure refuses the request', async () => {
    const { transport, connects } = fakeTransport(async () => { throw new Error('SERVFAIL'); });
    configureOutboundGuard({ transport });
    await expect(guardedFetch('https://down.example/')).rejects.toThrow(/could not be resolved/);
    expect(connects).toHaveLength(0);
  });

  it('the flow http op and the extension verifier use the pinned transport', async () => {
    const { transport, connects } = fakeTransport([['93.184.216.34']]);
    configureOutboundGuard({ transport });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unpinned')));
    const out = (await getHandler('http')!({ input: {}, steps: {}, env: {} }, { url: 'https://hooks.example/x' }, { id: 'n', key: 'http' })) as { body: string };
    expect(out.body).toBe('pinned');
    const verifier = new ExtensionVerifierService({} as never, {} as never);
    await verifier.verifyByMetadata('x', { bundleUrl: 'https://cdn.example/b.js', bundleSha256: 'aa', signature: 's', publisherKeyId: 'k', signatureAlg: 'ed25519' } as never);
    expect(connects.map((c) => [c.url, c.address])).toEqual([
      ['https://hooks.example/x', '93.184.216.34'],
      ['https://cdn.example/b.js', '93.184.216.34'],
    ]);
  });
});

describe('B3: operator allowlist (OUTBOUND_ALLOW_PRIVATE_HOSTS)', () => {
  it('parses hosts, *.suffix, IPs and CIDRs, and refuses a malformed entry', () => {
    const allow = parseOutboundAllowlist('n8n, *.svc.cluster.local 100.64.0.0/10,10.1.2.3 fd00::/8');
    expect([...allow.hosts]).toEqual(['n8n']);
    expect(allow.suffixes).toEqual(['.svc.cluster.local']);
    expect(allow.cidrs).toHaveLength(3);
    expect(() => parseOutboundAllowlist('10.0.0.0/33')).toThrow(/OUTBOUND_ALLOW_PRIVATE_HOSTS/);
    expect(() => parseOutboundAllowlist('http://n8n:5678')).toThrow(/OUTBOUND_ALLOW_PRIVATE_HOSTS/);
    expect(parseOutboundAllowlist('').cidrs).toHaveLength(0);
  });

  it('an allowlisted internal hostname that resolves to a private address is reachable; others are not', async () => {
    const { transport, connects } = fakeTransport([['172.18.0.5']]);
    configureOutboundGuard({ transport, allowPrivateHosts: 'n8n,*.svc.cluster.local' });
    await expect(guardedFetch('http://n8n:5678/webhook/abc', { method: 'POST' })).resolves.toBeInstanceOf(Response);
    await expect(guardedFetch('http://api.default.svc.cluster.local/')).resolves.toBeInstanceOf(Response);
    await expect(guardedFetch('http://postgres:5432/')).rejects.toThrow(/private/);
    expect(connects.map((c) => c.address)).toEqual(['172.18.0.5', '172.18.0.5']);
  });

  it('a CIDR entry opens CGNAT / Tailscale literals and answers, never the metadata addresses', async () => {
    const { transport } = fakeTransport([['100.101.2.3']]);
    configureOutboundGuard({ transport, allowPrivateHosts: '100.64.0.0/10,169.254.0.0/16' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
    expect(validateOutboundUrl('http://100.101.2.3/').allowed).toBe(true);
    expect(validateOutboundUrl('http://[::ffff:100.101.2.3]/').allowed).toBe(true);
    await expect(guardedFetch('http://tail.example/')).resolves.toBeInstanceOf(Response);
    // Alibaba (100.100.100.200) and AWS/GCP/Azure (169.254.169.254) metadata stay refused.
    expect(validateOutboundUrl('http://100.100.100.200/').allowed).toBe(false);
    expect(validateOutboundUrl('http://169.254.169.254/').allowed).toBe(false);
    expect(validateOutboundUrl('http://[::ffff:169.254.169.254]/').allowed).toBe(false);
    expect(validateOutboundUrl('http://metadata.google.internal/').allowed).toBe(false);
    // Outside the listed range: still refused.
    expect(validateOutboundUrl('http://10.0.0.5/').allowed).toBe(false);
  });

  it('default (empty) allowlist: nothing private is opened', () => {
    expect(validateOutboundUrl('http://100.101.2.3/').allowed).toBe(false);
  });
});

describe('trailing-dot hostnames', () => {
  it.each(['http://localhost./', 'http://foo.localhost./', 'http://metadata.google.internal./', 'http://LOCALHOST../'])('refuses %s', (url) => {
    expect(validateOutboundUrl(url).allowed).toBe(false);
  });
});

describe('IPv6 transition forms', () => {
  it.each([
    'http://[2002:a9fe:a9fe::1]/', // 6to4 of 169.254.169.254
    'http://[2002:7f00:1::]/', // 6to4 of 127.0.0.1
    'http://[2002:0a00:0005::]/', // 6to4 of 10.0.0.5
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', // Teredo (refused whole)
    'http://[64:ff9b:1::a00:5]/', // local-use NAT64 64:ff9b:1::/48
  ])('refuses %s', (url) => {
    expect(validateOutboundUrl(url).allowed).toBe(false);
  });

  it('positive control: 6to4 of a public address and global unicast pass', () => {
    expect(validateOutboundUrl('http://[2002:808:808::1]/').allowed).toBe(true);
    expect(validateOutboundUrl('http://[2001:4860:4860::8888]/').allowed).toBe(true);
  });
});

describe('flow http op redirects', () => {
  const http = getHandler('http')!;
  const ctx = () => ({ input: {}, steps: {}, env: {} });

  it('follows a redirect to a public origin, without Authorization, and returns the final answer', async () => {
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) =>
      String(url).startsWith('https://93.184.216.34/')
        ? new Response(null, { status: 302, headers: { location: 'https://93.184.216.35/final' } })
        : new Response('final', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const out = (await http(ctx(), {
      url: 'https://93.184.216.34/start',
      headers: { authorization: 'Bearer s3cret', 'x-api-key': 'k', accept: 'application/json' },
    }, { id: 'n', key: 'http' })) as { status: number; body: string };
    expect(out).toMatchObject({ status: 200, body: 'final' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = new Headers(fetchMock.mock.calls[1]![1]!.headers);
    expect(second.get('authorization')).toBeNull();
    // Round 2: as in native fetch, only Authorization / Cookie / Proxy-Authorization
    // are dropped cross-site; other caller headers (HMAC, API keys) follow.
    expect(second.get('x-api-key')).toBe('k');
    expect(second.get('accept')).toBe('application/json');
  });

  it('keeps headers on a same-origin hop; 303 after POST becomes a GET without a body', async () => {
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) =>
      String(url).endsWith('/start')
        ? new Response(null, { status: 303, headers: { location: '/done' } })
        : new Response('done', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await http(ctx(), { url: 'https://93.184.216.34/start', method: 'POST', body: { a: 1 }, headers: { authorization: 'Bearer s' } }, { id: 'n', key: 'http' });
    const init = fetchMock.mock.calls[1]![1]!;
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer s');
  });

  it('stops after 5 hops', async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: `https://93.184.216.34/${++n}` } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(http(ctx(), { url: 'https://93.184.216.34/0' }, { id: 'n', key: 'http' })).rejects.toThrow(/Too many redirects/);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});

describe('flow run deadline counts active execution only', () => {
  it('a flow of long sleeps completes', async () => {
    vi.useFakeTimers();
    const nodes = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, key: 'sleep', options: { ms: 60_000 }, next: i < 19 ? `s${i + 1}` : undefined }));
    const pending = runFlow({ nodes } as FlowGraph, {});
    await vi.advanceTimersByTimeAsync(20 * 60_000 + 1_000);
    const result = await pending;
    expect(result.status).toBe('success');
    expect(Object.keys(result.steps).filter((k) => k.startsWith('s'))).toHaveLength(20);
  });

  it('FLOW_RUN_MAX_ACTIVE_MS sets the active budget', async () => {
    vi.useFakeTimers();
    registerHandler('test:busy-2s', (c) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ done: true }), 2_000);
      (c.env['_signal'] as AbortSignal).addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    }));
    const pending = runFlow({ nodes: [{ id: 'b', key: 'test:busy-2s' }] }, {}, { processEnv: { FLOW_RUN_MAX_ACTIVE_MS: '1000' } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await pending).status).toBe('error');
  });
});

declare global {
  // eslint-disable-next-line no-var
  var __reviewExtensionCtx: Record<string, unknown> | undefined;
}

async function loadCtx(capabilities: string[]) {
  globalThis.__reviewExtensionCtx = undefined;
  const sandbox = new ExtensionSandbox({});
  vi.spyOn(sandbox as unknown as { isTrustedBundleUrl: (url: string) => boolean }, 'isTrustedBundleUrl').mockReturnValue(true);
  const source = 'export default (ctx) => { globalThis.__reviewExtensionCtx = ctx; return {}; }';
  const name = `review_${capabilities.join('_')}_${Math.random().toString(36).slice(2)}`;
  await sandbox.load({ name, bundleUrl: `data:text/javascript;charset=utf-8,${encodeURIComponent(`${source}\n//# sourceURL=${name}.js`)}`, capabilities });
  return globalThis.__reviewExtensionCtx! as { fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response> };
}

describe('extension ctx.fetch goes through the full guard', () => {
  it('checks resolved addresses (a public name that resolves inward is refused)', async () => {
    const { transport } = fakeTransport([['10.0.0.7']]);
    configureOutboundGuard({ transport });
    const fetchMock = vi.fn(async () => new Response('internal'));
    vi.stubGlobal('fetch', fetchMock);
    const ctx = await loadCtx(['http:fetch']);
    await expect(ctx.fetch('https://rebind.example/')).rejects.toThrow(/private/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to an internal address', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }));
    vi.stubGlobal('fetch', fetchMock);
    const ctx = await loadCtx(['http:fetch']);
    await expect(ctx.fetch('https://93.184.216.34/')).rejects.toThrow(/not allowed|blocked/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1].redirect).toBe('manual');
  });
});

function endless(chunkBytes: number, counter: { pulled: number }) {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      counter.pulled += 1;
      controller.enqueue(new Uint8Array(chunkBytes));
      if (counter.pulled > 2_000) controller.close();
    },
  });
}

describe('extension bodies are capped while streaming, with a deadline', () => {
  it('process host: ctx.fetch body is streamed with a cap, and the request has a signal', async () => {
    const counter = { pulled: 0 };
    let seen: RequestInit | undefined;
    const dispatch = ctxDispatcher({
      fetch: async (_url, init) => { seen = init; return new Response(endless(1024 * 1024, counter)); },
      items: {}, db: {}, kv: {}, env: {},
    });
    await expect(dispatch('fetch', ['https://93.184.216.34/', undefined])).rejects.toThrow(/too large/);
    expect(counter.pulled).toBeLessThan(20);
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it('sandbox bundle download: capped while streaming, with a timeout', async () => {
    const counter = { pulled: 0 };
    const fetchMock = vi.fn(async () => new Response(endless(1024 * 1024, counter)));
    vi.stubGlobal('fetch', fetchMock);
    class Probe extends ExtensionSandbox {
      download(url: string) { return this.fetchBundleBytes(url); }
    }
    await expect(new Probe({}).download('https://93.184.216.34/bundle.mjs')).rejects.toThrow(/larger than 5 MB/);
    expect(counter.pulled).toBeLessThan(20);
    expect((fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('MCP extension tool timeout aborts the in-flight fetch', () => {
  it('the ctx.fetch a timed-out tool started is aborted', async () => {
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      fetchSignal = init?.signal ?? undefined;
      fetchSignal?.addEventListener('abort', () => reject(fetchSignal!.reason), { once: true });
    })));
    const ctx = await loadCtx(['http:fetch']);
    const row = {
      id: 'e1', siteId: 's1', name: 'slow', key: 'slow', version: '1', type: 'hook', enabled: true,
      bundleUrl: 'https://cdn.example/slow.mjs', capabilities: ['mcp:tools', 'http:fetch'],
      manifest: { mcp: { tools: [{ name: 'slowCall', description: 'Slow', capability: 'notes:read', riskClass: 'read_only', inputSchema: { type: 'object', properties: {} } }] } },
    };
    const db = { select: () => ({ from: () => ({ where: async () => [row] }) }) } as unknown as Database;
    const mcp = await loadSiteExtensionMcp({
      db, siteId: 's1', timeoutMs: 50,
      loadModule: async () => ({ mcp: { tools: [{ name: 'slowCall', handler: async () => (await ctx.fetch('https://93.184.216.34/slow')).text() }] } }) as never,
    });
    await expect(mcp.tools[0]!.handler({}, { siteId: 's1', runId: null } as never)).rejects.toThrow(/EXTENSION_TOOL_TIMEOUT/);
    expect(fetchSignal?.aborted).toBe(true);
  });
});
