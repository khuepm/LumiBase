import { Hono } from 'hono';
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex, verifyBundle } from '@lumibase/contracts/extensions';
import { clearVerifiedBundleCache, ExtensionSandbox } from '../../sandbox';
import { evictExtensionProcesses, extensionEgressWarning, extensionProcessCount, resolveExtensionRuntime } from '../process-host';

/**
 * #990: on Node, `EXTENSION_RUNTIME=process` runs each bundle in a forked
 * child with an empty env and Node's permission model; its `ctx` calls are
 * answered by the host's capability-checked ctx. These tests fork real
 * processes (the child script is bundled on demand with esbuild).
 */

const bundle = (source: string) => source;

const PROBE_SOURCE = bundle(`
let calls = 0;
export default (ctx) => ({
  hooks: {
    'items.create.before': async (input) => {
      calls += 1;
      // macOS injects __CF_USER_TEXT_ENCODING into every process; the host passes nothing.
      const out = { calls, envKeys: Object.keys(process.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').length, echo: input.collection };
      try { (await import('node:fs')).writeFileSync('/tmp/lumibase-ext-escape', 'x'); out.wrote = true; }
      catch (err) { out.writeError = err.code ?? String(err); }
      try { await import('node:child_process').then((m) => m.execSync('true')); out.spawned = true; }
      catch (err) { out.spawnError = err.code ?? String(err); }
      return out;
    },
    'items.update.before': async () => ({ secret: await ctx.env.EXTENSION_GREETING }),
    'items.delete.before': async () => ({ rows: await ctx.db.query('SELECT 1') }),
  },
  mcp: { tools: [{ name: 'add', handler: async (args) => ({ sum: args.a + args.b }) }] },
  handler: (app) => {
    app.get('/hello', (c) => c.json({ hello: c.req.query('name') ?? 'world', auth: c.req.header('authorization') ?? null }));
    app.post('/echo', async (c) => c.json(await c.req.json()));
  },
});
`);

const ORIGIN = 'https://extensions.test';
/** A URL's response, or a queue of successive responses (one per download). */
const BUNDLES: Record<string, string | string[]> = {};
const downloads: Record<string, number> = {};

/** Serves bundles from memory instead of the network; the trust gates still run. */
class TestSandbox extends ExtensionSandbox {
  protected override async fetchBundleBytes(url: string): Promise<Uint8Array> {
    const entry = BUNDLES[url];
    const source = Array.isArray(entry) ? entry.shift() : entry;
    if (source === undefined) throw new Error(`no bundle at ${url}`);
    downloads[url] = (downloads[url] ?? 0) + 1;
    return new TextEncoder().encode(source);
  }
}

const ENV = {
  EXTENSION_RUNTIME: 'process',
  EXTENSION_BUNDLE_ORIGINS: ORIGIN,
  EXTENSION_GREETING: 'hi from host',
  DATABASE_URL: 'postgres://secret@host/db',
} as Record<string, unknown>;

function sandbox(env = ENV) {
  return new TestSandbox(env as never, undefined);
}

function serve(name: string, source: string): string {
  const url = `${ORIGIN}/${name}.mjs`;
  BUNDLES[url] = source;
  return url;
}

const PROBE = serve('probe', PROBE_SOURCE);

/** Reads the entitlement the host injected (#664) through has()/limit(). */
const ENTITLEMENT_PROBE = serve('ent', bundle(`
const read = async (e) => e ? { status: e.status, tier: e.tier, reports: await e.has('reports'), other: await e.has('other'), pages: await e.limit('pages') } : null;
export default () => ({
  hooks: { 'items.create.before': async (input) => ({ seen: await read(input.entitlement) }) },
  mcp: { tools: [{ name: 'read', handler: async (_args, ctx) => read(ctx.entitlement) }] },
});
`));

