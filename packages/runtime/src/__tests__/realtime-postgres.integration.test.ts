/**
 * Postgres LISTEN/NOTIFY realtime transport (#354) on a real PostgreSQL.
 *
 * Runs when `LUMIBASE_TEST_PG_URL` (or `DATABASE_URL`) points at a database;
 * skipped otherwise. Two hubs — two "replicas" — each with its own transport
 * and its own connections share that one database.
 */
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { InProcessRealtimeHub, type SiteReadyInfo } from '../adapters/docker/realtime';
import {
  PG_NOTIFY_MAX_INLINE_BYTES,
  PostgresRealtimeTransport,
  pgRealtimeRetryDelay,
} from '../adapters/docker/realtime-postgres';
import { createRealtimeTransportFromEnv, realtimeDatabaseUrl } from '../adapters/docker/realtime-transport';
import type { RealtimeEventLike } from '../interfaces/realtime';

const PG_URL = (process.env.LUMIBASE_TEST_PG_URL || process.env.DATABASE_URL || '').trim();
const quiet = { warn: () => {}, info: () => {} };
const PREFIX = `test:${process.pid}:${Date.now()}:`;

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await tick(20);
  }
}

function event(collection: string, extra: Partial<RealtimeEventLike> = {}): RealtimeEventLike {
  return { type: 'event', plane: 'studio', collection, action: 'update', itemId: 'i1', payload: { id: 'i1' }, ...extra };
}

