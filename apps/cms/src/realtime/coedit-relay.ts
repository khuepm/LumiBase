import { SignJWT, jwtVerify } from 'jose';
import {
  COEDIT_LIMITS,
  decodeUpdateBase64,
  encodeUpdateBase64,
  formatCoEditDocKey,
  parseCoEditDocKey,
  type CoEditDocKey,
} from '@lumibase/contracts/coedit';
import type { ClientMessage, RealtimeEvent } from '@lumibase/contracts';

/**
 * Co-editing relay (#854 CE3/CE4), shared by the Cloudflare `SiteRoom` and
 * the Docker node hub so both behave the same.
 *
 * The room holds no document and decides nothing about content: document
 * updates are stored by the CMS over HTTP first (`/api/v1/coedit`) and only
 * then published here, so losing a room — eviction, hibernation, a restart —
 * never loses an acknowledged edit. The room relays:
 *
 *  - stored updates and generation resets to the sessions that joined the
 *    document (`doc` events published by the CMS);
 *  - awareness frames (cursors, selections) between those sessions.
 *
 * Joining needs a doc grant: a JWT the CMS signs after checking, with the
 * same permission resolver as REST, that the user may read the field. It
 * lives `COEDIT_LIMITS.grantTtlSeconds`; Studio renews it before it lapses.
 * A session whose grant lapsed (for example because its role lost access and
 * renewal was refused) stops receiving the document within that window.
 *
 * When permissions of the site change, the CMS publishes `doc.regrant`
 * (`bumpPermissionVersion`): every membership then lapses within
 * {@link REGRANT_GRACE_MS} unless its session renews, and renewing means a
 * fresh `GET /state`, which is checked against the new permissions. A revoked
 * collaborator is cut off in seconds instead of at the end of the grant.
 *
 * A grant joins once (its `jti` is remembered until it expires), says whether
 * the user may change the field (`w`: only then may the session send
 * awareness) and carries the name the relay stamps on that awareness, so
 * nobody can wear another collaborator's identity or move their cursor.
 * Awareness frames are parsed and re-encoded: one entry, the sender's own
 * client id, `user` + `cursor` only, `COEDIT_LIMITS.maxAwarenessStateBytes`.
 * A document takes `maxMembersPerDoc` sessions, `maxSessionsPerUserPerDoc` of
 * them from one user.
 */

const GRANT_TYPE = 'coedit';

/**
 * How long a membership survives a `regrant` without being renewed: enough
 * for a client to fetch `GET /state` and re-join, short enough that a person
 * who just lost access stops receiving the field almost at once.
 */
export const REGRANT_GRACE_MS = 10_000;

export interface DocGrantClaims {
  readonly siteId: string;
  readonly userId: string;
  readonly doc: string;
  /** May send awareness (the user may change the field). Absent = read only. */
  readonly write?: boolean;
  /** Name the relay stamps on this user's awareness state. */
  readonly name?: string;
}

/** What a verified grant tells the relay. */
export interface VerifiedDocGrant {
  /** Expiry (ms). */
  readonly exp: number;
  readonly write: boolean;
  readonly name: string;
  /** Grant id: each grant joins once. */
  readonly jti: string;
}