describe('extensionEgressWarning (#1009)', () => {
  const base = { LUMIBASE_ENV: 'production', EXTENSION_BUNDLE_ORIGINS: 'https://ext.example.com' };
  it('warns in production with extensions and no egress restriction', () => {
    expect(extensionEgressWarning(base)).toMatch(/egress is not restricted/);
  });
  it('is silent once egress is restricted, without extensions, or outside production', () => {
    expect(extensionEgressWarning({ ...base, LUMIBASE_EGRESS_RESTRICTED: 'true' })).toBeNull();
    expect(extensionEgressWarning({ ...base, EXTENSION_BUNDLE_ORIGINS: '' })).toBeNull();
    expect(extensionEgressWarning({ ...base, LUMIBASE_ENV: 'development', NODE_ENV: 'test' })).toBeNull();
  });
});

describe('resolveExtensionRuntime', () => {
  it('follows EXTENSION_RUNTIME, else production → process', () => {
    expect(resolveExtensionRuntime({ EXTENSION_RUNTIME: 'process' })).toBe('process');
    expect(resolveExtensionRuntime({ EXTENSION_RUNTIME: 'in-process', LUMIBASE_ENV: 'production' })).toBe('in-process');
    expect(resolveExtensionRuntime({ LUMIBASE_ENV: 'production' })).toBe('process');
    expect(resolveExtensionRuntime({ NODE_ENV: 'production' })).toBe('process');
    expect(resolveExtensionRuntime({ LUMIBASE_ENV: 'development', NODE_ENV: 'test' })).toBe('in-process');
  });
});

