/**
 * Multi-node realtime fan-out (#354): two hubs sharing one pub/sub backend.
 *
 * Every scenario runs against the in-memory broker. The same scenarios run
 * against a real Redis when one is available: a `redis-server` binary on PATH
 * (spawned on a private port, which also enables the kill/restart test), or
 * else `LUMIBASE_TEST_REDIS_URL`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { InProcessRealtimeHub, DockerRealtimeProvider } from '../adapters/docker/realtime';
import {
  RedisRealtimeTransport,
  realtimeRetryDelay,
  DEFAULT_REALTIME_CHANNEL_PREFIX,
  type RealtimePubSubClient,
} from '../adapters/docker/realtime-redis';
import { createRealtimeTransportFromEnv } from '../adapters/docker/realtime-transport';
import { MemoryPubSubBroker } from '../testing/realtime-memory-broker';
import type { RealtimeEventLike } from '../interfaces/realtime';

const quietLogger = { warn: () => {}, info: () => {} };

function event(collection: string, extra: Partial<RealtimeEventLike> = {}): RealtimeEventLike {
  return { type: 'event', plane: 'studio', collection, action: 'update', itemId: 'i1', payload: { id: 'i1' }, ...extra };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await tick(10);
  }
}

interface Backend {
  name: string;
  client(): RealtimePubSubClient;
  /** Wait until subscriptions issued so far are active on the server. */
  settle(): Promise<void>;
  cleanup(): Promise<void>;
}

function memoryBackend(): Backend & { broker: MemoryPubSubBroker } {
  const broker = new MemoryPubSubBroker();
  return {
    name: 'memory',
    broker,
    client: () => broker.client(),
    settle: async () => { await tick(5); },
    cleanup: async () => {},
  };
}

function redisBackend(url: string): Backend {
  const clients: Redis[] = [];
  return {
    name: 'redis',
    client: () => {
      const c = new Redis(url, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        autoResubscribe: false,
        retryStrategy: (times: number) => realtimeRetryDelay(times, 20, 200),
      });
      clients.push(c);
      return c as unknown as RealtimePubSubClient;
    },
    settle: async () => {
      await until(() => clients.every((c) => c.status === 'ready'));
      await tick(50);
    },
    cleanup: async () => {
      await Promise.allSettled(clients.map((c) => c.quit()));
      clients.length = 0;
    },
  };
}

function makeHub(backend: Backend, nodeId: string): InProcessRealtimeHub {
  const hub = new InProcessRealtimeHub({ nodeId });
  hub.attachTransport(
    new RedisRealtimeTransport({ publisher: backend.client(), subscriber: backend.client(), logger: quietLogger }),
  );
  return hub;
}

// ─── Real Redis discovery ────────────────────────────────────────────────────

const redisBinary = spawnSync('sh', ['-c', 'command -v redis-server'], { encoding: 'utf8' }).stdout.trim();
let redisProc: ChildProcess | undefined;
let redisPort = 0;
let redisUrl = process.env.LUMIBASE_TEST_REDIS_URL || '';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startRedis(port: number): Promise<ChildProcess> {
  const proc = spawn(redisBinary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
    stdio: 'ignore',
  });
  const deadline = Date.now() + 5000;
  for (;;) {
    const probe = new Redis(`redis://127.0.0.1:${port}`, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    probe.on('error', () => {});
    try {
      await probe.connect();
      await probe.ping();
      probe.disconnect();
      break;
    } catch {
      probe.disconnect();
      if (Date.now() > deadline) throw new Error('redis-server did not start');
      await tick(50);
    }
  }
  return proc;
}

async function stopRedis(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((r) => {
    proc.once('exit', () => r());
    proc.kill('SIGKILL');
  });
}

beforeAll(async () => {
  if (redisBinary) {
    redisPort = await freePort();
    redisProc = await startRedis(redisPort);
    redisUrl = `redis://127.0.0.1:${redisPort}`;
  }
}, 15_000);

afterAll(async () => {
  await stopRedis(redisProc);
});

