import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { decodeCdcCursor, encodeCdcCursor, type CdcCursor } from '@lumibase/contracts';
import type { AppEnv } from '../env';
import {
  createCdcFeedRouter,
  type CdcFeedRouteServices,
} from '../modules/cdc/change-feed/routes';
import {
  CursorExpiredError,
  FeedReader,
  InMemoryCdcEventStore,
  type StoredChangeEvent,
} from '../modules/cdc/change-feed/feed-reader';

/**
 * `GET /stream` (Server-Sent Events, #355) over the real FeedReader and the
 * in-memory event store: the stream must keep the feed's invariants — keyset
 * order, cursor resume, at-least-once with `event.id` as idempotency key, and
 * the retention floor — because it is the pull reader behind an open socket.
 */

const SITE = 'site_A';
const T0 = 1_800_000_000_000;

function event(n: number, overrides: Partial<StoredChangeEvent> = {}): StoredChangeEvent {
  return {
    id: `evt${String(n).padStart(3, '0')}`,
    siteId: SITE,
    resource: 'item',
    collection: 'posts',
    itemId: `item${n}`,
    operation: 'update',
    payload: { title: `t${n}` },
    changedFields: ['title'],
    schemaVersion: 1,
    actorType: 'user',
    actorId: 'u1',
    source: 'api',
    occurredAt: new Date(T0 + n * 10),
    ...overrides,
  };
}

interface Frame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
  retry?: string;
}

function parseFrames(text: string): Frame[] {
  return text
    .split('\n\n')
    .filter((block) => block.length > 0)
    .map((block) => {
      const frame: Frame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) frame.comment = line.slice(1).trim();
        else if (line.startsWith('id:')) frame.id = line.slice(3).trim();
        else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
        else if (line.startsWith('retry:')) frame.retry = line.slice(6).trim();
        else if (line.startsWith('data:')) frame.data = (frame.data ?? '') + line.slice(5).trim();
      }
      return frame;
    });
}

interface Harness {
  store: InMemoryCdcEventStore;
  clock: { ms: number };
  request: (path: string, headers?: Record<string, string>) => Promise<Response>;
  /** Runs between polls, e.g. to append events while a stream is open. */
  onSleep: Array<() => void>;
}

function harness(
  events: StoredChangeEvent[],
  opts: { maxSeconds?: number; batchSize?: number; frontend?: boolean; denied?: boolean; siteId?: string; pruned?: CdcCursor } = {},
): Harness {
  const store = new InMemoryCdcEventStore([...events], opts.pruned ? { [SITE]: opts.pruned } : {});
  // Well past every seeded event, so the 2 s safety lag hides none of them.
  const clock = { ms: T0 + 60_000 };
  const onSleep: Array<() => void> = [];
  const siteId = opts.siteId ?? SITE;
  const reader = new FeedReader({ store, siteId, retentionDays: 7, now: () => new Date(clock.ms) });
  const services: Partial<CdcFeedRouteServices> = {
    readFeed: async (cursor, filters, limit) =>
      reader.read(
        cursor ? decodeCdcCursor(cursor) : null,
        { collections: filters.collections, operations: filters.operations as never },
        limit,
      ),
    headCursor: async () => {
      const latest = await store.latest(siteId);
      return latest ? encodeCdcCursor({ occurredAtMs: latest.occurredAt.getTime(), eventId: latest.id }) : null;
    },
    authorizeFeedRead: async (c) =>
      opts.denied ? c.json({ errors: [{ code: 'FORBIDDEN', message: 'no' }] }, 403) : null,
    authorizeSiteAdmin: async () => null,
    now: () => clock.ms,
    // Each idle poll advances the clock one second and runs the next hook.
    sleep: async () => {
      clock.ms += 1_000;
      onSleep.shift()?.();
    },
    stream: { maxSeconds: opts.maxSeconds ?? 3, pollMs: 1_000, batchSize: opts.batchSize ?? 200 },
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', { userId: 'u1', roles: ['admin'], raw: opts.frontend ? { aud: 'frontend' } : {} } as never);
    c.set('siteId', siteId);
    await next();
  });
  app.route('/', createCdcFeedRouter(() => services));
  return { store, clock, onSleep, request: async (path, headers) => app.request(path, { headers }) };
}

