import { describe, expect, it } from 'vitest';
import { COEDIT_LIMITS } from '@lumibase/contracts/coedit';
import { CoEditRelay, MAX_DOCS_PER_SESSION, REGRANT_GRACE_MS, decodeAwarenessEntry, encodeAwarenessEntry, signDocGrant, verifyDocGrant } from '../coedit-relay';

const secret = new TextEncoder().encode('coedit-relay-test-secret');
const DOC = 'posts/item1/~/body/~';
const OTHER_DOC = 'posts/item1/~/notes/~';

type S = { sessionId: string; plane: 'studio' | 'public'; userId?: string; siteId: string; inbox: any[] };
const session = (sessionId: string, userId: string | undefined, plane: 'studio' | 'public' = 'studio', siteId = 'site-1'): S =>
  ({ sessionId, plane, userId, siteId, inbox: [] });

function relay(clock = { now: 1_800_000_000_000 }) {
  return new CoEditRelay<S>({ siteIdOf: (s) => s.siteId, secret: () => secret, send: (s, d) => s.inbox.push(d), now: () => clock.now });
}
const grantFor = async (userId: string, doc = DOC, siteId = 'site-1', now = 1_800_000_000_000) =>
  (await signDocGrant({ siteId, userId, doc, write: true, name: `${userId}@example.test` }, secret, now)).grant;
const frame = (clientId: number, state: Record<string, unknown> | null) =>
  btoa(String.fromCharCode(...encodeAwarenessEntry({ clientId, clock: 1, state })));
const decoded = (base64: string) => decodeAwarenessEntry(Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0)), 4096);

describe('doc grants (#854 CE4)', () => {
  it('verify only for the same site, user and document, until they expire', async () => {
    const now = 1_800_000_000_000;
    const grant = await grantFor('alice', DOC, 'site-1', now);
    const expect1 = { siteId: 'site-1', userId: 'alice', doc: DOC };
    expect(await verifyDocGrant(grant, secret, expect1, now)).toMatchObject({
      exp: now + COEDIT_LIMITS.grantTtlSeconds * 1000,
      write: true,
      name: 'alice@example.test',
    });
    for (const other of [{ siteId: 'site-2' }, { userId: 'bob' }, { doc: OTHER_DOC }]) {
      expect(await verifyDocGrant(grant, secret, { ...expect1, ...other }, now)).toBeNull();
    }
    expect(await verifyDocGrant(grant, secret, expect1, now + (COEDIT_LIMITS.grantTtlSeconds + 1) * 1000)).toBeNull();
    expect(await verifyDocGrant(grant, new TextEncoder().encode('another-secret'), expect1, now)).toBeNull();
  });
});