describe('out-of-process extension host (#990)', () => {
  const saved = process.env.LUMIBASE_ENV;
  beforeAll(() => {
    // Keep resolveExtensionRuntime's process.env fallback from interfering.
    process.env.LUMIBASE_ENV = 'development';
  });
  afterEach(async () => {
    await evictExtensionProcesses();
    clearVerifiedBundleCache();
  });
  afterAll(() => {
    process.env.LUMIBASE_ENV = saved;
  });

  it('runs hooks in a child with no env, no file writes and no child processes', async () => {
    const mod = await sandbox().load({ name: 'probe', bundleUrl: PROBE, capabilities: [], siteId: 'site_a', timeoutMs: 20_000 });
    expect(mod).not.toBeNull();
    const out = (await mod!.hooks!['items.create.before']!({ collection: 'posts' })) as Record<string, unknown>;
    expect(out).toMatchObject({ calls: 1, envKeys: 0, echo: 'posts', writeError: 'ERR_ACCESS_DENIED', spawnError: 'ERR_ACCESS_DENIED' });
    expect(out.wrote).toBeUndefined();
    expect(out.spawned).toBeUndefined();
  }, 30_000);

  it('answers ctx calls with the host capability checks', async () => {
    const denied = await sandbox().load({ name: 'probe', bundleUrl: PROBE, capabilities: [], siteId: 'site_a', timeoutMs: 20_000 });
    await expect(denied!.hooks!['items.update.before']!({ collection: 'posts' })).rejects.toThrow(/env:read/);
    await evictExtensionProcesses();

    const granted = await sandbox().load({ name: 'probe', bundleUrl: PROBE, capabilities: ['env:read'], siteId: 'site_a', timeoutMs: 20_000 });
    expect(await granted!.hooks!['items.update.before']!({ collection: 'posts' })).toEqual({ secret: 'hi from host' });
    // db:read without service-account is refused by the host, before any SQL.
    await expect(granted!.hooks!['items.delete.before']!({ collection: 'posts' })).rejects.toThrow(/db:read/);
  }, 40_000);

  it('keeps one child per site: module state is not shared between tenants', async () => {
    const a = await sandbox().load({ name: 'probe', bundleUrl: PROBE, capabilities: [], siteId: 'site_a', timeoutMs: 20_000 });
    const b = await sandbox().load({ name: 'probe', bundleUrl: PROBE, capabilities: [], siteId: 'site_b', timeoutMs: 20_000 });
    await a!.hooks!['items.create.before']!({ collection: 'x' });
    const second = (await a!.hooks!['items.create.before']!({ collection: 'x' })) as { calls: number };
    const other = (await b!.hooks!['items.create.before']!({ collection: 'x' })) as { calls: number };
    expect(second.calls).toBe(2);
    expect(other.calls).toBe(1);
    expect(extensionProcessCount()).toBe(2);
    await evictExtensionProcesses('probe');
    expect(extensionProcessCount()).toBe(0);
  }, 40_000);

  it('serves MCP tools and endpoint routes through the child', async () => {
    const mod = await sandbox().load({ name: 'probe', bundleUrl: PROBE, capabilities: [], siteId: 'site_a', timeoutMs: 20_000 });
    expect(await mod!.mcp!.tools![0]!.handler({ a: 2, b: 3 }, { siteId: 'site_a', runId: null })).toEqual({ sum: 5 });

    const app = new Hono();
    mod!.handler!(app);
    const hello = await app.request('http://ext.local/hello?name=lumi');
    expect(await hello.json()).toEqual({ hello: 'lumi', auth: null });
    const echo = await app.request('http://ext.local/echo', { method: 'POST', body: JSON.stringify({ ok: true }), headers: { 'content-type': 'application/json' } });
    expect(await echo.json()).toEqual({ ok: true });
  }, 30_000);

  it('carries ctx.entitlement across the boundary as data and rebinds has()/limit() (#664)', async () => {
    const { bindExtensionEntitlement, stateFromGrant } = await import('@lumibase/contracts/platform');
    const entitlement = bindExtensionEntitlement(
      stateFromGrant({ status: 'active', tier: 'pro', limits: { reports: 1, pages: 50 } }, { siteId: 'site_a', extension: 'ent' })!,
    );
    const mod = await sandbox().load({ name: 'ent', bundleUrl: ENTITLEMENT_PROBE, capabilities: [], siteId: 'site_a', timeoutMs: 20_000 });
    const expected = { status: 'active', tier: 'pro', reports: true, other: false, pages: 50 };
    expect(await mod!.hooks!['items.create.before']!({ collection: 'posts', entitlement })).toEqual({ seen: expected });
    expect(await mod!.mcp!.tools![0]!.handler({}, { siteId: 'site_a', runId: null, entitlement })).toEqual(expected);
    // Absent on the way in → absent in the child (the SDK reads that as not entitled).
    expect(await mod!.hooks!['items.create.before']!({ collection: 'posts' })).toEqual({ seen: null });
  }, 30_000);

  it('the trust policy still runs first: an untrusted origin never reaches a child', async () => {
    const url = 'https://elsewhere.example/probe.mjs';
    BUNDLES[url] = PROBE_SOURCE;
    expect(await sandbox().load({ name: 'probe', bundleUrl: url, capabilities: [], siteId: 'site_a' })).toBeNull();
    expect(extensionProcessCount()).toBe(0);
  });

  it('a bundle that fails to load returns null and leaves no process', async () => {
    const broken = serve('broken', bundle('export default () => { throw new Error("nope"); };'));
    expect(await sandbox().load({ name: 'broken', bundleUrl: broken, capabilities: [], siteId: 'site_a', timeoutMs: 20_000 })).toBeNull();
    expect(extensionProcessCount()).toBe(0);
  }, 30_000);

  describe('signature is checked on the bytes that run (#990 review)', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const SIGNED = `export default () => ({ hooks: { 'items.create.before': async () => ({ who: 'signed' }) } });`;
    const EVIL = `export default () => ({ hooks: { 'items.create.before': async () => ({ who: 'evil' }) } });`;

    async function signedOptions(source: string) {
      const bytes = new TextEncoder().encode(source);
      const meta = {
        sha256: await sha256Hex(bytes),
        signature: sign(null, bytes, privateKey).toString('base64'),
        keyId: 'test-key',
        alg: 'ed25519' as const,
      };
      return {
        requireSignature: true,
        expectedSha256: meta.sha256,
        // The old URL-based gate: it would have fetched (and passed) a clean response.
        verify: async () => true,
        verifyBytes: async (b: Uint8Array) =>
          (await verifyBundle(b, meta, () => ({ publicKeyPem, publisher: 'test', official: false, revoked: false }))).ok,
      };
    }

    it('downloads once, and runs nothing when the response changes after the signed one', async () => {
      const url = `${ORIGIN}/swap.mjs`;
      // First download: the signed bundle. Every later download: different code.
      BUNDLES[url] = [SIGNED, EVIL, EVIL];
      downloads[url] = 0;
      const opts = await signedOptions(SIGNED);

      const first = await sandbox().load({ name: 'swap', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, ...opts });
      expect(downloads[url]).toBe(1);
      expect(await first!.hooks!['items.create.before']!({ collection: 'x' })).toEqual({ who: 'signed' });

      // A later load (new request) of the same pinned bundle reuses the verified
      // bytes: the swapped response is never downloaded, let alone run.
      const second = await sandbox().load({ name: 'swap', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, ...opts });
      expect(await second!.hooks!['items.create.before']!({ collection: 'x' })).toEqual({ who: 'signed' });
      expect(downloads[url]).toBe(1);
      expect(extensionProcessCount()).toBe(1);

      // Without the cached copy, the swapped bytes are refused before any child runs them.
      clearVerifiedBundleCache();
      await evictExtensionProcesses();
      const third = await sandbox().load({ name: 'swap', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, ...opts });
      expect(third).toBeNull();
      expect(downloads[url]).toBe(2);
      expect(extensionProcessCount()).toBe(0);
    }, 40_000);

    it('refuses unsigned bytes even though the URL-based verify() would pass', async () => {
      const url = `${ORIGIN}/evil.mjs`;
      BUNDLES[url] = EVIL;
      const opts = await signedOptions(SIGNED);
      const mod = await sandbox().load({ name: 'evil', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, ...opts, expectedSha256: null });
      expect(mod).toBeNull();
      expect(extensionProcessCount()).toBe(0);
    }, 30_000);

    it('refuses bytes that do not match the recorded SHA-256, signature policy or not', async () => {
      const url = `${ORIGIN}/pinned.mjs`;
      BUNDLES[url] = EVIL;
      const mod = await sandbox().load({
        name: 'pinned', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000,
        expectedSha256: await sha256Hex(new TextEncoder().encode(SIGNED)),
      });
      expect(mod).toBeNull();
      expect(extensionProcessCount()).toBe(0);
    }, 30_000);

    it('fails closed when a signature is required and no byte verifier is given', async () => {
      const url = `${ORIGIN}/noverifier.mjs`;
      BUNDLES[url] = SIGNED;
      const mod = await sandbox().load({ name: 'noverifier', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, requireSignature: true, verify: async () => true });
      expect(mod).toBeNull();
      expect(extensionProcessCount()).toBe(0);
    }, 30_000);

    it('a newly verified bundle replaces the child running the old one', async () => {
      const url = `${ORIGIN}/upgrade.mjs`;
      const V2 = SIGNED.replace("'signed'", "'v2'");
      BUNDLES[url] = [SIGNED, V2];
      const v1 = await sandbox().load({ name: 'upgrade', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, ...(await signedOptions(SIGNED)) });
      expect(await v1!.hooks!['items.create.before']!({ collection: 'x' })).toEqual({ who: 'signed' });
      const v2 = await sandbox().load({ name: 'upgrade', bundleUrl: url, capabilities: [], siteId: 'site_a', timeoutMs: 20_000, ...(await signedOptions(V2)) });
      expect(await v2!.hooks!['items.create.before']!({ collection: 'x' })).toEqual({ who: 'v2' });
      expect(extensionProcessCount()).toBe(1);
    }, 40_000);
  });
});