// ─── Scenarios shared by both backends ───────────────────────────────────────

const backends: Array<{ name: string; make: () => Backend; enabled: () => boolean }> = [
  { name: 'in-memory broker', make: () => memoryBackend(), enabled: () => true },
  { name: 'real Redis', make: () => redisBackend(redisUrl), enabled: () => Boolean(redisBinary || process.env.LUMIBASE_TEST_REDIS_URL) },
];

for (const b of backends) {
  describe.skipIf(!b.enabled())(`multi-node realtime hub — ${b.name}`, () => {
    let backend: Backend;
    let hubs: InProcessRealtimeHub[] = [];

    afterEach(async () => {
      await Promise.all(hubs.map((h) => h.detachTransport()));
      hubs = [];
      await backend?.cleanup();
    });

    function two(): [InProcessRealtimeHub, InProcessRealtimeHub] {
      backend = b.make();
      const a = makeHub(backend, 'node-a');
      const c = makeHub(backend, 'node-b');
      hubs = [a, c];
      return [a, c];
    }

    it('an event published on replica A reaches a subscriber on replica B exactly once', async () => {
      const [a, bHub] = two();
      const got: RealtimeEventLike[] = [];
      bHub.subscribe('site-1', (e) => got.push(e));
      await backend.settle();

      await new DockerRealtimeProvider(a).publish('site-1', event('posts'));
      await until(() => got.length === 1);
      await tick(100);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ collection: 'posts', plane: 'studio' });
    });

    it('no echo duplication: a subscriber on the publishing replica gets the event once', async () => {
      const [a, bHub] = two();
      const onA: RealtimeEventLike[] = [];
      const onB: RealtimeEventLike[] = [];
      a.subscribe('site-1', (e) => onA.push(e));
      a.subscribe('site-1', (e) => onA.push(e)); // second local subscriber
      bHub.subscribe('site-1', (e) => onB.push(e));
      await backend.settle();

      a.publish('site-1', event('posts'));
      await until(() => onB.length === 1);
      await tick(150);
      expect(onA).toHaveLength(2); // two local subscribers, one delivery each
      expect(onB).toHaveLength(1);
    });

    it('per-site isolation: a subscriber of site A never receives site B events', async () => {
      const [a, bHub] = two();
      const siteA: RealtimeEventLike[] = [];
      const siteB: RealtimeEventLike[] = [];
      bHub.subscribe('site-A', (e) => siteA.push(e));
      bHub.subscribe('site-B', (e) => siteB.push(e));
      await backend.settle();

      a.publish('site-B', event('secret'));
      a.publish('site-A', event('posts'));
      await until(() => siteA.length === 1 && siteB.length === 1);
      await tick(100);
      expect(siteA.map((e) => e.collection)).toEqual(['posts']);
      expect(siteB.map((e) => e.collection)).toEqual(['secret']);
    });

    it('stops receiving a site after the last local subscriber leaves', async () => {
      const [a, bHub] = two();
      const got: RealtimeEventLike[] = [];
      const off = bHub.subscribe('site-1', (e) => got.push(e));
      await backend.settle();
      off();
      off(); // idempotent
      await backend.settle();
      a.publish('site-1', event('posts'));
      await tick(150);
      expect(got).toHaveLength(0);
    });

    it('peer messages reach other replicas only, never the sender', async () => {
      const [a, bHub] = two();
      const onA: Array<[unknown, string]> = [];
      const onB: Array<[unknown, string]> = [];
      a.subscribePeer('site-1', (m, o) => onA.push([m, o]));
      bHub.subscribePeer('site-1', (m, o) => onB.push([m, o]));
      await backend.settle();

      a.publishPeer('site-1', { t: 'hello' });
      await until(() => onB.length === 1);
      await tick(100);
      expect(onB).toEqual([[{ t: 'hello' }, 'node-a']]);
      expect(onA).toEqual([]);
    });

    it('reports the transport as connected with counters', async () => {
      const [a, bHub] = two();
      bHub.subscribe('site-1', () => {});
      await backend.settle();
      a.publish('site-1', event('posts'));
      await until(() => bHub.transportStatus().receivedRemote === 1);
      expect(a.transportStatus()).toMatchObject({ transport: 'redis', state: 'connected', nodeId: 'node-a', publishedRemote: 1 });
    });
  });
}

