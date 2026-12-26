import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import type { AppEnv, AuthPrincipal } from '../../env';
import { createCollectionWriteMarker } from '../collection-write-marker';
import {
  READ_AFTER_HEADER,
  READ_PRIMARY_HEADER,
  replicaFailure,
  resetReadRouting,
  serveItemRead,
  withReadYourWrites,
} from '../read-routing';

const probe = vi.hoisted(() => ({ state: 'healthy', calls: 0, maxLagMs: 0, primary: undefined as unknown, replica: undefined as unknown }));
vi.mock('../replica-probe', () => ({
  probeReplica: async (deps: { maxLagMs: number; primary: unknown; replica: unknown }) => {
    probe.calls += 1;
    probe.maxLagMs = deps.maxLagMs;
    probe.primary = deps.primary;
    probe.replica = deps.replica;
    return { state: probe.state, lagMs: 0, checkedAt: Date.now() };
  },
}));
const admin = vi.hoisted(() => ({ value: false }));
vi.mock('../../middleware/site-admin', () => ({ isSiteAdmin: async () => admin.value }));

/** Workers KV: no strong reads. */
class KvLikeCache extends MemoryCacheProvider {
  override readonly strongReads = false as unknown as true;
}

const user = (userId: string) => ({ userId, roles: [], raw: {} }) as unknown as AuthPrincipal;

/** `fail(HANG)`: the replica never answers. */
const HANG = Symbol('hang');

function setup(opts: { cache?: CacheProvider; replica?: boolean; database?: object } = {}) {
  const cache = opts.cache ?? new MemoryCacheProvider();
  let failWith: unknown;
  const log: unknown[] = [];
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    const who = c.req.header('x-who');
    c.set('siteId', 'site-a');
    c.set('runtime', { cache, ...(opts.database ? { database: opts.database } : {}) } as never);
    c.set('db', { $client: () => {} } as never);
    if (opts.replica !== false) c.set('readDb', { $client: () => {} } as never);
    const ip = c.req.header('x-ip');
    if (ip) c.set('ip', ip);
    if (who === 'external') c.set('auth', { externalId: 'x', roles: [], raw: {} } as never);
    else if (who?.startsWith('lbk_')) {
      c.set('auth', { type: 'api_key', apiKeyId: who, apiKey: { prefix: who }, roles: [], raw: {} } as never);
    }
    else if (who) c.set('auth', user(who));
    await next();
    log.push(c.get('dbRead'));
  });
  app.use('*', withReadYourWrites());
  app.get('/', async (c) => {
    const served = await serveItemRead(
      c,
      async (readDb) => {
        if (readDb && failWith === HANG) return new Promise<never>(() => {});
        if (readDb && failWith) throw failWith;
        return readDb ? 'replica' : 'primary';
      },
      c.req.query('collection'),
    );
    return c.json({ served });
  });
  app.all('/write', (c) => c.json({}, 201));

  const read = async (who?: string, headers: Record<string, string> = {}, collection?: string) => {
    const res = await app.request(collection ? `/?collection=${collection}` : '/', { headers: { ...(who ? { 'x-who': who } : {}), ...headers } });
    const { served } = (await res.json()) as { served: string };
    return { served, readAfter: res.headers.get(READ_AFTER_HEADER) };
  };
  return {
    cache,
    log,
    read,
    /** The first read starts the probe; after it the verdict is known. */
    async ready() {
      expect((await read('warm-up')).served).toBe('primary');
      await vi.advanceTimersByTimeAsync(1);
    },
    write: (who?: string, method = 'PATCH', headers: Record<string, string> = {}) =>
      app.request('/write', { method, headers: { ...(who ? { 'x-who': who } : {}), ...headers } }),
    fail(err: unknown) {
      failWith = err;
    },
  };
}