describe.skipIf(!PG_URL)('multi-node realtime hub — Postgres LISTEN/NOTIFY', () => {
  let admin: postgres.Sql;
  const replicas: Array<{ hub: InProcessRealtimeHub; transport: PostgresRealtimeTransport; sql: postgres.Sql }> = [];

  /** A hub with its own transport and connections: one replica. */
  function replica(name: string, options: { maxInlineBytes?: number; maxMessageBytes?: number } = {}) {
    const sql = postgres(PG_URL, { max: 2, idle_timeout: 5, connect_timeout: 5, onnotice: () => {}, backoff: () => 0.1 });
    const transport = new PostgresRealtimeTransport({ sql, channelPrefix: PREFIX, logger: quiet, retryDelayMs: () => 50, ...options });
    const hub = new InProcessRealtimeHub({ nodeId: `${name}:${Math.random().toString(36).slice(2)}` });
    hub.attachTransport(transport);
    replicas.push({ hub, transport, sql });
    return { hub, transport, sql };
  }

  /** Subscribe and wait until the site's LISTEN is active on that replica. */
  async function subscribe(r: { hub: InProcessRealtimeHub }, siteId: string) {
    const got: RealtimeEventLike[] = [];
    const ready: SiteReadyInfo[] = [];
    r.hub.onSiteReady(siteId, (info) => ready.push(info));
    const unsubscribe = r.hub.subscribe(siteId, (e) => got.push(e));
    await until(() => ready.length > 0);
    return { got, ready, unsubscribe };
  }

  beforeAll(async () => {
    admin = postgres(PG_URL, { max: 2, onnotice: () => {} });
    // Same shape as migration 0087 (this package does not run migrations).
    await admin`
      create unlogged table if not exists lumibase_realtime_relay (
        id text primary key not null,
        site_id text not null,
        origin text not null,
        body text not null,
        created_at timestamp default now() not null
      )`;
  });

  afterEach(async () => {
    await Promise.allSettled(replicas.splice(0).map((r) => r.hub.detachTransport()));
    await admin`delete from lumibase_realtime_relay where site_id like 'pg-%'`.catch(() => {});
  });

  afterAll(async () => {
    await admin?.end({ timeout: 2 });
  });

  it('an event published on replica A reaches a subscriber on replica B exactly once, with no echo on A', async () => {
    const a = replica('a');
    const b = replica('b');
    const onA = await subscribe(a, 'pg-site-1');
    const onB = await subscribe(b, 'pg-site-1');

    a.hub.publish('pg-site-1', event('posts'));
    await until(() => onB.got.length === 1);
    await tick(150);

    expect(onB.got).toEqual([event('posts')]);
    expect(onA.got).toEqual([event('posts')]); // local delivery only, no echo
    expect(a.transport.status()).toMatchObject({ transport: 'postgres', state: 'connected', publishedRemote: 1 });
    expect(b.transport.status()).toMatchObject({ receivedRemote: 1, rejectedMessages: 0 });
  });

  it('per-site isolation: a subscriber of one site never receives another site\'s events', async () => {
    const a = replica('a');
    const b = replica('b');
    const site1 = await subscribe(b, 'pg-site-1');
    const site2 = await subscribe(b, 'pg-site-2');

    a.hub.publish('pg-site-2', event('orders'));
    await until(() => site2.got.length === 1);
    await tick(150);
    expect(site1.got).toEqual([]);
  });

  it('a payload over the 8000-byte NOTIFY limit travels as a reference and arrives intact, in order', async () => {
    const a = replica('a');
    const b = replica('b');
    const onB = await subscribe(b, 'pg-site-1');

    const big = event('posts', { itemId: 'big', payload: { body: 'x'.repeat(60_000) } });
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(8000);
    const small = event('posts', { itemId: 'small' });
    a.hub.publish('pg-site-1', big);
    a.hub.publish('pg-site-1', small);

    await until(() => onB.got.length === 2);
    // The inline message was notified right behind the referenced one and must not overtake it.
    expect(onB.got.map((e) => e.itemId)).toEqual(['big', 'small']);
    expect(onB.got[0]).toEqual(big);
    // The body went through the relay table, scoped to the site.
    const rows = await admin`select site_id, origin, length(body) as n from lumibase_realtime_relay where site_id = 'pg-site-1'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ site_id: 'pg-site-1', origin: a.hub.nodeId });
    expect(Number(rows[0]!.n)).toBeGreaterThan(60_000);
  });

  it('a message just under the inline limit is sent inline; the boundary never fails the NOTIFY', async () => {
    const a = replica('a');
    const b = replica('b');
    const onB = await subscribe(b, 'pg-site-1');
    // Around the limit, including multi-byte text (the limit is in bytes).
    for (const n of [PG_NOTIFY_MAX_INLINE_BYTES - 400, PG_NOTIFY_MAX_INLINE_BYTES - 150, PG_NOTIFY_MAX_INLINE_BYTES, 7990, 8100]) {
      a.hub.publish('pg-site-1', event('posts', { payload: { body: 'é'.repeat(Math.floor(n / 2)) } }));
    }
    await until(() => onB.got.length === 5);
    expect(a.transport.status().droppedPublishes).toBe(0);
  });

  it('prunes relay rows older than the TTL on the next large publish of the site', async () => {
    const a = replica('a');
    await admin`insert into lumibase_realtime_relay (id, site_id, origin, body, created_at)
      values ('old-row', 'pg-site-1', 'x', '{}', now() - interval '10 minutes'),
             ('other-site-old', 'pg-site-2', 'x', '{}', now() - interval '10 minutes')`;
    a.hub.publish('pg-site-1', event('posts', { payload: { body: 'x'.repeat(20_000) } }));
    await until(async () => (await admin`select 1 from lumibase_realtime_relay where id = 'old-row'`).length === 0);
    // Another site's rows are not this publish's to delete.
    expect(await admin`select 1 from lumibase_realtime_relay where id = 'other-site-old'`).toHaveLength(1);
  });

  it('rejects forged notifications: another site in the body, a malformed body, a reference to a foreign row', async () => {
    const b = replica('b');
    const onB = await subscribe(b, 'pg-site-1');
    const channel = b.transport.channelOf('pg-site-1');
    const forged = event('posts', { itemId: 'forged' });

    // Body names another site than the channel's.
    await admin.notify(channel, JSON.stringify({ v: 1, o: 'evil', s: 'pg-site-2', k: 'event', d: forged }));
    // Not JSON, wrong version, not an event.
    await admin.notify(channel, 'not json');
    await admin.notify(channel, JSON.stringify({ v: 2, o: 'evil', s: 'pg-site-1', k: 'event', d: forged }));
    await admin.notify(channel, JSON.stringify({ v: 1, o: 'evil', s: 'pg-site-1', k: 'event', d: { type: 'nope' } }));
    // A reference to a row that belongs to another site, and one whose stored origin differs.
    await admin`insert into lumibase_realtime_relay (id, site_id, origin, body) values
      ('foreign-row', 'pg-site-2', 'evil', ${JSON.stringify({ v: 1, o: 'evil', s: 'pg-site-2', k: 'event', d: forged })}),
      ('other-origin', 'pg-site-1', 'someone', ${JSON.stringify({ v: 1, o: 'someone', s: 'pg-site-1', k: 'event', d: forged })})`;
    await admin.notify(channel, JSON.stringify({ v: 1, o: 'evil', s: 'pg-site-1', k: 'event', ref: 'foreign-row' }));
    await admin.notify(channel, JSON.stringify({ v: 1, o: 'evil', s: 'pg-site-1', k: 'event', ref: 'other-origin' }));
    await admin.notify(channel, JSON.stringify({ v: 1, o: 'evil', s: 'pg-site-1', k: 'event', ref: 'missing-row' }));

    await until(() => b.transport.status().rejectedMessages === 7);
    expect(onB.got).toEqual([]);
    await admin`delete from lumibase_realtime_relay where id in ('foreign-row', 'other-origin')`;
  });

  it('drops an oversized publish across replicas but still delivers it locally', async () => {
    const a = replica('a', { maxMessageBytes: 2000 });
    const b = replica('b');
    const onA = await subscribe(a, 'pg-site-1');
    const onB = await subscribe(b, 'pg-site-1');
    a.hub.publish('pg-site-1', event('posts', { payload: { body: 'x'.repeat(5000) } }));
    await tick(300);
    expect(onA.got).toHaveLength(1);
    expect(onB.got).toEqual([]);
    expect(a.transport.status().droppedPublishes).toBe(1);
  });

  it('stops receiving a site after the last local subscriber leaves', async () => {
    const a = replica('a');
    const b = replica('b');
    const onB = await subscribe(b, 'pg-site-1');
    onB.unsubscribe();
    await tick(200);
    a.hub.publish('pg-site-1', event('posts'));
    await tick(300);
    expect(onB.got).toEqual([]);
    expect(b.transport.status().receivedRemote).toBe(0);
  });

  it('peer messages reach other replicas only, never the sender', async () => {
    const a = replica('a');
    const b = replica('b');
    const onA: unknown[] = [];
    const onB: Array<{ m: unknown; origin: string }> = [];
    const readyB: SiteReadyInfo[] = [];
    b.hub.onSiteReady('pg-site-1', (i) => readyB.push(i));
    a.hub.subscribePeer('pg-site-1', (m) => onA.push(m));
    b.hub.subscribePeer('pg-site-1', (m, origin) => onB.push({ m, origin }));
    await until(() => readyB.length > 0);
    a.hub.publishPeer('pg-site-1', { t: 'presence-sync' });
    await until(() => onB.length === 1);
    await tick(150);
    expect(onB[0]).toEqual({ m: { t: 'presence-sync' }, origin: a.hub.nodeId });
    expect(onA).toEqual([]);
  });

  it('after the listening connection is killed it re-listens, reports the gap, and delivers again', async () => {
    const a = replica('a');
    const b = replica('b');
    const onB = await subscribe(b, 'pg-site-1');
    expect(onB.ready).toEqual([{ resumed: false }]);

    // Kill replica B's LISTEN backend from the server side.
    const channel = b.transport.channelOf('pg-site-1');
    const killed = await admin`
      select pg_terminate_backend(pid) as ok from pg_stat_activity
      where pid <> pg_backend_pid() and query ilike ${'%listen%' + channel + '%'}`;
    expect(killed.length).toBeGreaterThan(0);

    // Re-LISTEN with backoff → the site is reported as resumed (a gap is possible).
    await until(() => onB.ready.some((r) => r.resumed));
    await until(() => b.transport.status().state === 'connected');

    a.hub.publish('pg-site-1', event('posts', { itemId: 'after-reconnect' }));
    await until(() => onB.got.some((e) => e.itemId === 'after-reconnect'));
    // Exactly one listener is active again (no double subscription).
    expect(onB.got.filter((e) => e.itemId === 'after-reconnect')).toHaveLength(1);
  });

  it('while the database is unreachable publishes are dropped and counted, never buffered; local delivery continues', async () => {
    // A transport whose database does not exist: nothing can ever be sent.
    const sql = postgres('postgres://nobody:nothing@127.0.0.1:9/none', { max: 1, connect_timeout: 1, onnotice: () => {} });
    const transport = new PostgresRealtimeTransport({ sql, channelPrefix: PREFIX, logger: quiet, retryDelayMs: () => 50 });
    const hub = new InProcessRealtimeHub({ nodeId: 'offline' });
    hub.attachTransport(transport);
    const got: RealtimeEventLike[] = [];
    hub.subscribe('pg-site-1', (e) => got.push(e));
    await until(() => transport.status().state === 'disconnected');

    for (let i = 0; i < 100; i++) hub.publish('pg-site-1', event('posts', { itemId: `i${i}` }));
    expect(got).toHaveLength(100);
    expect(transport.status()).toMatchObject({ state: 'disconnected', publishedRemote: 0, droppedPublishes: 100 });
    await hub.detachTransport();
  });

  it('createRealtimeTransportFromEnv selects Postgres without Redis, and it works end to end', async () => {
    const made = createRealtimeTransportFromEnv(
      { DATABASE_URL: PG_URL, LUMIBASE_REALTIME_CHANNEL_PREFIX: PREFIX },
      { logger: quiet },
    );
    expect(made).toBeInstanceOf(PostgresRealtimeTransport);
    const hub = new InProcessRealtimeHub({ nodeId: 'env-node' });
    hub.attachTransport(made!);
    replicas.push({ hub, transport: made as PostgresRealtimeTransport, sql: admin });
    const onEnv = await subscribe({ hub }, 'pg-site-1');
    const a = replica('a');
    a.hub.publish('pg-site-1', event('posts'));
    await until(() => onEnv.got.length === 1);
  });
});

describe('realtime transport selection', () => {
  const createClient = () => ({ status: 'wait', publish: async () => 0, subscribe: async () => 0, unsubscribe: async () => 0, on: () => {}, quit: async () => 'OK', disconnect: () => {} });
  const createSql = () => ({ end: async () => {} }) as unknown as postgres.Sql;
  const make = (env: Record<string, string>) => createRealtimeTransportFromEnv(env, { logger: quiet, createClient, createSql });

  it('auto: Redis first, then Postgres, then in-process', () => {
    expect(make({ REDIS_URL: 'redis://x', DATABASE_URL: 'postgres://y' })?.status().transport).toBe('redis');
    expect(make({ DATABASE_URL: 'postgres://y' })?.status().transport).toBe('postgres');
    expect(make({})).toBeNull();
  });

  it('explicit modes are honoured and never silently switch transport', () => {
    expect(make({ LUMIBASE_REALTIME_TRANSPORT: 'postgres', REDIS_URL: 'redis://x', DATABASE_URL: 'postgres://y' })?.status().transport).toBe('postgres');
    expect(make({ LUMIBASE_REALTIME_TRANSPORT: 'pg', DATABASE_URL: 'postgres://y' })?.status().transport).toBe('postgres');
    expect(make({ LUMIBASE_REALTIME_TRANSPORT: 'redis', DATABASE_URL: 'postgres://y' })).toBeNull();
    expect(make({ LUMIBASE_REALTIME_TRANSPORT: 'postgres' })).toBeNull();
    expect(make({ LUMIBASE_REALTIME_TRANSPORT: 'memory', REDIS_URL: 'redis://x', DATABASE_URL: 'postgres://y' })).toBeNull();
    expect(make({ LUMIBASE_REALTIME_TRANSPORT: 'bogus', DATABASE_URL: 'postgres://y' })?.status().transport).toBe('postgres');
  });

  it('prefers a dedicated realtime database URL, then the system URL', () => {
    expect(realtimeDatabaseUrl({ LUMIBASE_REALTIME_DATABASE_URL: 'a', DATABASE_SYSTEM_URL: 'b', DATABASE_URL: 'c' })).toBe('a');
    expect(realtimeDatabaseUrl({ DATABASE_SYSTEM_URL: 'b', DATABASE_URL: 'c' })).toBe('b');
    expect(realtimeDatabaseUrl({ DATABASE_URL: 'c' })).toBe('c');
    expect(realtimeDatabaseUrl({})).toBeUndefined();
  });

  it('pgRealtimeRetryDelay is capped exponential backoff', () => {
    for (let i = 1; i < 30; i++) {
      const d = pgRealtimeRetryDelay(i);
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThanOrEqual(10_000);
    }
  });
});
