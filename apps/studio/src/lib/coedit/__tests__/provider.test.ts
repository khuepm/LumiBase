import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  COEDIT_FRAGMENT,
  decodeUpdateBase64,
  encodeUpdateBase64,
  richTextToYDoc,
  yDocToRichText,
} from '@lumibase/contracts/coedit';
import type { RichTextDocument } from '@lumibase/contracts/richtext';
import { CoEditProvider, type CoEditChannel, type CoEditServerFrame, type CoEditTransport } from '../provider';

/**
 * Studio co-editing provider (#854 CE5) against an in-memory CMS + room that
 * follow the same contract as `/api/v1/coedit` and the realtime relay.
 */

const DOC = 'posts/item1/~/body/~';
const para = (text: string): RichTextDocument => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const settle = async (ms = 30) => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, ms / 5)); };

class FakeServer {
  doc = richTextToYDoc(para('hello'));
  generation = 1;
  stored = new Map<string, string>(); // updateId → update (dedupe)
  posts: string[] = [];
  checkpoints = 0;
  sessions = new Set<FakeSession>();
  /** While set, updates are refused as the CMS refuses them when its checkpoint keeps failing. */
  failing: { code: string; message: string } | null = null;
  canEdit = true;
  awarenessSent = 0;
  /** While set, every update is refused for good with this error. */
  refuse: { status: number; code: string; message: string; retryAfter?: number } | null = null;

  /** The item does not hold everything in `doc` yet (pending updates, or a compaction). */
  itemBehind = false;
  /** While set, checkpoints are refused (the item's validation, a pin…). */
  checkpointRefusal: { code: string; message: string } | null = null;
  /** While set, the next update is folded in by a compaction that reports this failure. */
  compactOnPost: { code: string; message: string } | null = null;
  /** While set, the CMS declines to co-edit the field (stored value over the structure limits). */
  notCoEditable = false;
  /** Every POST /updates attempt, refused ones included. */
  attempts = 0;
  /** Simulated latency of POST /updates (ms), and the most requests ever in flight at once. */
  latencyMs = 0;
  inFlight = 0;
  maxInFlight = 0;

  replace(value: RichTextDocument) {
    this.doc = richTextToYDoc(value);
    this.generation += 1;
    this.itemBehind = false;
    for (const s of this.sessions) s.deliver({ type: 'doc.reset', doc: DOC, generation: this.generation });
  }

  /** Compact to the current content: new generation, the item still behind. */
  compact() {
    this.doc = richTextToYDoc(yDocToRichText(this.doc));
    this.generation += 1;
    this.itemBehind = true;
    for (const s of this.sessions) s.deliver({ type: 'doc.reset', doc: DOC, generation: this.generation });
  }
}

