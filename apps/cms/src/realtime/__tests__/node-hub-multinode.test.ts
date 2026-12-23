/**
 * Two Node realtime hubs ("replicas") behind one pub/sub backend (#354).
 *
 * Runs against the in-memory broker, again against a real Redis when a
 * `redis-server` binary is on PATH (spawned on a private port), and again over
 * Postgres LISTEN/NOTIFY when `DATABASE_URL` is set.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { SignJWT } from 'jose';
import { WebSocket } from 'ws';
import type { PresenceEntry, ServerMessage } from '@lumibase/contracts';
import postgres from 'postgres';
import {
  InProcessRealtimeHub,
  RedisRealtimeTransport,
  createRealtimeTransportFromEnv,
  type RealtimeTransport,
} from '@lumibase/runtime/docker';
import { MemoryPubSubBroker } from '@lumibase/runtime/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { attachNodeRealtime } from '../node-hub';

const JWT_SECRET = 'node-hub-multinode-secret';
const secretKey = new TextEncoder().encode(JWT_SECRET);
const quiet = { warn: () => {}, info: () => {} };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await tick(10);
  }
}

async function ticket(payload: Record<string, unknown>): Promise<string> {
  return new SignJWT({ typ: 'realtime', ...payload }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1m').sign(secretKey);
}

interface Client {
  ws: WebSocket;
  messages: ServerMessage[];
}

function connect(port: number, t: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/realtime?ticket=${encodeURIComponent(t)}`);
  const messages: ServerMessage[] = [];
  ws.on('message', (d) => messages.push(JSON.parse(d.toString()) as ServerMessage));
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve({ ws, messages }));
    ws.on('error', reject);
  });
}

const of = <T extends ServerMessage['type']>(c: Client, type: T) =>
  c.messages.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
const lastPresence = (c: Client): PresenceEntry[] | undefined => of(c, 'presence').at(-1)?.users;

// ─── Backends ────────────────────────────────────────────────────────────────

const PG_URL = (process.env.DATABASE_URL || '').trim();
const redisBinary = spawnSync('sh', ['-c', 'command -v redis-server'], { encoding: 'utf8' }).stdout.trim();
let redisProc: ChildProcess | undefined;
let redisUrl = '';

beforeAll(async () => {
  if (!redisBinary) return;
  const port = await new Promise<number>((resolve) => {
    const srv = createNetServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
  redisProc = spawn(redisBinary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
    stdio: 'ignore',
  });
  redisUrl = `redis://127.0.0.1:${port}`;
  const deadline = Date.now() + 5000;
  while (spawnSync('redis-cli', ['-p', String(port), 'ping'], { encoding: 'utf8' }).stdout.trim() !== 'PONG') {
    if (Date.now() > deadline) throw new Error('redis-server did not start');
    await tick(50);
  }
}, 15_000);

afterAll(() => {
  redisProc?.kill('SIGKILL');
});

interface Backend {
  transport(): RealtimeTransport;
  /** Drop every subscriber connection and let it reconnect. */
  dropSubscribers(): void;
  cleanup(): Promise<void>;
}