// ─── In-memory-only behaviour (fault injection) ──────────────────────────────

describe('multi-node realtime hub — failure handling (in-memory broker)', () => {
  it('rejects a message whose body names another site than its channel', async () => {
    const backend = memoryBackend();
    const hub = makeHub(backend, 'node-b');
    const got: RealtimeEventLike[] = [];
    hub.subscribe('site-A', (e) => got.push(e));
    await backend.settle();

    const forged = JSON.stringify({ v: 1, o: 'node-x', s: 'site-B', k: 'event', d: event('secret') });
    backend.broker.inject(`${DEFAULT_REALTIME_CHANNEL_PREFIX}site-A`, forged);
    backend.broker.inject(`${DEFAULT_REALTIME_CHANNEL_PREFIX}site-A`, 'not json');
    backend.broker.inject(`${DEFAULT_REALTIME_CHANNEL_PREFIX}site-A`, JSON.stringify({ v: 1, o: 'x', s: 'site-A', k: 'event', d: { nope: 1 } }));
    await tick(20);
    expect(got).toEqual([]);
    expect(hub.transportStatus().rejectedMessages).toBe(3);
    await hub.detachTransport();
  });

  it('drops (never buffers) cross-node publishes while Redis is down, keeps local delivery, and recovers', async () => {
    const backend = memoryBackend();
    const warn: string[] = [];
    const info: string[] = [];
    const logger = { warn: (m: string) => warn.push(m), info: (m: string) => info.push(m) };
    const a = new InProcessRealtimeHub({ nodeId: 'node-a' });
    a.attachTransport(new RedisRealtimeTransport({ publisher: backend.client(), subscriber: backend.client(), logger }));
    const bHub = makeHub(backend, 'node-b');
    const local: RealtimeEventLike[] = [];
    const remote: RealtimeEventLike[] = [];
    a.subscribe('site-1', (e) => local.push(e));
    bHub.subscribe('site-1', (e) => remote.push(e));
    await backend.settle();

    backend.broker.goDown();
    for (let i = 0; i < 100; i++) a.publish('site-1', event('posts'));
    expect(local).toHaveLength(100); // local delivery unaffected
    expect(a.transportStatus()).toMatchObject({ state: 'disconnected', droppedPublishes: 100, publishedRemote: 0 });
    expect(warn.some((m) => m.includes('cross-replica realtime is DOWN'))).toBe(true);
    expect(warn.filter((m) => m.includes('DOWN'))).toHaveLength(1); // logged once per transition

    backend.broker.goUp(); // subscriptions were lost; transport must resubscribe
    await backend.settle();
    expect(a.transportStatus().state).toBe('connected');
    expect(info.some((m) => m.includes('reconnected'))).toBe(true);
    a.publish('site-1', event('after'));
    await until(() => remote.length === 1);
    await tick(20);
    // Nothing published during the outage was replayed.
    expect(remote.map((e) => e.collection)).toEqual(['after']);
    expect(backend.broker.published).toHaveLength(1);
    await Promise.all([a.detachTransport(), bHub.detachTransport()]);
  });

  it('signals site-ready after the subscribe is acknowledged and again after a reconnect', async () => {
    const backend = memoryBackend();
    const hub = makeHub(backend, 'node-a');
    const ready: boolean[] = [];
    hub.onSiteReady('site-1', (info) => ready.push(info.resumed));
    const off = hub.subscribe('site-1', () => {});
    await until(() => ready.length === 1);
    expect(ready).toEqual([false]); // first subscribe: no gap
    backend.broker.goDown();
    backend.broker.goUp();
    await until(() => ready.length >= 2);
    // The subscription was lost and is back: a gap in remote events.
    expect(ready.slice(1)).toContain(true);
    expect(ready.filter(Boolean)).toHaveLength(1); // reported once per gap
    off();
    await hub.detachTransport();
  });

  it('a publisher-only reconnect is not reported as a gap', async () => {
    const backend = memoryBackend();
    const publisher = backend.broker.client();
    const hub = new InProcessRealtimeHub({ nodeId: 'node-a' });
    hub.attachTransport(
      new RedisRealtimeTransport({ publisher, subscriber: backend.broker.client(), logger: quietLogger }),
    );
    const ready: boolean[] = [];
    hub.onSiteReady('site-1', (info) => ready.push(info.resumed));
    hub.subscribe('site-1', () => {});
    await until(() => ready.length === 1);
    publisher.drop();
    publisher.restore();
    await until(() => ready.length === 2);
    // Local sessions missed nothing: the subscriber stayed subscribed.
    expect(ready).toEqual([false, false]);
    await hub.detachTransport();
  });

  it('a site subscribed while a once-connected subscriber is down resumes with a gap', async () => {
    const backend = memoryBackend();
    const hub = makeHub(backend, 'node-a');
    hub.subscribe('site-0', () => {});
    await backend.settle();
    const ready: boolean[] = [];
    hub.onSiteReady('site-1', (info) => ready.push(info.resumed));
    backend.broker.goDown();
    hub.subscribe('site-1', () => {});
    backend.broker.goUp();
    await until(() => ready.length === 1);
    expect(ready).toEqual([true]);
    await hub.detachTransport();
  });

  it('opens a lazy subscriber connection only on the first site subscription', async () => {
    const backend = memoryBackend();
    const subscriber = backend.broker.client({ lazy: true });
    const hub = new InProcessRealtimeHub({ nodeId: 'worker' });
    hub.attachTransport(
      new RedisRealtimeTransport({ publisher: backend.broker.client(), subscriber, logger: quietLogger }),
    );
    // A worker-role process only publishes: no subscriber connection.
    hub.publish('site-1', event('posts'));
    expect(subscriber.status).toBe('wait');
    expect(subscriber.connectCalls).toBe(0);
    expect(hub.transportStatus()).toMatchObject({ state: 'connected', publishedRemote: 1 });

    const ready: boolean[] = [];
    hub.onSiteReady('site-1', (info) => ready.push(info.resumed));
    hub.subscribe('site-1', () => {});
    await until(() => ready.length === 1);
    expect(subscriber.connectCalls).toBe(1);
    expect(subscriber.channels.has(`${DEFAULT_REALTIME_CHANNEL_PREFIX}site-1`)).toBe(true);
    expect(ready).toEqual([false]);
    await hub.detachTransport();
  });

  it('closing a transport whose lazy subscriber never connected does not open it', async () => {
    const backend = memoryBackend();
    const subscriber = backend.broker.client({ lazy: true });
    const hub = new InProcessRealtimeHub({ nodeId: 'worker' });
    hub.attachTransport(
      new RedisRealtimeTransport({ publisher: backend.broker.client(), subscriber, logger: quietLogger }),
    );
    await hub.detachTransport();
    expect(subscriber.connectCalls).toBe(0);
  });

  it('drops an oversized cross-node publish but still delivers it locally', async () => {
    const backend = memoryBackend();
    const hub = new InProcessRealtimeHub({ nodeId: 'node-a' });
    hub.attachTransport(
      new RedisRealtimeTransport({ publisher: backend.client(), subscriber: backend.client(), maxMessageBytes: 1024, logger: quietLogger }),
    );
    const local: RealtimeEventLike[] = [];
    hub.subscribe('site-1', (e) => local.push(e));
    hub.publish('site-1', event('posts', { payload: 'x'.repeat(4096) }));
    expect(local).toHaveLength(1);
    expect(hub.transportStatus().droppedPublishes).toBe(1);
    expect(backend.broker.published).toHaveLength(0);
    await hub.detachTransport();
  });

  it('subscribes sites that already had subscribers when the transport is attached', async () => {
    const backend = memoryBackend();
    const a = makeHub(backend, 'node-a');
    const bHub = new InProcessRealtimeHub({ nodeId: 'node-b' });
    const got: RealtimeEventLike[] = [];
    bHub.subscribe('site-1', (e) => got.push(e));
    bHub.attachTransport(new RedisRealtimeTransport({ publisher: backend.client(), subscriber: backend.client(), logger: quietLogger }));
    await backend.settle();
    a.publish('site-1', event('posts'));
    await until(() => got.length === 1);
    await Promise.all([a.detachTransport(), bHub.detachTransport()]);
  });
});