class FakeSession implements CoEditChannel {
  online = true;
  /** Only the realtime socket is down; HTTP (the transport) still works. */
  socketDown = false;
  closeHandlers = new Set<() => void>();
  id = `s-${Math.random().toString(36).slice(2, 8)}`;
  handlers = new Set<(f: CoEditServerFrame) => void>();
  openHandlers = new Set<() => void>();
  joined = false;
  constructor(private readonly server: FakeServer) { server.sessions.add(this); }
  sessionId() { return this.online && !this.socketDown ? this.id : null; }
  onClose(handler: () => void) { this.closeHandlers.add(handler); return () => this.closeHandlers.delete(handler); }
  dropSocket() { this.socketDown = true; this.joined = false; for (const h of this.closeHandlers) h(); }
  restoreSocket() { this.socketDown = false; for (const h of this.openHandlers) h(); }
  send(frame: Record<string, unknown>) {
    if (!this.online || this.socketDown) return false;
    if (frame.type === 'doc.join') this.joined = true;
    if (frame.type === 'doc.awareness') {
      this.server.awarenessSent += 1;
      for (const peer of this.server.sessions) if (peer !== this && peer.joined && peer.online) peer.deliver(frame as CoEditServerFrame);
    }
    return true;
  }
  subscribe(_doc: string, handler: (f: CoEditServerFrame) => void) { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  onOpen(handler: () => void) { this.openHandlers.add(handler); return () => this.openHandlers.delete(handler); }
  deliver(frame: CoEditServerFrame) { if (this.online && this.joined) for (const h of this.handlers) h(frame); }
  goOffline() { this.online = false; this.joined = false; }
  goOnline() { this.online = true; for (const h of this.openHandlers) h(); }

  transport(): CoEditTransport {
    const server = this.server;
    const offline = () => Object.assign(new Error('network'), { status: undefined });
    return {
      getState: async (_doc, sv) => {
        if (!this.online) throw offline();
        if (server.notCoEditable) throw { status: 409, body: { errors: [{ code: 'NOT_COEDITABLE', message: 'too many nodes' }] } };
        const update = sv ? Y.encodeStateAsUpdate(server.doc, decodeUpdateBase64(sv)!) : Y.encodeStateAsUpdate(server.doc);
        return {
          generation: server.generation,
          update: encodeUpdateBase64(update),
          stateVector: '',
          grant: 'g',
          grantExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          canEdit: server.canEdit,
          checkpointError: server.failing,
          pending: { updates: server.itemBehind ? 1 : 0, bytes: 0, overdue: false },
        };
      },
      postUpdate: async (body, sessionId) => {
        server.attempts += 1;
        server.inFlight += 1;
        server.maxInFlight = Math.max(server.maxInFlight, server.inFlight);
        try {
          if (server.latencyMs) await new Promise((r) => setTimeout(r, server.latencyMs));
        } finally {
          server.inFlight -= 1;
        }
        if (!this.online) throw offline();
        if (server.notCoEditable) throw { status: 409, body: { errors: [{ code: 'NOT_COEDITABLE', message: 'too many nodes' }] } };
        if (server.refuse) {
          throw {
            status: server.refuse.status,
            retryAfter: server.refuse.retryAfter ?? null,
            body: { errors: [{ code: server.refuse.code, message: server.refuse.message }] },
          };
        }
        if (server.failing) {
          throw { status: 409, body: { errors: [{ code: 'CHECKPOINT_FAILING', message: 'Cannot save.', reason: server.failing }] } };
        }
        if (body.generation !== server.generation) {
          throw { status: 409, body: { errors: [{ code: 'GENERATION_CHANGED', generation: server.generation }] } };
        }
        const duplicate = server.stored.has(body.updateId);
        server.posts.push(body.updateId);
        if (!duplicate) {
          server.stored.set(body.updateId, body.update);
          Y.applyUpdate(server.doc, decodeUpdateBase64(body.update)!);
          for (const s of server.sessions) {
            if (s.id !== sessionId) s.deliver({ type: 'doc.update', doc: DOC, generation: server.generation, update: body.update });
          }
        }
        server.itemBehind = true;
        if (server.compactOnPost) {
          const checkpointError = server.compactOnPost;
          server.compactOnPost = null;
          server.compact();
          return { generation: server.generation, duplicate, checkpointed: false, itemBehind: true, checkpointError };
        }
        return { generation: server.generation, duplicate, checkpointed: false, itemBehind: true };
      },
      checkpoint: async () => {
        server.checkpoints += 1;
        if (server.checkpointRefusal) throw { status: 422, body: { errors: [server.checkpointRefusal] } };
        server.itemBehind = false;
      },
      reset: async () => {
        server.failing = null;
        server.replace(yDocToRichText(server.doc));
        return { status: 'reset', generation: server.generation };
      },
    };
  }
}

const providers: CoEditProvider[] = [];
function client(server: FakeServer, name = 'A', extra: { onNotCoEditable?: (reason: string) => void; timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } } = {}) {
  const session = new FakeSession(server);
  const provider = new CoEditProvider({ doc: DOC, transport: session.transport(), channel: session, user: { name, color: '#123456' }, flushDelayMs: 1, idleCheckpointMs: 0, ...extra });
  providers.push(provider);
  const text = () => (provider.ydoc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
  return { provider, session, insert: (at: number, s: string) => text().insert(at, s), value: () => yDocToRichText(provider.ydoc) };
}

afterEach(async () => {
  for (const p of providers.splice(0)) await p.destroy();
});

describe('CoEditProvider (#854)', () => {
  // Browsers' `setTimeout`/`clearTimeout` throw "Illegal invocation" when called
  // as a method of another object (`{ setTimeout }.setTimeout(...)`); Node does
  // not. Found by the two-browser e2e: the first awareness update threw.
  it('calls the default timers unbound, as a browser requires', async () => {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const guard = (fn: (...args: never[]) => unknown) =>
      function (this: unknown, ...args: never[]) {
        if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
        return fn(...args);
      };
    vi.stubGlobal('setTimeout', guard(realSet as never));
    vi.stubGlobal('clearTimeout', guard(realClear as never));
    try {
      const a = client(new FakeServer(), 'A');
      await settle();
      expect(() => a.provider.awareness.setLocalStateField('cursor', { anchor: 1 })).not.toThrow();
      a.insert(0, 'x');
      await settle();
      expect(a.provider.status).toBe('synced');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('two editors typing at once converge, and a late joiner gets the current text', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    const b = client(server, 'B');
    await settle();
    a.insert(0, 'A');
    b.insert(5, 'B');
    await settle();
    expect(a.value()).toEqual(b.value());
    expect(yDocToRichText(server.doc)).toEqual(a.value());
    expect(a.provider.status).toBe('synced');

    const c = client(server, 'C');
    await settle();
    expect(c.value()).toEqual(a.value());
  });

  it('keeps typing offline and merges on reconnect without duplicating text', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    const b = client(server, 'B');
    await settle();
    a.session.goOffline();
    a.insert(5, ' offline');
    b.insert(0, '>');
    await settle();
    expect(a.provider.status).toBe('offline');
    expect(a.provider.hasUnsavedEdits).toBe(true);

    a.session.goOnline();
    await settle(60);
    expect(a.value()).toEqual(para('>hello offline'));
    expect(b.value()).toEqual(para('>hello offline'));
    expect(yDocToRichText(server.doc)).toEqual(para('>hello offline'));
    expect(a.provider.hasUnsavedEdits).toBe(false);
  });

  it('renews its grant at once when the room asks (permissions changed), and stops when the renewal is refused (#916)', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    const session = a.session;
    const transport = session.transport();
    let states = 0;
    let forbidden = false;
    const provider = new CoEditProvider({
      doc: DOC,
      channel: session,
      transport: {
        ...transport,
        getState: async (doc, sv) => {
          states += 1;
          if (forbidden) throw { status: 403, body: { errors: [{ code: 'FORBIDDEN', message: 'No read access to this field.' }] } };
          return transport.getState(doc, sv);
        },
      },
      flushDelayMs: 1,
      idleCheckpointMs: 0,
    });
    providers.push(provider);
    await settle();
    expect(provider.status).toBe('synced');
    const before = states;

    session.deliver({ type: 'doc.error', doc: DOC, code: 'DOC_GRANT_RENEW', message: 'Permissions changed' });
    await settle();
    expect(states).toBe(before + 1);
    expect(provider.status).toBe('synced');

    forbidden = true;
    session.deliver({ type: 'doc.error', doc: DOC, code: 'DOC_GRANT_RENEW', message: 'Permissions changed' });
    await settle();
    expect(provider.status).toBe('error');
  });

  it('disconnected for 10 s while typing: the edits merge on reconnect, with no duplicate text (#917)', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    const b = client(server, 'B');
    await settle();
    const realNow = Date.now;
    let skew = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    try {
      a.session.goOffline();
      // A keeps typing, one keystroke at a time, across the outage; every
      // attempt to send fails and is retried with the same batch id.
      let at = 'hello'.length;
      for (const ch of ' offline') {
        a.insert(at++, ch);
        await settle(10);
      }
      b.insert(0, '>');
      b.insert(1, '>');
      await settle();
      skew += 10_000;
      expect(a.provider.status).toBe('offline');
      expect(a.value()).toEqual(para('hello offline')); // nothing of B yet, nothing lost

      a.session.goOnline();
      await settle(80);
    } finally {
      vi.restoreAllMocks();
    }
    for (const side of [a.value(), b.value(), yDocToRichText(server.doc)]) expect(side).toEqual(para('>>hello offline'));
    expect(a.provider.hasUnsavedEdits).toBe(false);
    expect(a.provider.status).toBe('synced');
    // Stored once each: no update id was stored twice.
    expect(new Set(server.stored.keys()).size).toBe(server.stored.size);
  });

  it('a remote cursor stays on its character after concurrent inserts before it (#917)', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    const b = client(server, 'B');
    await settle();
    const textOf = (p: CoEditProvider) => (p.ydoc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
    // A's caret sits before the second "l" of "hello" (index 3), as the editor
    // publishes it: a pair of Yjs relative positions.
    const caret = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(textOf(a.provider), 3));
    a.provider.awareness.setLocalStateField('cursor', { anchor: caret, head: caret });
    await settle(150);
    // Both insert before it at the same time; A also types after it.
    b.insert(0, 'BB');
    a.insert(1, 'A');
    a.insert(6, '!');
    await settle();
    expect(b.value()).toEqual(a.value());

    const seen = [...b.provider.awareness.getStates().values()].find((s) => (s.user as { name?: string })?.name === 'A');
    expect(seen?.cursor).toBeTruthy();
    const resolve = (p: CoEditProvider) => {
      const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON((seen!.cursor as { anchor: unknown }).anchor), p.ydoc);
      return { index: abs!.index, next: textOf(p).toString().slice(abs!.index, abs!.index + 2) };
    };
    // Three characters were inserted before it: index 3 → 6, still before "lo".
    expect(resolve(b.provider)).toEqual({ index: 6, next: 'lo' });
    expect(resolve(a.provider)).toEqual({ index: 6, next: 'lo' });
  });

  it('with only the socket down it says so and keeps merging over HTTP, then goes back to live (#917)', async () => {
    const server = new FakeServer();
    // The provider's own timers, sped up 100×: the 5 s poll fires after 50 ms.
    const fast = {
      setTimeout: ((fn: () => void, ms?: number) => setTimeout(fn, (ms ?? 0) / 100)) as typeof setTimeout,
      clearTimeout: ((id: ReturnType<typeof setTimeout>) => clearTimeout(id)) as typeof clearTimeout,
    };
    const a = client(server, 'A', { timers: fast });
    const b = client(server, 'B');
    await settle();
    expect(a.provider.status).toBe('synced');

    a.session.dropSocket();
    expect(a.provider.status).toBe('reconnecting');
    expect(a.provider.live).toBe(false);
    // A's edits are still stored as typed; B's reach A by polling, with no socket.
    a.insert(5, ' via http');
    b.insert(0, '>');
    await settle(200);
    expect(yDocToRichText(server.doc)).toEqual(para('>hello via http'));
    expect(a.value()).toEqual(para('>hello via http'));
    expect(b.value()).toEqual(para('>hello via http'));
    expect(a.provider.status).toBe('reconnecting');
    expect(a.provider.hasUnsavedEdits).toBe(false);

    a.session.restoreSocket();
    await settle();
    expect(a.provider.status).toBe('synced');
    b.insert(0, '!');
    await settle();
    expect(a.value()).toEqual(para('!>hello via http'));
  });

  it('a field whose socket never opened is not reported as reconnecting, and can be handed back to the form (#917)', async () => {
    const server = new FakeServer();
    const session = new FakeSession(server);
    session.socketDown = true;
    const declined: string[] = [];
    const provider = new CoEditProvider({ doc: DOC, transport: session.transport(), channel: session, flushDelayMs: 1, idleCheckpointMs: 0, onNotCoEditable: (r) => declined.push(r) });
    providers.push(provider);
    await settle();
    expect(provider.status).toBe('synced'); // the owner decides what a channel that never opens means
    provider.stopCoEditing('The realtime connection is unavailable.');
    expect(provider.status).toBe('unsupported');
    expect(declined).toEqual(['The realtime connection is unavailable.']);
    const posts = server.attempts;
    (provider.ydoc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).insert(0, [new Y.XmlText('x')]);
    await settle();
    expect(server.attempts).toBe(posts); // nothing more is sent: the form saves the field
  });

  it('retries a batch whose acknowledgement was lost with the same id, stored once', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    const transport = a.session.transport();
    let dropReply = true;
    (a.provider as unknown as { opts: { transport: CoEditTransport } }).opts.transport.postUpdate = async (body, sid) => {
      const result = await transport.postUpdate(body, sid);
      if (dropReply) { dropReply = false; throw Object.assign(new Error('reset'), { status: undefined }); }
      return result;
    };
    a.insert(5, '!');
    await settle(1_200);
    expect(server.posts.length).toBe(2);
    expect(new Set(server.posts).size).toBe(1);
    expect(server.stored.size).toBe(1);
    expect(yDocToRichText(server.doc)).toEqual(para('hello!'));
  });

  it('an outside replacement loads the new value and keeps unsaved text for an explicit decision', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    a.session.goOffline();
    a.insert(5, ' mine');
    server.replace(para('replaced'));
    a.session.goOnline();
    await settle(60);
    expect(a.provider.generation).toBe(2);
    expect(a.value()).toEqual(para('replaced'));
    expect(a.provider.stale).toEqual(para('hello mine'));
    expect(a.provider.status).toBe('stale');
    const epoch = a.provider.epoch;
    a.provider.applyStale();
    await settle();
    expect(a.provider.epoch).toBe(epoch);
    expect(yDocToRichText(server.doc)).toEqual(para('hello mine'));
    expect(a.provider.status).toBe('synced');
  });

  it('relays awareness (names, cursors) to the other editor', async () => {
    const server = new FakeServer();
    const a = client(server, 'Alice');
    const b = client(server, 'Bob');
    await settle();
    a.provider.awareness.setLocalStateField('cursor', { anchor: 1, head: 1 });
    await settle(200);
    const states = [...b.provider.awareness.getStates().values()];
    expect(states).toContainEqual(expect.objectContaining({ user: { name: 'Alice', color: '#123456' }, cursor: { anchor: 1, head: 1 } }));
  });

  it('checkpoints what it sent on leave', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    a.insert(0, 'x');
    await a.provider.destroy();
    expect(server.checkpoints).toBe(1);
  });

  it('a document that cannot be saved keeps the edits, says why, and sends them once it can be saved again', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.failing = { code: 'VALIDATION', message: 'Body is too long.' };
    a.insert(5, ' kept');
    await settle(60);
    expect(a.provider.status).toBe('blocked');
    expect(a.provider.blockedReason).toBe('Body is too long.');
    expect(a.provider.hasUnsavedEdits).toBe(true);

    server.failing = null; // e.g. a collaborator removed what the validation rule refused
    await settle(1_300);
    expect(yDocToRichText(server.doc)).toEqual(para('hello kept'));
    // Stored in the co-editing document; "saved" once the item has it too.
    await a.provider.checkpoint();
    expect(a.provider.status).toBe('synced');
    expect(a.provider.blockedReason).toBeNull();
  });

  it('a stuck document can be reset to the last saved value; unsaved text is kept as stale', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.failing = { code: 'CHECKPOINT_REFUSED', message: 'Pinned.' };
    a.insert(0, 'x');
    await settle(60);
    expect(a.provider.status).toBe('blocked');
    await a.provider.resetDocument();
    await settle(60);
    expect(a.provider.generation).toBe(2);
    expect(a.provider.blockedReason).toBeNull();
    expect(a.value()).toEqual(para('hello'));
    expect(a.provider.stale).toEqual(para('xhello'));
  });

  it('joining a document whose checkpoint fails shows it at once', async () => {
    const server = new FakeServer();
    server.failing = { code: 'VALIDATION', message: 'Body is too long.' };
    const a = client(server, 'A');
    await settle();
    expect(a.provider.status).toBe('blocked');
    expect(a.provider.blockedReason).toBe('Body is too long.');
  });

  it('a read-only collaborator sends no awareness', async () => {
    const server = new FakeServer();
    server.canEdit = false;
    const r = client(server, 'Reader');
    await settle();
    r.provider.awareness.setLocalStateField('cursor', { anchor: 1, head: 1 });
    await settle(200);
    expect(server.awarenessSent).toBe(0);
  });

  it('a reader served the unstored seed (generation 0) reloads once the document exists', async () => {
    const server = new FakeServer();
    server.generation = 0;
    const r = client(server, 'Reader');
    await settle();
    expect(r.provider.generation).toBe(0);
    // An editor's first update creates the document from a fresh seed.
    server.doc = richTextToYDoc(para('hello'));
    server.generation = 1;
    const sv = Y.encodeStateVector(server.doc);
    ((server.doc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText).insert(5, '!');
    const update = encodeUpdateBase64(Y.encodeStateAsUpdate(server.doc, sv));
    for (const s of server.sessions) s.deliver({ type: 'doc.update', doc: DOC, generation: 1, update });
    await settle(60);
    expect(r.provider.generation).toBe(1);
    expect(r.value()).toEqual(para('hello!'));
  });

  it('a reader on the unstored seed that reconnects after the document was created loads it whole, not merged into its seed', async () => {
    const server = new FakeServer();
    server.generation = 0;
    const r = client(server, 'Reader');
    await settle();
    r.session.goOffline();
    server.doc = richTextToYDoc(para('hello')); // another seed of the same value: other client id
    server.generation = 1;
    r.session.goOnline();
    await settle(60);
    expect(r.provider.generation).toBe(1);
    expect(r.value()).toEqual(para('hello'));
  });

  it('a reader on the unstored seed never merges a second seed into it on renewal', async () => {
    const server = new FakeServer();
    server.generation = 0;
    const r = client(server, 'Reader');
    await settle();
    // The field is replaced while nobody edits it: still no stored document.
    server.doc = richTextToYDoc(para('replaced'));
    await r.provider.sync(); // grant renewal
    await settle();
    expect(r.provider.generation).toBe(0);
    expect(r.value()).toEqual(para('replaced'));
    // Renewing again against the same seed changes nothing (no re-key).
    const epoch = r.provider.epoch;
    await r.provider.sync();
    await settle();
    expect(r.provider.epoch).toBe(epoch);
    expect(r.value()).toEqual(para('replaced'));
  });

  it('an edit the field refuses (validation, size) is not lost: the editor resyncs and keeps it as stale, with the reason', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.refuse = { status: 422, code: 'VALIDATION', message: 'body: Text is 40 characters; the maximum is 12.' };
    a.insert(5, ' and far too long for the rule');
    await settle(60);
    expect(a.provider.status).toBe('stale');
    expect(a.provider.refusedReason).toBe('body: Text is 40 characters; the maximum is 12.');
    expect(a.provider.stale).toEqual(para('hello and far too long for the rule'));
    expect(a.value()).toEqual(para('hello'));
    expect(a.provider.hasUnsavedEdits).toBe(false);

    // Editing continues from the stored document.
    server.refuse = null;
    a.provider.discardStale();
    expect(a.provider.refusedReason).toBeNull();
    a.insert(5, '!');
    await settle();
    expect(yDocToRichText(server.doc)).toEqual(para('hello!'));
  });

  it('the kept (stale) text survives a later reset until the editor decides', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.refuse = { status: 422, code: 'VALIDATION', message: 'too long' };
    a.insert(5, ' refused');
    await settle(60);
    expect(a.provider.stale).toEqual(para('hello refused'));
    server.refuse = null;
    // Before A decides, the field moves to a new generation (outside write, compaction).
    server.replace(para('hello'));
    await settle(60);
    expect(a.provider.generation).toBe(2);
    expect(a.provider.stale).toEqual(para('hello refused'));
    expect(a.provider.status).toBe('stale');
  });

  it('keystrokes typed while a reset is loading are kept, not lost', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    const transport = a.session.transport();
    let release: () => void = () => undefined;
    (a.provider as unknown as { opts: { transport: CoEditTransport } }).opts.transport.getState = async (doc, sv) => {
      await new Promise<void>((r) => { release = r; });
      return transport.getState(doc, sv);
    };
    server.replace(para('outside')); // `doc.reset` frame → the provider reloads, waiting on getState
    await settle();
    a.insert(5, ' typed meanwhile');
    release();
    await settle(60);
    expect(a.provider.generation).toBe(2);
    expect(a.provider.stale).toEqual(para('hello typed meanwhile'));
  });

  it('text typed after an undecided banner survives a second reset: both versions are kept, oldest first, with their reasons', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.refuse = { status: 422, code: 'VALIDATION', message: 'first reason' };
    a.insert(5, ' one');
    await settle(60);
    expect(a.provider.staleTexts).toHaveLength(1);
    // The editor keeps typing without deciding; this one is refused too.
    server.refuse = { status: 413, code: 'TOO_LARGE', message: 'second reason' };
    a.insert(0, 'two ');
    await settle(60);
    expect(a.provider.staleTexts).toEqual([
      { doc: para('hello one'), reason: 'first reason' },
      { doc: para('two hello'), reason: 'second reason' },
    ]);
    expect(a.provider.refusedReason).toBe('first reason');
    server.refuse = null;
    a.provider.discardStale();
    expect(a.provider.stale).toEqual(para('two hello'));
    expect(a.provider.refusedReason).toBe('second reason');
  });

  it('a 429 says so and waits the time the server asked before sending again', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.refuse = { status: 429, code: 'RATE_LIMITED', message: 'slow down', retryAfter: 2 };
    a.insert(5, '!');
    await settle(60);
    expect(a.provider.status).toBe('throttled');
    expect(a.provider.retryAfter).toBe(2);
    expect(a.provider.hasUnsavedEdits).toBe(true);
    const posts = server.posts.length;
    server.refuse = null;
    await settle(1_200);
    expect(server.posts.length).toBe(posts); // not before the 2 s the server asked for
    await settle(1_200);
    expect(yDocToRichText(server.doc)).toEqual(para('hello!'));
    expect(a.provider.status).toBe('synced');
  });

  // ── Review 5 ────────────────────────────────────────────────────────────

  it('eleven resets with typing in between drop nothing; at the cap the editor is locked until the editor decides', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.refuse = { status: 422, code: 'VALIDATION', message: 'refused' };
    for (let i = 0; i < 11; i++) {
      a.insert(0, `t${i} `);
      await settle(60);
    }
    expect(a.provider.staleTexts).toHaveLength(11);
    for (let i = 0; i < 11; i++) expect(a.provider.staleTexts[i]!.doc).toEqual(para(`t${i} hello`));
    expect(a.provider.locked).toBe(true);
    expect(a.provider.status).toBe('locked');
    server.refuse = null;
    for (let i = 0; i < 2; i++) a.provider.discardStale();
    expect(a.provider.locked).toBe(false);
  });

  it('after a compaction, an outside replacement still keeps the acknowledged text the item never got', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    a.insert(5, ' typed');
    await settle(); // acknowledged
    server.compact(); // the item refuses; the content is compacted, not stored
    await settle(60);
    expect(a.provider.stale).toBeNull();
    server.replace(para('outside'));
    await settle(60);
    expect(a.provider.stale).toEqual(para('hello typed'));
  });

  it('after a compaction, leaving still asks for a checkpoint', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    a.insert(5, '!');
    await settle();
    server.compact();
    await settle(60);
    const before = server.checkpoints;
    await a.provider.destroy();
    expect(server.checkpoints).toBe(before + 1);
  });

  it('after a compaction the item refused, the status says why instead of "Saved"', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.compactOnPost = { code: 'VALIDATION', message: 'quote blocks are not enabled' };
    a.insert(5, '!');
    await settle(60);
    expect(a.provider.generation).toBe(2);
    expect(a.provider.status).toBe('blocked');
    expect(a.provider.blockedReason).toBe('quote blocks are not enabled');
  });

  it('a refused idle checkpoint is reported, not thrown', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    a.insert(5, '!');
    await settle();
    server.checkpointRefusal = { code: 'VALIDATION', message: 'too long' };
    await expect(a.provider.checkpoint()).resolves.toBeUndefined();
    expect(a.provider.status).toBe('blocked');
    expect(a.provider.blockedReason).toBe('too long');
  });

  it('a late GENERATION_CHANGED for a reset already done keeps what was typed since', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    const transport = a.session.transport();
    let release: () => void = () => undefined;
    let first = true;
    (a.provider as unknown as { opts: { transport: CoEditTransport } }).opts.transport.postUpdate = async (body, sid) => {
      if (first) {
        first = false;
        await new Promise<void>((r) => { release = r; });
      }
      return transport.postUpdate(body, sid);
    };
    a.insert(5, ' old');
    await settle(); // in flight, held
    server.replace(para('outside')); // reset to generation 2 completes meanwhile
    await settle(60);
    a.insert(0, 'new ');
    release(); // the held request now gets GENERATION_CHANGED (generation 2)
    await settle(1_300);
    expect(yDocToRichText(server.doc)).toEqual(para('new outside'));
  });

  // ── Backlog: fields over the co-editing structure limits ─────────────────

  it('a field the CMS will not co-edit stops the provider and tells its owner, without retrying', async () => {
    const server = new FakeServer();
    server.notCoEditable = true;
    const declined: string[] = [];
    const a = client(server, 'A', { onNotCoEditable: (reason) => declined.push(reason) });
    await settle(60);
    expect(a.provider.status).toBe('unsupported');
    expect(declined).toEqual(['too many nodes']);
    expect(a.provider.notCoEditableReason).toBe('too many nodes');
  });

  it('an open field that an outside write took over the limits falls back on the next update, and sends nothing more', async () => {
    const server = new FakeServer();
    const declined: string[] = [];
    const a = client(server, 'A', { onNotCoEditable: (reason) => declined.push(reason) });
    await settle();
    server.notCoEditable = true;
    a.insert(5, '!');
    await settle(60);
    expect(a.provider.status).toBe('unsupported');
    expect(declined).toHaveLength(1);
    expect(a.provider.hasUnsavedEdits).toBe(false);
    const posts = server.posts.length;
    a.insert(0, 'more ');
    await settle(60);
    expect(server.posts.length).toBe(posts);
    expect(server.checkpoints).toBe(0);
  });

  // ── Backlog: flushing ────────────────────────────────────────────────────

  it('typing during a 429 wait sends nothing until the time the server asked for', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.refuse = { status: 429, code: 'RATE_LIMITED', message: 'slow down', retryAfter: 1 };
    a.insert(5, '!');
    await settle(60);
    expect(a.provider.status).toBe('throttled');
    const attempts = server.attempts;
    server.refuse = null;
    for (let i = 0; i < 5; i++) {
      a.insert(0, 'x');
      await settle(60);
    }
    expect(server.attempts).toBe(attempts); // keystrokes only queue while throttled
    await settle(1_000);
    expect(yDocToRichText(server.doc)).toEqual(para('xxxxxhello!'));
    // The held batch (same id), then everything typed meanwhile as one batch.
    expect(server.attempts - attempts).toBe(2);
    expect(a.provider.status).toBe('synced');
  });

  it('never has two requests in flight: typing, retries and a checkpoint share one send loop', async () => {
    const server = new FakeServer();
    const a = client(server, 'A');
    await settle();
    server.latencyMs = 40;
    for (let i = 0; i < 6; i++) {
      a.insert(0, `${i}`);
      await settle(10);
    }
    await Promise.all([a.provider.flush(), a.provider.checkpoint(), a.provider.flush()]);
    await settle(200);
    expect(server.maxInFlight).toBe(1);
    expect(yDocToRichText(server.doc)).toEqual(para('543210hello'));
    expect(new Set(server.posts).size).toBe(server.posts.length); // no batch sent twice
  });
});