async function frames(res: Response): Promise<Frame[]> {
  return parseFrames(await res.text());
}

const changes = (all: Frame[]) => all.filter((f) => f.event === 'change');
const ids = (all: Frame[]) => changes(all).map((f) => (JSON.parse(f.data!) as { id: string }).id);

describe('GET /stream — Change Feed over Server-Sent Events', () => {
  it('streams the backlog in keyset order as envelopes, then ends at the lifetime cap with the cursor', async () => {
    const h = harness([event(2), event(1), event(3)]);
    const res = await h.request('/stream');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-cache');
    const all = await frames(res);
    expect(all[0]!.retry).toBe('2000');
    expect(ids(all)).toEqual(['evt001', 'evt002', 'evt003']);

    const first = JSON.parse(changes(all)[0]!.data!) as Record<string, unknown>;
    expect(first).toMatchObject({
      id: 'evt001',
      type: 'items.update',
      siteId: SITE,
      collection: 'posts',
      itemId: 'item1',
      operation: 'update',
      data: { title: 't1' },
    });
    // The SSE id is the event's own cursor: what a client sends back to resume.
    expect(changes(all)[0]!.id).toBe(first['cursor']);
    expect(decodeCdcCursor(changes(all)[0]!.id!)).toEqual({ occurredAtMs: T0 + 10, eventId: 'evt001' });

    const end = all.at(-1)!;
    expect(end.event).toBe('end');
    expect(JSON.parse(end.data!)).toEqual({ reason: 'max_duration', cursor: changes(all)[2]!.id });
  });

  it('resumes after Last-Event-ID without a gap or a repeat, and the header wins over ?cursor', async () => {
    const h = harness([event(1), event(2), event(3), event(4)]);
    const firstRun = await frames(await h.request('/stream'));
    const afterTwo = changes(firstRun)[1]!.id!;
    const afterThree = changes(firstRun)[2]!.id!;

    const resumed = await frames(await h.request(`/stream?cursor=${afterThree}`, { 'Last-Event-ID': afterTwo }));
    expect(ids(resumed)).toEqual(['evt003', 'evt004']);
  });

  it('a reconnect from an earlier id redelivers (at-least-once) and event.id dedupes', async () => {
    const h = harness([event(1), event(2), event(3)]);
    const firstRun = await frames(await h.request('/stream'));
    // The client processed evt001 only, then the connection died.
    const again = await frames(await h.request('/stream', { 'Last-Event-ID': changes(firstRun)[0]!.id! }));
    const seen = new Set<string>(['evt001']);
    for (const id of ids(again)) seen.add(id);
    expect(ids(again)).toEqual(['evt002', 'evt003']);
    expect([...seen]).toEqual(['evt001', 'evt002', 'evt003']);
  });

  it('delivers events appended while the stream is open', async () => {
    const h = harness([event(1)], { maxSeconds: 6 });
    h.onSleep.push(() => h.store.add(event(2, { occurredAt: new Date(h.clock.ms - 3_000) })));
    const all = await frames(await h.request('/stream'));
    expect(ids(all)).toEqual(['evt001', 'evt002']);
  });

  it('pages through a backlog larger than one batch without sleeping in between', async () => {
    const h = harness([event(1), event(2), event(3), event(4), event(5)], { batchSize: 2, maxSeconds: 2 });
    const all = await frames(await h.request('/stream'));
    expect(ids(all)).toEqual(['evt001', 'evt002', 'evt003', 'evt004', 'evt005']);
  });

  it('from=now skips the backlog and delivers only later events', async () => {
    const h = harness([event(1), event(2)], { maxSeconds: 6 });
    h.onSleep.push(() => h.store.add(event(9, { occurredAt: new Date(h.clock.ms - 3_000) })));
    const all = await frames(await h.request('/stream?from=now'));
    expect(ids(all)).toEqual(['evt009']);
  });

  it('from=now on an empty feed still delivers what is written afterwards', async () => {
    const h = harness([], { maxSeconds: 8 });
    h.onSleep.push(() => h.store.add(event(1, { occurredAt: new Date(h.clock.ms) })));
    const all = await frames(await h.request('/stream?from=now'));
    expect(ids(all)).toEqual(['evt001']);
  });

  it('applies the collection and operation filters, and reference mode omits data', async () => {
    const h = harness([
      event(1),
      event(2, { collection: 'pages' }),
      event(3, { operation: 'delete', payload: null }),
      event(4, { resource: 'setting', collection: 'settings:site', itemId: 'theme', payload: { key: 'theme' } }),
    ]);
    const filtered = await frames(await h.request('/stream?collections=posts&operations=update&payload=reference'));
    expect(ids(filtered)).toEqual(['evt001']);
    expect(JSON.parse(changes(filtered)[0]!.data!)).not.toHaveProperty('data');

    const settingsOnly = await frames(await h.request('/stream?collections=settings:site'));
    expect(ids(settingsOnly)).toEqual(['evt004']);
    expect(JSON.parse(changes(settingsOnly)[0]!.data!)).toMatchObject({ type: 'settings.update', itemId: 'theme' });
  });

  it('auth events are not streamed unless named, as on the pull API', async () => {
    const h = harness([event(1), event(2, { resource: 'auth', collection: 'auth:user.login' })]);
    expect(ids(await frames(await h.request('/stream')))).toEqual(['evt001']);
  });

  it('never streams another site’s events', async () => {
    const h = harness([event(1), event(2, { siteId: 'site_B' })]);
    expect(ids(await frames(await h.request('/stream')))).toEqual(['evt001']);
  });

  it('sends keep-alive comments while idle', async () => {
    const h = harness([], { maxSeconds: 12 });
    const all = await frames(await h.request('/stream?heartbeat=5'));
    expect(all.filter((f) => f.comment === 'keep-alive').length).toBeGreaterThanOrEqual(2);
    expect(changes(all)).toEqual([]);
  });

  it('rejects before the stream opens: 403 for the guard, 400 for a bad query or cursor', async () => {
    expect((await harness([], { denied: true }).request('/stream')).status).toBe(403);
    const h = harness([]);
    expect((await h.request('/stream?cursor=not%20a%20cursor')).status).toBe(400);
    expect((await h.request('/stream?from=yesterday')).status).toBe(400);
    expect((await h.request('/stream', { 'Last-Event-ID': '!!' })).status).toBe(400);
  });

  it('answers 410 with the earliest cursor when the resume point predates retention', async () => {
    const h = harness([event(1)], { pruned: { occurredAtMs: T0 - 20 * 86_400_000, eventId: 'gone' } });
    const stale = encodeCdcCursor({ occurredAtMs: T0 - 30 * 86_400_000, eventId: 'old' });
    const res = await h.request('/stream', { 'Last-Event-ID': stale });
    expect(res.status).toBe(410);
    const body = (await res.json()) as { errors: Array<{ code: string; earliestCursor: string }> };
    expect(body.errors[0]!.code).toBe('CURSOR_EXPIRED');
    expect(decodeCdcCursor(body.errors[0]!.earliestCursor)).toEqual({ occurredAtMs: T0 + 10, eventId: 'evt001' });
  });

  it('reports a failure mid-stream as an error event instead of hanging', async () => {
    const h = harness([event(1)], { maxSeconds: 30 });
    let calls = 0;
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('auth', { userId: 'u1', roles: ['admin'], raw: {} } as never);
      c.set('siteId', SITE);
      await next();
    });
    app.route(
      '/',
      createCdcFeedRouter(() => ({
        readFeed: async () => {
          calls += 1;
          if (calls === 1) return { events: [event(1)], nextCursor: null, hasMore: false };
          throw new CursorExpiredError('EARLIEST');
        },
        headCursor: async () => null,
        authorizeFeedRead: async () => null,
        sleep: async () => undefined,
        now: () => h.clock.ms,
      })),
    );
    const all = await frames(await app.request('/stream'));
    expect(ids(all)).toEqual(['evt001']);
    expect(all.at(-1)!.event).toBe('error');
    expect(JSON.parse(all.at(-1)!.data!)).toEqual({ code: 'CURSOR_EXPIRED', earliestCursor: 'EARLIEST' });
  });
});
