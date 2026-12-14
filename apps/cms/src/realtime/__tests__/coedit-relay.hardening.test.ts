import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { InProcessRealtimeHub } from '@lumibase/runtime/docker';
import { signDocGrant } from '../coedit-relay';
import { attachNodeRealtime } from '../node-hub';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { SiteRoom } = await import('../site-room');

/**
 * Co-editing relay hardening (#854 security review): awareness identity and
 * shape, read-only grants, per-document caps, no work before the plane check,
 * and doc grants that do not open a socket.
 */

const JWT_SECRET = 'coedit-hardening-secret';
const secret = new TextEncoder().encode(JWT_SECRET);
const DOC = 'posts/item1/~/body/~';
const flush = () => new Promise((r) => setTimeout(r, 20));
/** Wait until `inbox` has a frame (async grant verification can take longer than a fixed delay under load). */
const answered = async (inbox: unknown[], count = 1) => {
  for (let i = 0; i < 200 && inbox.length < count; i++) await new Promise((r) => setTimeout(r, 10));
};

/** A `y-protocols/awareness` update with one entry (varUint n, clientID, clock, varString state). */
function awareness(clientId: number, clock: number, state: unknown): string {
  const out: number[] = [];
  const varUint = (v: number) => {
    while (v >= 0x80) {
      out.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    out.push(v);
  };
  varUint(1);
  varUint(clientId);
  varUint(clock);
  const json = new TextEncoder().encode(JSON.stringify(state));
  varUint(json.length);
  out.push(...json);
  return btoa(String.fromCharCode(...out));
}

/** Decode what the relay forwarded. */
function readAwareness(base64: string): { clientId: number; clock: number; state: any } {
  const buf = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  let i = 0;
  const varUint = () => {
    let v = 0;
    let m = 1;
    for (;;) {
      const b = buf[i++]!;
      v += (b & 0x7f) * m;
      if (b < 0x80) return v;
      m *= 128;
    }
  };
  expect(varUint()).toBe(1);
  const clientId = varUint();
  const clock = varUint();
  const len = varUint();
  return { clientId, clock, state: JSON.parse(new TextDecoder().decode(buf.subarray(i, i + len))) };
}

const cursor = {
  anchor: { type: null, tname: 'default', item: { client: 7, clock: 3 }, assoc: 0 },
  head: { type: null, tname: 'default', item: { client: 7, clock: 3 }, assoc: 0 },
};

function room() {
  const ctx = { storage: { setAlarm: vi.fn() }, acceptWebSocket: vi.fn() };
  const r = new SiteRoom(ctx as never, { JWT_SECRET } as never) as any;
  let n = 0;
  const add = (userId: string, plane: 'studio' | 'public' = 'studio') => {
    const sessionId = `s-${userId}-${n++}`;
    const inbox: any[] = [];
    const ws = { send: (d: string) => inbox.push(JSON.parse(d)) };
    r.sessions.set(sessionId, {
      ws, sessionId, siteId: 'site-1', principal: { plane, userId: plane === 'studio' ? userId : undefined, subjectId: plane === 'public' ? userId : undefined },
      subscriptions: new Set(), filters: new Map(), channels: new Set(), allowedChannels: new Set(),
      allowedCollections: new Set(['*']), presence: { userId }, lastActivity: 0, msgCount: 0, msgWindowStart: 0, lastPong: 0,
    });
    return { ws, inbox, sessionId, say: (m: unknown) => r.webSocketMessage(ws, JSON.stringify(m)) };
  };
  /** Join and wait for the room's answer (grant verification is async; do not race a fixed delay). */
  const join = async (c: ReturnType<typeof add>, userId: string, write = true) => {
    const before = c.inbox.length;
    c.say({ type: 'doc.join', doc: DOC, grant: (await signDocGrant({ siteId: 'site-1', userId, doc: DOC, write, name: `${userId}@example.test` }, secret)).grant });
    for (let i = 0; i < 200 && c.inbox.length === before; i++) await new Promise((r) => setTimeout(r, 10));
    return c.inbox.at(-1);
  };
  return { r, add, join };
}

describe('co-editing relay hardening — awareness (finding 3)', () => {
  it('stamps identity from the grant: a collaborator cannot wear someone else’s name or id', async () => {
    const { add, join } = room();
    const alice = add('alice');
    const mallory = add('mallory');
    await join(alice, 'alice');
    await join(mallory, 'mallory');

    mallory.say({ type: 'doc.awareness', doc: DOC, update: awareness(42, 1, { user: { name: 'alice@example.test', color: '#ff0000', id: 'alice' }, cursor, extra: 'x'.repeat(100) }) });
    await flush();
    const frame = alice.inbox.filter((m) => m.type === 'doc.awareness').at(-1);
    expect(frame).toBeDefined();
    const forwarded = readAwareness(frame.update);
    expect(forwarded.clientId).toBe(42);
    expect(forwarded.state).toEqual({ user: { id: 'mallory', name: 'mallory@example.test', color: '#ff0000' }, cursor });
  });

  it('refuses to speak for another session’s awareness client id', async () => {
    const { add, join } = room();
    const alice = add('alice');
    const mallory = add('mallory');
    const bob = add('bob');
    for (const [c, u] of [[alice, 'alice'], [mallory, 'mallory'], [bob, 'bob']] as const) await join(c, u);
    alice.say({ type: 'doc.awareness', doc: DOC, update: awareness(1001, 1, { user: { color: '#00ff00' }, cursor }) });
    await flush();
    const before = bob.inbox.filter((m) => m.type === 'doc.awareness').length;
    expect(before).toBe(1);
    // Mallory tries to remove (or move) Alice's cursor.
    mallory.say({ type: 'doc.awareness', doc: DOC, update: awareness(1001, 2, null) });
    await flush();
    expect(bob.inbox.filter((m) => m.type === 'doc.awareness')).toHaveLength(before);
    expect(mallory.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_INVALID_AWARENESS' });
    // Alice herself may leave.
    alice.say({ type: 'doc.awareness', doc: DOC, update: awareness(1001, 2, null) });
    await flush();
    expect(readAwareness(bob.inbox.filter((m) => m.type === 'doc.awareness').at(-1).update).state).toBeNull();
  });

  it('a read-only grant receives but cannot send awareness', async () => {
    const { add, join } = room();
    const alice = add('alice');
    const reader = add('reader');
    await join(alice, 'alice');
    expect(await join(reader, 'reader', false)).toMatchObject({ type: 'doc.joined' });
    reader.say({ type: 'doc.awareness', doc: DOC, update: awareness(5, 1, { user: { color: '#123456' } }) });
    await flush();
    expect(alice.inbox.some((m) => m.type === 'doc.awareness')).toBe(false);
    expect(reader.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_READ_ONLY' });
    // … and still sees the editors' cursors.
    alice.say({ type: 'doc.awareness', doc: DOC, update: awareness(6, 1, { user: { color: '#123456' }, cursor }) });
    await flush();
    expect(reader.inbox.at(-1)).toMatchObject({ type: 'doc.awareness' });
  });

  it('refuses malformed, multi-entry and oversized awareness frames', async () => {
    const { add, join } = room();
    const alice = add('alice');
    const bob = add('bob');
    await join(alice, 'alice');
    await join(bob, 'bob');
    const big = awareness(9, 1, { user: { color: '#000000' }, cursor: { anchor: { tname: 'x'.repeat(2500) }, head: {} } });
    for (const update of ['AAA=', 'BAUG', big]) {
      alice.say({ type: 'doc.awareness', doc: DOC, update });
    }
    await flush();
    expect(bob.inbox.some((m) => m.type === 'doc.awareness')).toBe(false);
    expect(alice.inbox.filter((m) => m.code === 'DOC_INVALID_AWARENESS' || m.code === 'INVALID_MESSAGE').length).toBeGreaterThanOrEqual(3);
  });

  it('caps the sessions of one user and the members of one document', async () => {
    const { add, join } = room();
    const results: any[] = [];
    for (let i = 0; i < 10; i++) results.push(await join(add('alice'), 'alice'));
    expect(results.filter((m) => m.type === 'doc.joined')).toHaveLength(8);
    expect(results.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_LIMIT' });
    for (let i = 0; i < 70; i++) results.push(await join(add(`user${i}`), `user${i}`));
    expect(results.filter((m) => m.type === 'doc.joined')).toHaveLength(64);
  });

  it('a doc grant joins once', async () => {
    const { add } = room();
    const a = add('alice');
    const b = add('alice');
    const { grant } = await signDocGrant({ siteId: 'site-1', userId: 'alice', doc: DOC, write: true }, secret);
    a.say({ type: 'doc.join', doc: DOC, grant });
    await answered(a.inbox);
    expect(a.inbox.at(-1)).toMatchObject({ type: 'doc.joined' });
    b.say({ type: 'doc.join', doc: DOC, grant });
    await answered(b.inbox);
    expect(b.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_FORBIDDEN' });
  });
});

describe('co-editing relay hardening — no work before the plane check (finding 4)', () => {
  it('a public-plane doc frame is refused without touching the other sessions', async () => {
    const { r, add } = room();
    for (let i = 0; i < 500; i++) add(`peer${i}`);
    const reader = add('subject-1', 'public');
    const spy = vi.spyOn(r, 'relaySession');
    reader.say({ type: 'doc.awareness', doc: DOC, update: awareness(1, 1, null) });
    await flush();
    expect(reader.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_FORBIDDEN' });
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe('co-editing relay hardening — a doc grant is not a realtime ticket (finding 5)', () => {
  it('the Node hub refuses a doc grant (and any JWT without the ticket type) at the upgrade', async () => {
    const hub = new InProcessRealtimeHub();
    const server: Server = createServer();
    const { close } = attachNodeRealtime({ server, hub, jwtSecret: JWT_SECRET });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    try {
      const { grant } = await signDocGrant({ siteId: 'site-1', userId: 'alice', doc: DOC, write: true }, secret);
      const outcome = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/realtime?ticket=${encodeURIComponent(grant)}`);
        ws.on('message', (d) => {
          resolve(JSON.parse(d.toString()).type);
          ws.close();
        });
        ws.on('unexpected-response', (_req, res) => resolve(`http ${res.statusCode}`));
        ws.on('error', () => resolve('error'));
      });
      expect(outcome).toBe('http 401');
    } finally {
      close();
      await new Promise((r) => server.close(r));
    }
  });
});
