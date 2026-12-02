import { SignJWT, jwtVerify } from 'jose';
import { COEDIT_LIMITS, formatCoEditDocKey, parseCoEditDocKey, type CoEditDocKey } from '@lumibase/contracts/coedit';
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
 */

const GRANT_TYPE = 'coedit';

export interface DocGrantClaims {
  readonly siteId: string;
  readonly userId: string;
  readonly doc: string;
}

/** Sign a doc grant for `claims` (route side). */
export async function signDocGrant(claims: DocGrantClaims, secret: Uint8Array, now = Date.now()): Promise<{ grant: string; expiresAt: Date }> {
  const iat = Math.floor(now / 1000);
  const exp = iat + COEDIT_LIMITS.grantTtlSeconds;
  const grant = await new SignJWT({ typ: GRANT_TYPE, siteId: claims.siteId, userId: claims.userId, doc: claims.doc })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(secret);
  return { grant, expiresAt: new Date(exp * 1000) };
}

/**
 * Verify a doc grant for a session: right type, signature, expiry, the same
 * site and user as the session, the document it names. Returns the expiry
 * (ms) or `null`.
 */
export async function verifyDocGrant(
  grant: string,
  secret: Uint8Array,
  expect: { siteId: string; userId: string; doc: string },
  now = Date.now(),
): Promise<number | null> {
  try {
    const { payload } = await jwtVerify(grant, secret, { algorithms: ['HS256'], currentDate: new Date(now) });
    const p = payload as Record<string, unknown>;
    if (p.typ !== GRANT_TYPE || p.siteId !== expect.siteId || p.userId !== expect.userId || p.doc !== expect.doc) {
      return null;
    }
    return typeof p.exp === 'number' ? p.exp * 1000 : null;
  } catch {
    return null;
  }
}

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

export class CoEditRelay<S extends RelaySession> {
  /** session → doc id → grant expiry (ms). */
  private readonly members = new Map<S, Map<string, number>>();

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

  /** Whether `session` currently receives `doc`; drops a lapsed membership once. */
  isMember(session: S, doc: string): boolean {
    const docs = this.members.get(session);
    const exp = docs?.get(doc);
    if (exp === undefined) return false;
    if (exp > this.now()) return true;
    docs!.delete(doc);
    this.error(session, doc, 'DOC_GRANT_EXPIRED', 'Renew the document grant to keep receiving updates.');
    return false;
  }

  /** Handle a `doc.*` client message from `session`; `peers` are the room's other sessions. */
  async onMessage(session: S, msg: DocMessage, peers: Iterable<S>): Promise<void> {
    if (session.plane !== 'studio' || !session.userId || session.userId === 'anon') {
      this.error(session, msg.doc, 'DOC_FORBIDDEN', 'Co-editing needs a signed-in Studio user.');
      return;
    }
    if (!canonical(msg.doc)) {
      this.error(session, msg.doc, 'DOC_INVALID', 'Unknown document id.');
      return;
    }
    switch (msg.type) {
      case 'doc.join': {
        const secret = this.opts.secret();
        const exp = secret
          ? await verifyDocGrant(msg.grant, secret, { siteId: this.opts.siteIdOf(session), userId: session.userId, doc: msg.doc }, this.now())
          : null;
        if (!exp) {
          this.error(session, msg.doc, 'DOC_FORBIDDEN', 'Invalid or expired document grant.');
          return;
        }
        let docs = this.members.get(session);
        if (!docs) this.members.set(session, (docs = new Map()));
        if (!docs.has(msg.doc) && docs.size >= MAX_DOCS_PER_SESSION) {
          this.error(session, msg.doc, 'DOC_LIMIT', 'Too many open documents on this connection.');
          return;
        }
        docs.set(msg.doc, exp);
        this.opts.send(session, { type: 'doc.joined', doc: msg.doc, expiresAt: new Date(exp).toISOString() });
        return;
      }
      case 'doc.leave':
        this.members.get(session)?.delete(msg.doc);
        this.opts.send(session, { type: 'doc.left', doc: msg.doc });
        return;
      case 'doc.awareness': {
        if (!this.isMember(session, msg.doc)) {
          this.error(session, msg.doc, 'DOC_NOT_JOINED', 'Join the document first.');
          return;
        }
        const frame = { type: 'doc.awareness', doc: msg.doc, update: msg.update };
        for (const peer of peers) {
          if (peer !== session && this.isMember(peer, msg.doc)) this.opts.send(peer, frame);
        }
      }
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
    if (!canonical(doc.id)) return true;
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

  /** Forget a closed session. */
  drop(session: S): void {
    this.members.delete(session);
  }
}

/** Documents one connection may follow at once (one item editor, many fields). */
export const MAX_DOCS_PER_SESSION = 32;