/** Sign a doc grant for `claims` (route side). */
export async function signDocGrant(claims: DocGrantClaims, secret: Uint8Array, now = Date.now()): Promise<{ grant: string; expiresAt: Date }> {
  const iat = Math.floor(now / 1000);
  const exp = iat + COEDIT_LIMITS.grantTtlSeconds;
  const grant = await new SignJWT({
    typ: GRANT_TYPE,
    siteId: claims.siteId,
    userId: claims.userId,
    doc: claims.doc,
    w: claims.write === true,
    name: (claims.name ?? claims.userId).slice(0, 128),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(crypto.randomUUID())
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(secret);
  return { grant, expiresAt: new Date(exp * 1000) };
}

/**
 * Verify a doc grant for a session: right type, signature, expiry, the same
 * site and user as the session, the document it names. `null` when any fails.
 */
export async function verifyDocGrant(
  grant: string,
  secret: Uint8Array,
  expect: { siteId: string; userId: string; doc: string },
  now = Date.now(),
): Promise<VerifiedDocGrant | null> {
  try {
    const { payload } = await jwtVerify(grant, secret, { algorithms: ['HS256'], currentDate: new Date(now) });
    const p = payload as Record<string, unknown>;
    if (p.typ !== GRANT_TYPE || p.siteId !== expect.siteId || p.userId !== expect.userId || p.doc !== expect.doc) {
      return null;
    }
    if (typeof p.exp !== 'number' || typeof p.jti !== 'string') return null;
    return {
      exp: p.exp * 1000,
      write: p.w === true,
      name: typeof p.name === 'string' && p.name ? p.name.slice(0, 128) : expect.userId,
      jti: p.jti,
    };
  } catch {
    return null;
  }
}

// ── Awareness frames ──────────────────────────────────────────────────────
//
// `y-protocols/awareness` update: varUint(n), then n × { varUint clientID,
// varUint clock, varString JSON state }. Parsed here so the relay forwards
// only one well-formed entry per frame, for the sender's own client id, with
// the identity taken from the grant instead of the payload.

function readVarUint(buf: Uint8Array, pos: { i: number }): number {
  let value = 0;
  let mult = 1;
  for (let n = 0; n < 8; n++) {
    if (pos.i >= buf.length) throw new Error('eof');
    const byte = buf[pos.i++]!;
    value += (byte & 0x7f) * mult;
    if (byte < 0x80) {
      if (!Number.isSafeInteger(value)) throw new Error('range');
      return value;
    }
    mult *= 128;
  }
  throw new Error('varuint too long');
}

function writeVarUint(out: number[], value: number): void {
  let v = value;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

export interface AwarenessEntry {
  readonly clientId: number;
  readonly clock: number;
  /** Parsed JSON state; `null` = the client left. */
  readonly state: Record<string, unknown> | null;
}

/** Decode a single-entry awareness update; `null` for anything else or over `maxStateBytes`. */
export function decodeAwarenessEntry(update: Uint8Array, maxStateBytes: number): AwarenessEntry | null {
  try {
    const pos = { i: 0 };
    if (readVarUint(update, pos) !== 1) return null;
    const clientId = readVarUint(update, pos);
    const clock = readVarUint(update, pos);
    const length = readVarUint(update, pos);
    if (length > maxStateBytes || pos.i + length !== update.length) return null;
    const json = new TextDecoder('utf-8', { fatal: true }).decode(update.subarray(pos.i, pos.i + length));
    const state = JSON.parse(json) as unknown;
    if (state === null) return { clientId, clock, state: null };
    if (typeof state !== 'object' || Array.isArray(state)) return null;
    return { clientId, clock, state: state as Record<string, unknown> };
  } catch {
    return null;
  }
}

export function encodeAwarenessEntry(entry: AwarenessEntry): Uint8Array {
  const out: number[] = [];
  writeVarUint(out, 1);
  writeVarUint(out, entry.clientId);
  writeVarUint(out, entry.clock);
  const json = new TextEncoder().encode(JSON.stringify(entry.state));
  writeVarUint(out, json.length);
  const head = Uint8Array.from(out);
  const frame = new Uint8Array(head.length + json.length);
  frame.set(head);
  frame.set(json, head.length);
  return frame;
}

const COLOR = /^#[0-9a-fA-F]{6}$/;

/** A relative position as `Y.relativePositionToJSON` writes it: small, flat. */
function isRelativePosition(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'assoc') {
      if (typeof v !== 'number') return false;
    } else if (key === 'tname') {
      if (v !== null && (typeof v !== 'string' || v.length > 64)) return false;
    } else if (key === 'item' || key === 'type') {
      if (v === null) continue;
      if (typeof v !== 'object' || Array.isArray(v)) return false;
      const id = v as Record<string, unknown>;
      if (Object.keys(id).some((k) => k !== 'client' && k !== 'clock')) return false;
      if (typeof id.client !== 'number' || typeof id.clock !== 'number') return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * The state the relay forwards: `user` stamped from the grant (only the
 * colour is the client's), `cursor` when it is a pair of relative positions,
 * nothing else. `null` for a state the relay refuses.
 */
export function stampAwarenessState(
  state: Record<string, unknown>,
  identity: { userId: string; name: string },
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const user = state.user as Record<string, unknown> | undefined;
  const color = user && typeof user === 'object' && typeof user.color === 'string' && COLOR.test(user.color) ? user.color : '#64748b';
  out.user = { id: identity.userId, name: identity.name, color };
  if ('cursor' in state && state.cursor !== null) {
    const cursor = state.cursor as Record<string, unknown>;
    if (typeof cursor !== 'object' || Array.isArray(cursor)) return null;
    if (Object.keys(cursor).some((k) => k !== 'anchor' && k !== 'head')) return null;
    if (!isRelativePosition(cursor.anchor) || !isRelativePosition(cursor.head)) return null;
    out.cursor = { anchor: cursor.anchor, head: cursor.head };
  } else if ('cursor' in state) {
    out.cursor = null;
  }
  return out;
}

// ── Relay ─────────────────────────────────────────────────────────────────

/** The fields a hub needs from its session object. */
export interface RelaySession {
  readonly sessionId: string;
  readonly plane: 'studio' | 'public';
  readonly userId?: string;
}

type Send<S> = (session: S, data: Record<string, unknown>) => void;

type DocMessage = Extract<ClientMessage, { type: 'doc.join' | 'doc.leave' | 'doc.awareness' }>;

export function isDocMessage(msg: ClientMessage): msg is DocMessage {
  return msg.type === 'doc.join' || msg.type === 'doc.leave' || msg.type === 'doc.awareness';
}

/** Canonical doc id, or `null` for anything that does not parse. */
function canonical(doc: string): CoEditDocKey | null {
  const key = parseCoEditDocKey(doc);
  return key && formatCoEditDocKey(key) === doc ? key : null;
}

interface Membership {
  /** Grant expiry (ms). */
  exp: number;
  readonly userId: string;
  write: boolean;
  name: string;
  /** Awareness client id this session speaks for, once it sent one. */
  clientId: number | null;
}

export class CoEditRelay<S extends RelaySession> {
  /** session → doc id → membership. */
  private readonly members = new Map<S, Map<string, Membership>>();
  /** `site \0 doc` → sessions following it (awareness fan-out without a scan). */
  private readonly byDoc = new Map<string, Set<S>>();
  /** Grant ids already used to join, until they expire (each grant joins once). */
  private readonly usedGrants = new Map<string, number>();

  constructor(
    private readonly opts: {
      readonly siteIdOf: (session: S) => string;
      readonly secret: () => Uint8Array | null;
      readonly send: Send<S>;
      readonly now?: () => number;
    },
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private error(session: S, doc: string, code: string, message: string): void {
    this.opts.send(session, { type: 'doc.error', doc, code, message });
  }

  private docKey(session: S, doc: string): string {
    return `${this.opts.siteIdOf(session)}\u0000${doc}`;
  }

  private remove(session: S, doc: string): void {
    const docs = this.members.get(session);
    docs?.delete(doc);
    if (docs && docs.size === 0) this.members.delete(session);
    const key = this.docKey(session, doc);
    const set = this.byDoc.get(key);
    set?.delete(session);
    if (set && set.size === 0) this.byDoc.delete(key);
  }

  /** Whether `session` currently receives `doc`; drops a lapsed membership once. */
  isMember(session: S, doc: string): boolean {
    const member = this.members.get(session)?.get(doc);
    if (!member) return false;
    if (member.exp > this.now()) return true;
    this.remove(session, doc);
    this.error(session, doc, 'DOC_GRANT_EXPIRED', 'Renew the document grant to keep receiving updates.');
    return false;
  }

  /** Mark a grant id used; `false` when it was used before. */
  private claimGrant(jti: string, exp: number): boolean {
    const now = this.now();
    if (this.usedGrants.size > 1024) {
      for (const [id, until] of this.usedGrants) if (until <= now) this.usedGrants.delete(id);
    }
    const until = this.usedGrants.get(jti);
    if (until !== undefined && until > now) return false;
    this.usedGrants.set(jti, exp);
    return true;
  }

  /**
   * Handle a `doc.*` client message from `session`. Every check that can
   * refuse it runs before any other session is looked at.
   */
  async onMessage(session: S, msg: DocMessage): Promise<void> {
    if (session.plane !== 'studio' || !session.userId || session.userId === 'anon') {
      this.error(session, msg.doc, 'DOC_FORBIDDEN', 'Co-editing needs a signed-in Studio user.');
      return;
    }
    if (!canonical(msg.doc)) {
      this.error(session, msg.doc, 'DOC_INVALID', 'Unknown document id.');
      return;
    }
    switch (msg.type) {
      case 'doc.join':
        await this.join(session, session.userId, msg.doc, msg.grant);
        return;
      case 'doc.leave':
        this.remove(session, msg.doc);
        this.opts.send(session, { type: 'doc.left', doc: msg.doc });
        return;
      case 'doc.awareness':
        this.awareness(session, msg.doc, msg.update);
    }
  }

  private async join(session: S, userId: string, doc: string, grant: string): Promise<void> {
    const secret = this.opts.secret();
    const verified = secret
      ? await verifyDocGrant(grant, secret, { siteId: this.opts.siteIdOf(session), userId, doc }, this.now())
      : null;
    if (!verified || !this.claimGrant(verified.jti, verified.exp)) {
      this.error(session, doc, 'DOC_FORBIDDEN', 'Invalid, expired or already used document grant.');
      return;
    }
    let docs = this.members.get(session);
    const existing = docs?.get(doc);
    if (existing) {
      // Renewal: same membership, new expiry and rights.
      existing.exp = verified.exp;
      existing.write = verified.write;
      existing.name = verified.name;
    } else {
      if (docs && docs.size >= MAX_DOCS_PER_SESSION) {
        this.error(session, doc, 'DOC_LIMIT', 'Too many open documents on this connection.');
        return;
      }
      const key = this.docKey(session, doc);
      const followers = [...(this.byDoc.get(key) ?? [])].filter((s) => this.isMember(s, doc));
      if (followers.length >= COEDIT_LIMITS.maxMembersPerDoc) {
        this.error(session, doc, 'DOC_LIMIT', 'Too many people have this document open.');
        return;
      }
      if (followers.filter((s) => s.userId === userId).length >= COEDIT_LIMITS.maxSessionsPerUserPerDoc) {
        this.error(session, doc, 'DOC_LIMIT', 'This document is open in too many of your tabs.');
        return;
      }
      if (!docs) this.members.set(session, (docs = new Map()));
      docs.set(doc, { exp: verified.exp, userId, write: verified.write, name: verified.name, clientId: null });
      let set = this.byDoc.get(key);
      if (!set) this.byDoc.set(key, (set = new Set()));
      set.add(session);
    }
    this.opts.send(session, { type: 'doc.joined', doc, expiresAt: new Date(verified.exp).toISOString() });
  }

  private awareness(session: S, doc: string, base64: string): void {
    if (!this.isMember(session, doc)) {
      this.error(session, doc, 'DOC_NOT_JOINED', 'Join the document first.');
      return;
    }
    const member = this.members.get(session)!.get(doc)!;
    if (!member.write) {
      this.error(session, doc, 'DOC_READ_ONLY', 'Read-only collaborators do not send cursors.');
      return;
    }
    const raw = decodeUpdateBase64(base64);
    const entry = raw ? decodeAwarenessEntry(raw, COEDIT_LIMITS.maxAwarenessStateBytes) : null;
    const state = entry?.state ? stampAwarenessState(entry.state, { userId: member.userId, name: member.name }) : null;
    if (!entry || (entry.state !== null && !state)) {
      this.error(session, doc, 'DOC_INVALID_AWARENESS', 'Malformed awareness frame.');
      return;
    }
    const peers = this.byDoc.get(this.docKey(session, doc)) ?? new Set<S>();
    // One client id per session and document; never one another session speaks for.
    for (const peer of peers) {
      if (peer !== session && this.members.get(peer)?.get(doc)?.clientId === entry.clientId) {
        this.error(session, doc, 'DOC_INVALID_AWARENESS', 'That awareness client belongs to another session.');
        return;
      }
    }
    member.clientId = entry.clientId;
    const frame = {
      type: 'doc.awareness',
      doc,
      update: encodeUpdateBase64(encodeAwarenessEntry({ clientId: entry.clientId, clock: entry.clock, state })),
    };
    for (const peer of [...peers]) {
      if (peer !== session && this.isMember(peer, doc)) this.opts.send(peer, frame);
    }
  }

  /**
   * Deliver a CMS-published `doc` event to the members of its document (other
   * than the session that sent the update). Returns `true` when the event was
   * a doc event, so the caller skips collection fan-out for it.
   */
  deliver(event: RealtimeEvent, sessions: Iterable<S>): boolean {
    const doc = event.doc;
    if (!doc) return false;
    if (doc.regrant) {
      for (const session of sessions) this.regrant(session);
      return true;
    }
    if (!doc.id || !canonical(doc.id)) return true;
    const frame = doc.reset
      ? { type: 'doc.reset', doc: doc.id, generation: doc.generation }
      : doc.update
        ? { type: 'doc.update', doc: doc.id, generation: doc.generation, update: doc.update }
        : null;
    if (!frame) return true;
    for (const session of sessions) {
      if (session.plane !== 'studio' || session.sessionId === doc.originSessionId) continue;
      if (this.isMember(session, doc.id)) this.opts.send(session, frame);
    }
    return true;
  }

  /**
   * Permissions changed: cap every membership of `session` to
   * {@link REGRANT_GRACE_MS} and ask it to renew now. A session whose user
   * lost access gets no new grant and is dropped when the grace ends; one
   * that still has access renews within it and misses nothing.
   */
  private regrant(session: S): void {
    const docs = this.members.get(session);
    if (!docs) return;
    const until = this.now() + REGRANT_GRACE_MS;
    for (const [doc, member] of docs) {
      if (member.exp > until) member.exp = until;
      this.opts.send(session, {
        type: 'doc.error',
        doc,
        code: 'DOC_GRANT_RENEW',
        message: 'Permissions changed; renew the document grant now.',
      });
    }
  }

  /** Forget a closed session. */
  drop(session: S): void {
    for (const doc of [...(this.members.get(session)?.keys() ?? [])]) this.remove(session, doc);
    this.members.delete(session);
  }
}

/** Documents one connection may follow at once (one item editor, many fields). */
export const MAX_DOCS_PER_SESSION = 32;