describe('item read routing (#928)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    resetReadRouting();
    probe.state = 'healthy';
    probe.calls = 0;
    admin.value = false;
  });
  afterEach(() => vi.useRealTimers());

  it('without a replica nothing changes: no header, no decision, no probe', async () => {
    const t = setup({ replica: false });
    expect(await t.read('a')).toEqual({ served: 'primary', readAfter: null });
    expect((await t.write('a')).headers.get(READ_AFTER_HEADER)).toBeNull();
    expect(t.log).toEqual([undefined, undefined]);
    expect(probe.calls).toBe(0);
  });

  it('uses the primary until a probe has answered, then the replica', async () => {
    const t = setup();
    await t.ready();
    expect((await t.read('a')).served).toBe('replica');
    expect(t.log).toEqual([
      { connection: 'primary', reason: 'replica_unknown' },
      { connection: 'replica', reason: 'healthy' },
    ]);
  });

  it('keeps the writer on the primary for the window, and only the writer', async () => {
    const t = setup();
    await t.ready();
    await t.write('a');
    expect((await t.read('a')).served).toBe('primary');
    expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'recent_write' });
    expect((await t.read('b')).served).toBe('replica');
    expect((await t.read()).served).toBe('replica');

    await vi.advanceTimersByTimeAsync(14_000);
    await t.read('b');
    await vi.advanceTimersByTimeAsync(1);
    expect((await t.read('a')).served).toBe('primary');
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await t.read('a')).served).toBe('replica');
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s opens the window', async (method) => {
    const t = setup();
    await t.ready();
    await t.write('a', method);
    expect((await t.read('a')).served).toBe('primary');
  });

  it('a verdict that is too old is not used', async () => {
    const t = setup();
    await t.ready();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await t.read('a')).served).toBe('primary');
    expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'replica_unknown' });
  });

  it('an unhealthy replica is not used', async () => {
    probe.state = 'lagging';
    const t = setup();
    await t.ready();
    expect((await t.read('a')).served).toBe('primary');
    expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'replica_unhealthy' });
  });

  it('a primary that does not answer the probe is named as the reason, not the replica', async () => {
    probe.state = 'primary-unreachable';
    const t = setup();
    await t.ready();
    expect((await t.read('a')).served).toBe('primary');
    expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'primary_unreachable' });
  });

  it('probes on the connections kept for it, not on the pools that serve requests', async () => {
    const primaryProbe = () => {};
    const replicaProbe = () => {};
    const t = setup({
      database: { hasReadConnection: () => true, getProbeConnection: () => primaryProbe, getReadProbeConnection: () => replicaProbe },
    });
    await t.ready();
    expect(probe.primary).toBe(primaryProbe);
    expect(probe.replica).toBe(replicaProbe);
  });

  it('a replica that fell behind must catch up well inside the limit before it is used again', async () => {
    probe.state = 'lagging';
    const t = setup();
    await t.ready();
    expect(probe.maxLagMs).toBe(5_000);
    await vi.advanceTimersByTimeAsync(3_000);
    probe.state = 'healthy';
    await t.read('a');
    await vi.advanceTimersByTimeAsync(1);
    expect(probe.maxLagMs).toBe(2_500);
    expect((await t.read('a')).served).toBe('replica');
  });

  it('the override header works for administrators only', async () => {
    const t = setup();
    await t.ready();
    expect((await t.read('a', { [READ_PRIMARY_HEADER]: '1' })).served).toBe('replica');
    admin.value = true;
    expect((await t.read('a', { [READ_PRIMARY_HEADER]: '1' })).served).toBe('primary');
    expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'override' });
  });

  it('a signed-in principal without a stable id always reads the primary', async () => {
    const t = setup();
    await t.ready();
    expect((await t.read('external')).served).toBe('primary');
  });

  describe('a publishable key, which every visitor of the site sends', () => {
    const KEY = 'lbk_pub_site';

    it('one visitor\'s write keeps that visitor on the primary and nobody else', async () => {
      const t = setup();
      await t.ready();
      await t.write(KEY, 'POST', { 'x-ip': '203.0.113.7' });
      expect((await t.read(KEY, { 'x-ip': '203.0.113.7' })).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'recent_write' });
      expect((await t.read(KEY, { 'x-ip': '198.51.100.2' })).served).toBe('replica');
      expect((await t.read(KEY)).served).toBe('replica');
    });

    it('the mark does not hold the client address', async () => {
      const t = setup();
      const set = vi.spyOn(t.cache, 'set');
      await t.write(KEY, 'POST', { 'x-ip': '203.0.113.7' });
      expect(set).toHaveBeenCalledTimes(1);
      expect(String(set.mock.calls[0]![0])).toMatch(/^db:ryw:key:lbk_pub_site:[0-9a-f]{16}$/);
    });

    it('a secret key is one party: its write covers its reads from any address', async () => {
      const t = setup();
      await t.ready();
      await t.write('lbk_live_server', 'POST', { 'x-ip': '203.0.113.7' });
      expect((await t.read('lbk_live_server', { 'x-ip': '198.51.100.2' })).served).toBe('primary');
    });
  });

  describe('the X-LumiBase-Read-After request header', () => {
    it('is believed up to the window the server could have issued, and not beyond', async () => {
      const t = setup();
      await t.ready();
      const now = Date.now();
      expect((await t.read(undefined, { [READ_AFTER_HEADER]: String(now + 15_000) })).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'recent_write' });
      // A client that builds the value with a clock a few minutes ahead still gets the primary.
      expect((await t.read(undefined, { [READ_AFTER_HEADER]: String(now + 15_000 + 240_000) })).served).toBe('primary');
      // A value no server issued does not keep the caller on the primary for ever.
      for (const value of ['999999999999999', String(now + 86_400_000), String(now + 15_000 + 300_001)]) {
        expect((await t.read(undefined, { [READ_AFTER_HEADER]: value })).served).toBe('replica');
      }
    });

    it('on a cache without strong reads, a signed-in client with an impossible value reads the primary', async () => {
      const t = setup({ cache: new KvLikeCache() });
      await t.ready();
      expect((await t.read('a', { [READ_AFTER_HEADER]: '999999999999999' })).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'no_marker' });
    });
  });

  it('when a write cannot be recorded, this process stops using the replica for the window', async () => {
    const cache = new MemoryCacheProvider();
    const t = setup({ cache });
    await t.ready();
    vi.spyOn(cache, 'set').mockResolvedValue(undefined); // fails soft, like Redis
    expect((await t.write('a')).status).toBe(201);
    expect((await t.read('b')).served).toBe('primary');
    expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'marker_unavailable' });
  });

  it('when the marker cannot be read, the read uses the primary', async () => {
    const cache = new MemoryCacheProvider();
    const t = setup({ cache });
    await t.ready();
    vi.spyOn(cache, 'getEntry').mockResolvedValue({ state: 'unavailable' });
    expect((await t.read('a')).served).toBe('primary');
  });

  describe('after a write to the collection (ADR-872)', () => {
    const marker = (cache: CacheProvider, siteId = 'site-a') => createCollectionWriteMarker({ cache, siteId });

    it('every reader of that collection uses the primary for the window, signed in or not', async () => {
      const t = setup();
      await t.ready();
      await marker(t.cache).mark('articles');
      expect((await t.read('b', {}, 'articles')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'collection_write' });
      expect((await t.read(undefined, {}, 'articles')).served).toBe('primary');

      await vi.advanceTimersByTimeAsync(14_000);
      await t.read('b');
      await vi.advanceTimersByTimeAsync(1);
      expect((await t.read('b', {}, 'articles')).served).toBe('primary');
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await t.read('b', {}, 'articles')).served).toBe('replica');
    });

    it('another collection and another site keep the replica', async () => {
      const t = setup();
      await t.ready();
      await marker(t.cache).mark('articles');
      await marker(t.cache, 'site-b').mark('pages');
      expect((await t.read('b', {}, 'pages')).served).toBe('replica');
    });

    it('a bulk write stores the mark once, and again once it would age', async () => {
      const t = setup();
      const set = vi.spyOn(t.cache, 'set');
      const m = marker(t.cache);
      for (let i = 0; i < 50; i += 1) await m.mark('articles');
      expect(set).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await m.mark('articles');
      expect(set).toHaveBeenCalledTimes(2);
    });

    it('when the mark cannot be stored, this process stops using the replica for the window', async () => {
      const t = setup();
      await t.ready();
      vi.spyOn(t.cache, 'set').mockResolvedValue(undefined); // fails soft, like Redis
      await marker(t.cache).mark('articles');
      expect((await t.read('b', {}, 'pages')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'marker_unavailable' });
    });

    it('when the mark cannot be read, the read uses the primary', async () => {
      const t = setup();
      await t.ready();
      vi.spyOn(t.cache, 'getEntry').mockResolvedValue({ state: 'unavailable' });
      expect((await t.read(undefined, {}, 'articles')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'marker_unavailable' });
    });

    it('a cache without strong reads carries no mark', async () => {
      const cache = new KvLikeCache();
      const t = setup({ cache });
      await t.ready();
      const set = vi.spyOn(cache, 'set');
      await marker(cache).mark('articles');
      expect(set).not.toHaveBeenCalled();
      expect((await t.read(undefined, {}, 'articles')).served).toBe('replica');
    });
  });

  describe('on a cache without strong reads (Workers KV)', () => {
    it('a signed-in client takes part through the header; without it, always the primary', async () => {
      const t = setup({ cache: new KvLikeCache() });
      await t.ready();
      const first = await t.read('a');
      expect(first).toEqual({ served: 'primary', readAfter: '0' });
      expect((await t.read('a', { [READ_AFTER_HEADER]: first.readAfter! })).served).toBe('replica');

      const until = (await t.write('a')).headers.get(READ_AFTER_HEADER)!;
      expect(Number(until)).toBe(Date.now() + 15_000);
      expect((await t.read('a', { [READ_AFTER_HEADER]: until })).served).toBe('primary');
      expect((await t.read('a', { [READ_AFTER_HEADER]: 'junk' })).served).toBe('primary');
      expect((await t.read()).served).toBe('replica');
    });
  });

  describe('when the replica fails a statement', () => {
    it('answers from the primary, and a lost connection stops the next reads too', async () => {
      const t = setup();
      await t.ready();
      t.fail(Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }));
      expect((await t.read('a')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'fallback' });
      t.fail(undefined);
      expect((await t.read('a')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'replica_unhealthy' });
    });

    it('a read that runs out of time is answered by the primary and does not take the replica from the others', async () => {
      const t = setup();
      await t.ready();
      const probesBefore = probe.calls;
      t.fail(HANG);
      const slow = t.read('a');
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await slow).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'fallback' });
      // A probe decides whether the replica is gone; the slow read does not.
      await vi.advanceTimersByTimeAsync(1);
      expect(probe.calls).toBeGreaterThan(probesBefore);
      t.fail(undefined);
      expect((await t.read('b')).served).toBe('replica');
    });

    it('a statement canceled for running too long falls back once and keeps the replica', async () => {
      const t = setup();
      await t.ready();
      t.fail(Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('timeout'), { code: 'QUERY_TIMEOUT', cause: { code: '57014' } }) }));
      expect((await t.read('a')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'fallback' });
      t.fail(undefined);
      expect((await t.read('a')).served).toBe('replica');
    });

    it('a recovery conflict falls back once and keeps the replica', async () => {
      const t = setup();
      await t.ready();
      t.fail({ code: '40001' });
      expect((await t.read('a')).served).toBe('primary');
      t.fail(undefined);
      expect((await t.read('a')).served).toBe('replica');
    });

    it('an item the replica does not have is looked up on the primary', async () => {
      const t = setup();
      await t.ready();
      t.fail({ code: 'NOT_FOUND' });
      expect((await t.read('a')).served).toBe('primary');
      expect(t.log.at(-1)).toEqual({ connection: 'primary', reason: 'not_found' });
    });

    it('classifies errors', () => {
      for (const code of ['CONNECT_TIMEOUT', 'ECONNRESET', '08006', '57P01']) expect(replicaFailure({ code })).toBe('connection');
      for (const code of ['40001', '42P01', '42703', '53300']) expect(replicaFailure({ cause: { code } })).toBe('statement');
      expect(replicaFailure({ code: 'QUERY_TIMEOUT', cause: { code: '57014' } })).toBe('statement');
      expect(replicaFailure({ code: 'QUERY_TIMEOUT' })).toBe('statement');
      // The server did not even answer the cancel request: that is the connection.
      expect(replicaFailure({ code: 'QUERY_TIMEOUT', cause: { code: 'CANCEL_UNANSWERED' } })).toBe('connection');
      for (const err of [{ code: '22P02' }, { code: 'FORBIDDEN' }, new Error('x'), null]) expect(replicaFailure(err)).toBeNull();
    });
  });
});