describe('CoEditRelay', () => {
  it('relays awareness and stored updates to joined members only, never echoing the origin', async () => {
    const r = relay();
    const alice = session('s-alice', 'alice');
    const bob = session('s-bob', 'bob');
    const carol = session('s-carol', 'carol'); // same room, never joined
    const all = [alice, bob, carol];
    await r.onMessage(alice, { type: 'doc.join', doc: DOC, grant: await grantFor('alice') });
    await r.onMessage(bob, { type: 'doc.join', doc: DOC, grant: await grantFor('bob') });
    expect(alice.inbox[0]).toMatchObject({ type: 'doc.joined', doc: DOC });

    await r.onMessage(alice, { type: 'doc.awareness', doc: DOC, update: frame(11, { user: { name: 'x', color: '#2563eb' } }) });
    expect(bob.inbox.at(-1)).toMatchObject({ type: 'doc.awareness', doc: DOC });
    expect(decoded(bob.inbox.at(-1).update)).toEqual({
      clientId: 11,
      clock: 1,
      state: { user: { id: 'alice', name: 'alice@example.test', color: '#2563eb' } },
    });
    expect(carol.inbox).toEqual([]);
    expect(alice.inbox.filter((m) => m.type === 'doc.awareness')).toEqual([]);

    expect(r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'BBB=', originSessionId: 's-alice' } }, all)).toBe(true);
    expect(bob.inbox.at(-1)).toEqual({ type: 'doc.update', doc: DOC, generation: 1, update: 'BBB=' });
    expect(alice.inbox.some((m) => m.type === 'doc.update')).toBe(false);
    expect(carol.inbox).toEqual([]);

    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 2, reset: true } }, all);
    expect(alice.inbox.at(-1)).toEqual({ type: 'doc.reset', doc: DOC, generation: 2 });
    // Not a doc event: left to collection fan-out.
    expect(r.deliver({ type: 'event', plane: 'studio', payload: null, collection: 'posts' }, all)).toBe(false);
  });

  it('refuses a grant for another user, document or site, and sessions that are not Studio users', async () => {
    const r = relay();
    const bob = session('s-bob', 'bob');
    await r.onMessage(bob, { type: 'doc.join', doc: DOC, grant: await grantFor('alice') });
    await r.onMessage(bob, { type: 'doc.join', doc: DOC, grant: await grantFor('bob', OTHER_DOC) });
    await r.onMessage(bob, { type: 'doc.join', doc: DOC, grant: await grantFor('bob', DOC, 'site-2') });
    expect(bob.inbox.map((m) => m.code)).toEqual(['DOC_FORBIDDEN', 'DOC_FORBIDDEN', 'DOC_FORBIDDEN']);

    const audience = session('s-aud', undefined, 'public');
    await r.onMessage(audience, { type: 'doc.join', doc: DOC, grant: 'x' });
    expect(audience.inbox[0]).toMatchObject({ code: 'DOC_FORBIDDEN' });
    const anon = session('s-anon', 'anon');
    await r.onMessage(anon, { type: 'doc.join', doc: DOC, grant: 'x' });
    expect(anon.inbox[0]).toMatchObject({ code: 'DOC_FORBIDDEN' });

    await r.onMessage(bob, { type: 'doc.join', doc: 'posts/../~/body/~', grant: 'x' });
    expect(bob.inbox.at(-1)).toMatchObject({ code: 'DOC_INVALID' });
    await r.onMessage(bob, { type: 'doc.awareness', doc: DOC, update: 'AAA=' });
    expect(bob.inbox.at(-1)).toMatchObject({ code: 'DOC_NOT_JOINED' });
  });

  it('stops delivering once the grant lapses, until it is renewed', async () => {
    const clock = { now: 1_800_000_000_000 };
    const r = relay(clock);
    const alice = session('s-alice', 'alice');
    await r.onMessage(alice, { type: 'doc.join', doc: DOC, grant: await grantFor('alice') });
    clock.now += (COEDIT_LIMITS.grantTtlSeconds + 1) * 1000;
    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'BBB=' } }, [alice]);
    expect(alice.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_GRANT_EXPIRED' });
    expect(alice.inbox.some((m) => m.type === 'doc.update')).toBe(false);

    await r.onMessage(alice, { type: 'doc.join', doc: DOC, grant: await grantFor('alice', DOC, 'site-1', clock.now) });
    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'CCC=' } }, [alice]);
    expect(alice.inbox.at(-1)).toMatchObject({ type: 'doc.update', update: 'CCC=' });
  });

  it('a regrant caps every membership to the grace: renewed sessions keep the field, the others lose it (#916)', async () => {
    const clock = { now: 1_800_000_000_000 };
    const r = relay(clock);
    const alice = session('s-alice', 'alice');
    const bob = session('s-bob', 'bob');
    const idle = session('s-idle', 'carol'); // in the room, no co-edited field open
    const all = [alice, bob, idle];
    for (const s of [alice, bob]) await r.onMessage(s, { type: 'doc.join', doc: DOC, grant: await grantFor(s.userId!) });
    await r.onMessage(bob, { type: 'doc.join', doc: OTHER_DOC, grant: await grantFor('bob', OTHER_DOC) });

    expect(r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { generation: 0, regrant: true } }, all)).toBe(true);
    expect(alice.inbox.at(-1)).toMatchObject({ type: 'doc.error', doc: DOC, code: 'DOC_GRANT_RENEW' });
    expect(bob.inbox.slice(-2).map((m) => [m.code, m.doc])).toEqual([['DOC_GRANT_RENEW', DOC], ['DOC_GRANT_RENEW', OTHER_DOC]]);
    expect(idle.inbox).toEqual([]);

    // Within the grace nothing is missed: both still receive.
    clock.now += REGRANT_GRACE_MS - 1;
    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'AAA=' } }, all);
    expect(bob.inbox.at(-1)).toMatchObject({ type: 'doc.update', update: 'AAA=' });
    // Alice renews (a grant issued after the change); Bob gets none.
    await r.onMessage(alice, { type: 'doc.join', doc: DOC, grant: await grantFor('alice', DOC, 'site-1', clock.now) });
    clock.now += 2;
    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: DOC, generation: 1, update: 'BBB=' } }, all);
    expect(alice.inbox.at(-1)).toMatchObject({ type: 'doc.update', update: 'BBB=' });
    expect(bob.inbox.at(-1)).toMatchObject({ type: 'doc.error', doc: DOC, code: 'DOC_GRANT_EXPIRED' });
    expect(JSON.stringify(bob.inbox)).not.toContain('BBB=');
    // A regrant never extends a membership that was about to lapse anyway.
    clock.now += COEDIT_LIMITS.grantTtlSeconds * 1000;
    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { generation: 0, regrant: true } }, all);
    expect(r.isMember(alice, DOC)).toBe(false);
  });

  it('caps documents per connection and forgets dropped sessions', async () => {
    const r = relay();
    const alice = session('s-alice', 'alice');
    for (let i = 0; i <= MAX_DOCS_PER_SESSION; i++) {
      const doc = `posts/item${i}/~/body/~`;
      await r.onMessage(alice, { type: 'doc.join', doc, grant: await grantFor('alice', doc) });
    }
    expect(alice.inbox.at(-1)).toMatchObject({ code: 'DOC_LIMIT' });
    r.drop(alice);
    alice.inbox.length = 0;
    r.deliver({ type: 'event', plane: 'studio', payload: null, doc: { id: 'posts/item0/~/body/~', generation: 1, update: 'A' } }, [alice]);
    expect(alice.inbox).toEqual([]);
  });
});
