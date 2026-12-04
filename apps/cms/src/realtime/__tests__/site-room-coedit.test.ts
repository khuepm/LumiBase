import { describe, expect, it, vi } from 'vitest';
import { decodeAwarenessEntry, encodeAwarenessEntry, signDocGrant } from '../coedit-relay';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { SiteRoom } = await import('../site-room');

/** Co-editing relay inside the Cloudflare `SiteRoom` (#854 CE3), sessions injected. */

const JWT_SECRET = 'site-room-coedit-secret';
const DOC = 'posts/item1/~/body/~';
const flush = () => new Promise((r) => setTimeout(r, 20));

function room() {
  const ctx = { storage: { setAlarm: vi.fn() }, acceptWebSocket: vi.fn() };
  const r = new SiteRoom(ctx as never, { JWT_SECRET } as never) as any;
  const add = (sessionId: string, userId: string) => {
    const inbox: any[] = [];
    const ws = { send: (d: string) => inbox.push(JSON.parse(d)) };
    r.sessions.set(sessionId, {
      ws, sessionId, siteId: 'site-1', principal: { plane: 'studio', userId },
      subscriptions: new Set(), filters: new Map(), channels: new Set(), allowedChannels: new Set(),
      allowedCollections: new Set(['*']), presence: { userId }, lastActivity: 0, msgCount: 0, msgWindowStart: 0, lastPong: 0,
    });
    return { ws, inbox, say: (m: unknown) => r.webSocketMessage(ws, JSON.stringify(m)) };
  };
  return { r, add };
}

describe('SiteRoom — co-editing relay (#854)', () => {
  it('relays published updates and awareness to members, with the same grant rules as Docker', async () => {
    const { r, add } = room();
    const alice = add('s-alice', 'alice');
    const bob = add('s-bob', 'bob');
    const carol = add('s-carol', 'carol');
    const secret = new TextEncoder().encode(JWT_SECRET);
    for (const [c, user] of [[alice, 'alice'], [bob, 'bob']] as const) {
      c.say({ type: 'doc.join', doc: DOC, grant: (await signDocGrant({ siteId: 'site-1', userId: user, doc: DOC, write: true }, secret)).grant });
    }
    carol.say({ type: 'doc.join', doc: DOC, grant: (await signDocGrant({ siteId: 'site-1', userId: 'alice', doc: DOC }, secret)).grant });
    await flush();
    expect(alice.inbox.at(-1)).toMatchObject({ type: 'doc.joined' });
    expect(carol.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_FORBIDDEN' });

    await r.fetch(new Request('https://internal/publish', {
      method: 'POST',
      body: JSON.stringify({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'AQID', originSessionId: 's-alice' } }),
    }));
    expect(bob.inbox.at(-1)).toEqual({ type: 'doc.update', doc: DOC, generation: 1, update: 'AQID' });
    expect(alice.inbox.some((m) => m.type === 'doc.update')).toBe(false);

    alice.say({ type: 'doc.awareness', doc: DOC, update: btoa(String.fromCharCode(...encodeAwarenessEntry({ clientId: 5, clock: 1, state: { user: { color: '#7c3aed' } } }))) });
    await flush();
    expect(bob.inbox.at(-1)).toMatchObject({ type: 'doc.awareness', doc: DOC });
    expect(decodeAwarenessEntry(Uint8Array.from(atob(bob.inbox.at(-1).update), (ch) => ch.charCodeAt(0)), 4096)?.state).toEqual({
      user: { id: 'alice', name: 'alice', color: '#7c3aed' },
    });
    expect(carol.inbox.some((m) => m.type === 'doc.awareness')).toBe(false);

    // A closed session is forgotten.
    r.webSocketClose(bob.ws);
    await r.fetch(new Request('https://internal/publish', {
      method: 'POST',
      body: JSON.stringify({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'BBBB' } }),
    }));
    expect(bob.inbox.at(-1)).not.toMatchObject({ update: 'BBBB' });
    expect(alice.inbox.at(-1)).toMatchObject({ type: 'doc.update', update: 'BBBB' });
  });
});
