import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT } from 'jose';
import { WebSocket } from 'ws';
import { InProcessRealtimeHub } from '@lumibase/runtime/docker';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeAwarenessEntry, encodeAwarenessEntry, signDocGrant } from '../coedit-relay';
import { attachNodeRealtime } from '../node-hub';

/** Co-editing relay on the Docker hub (#854 CE3): real sockets, in-process publish. */

const JWT_SECRET = 'node-hub-coedit-secret';
const secret = new TextEncoder().encode(JWT_SECRET);
const DOC = 'posts/item1/~/body/~';

let server: Server;
let hub: InProcessRealtimeHub;
let close: () => void;
let port: number;

const ticket = (userId: string, siteId = 'site-1') =>
  new SignJWT({ typ: 'realtime', plane: 'studio', userId, collections: ['*'], siteId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(secret);

/** Connect and buffer every frame, so none is missed between awaits. */
async function connect(userId: string, siteId = 'site-1') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/realtime?ticket=${encodeURIComponent(await ticket(userId, siteId))}`);
  const frames: any[] = [];
  const waiters: Array<{ match: (m: any) => boolean; resolve: (m: any) => void }> = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
  });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const next = (match: (m: any) => boolean, ms = 1000) => {
    const seen = frames.find(match);
    if (seen) { frames.splice(frames.indexOf(seen), 1); return Promise.resolve(seen); }
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), ms);
      waiters.push({ match, resolve: (m) => { clearTimeout(timer); frames.splice(frames.indexOf(m), 1); resolve(m); } });
    });
  };
  const welcome = await next((m) => m.type === 'welcome');
  return { ws, frames, next, sessionId: welcome.sessionId as string, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

const join = async (client: Awaited<ReturnType<typeof connect>>, userId: string, siteId = 'site-1') => {
  client.send({ type: 'doc.join', doc: DOC, grant: (await signDocGrant({ siteId, userId, doc: DOC, write: true }, secret)).grant });
  return client.next((m) => m.type === 'doc.joined' || m.type === 'doc.error');
};

beforeEach(async () => {
  hub = new InProcessRealtimeHub();
  server = createServer();
  close = attachNodeRealtime({ server, hub, jwtSecret: JWT_SECRET }).close;
  await new Promise<void>((r) => server.listen(0, r));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  close();
  await new Promise<void>((r) => server.close(() => r()));
});

describe('node hub — co-editing relay (#854)', () => {
  it('relays stored updates and awareness between joined collaborators', async () => {
    const alice = await connect('alice');
    const bob = await connect('bob');
    const carol = await connect('carol');
    expect(await join(alice, 'alice')).toMatchObject({ type: 'doc.joined' });
    expect(await join(bob, 'bob')).toMatchObject({ type: 'doc.joined' });

    // The CMS stored Alice's update and publishes it: Bob gets it, Alice (origin) and Carol (not joined) do not.
    hub.publish('site-1', { type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'AQID', originSessionId: alice.sessionId } });
    expect(await bob.next((m) => m.type === 'doc.update')).toEqual({ type: 'doc.update', doc: DOC, generation: 1, update: 'AQID' });

    const cursor = btoa(String.fromCharCode(...encodeAwarenessEntry({ clientId: 77, clock: 3, state: { user: { color: '#16a34a' } } })));
    alice.send({ type: 'doc.awareness', doc: DOC, update: cursor });
    const relayed = await bob.next((m) => m.type === 'doc.awareness');
    expect(decodeAwarenessEntry(Uint8Array.from(atob(relayed.update), (ch) => ch.charCodeAt(0)), 4096)).toEqual({
      clientId: 77,
      clock: 3,
      state: { user: { id: 'alice', name: 'alice', color: '#16a34a' } },
    });

    hub.publish('site-1', { type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 2, reset: true } });
    expect(await alice.next((m) => m.type === 'doc.reset')).toEqual({ type: 'doc.reset', doc: DOC, generation: 2 });

    await new Promise((r) => setTimeout(r, 50));
    expect(alice.frames.some((m) => m.type === 'doc.update')).toBe(false);
    expect(carol.frames.some((m) => m.type.startsWith('doc.'))).toBe(false);
    for (const c of [alice, bob, carol]) c.ws.close();
  });

  it('never crosses sites and refuses a grant signed for someone else', async () => {
    const other = await connect('alice', 'site-2');
    expect(await join(other, 'alice', 'site-1')).toMatchObject({ type: 'doc.error', code: 'DOC_FORBIDDEN' });
    const mallory = await connect('mallory');
    mallory.send({ type: 'doc.join', doc: DOC, grant: (await signDocGrant({ siteId: 'site-1', userId: 'alice', doc: DOC }, secret)).grant });
    expect(await mallory.next((m) => m.type === 'doc.error')).toMatchObject({ code: 'DOC_FORBIDDEN' });

    const alice = await connect('alice');
    await join(alice, 'alice');
    hub.publish('site-2', { type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'AQID' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(alice.frames.some((m) => m.type === 'doc.update')).toBe(false);
    for (const c of [other, mallory, alice]) c.ws.close();
  });

  it('answers malformed doc frames with a protocol error and keeps the session alive', async () => {
    const alice = await connect('alice');
    alice.send({ type: 'doc.awareness', doc: DOC, update: 'x'.repeat(5_000) });
    expect(await alice.next((m) => m.type === 'error')).toMatchObject({ code: 'INVALID_MESSAGE' });
    expect(await join(alice, 'alice')).toMatchObject({ type: 'doc.joined' });
    alice.ws.close();
  });
});