describe('in-process fallback', () => {
  it('without a transport the hub is in-process and peer messages are a no-op', () => {
    const hub = new InProcessRealtimeHub({ nodeId: 'solo' });
    const got: unknown[] = [];
    hub.subscribePeer('site-1', (m) => got.push(m));
    hub.publishPeer('site-1', { t: 'x' });
    expect(got).toEqual([]);
    expect(hub.transportStatus()).toMatchObject({ transport: 'in-process', state: 'local', nodeId: 'solo' });
  });

  it('createRealtimeTransportFromEnv: memory, unset REDIS_URL and auto/redis selection', () => {
    const logs: string[] = [];
    const logger = { warn: (m: string) => logs.push(`warn:${m}`), info: (m: string) => logs.push(`info:${m}`) };
    const broker = new MemoryPubSubBroker();
    const createClient = () => broker.client();

    expect(createRealtimeTransportFromEnv({}, { logger, createClient })).toBeNull();
    expect(createRealtimeTransportFromEnv({ LUMIBASE_REALTIME_TRANSPORT: 'redis' }, { logger, createClient })).toBeNull();
    expect(logs.some((l) => l.startsWith('warn:') && l.includes('REDIS_URL is unset'))).toBe(true);
    expect(
      createRealtimeTransportFromEnv({ REDIS_URL: 'redis://x', LUMIBASE_REALTIME_TRANSPORT: 'memory' }, { logger, createClient }),
    ).toBeNull();
    expect(createRealtimeTransportFromEnv({ REDIS_URL: 'redis://x' }, { logger, createClient })).toBeInstanceOf(
      RedisRealtimeTransport,
    );
  });

  it('realtimeRetryDelay is capped exponential backoff', () => {
    for (let t = 1; t < 40; t++) {
      const d = realtimeRetryDelay(t, 200, 10_000);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(10_000);
    }
    expect(realtimeRetryDelay(30, 200, 10_000)).toBeGreaterThanOrEqual(5_000);
  });
});