const backends: Array<{ name: string; enabled: () => boolean; make: () => Backend }> = [
  {
    name: 'in-memory broker',
    enabled: () => true,
    make: () => {
      const broker = new MemoryPubSubBroker();
      return {
        transport: () =>
          new RedisRealtimeTransport({ publisher: broker.client(), subscriber: broker.client(), logger: quiet }),
        dropSubscribers: () => {
          broker.goDown();
          broker.goUp();
        },
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'real Redis',
    enabled: () => Boolean(redisBinary),
    // The production constructor path (real ioredis clients).
    make: () => ({
      transport: () => createRealtimeTransportFromEnv({ REDIS_URL: redisUrl }, { logger: quiet })!,
      // ioredis reconnects with backoff and the transport resubscribes.
      dropSubscribers: () => {
        spawnSync('redis-cli', ['-u', redisUrl, 'CLIENT', 'KILL', 'TYPE', 'pubsub'], { encoding: 'utf8' });
      },
      cleanup: async () => {},
    }),
  },
  {
    // Postgres LISTEN/NOTIFY (#354), on the database the DB suites use. Needs
    // migration 0087 (`lumibase_realtime_relay`) for large messages.
    name: 'real Postgres (LISTEN/NOTIFY)',
    enabled: () => Boolean(PG_URL),
    make: () => {
      const prefix = `test:${process.pid}:${Math.random().toString(36).slice(2)}:`;
      const admin = postgres(PG_URL, { max: 1, onnotice: () => {} });
      return {
        // The production constructor path (real postgres.js clients).
        transport: () =>
          createRealtimeTransportFromEnv(
            { LUMIBASE_REALTIME_TRANSPORT: 'postgres', DATABASE_URL: PG_URL, LUMIBASE_REALTIME_CHANNEL_PREFIX: prefix },
            { logger: quiet },
          )!,
        // Kill every LISTEN backend; postgres.js re-listens with backoff.
        dropSubscribers: () => {
          void admin`
            select pg_terminate_backend(pid) from pg_stat_activity
            where pid <> pg_backend_pid() and query ilike 'listen%lumi_rt_%'`.catch(() => {});
        },
        cleanup: async () => {
          await admin.end({ timeout: 2 });
        },
      };
    },
  },
];

// ─── Scenarios ───────────────────────────────────────────────────────────────

for (const b of backends) {
  describe.skipIf(!b.enabled())(`attachNodeRealtime across two replicas — ${b.name}`, () => {
    let backend: Backend;
    const replicas: Array<{ hub: InProcessRealtimeHub; server: Server; close: () => void; port: number }> = [];
    const clients: Client[] = [];

    async function replica(nodeId: string, presenceRefreshIntervalMs?: number) {
      const hub = new InProcessRealtimeHub({ nodeId });
      hub.attachTransport(backend.transport());
      const server = createServer();
      const { close } = attachNodeRealtime({ server, hub, jwtSecret: JWT_SECRET, presenceRefreshIntervalMs });
      await new Promise<void>((r) => server.listen(0, r));
      const r = { hub, server, close, port: (server.address() as AddressInfo).port };
      replicas.push(r);
      return r;
    }

    async function client(port: number, claims: Record<string, unknown>): Promise<Client> {
      const c = await connect(port, await ticket(claims));
      clients.push(c);
      await until(() => of(c, 'welcome').length === 1);
      return c;
    }

    /** Let subscribe/unsubscribe commands reach the backend. */
    const settle = async () => {
      // A pong answers after every earlier frame of that socket was handled, so
      // the subscribes are in place however slow the machine is.
      await Promise.all(
        clients
          .filter((c) => c.ws.readyState === c.ws.OPEN)
          .map((c) => new Promise<void>((resolve) => { c.ws.once('pong', () => resolve()); c.ws.ping(); })),
      );
      await until(() => replicas.every((r) => r.hub.transportStatus().state === 'connected'));
      await tick(b.name === 'real Redis' ? 80 : 10);
    };

    afterEach(async () => {
      for (const c of clients.splice(0)) c.ws.terminate();
      for (const r of replicas.splice(0)) {
        r.close();
        await r.hub.detachTransport();
        await new Promise<void>((res) => r.server.close(() => res()));
      }
      await backend.cleanup();
    });

    it('a mutation published on replica B reaches a client on replica A exactly once', async () => {
      backend = b.make();
      const a = await replica('node-a');
      const bRep = await replica('node-b');
      const editor = await client(a.port, { plane: 'studio', userId: 'u1', siteId: 'site-1', collections: ['posts'] });
      const local = await client(bRep.port, { plane: 'studio', userId: 'u2', siteId: 'site-1', collections: ['posts'] });
      editor.ws.send(JSON.stringify({ type: 'subscribe', collection: 'posts' }));
      local.ws.send(JSON.stringify({ type: 'subscribe', collection: 'posts' }));
      await settle();

      bRep.hub.publish('site-1', { type: 'event', plane: 'studio', collection: 'posts', action: 'update', itemId: 'p1', payload: {} });
      await until(() => of(editor, 'event').length === 1 && of(local, 'event').length === 1);
      await tick(150);
      expect(of(editor, 'event')).toHaveLength(1);
      expect(of(local, 'event')).toHaveLength(1); // no echo duplicate on the publishing replica
      expect(of(editor, 'event')[0]).toMatchObject({ collection: 'posts', itemId: 'p1' });
    });

    it('site isolation: a site-B client on another replica never receives a site-A event', async () => {
      backend = b.make();
      const a = await replica('node-a');
      const bRep = await replica('node-b');
      const siteA = await client(a.port, { plane: 'studio', userId: 'u1', siteId: 'site-A', collections: ['*'] });
      const siteB = await client(a.port, { plane: 'studio', userId: 'u2', siteId: 'site-B', collections: ['*'] });
      siteA.ws.send(JSON.stringify({ type: 'subscribe', collection: 'posts' }));
      siteB.ws.send(JSON.stringify({ type: 'subscribe', collection: 'posts' }));
      await settle();

      bRep.hub.publish('site-A', { type: 'event', plane: 'studio', collection: 'posts', action: 'create', itemId: 'secret', payload: {} });
      await until(() => of(siteA, 'event').length === 1);
      await tick(150);
      expect(of(siteB, 'event')).toHaveLength(0);
    });

    it('permission-aware filtering applies on the receiving replica', async () => {
      backend = b.make();
      const a = await replica('node-a');
      const bRep = await replica('node-b');
      // Not allowed to subscribe to `salaries` by its signed ticket.
      const limited = await client(a.port, { plane: 'studio', userId: 'u1', siteId: 'site-1', collections: ['posts'] });
      const subj42 = await client(a.port, { plane: 'public', subjectId: 'citizen-42', siteId: 'site-1', channels: [] });
      const subj99 = await client(a.port, { plane: 'public', subjectId: 'citizen-99', siteId: 'site-1', channels: [] });
      limited.ws.send(JSON.stringify({ type: 'subscribe', collection: 'salaries' }));
      await until(() => of(limited, 'error').some((e) => e.code === 'SUBSCRIBE_FORBIDDEN'));
      await settle();

      bRep.hub.publish('site-1', { type: 'event', plane: 'studio', collection: 'salaries', action: 'update', itemId: 's1', payload: {} });
      bRep.hub.publish('site-1', { type: 'notification', plane: 'public', target: { subjectId: 'citizen-42' }, payload: { msg: 'hi' } });
      await until(() => of(subj42, 'notification').length === 1);
      await tick(150);
      expect(of(limited, 'event')).toHaveLength(0);
      expect(of(subj99, 'notification')).toHaveLength(0);
    });

    it('presence, field focus and soft locks are shared across replicas, filtered per recipient', async () => {
      backend = b.make();
      const a = await replica('node-a');
      const bRep = await replica('node-b');
      const ann = await client(a.port, { plane: 'studio', userId: 'ann', siteId: 'site-1', collections: ['*'] });
      const bob = await client(bRep.port, { plane: 'studio', userId: 'bob', siteId: 'site-1', collections: ['*'] });
      const carl = await client(bRep.port, { plane: 'studio', userId: 'carl', siteId: 'site-1', collections: ['pages'] });
      const other = await client(bRep.port, { plane: 'studio', userId: 'dan', siteId: 'site-2', collections: ['*'] });
      await settle();

      ann.ws.send(JSON.stringify({ type: 'presence', collection: 'posts', itemId: 'p1', focus: 'title', lock: 'title' }));
      await until(() => (lastPresence(bob) ?? []).some((u) => u.userId === 'ann' && u.lock));
      const annOnB = lastPresence(bob)!.find((u) => u.userId === 'ann');
      expect(annOnB).toMatchObject({ collection: 'posts', itemId: 'p1', focus: 'title', lock: { field: 'title' } });
      // carl may not read `posts`, so ann's entry is filtered on replica B.
      await until(() => of(carl, 'presence').length > 0);
      expect(lastPresence(carl)!.some((u) => u.userId === 'ann')).toBe(false);
      // Another site never sees it.
      expect(of(other, 'presence')).toHaveLength(0);

      // bob's own update reaches ann on replica A, merged with ann's entry.
      bob.ws.send(JSON.stringify({ type: 'presence', collection: 'posts', itemId: 'p1' }));
      await until(() => (lastPresence(ann) ?? []).some((u) => u.userId === 'bob'));
      expect(lastPresence(ann)!.map((u) => u.userId).sort()).toEqual(expect.arrayContaining(['ann', 'bob']));

      // ann disconnects: her lock clears on replica B.
      ann.ws.close();
      await until(() => !(lastPresence(bob) ?? []).some((u) => u.userId === 'ann'));
    });

    it('a replica joining later receives existing presence (sync on first subscribe)', async () => {
      backend = b.make();
      const a = await replica('node-a');
      const ann = await client(a.port, { plane: 'studio', userId: 'ann', siteId: 'site-1', collections: ['*'] });
      ann.ws.send(JSON.stringify({ type: 'presence', collection: 'posts', itemId: 'p1', lock: 'body' }));
      await until(() => of(ann, 'presence').length > 0);

      const bRep = await replica('node-b');
      const bob = await client(bRep.port, { plane: 'studio', userId: 'bob', siteId: 'site-1', collections: ['*'] });
      await settle();
      // Sync answers arrive as soon as replica B is subscribed; trigger a
      // local broadcast on B so bob receives the merged list.
      bob.ws.send(JSON.stringify({ type: 'presence', collection: 'posts', itemId: 'p2' }));
      await until(() => (lastPresence(bob) ?? []).some((u) => u.userId === 'ann' && u.lock?.field === 'body'), 3000);
    });

    it('after the subscriber reconnects, local sessions of the site get one resync hint', async () => {
      backend = b.make();
      const a = await replica('node-a');
      const bRep = await replica('node-b');
      const ann = await client(a.port, { plane: 'studio', userId: 'ann', siteId: 'site-1', collections: ['posts'] });
      const other = await client(bRep.port, { plane: 'studio', userId: 'bob', siteId: 'site-2', collections: ['posts'] });
      ann.ws.send(JSON.stringify({ type: 'subscribe', collection: 'posts' }));
      await settle();
      // The first subscribe is not a gap.
      expect(of(ann, 'resync')).toHaveLength(0);

      backend.dropSubscribers();
      await until(() => of(ann, 'resync').length === 1 && of(other, 'resync').length === 1, 10_000);
      expect(of(ann, 'resync')[0]).toEqual({ type: 'resync', reason: 'transport-reconnected' });

      // Cross-replica delivery works again after the resubscribe.
      await settle();
      bRep.hub.publish('site-1', { type: 'event', plane: 'studio', collection: 'posts', action: 'update', itemId: 'p9', payload: {} });
      await until(() => of(ann, 'event').length === 1);
      await tick(150);
      expect(of(ann, 'resync')).toHaveLength(1); // one hint per gap
    }, 20_000);

    it('a replica that stops refreshing has its presence expire on the others', async () => {
      backend = b.make();
      const a = await replica('node-a', 50);
      const bRep = await replica('node-b', 50);
      const ann = await client(a.port, { plane: 'studio', userId: 'ann', siteId: 'site-1', collections: ['*'] });
      const bob = await client(bRep.port, { plane: 'studio', userId: 'bob', siteId: 'site-1', collections: ['*'] });
      await settle();
      ann.ws.send(JSON.stringify({ type: 'presence', collection: 'posts', itemId: 'p1', lock: 'title' }));
      await until(() => (lastPresence(bob) ?? []).some((u) => u.userId === 'ann'));

      // Simulate replica A vanishing without a goodbye (crash / partition).
      await a.hub.detachTransport();
      await until(() => !(lastPresence(bob) ?? []).some((u) => u.userId === 'ann'), 3000);
    });
  });
}

describe('attachNodeRealtime without a transport (single replica)', () => {
  it('presence stays per-process and nothing is published cross-node', async () => {
    const hub = new InProcessRealtimeHub({ nodeId: 'solo' });
    const server = createServer();
    const { close } = attachNodeRealtime({ server, hub, jwtSecret: JWT_SECRET });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const ann = await connect(port, await ticket({ plane: 'studio', userId: 'ann', siteId: 'site-1', collections: ['*'] }));
    const bob = await connect(port, await ticket({ plane: 'studio', userId: 'bob', siteId: 'site-1', collections: ['*'] }));
    ann.ws.send(JSON.stringify({ type: 'presence', collection: 'posts', itemId: 'p1' }));
    await until(() => (lastPresence(bob) ?? []).some((u) => u.userId === 'ann'));
    expect(hub.transportStatus()).toMatchObject({ transport: 'in-process', publishedRemote: 0 });
    ann.ws.terminate();
    bob.ws.terminate();
    close();
    await new Promise<void>((r) => server.close(() => r()));
  });
});