// ─── Real Redis: server killed and restarted ─────────────────────────────────

describe.skipIf(!redisBinary)('multi-node realtime hub — real Redis restart', () => {
  it('reconnects with backoff after redis-server is killed and resubscribes', async () => {
    const backend = redisBackend(redisUrl);
    const a = makeHub(backend, 'node-a');
    const bHub = makeHub(backend, 'node-b');
    const got: RealtimeEventLike[] = [];
    bHub.subscribe('site-1', (e) => got.push(e));
    await backend.settle();

    await stopRedis(redisProc);
    await until(() => a.transportStatus().state === 'disconnected');
    a.publish('site-1', event('during-outage'));
    // Counted at once when the publisher already saw the drop, otherwise when
    // the in-flight PUBLISH rejects — either way it is not queued.
    await until(() => a.transportStatus().droppedPublishes >= 1);

    redisProc = await startRedis(redisPort);
    await until(() => a.transportStatus().state === 'connected' && bHub.transportStatus().state === 'connected', 10_000);
    await tick(100);
    a.publish('site-1', event('after'));
    await until(() => got.length >= 1, 5000);
    await tick(100);
    expect(got.map((e) => e.collection)).toEqual(['after']);
    await Promise.all([a.detachTransport(), bHub.detachTransport()]);
    await backend.cleanup();
  }, 30_000);
});
