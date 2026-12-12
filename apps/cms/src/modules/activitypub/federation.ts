import { apActivities, apDeliveries, apFollowers, apSettings, type Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider, RateLimiterProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { andSiteScope, siteScopeWhere, type SiteScope } from '../../platform/site-scope';
import { guardedFetch } from '../../services/ssrf-guard';
import { readCappedText } from '../../services/read-capped-body';

export { readCappedText };
import { AP_CONTENT_TYPE, AP_CONTEXT, ActivityPubService, type FollowerLimits } from './service';
import { MAX_CLOCK_SKEW_MS, isFetchableKeyId, precheckRequest, signRequest, verifyRequest } from './http-signature';

/**
 * The network side of ActivityPub (#724): fetching remote actors, verifying
 * signed inbox POSTs, handling Follow / Undo / Delete, and delivering queued
 * activities with signatures.
 *
 * Every outbound request goes through `guardedFetch` (https only, no private
 * addresses, no redirects followed), with a timeout and a size cap, so an
 * inbox POST cannot turn the CMS into a proxy into the operator's network.
 */

const FETCH_TIMEOUT_MS = 10_000;
const MAX_ACTOR_BYTES = 1_000_000;
const ACTOR_CACHE_TTL = 60 * 60;
/** A definite failure (404/410, bad document) is remembered this long, so a dead or hostile URL is not re-fetched per request. */
const ACTOR_MISS_TTL = 5 * 60;
/** A transient failure (timeout, 5xx, 429) is remembered only briefly, so a legitimate actor recovers quickly. */
const ACTOR_TRANSIENT_MISS_TTL = 30;

/**
 * Per-minute budgets for the inbox's outbound key fetches (`0` = no cap).
 *
 * A fetch made for an activity that is not yet verified is charged, in this
 * order, to the requester's IP (`perIp`, when the IP is known), to the site
 * (`perSite`), to the whole deployment (`global`) and to the remote host
 * (`perHost`, a politeness ceiling). Charging the requester and the site
 * first means one client cannot spend a remote host's whole allowance on
 * every site; `perSite` and `global` bound the fetches even when the client
 * IP is unknown.
 *
 * A follower's Undo or Delete signed with the key id stored at Follow time is
 * verified against the key pinned then, with no fetch at all. Only a follower
 * stored before keys were pinned still fetches, from separate buckets —
 * `perKnownActor` per actor and `perHostKnown` per host — so a flood of
 * Follows for made-up actors cannot starve it.
 */
export interface FetchBudgets {
  perIp: number;
  perSite: number;
  global: number;
  perHost: number;
  perKnownActor: number;
  perHostKnown: number;
}
export const DEFAULT_FETCH_BUDGETS: FetchBudgets = { perIp: 30, perSite: 120, global: 1_000, perHost: 300, perKnownActor: 10, perHostKnown: 300 };
/** Fetches a site may always make per minute, even with the global budget spent by other sites. */
const SITE_GLOBAL_RESERVE = 20;
const MAX_ATTEMPTS = 8;
const CLAIM_LEASE_MS = 5 * 60_000;
/** Deliveries one tick takes per site / per remote host, and hosts delivered to at once. */
const PER_SITE_PER_TICK = 50;
const PER_HOST_PER_TICK = 10;
const DELIVERY_CONCURRENCY = 4;
const ACCEPT = `${AP_CONTENT_TYPE}, application/ld+json; profile="https://www.w3.org/ns/activitystreams"`;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** Default fetcher: SSRF-guarded, https only, redirects not followed. */
export const defaultFetcher: Fetcher = (url, init) => {
  if (!url.startsWith('https://')) return Promise.reject(new Error('Only https is allowed.'));
  return guardedFetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
};

export interface RemoteActor {
  id: string;
  inbox: string;
  sharedInbox: string | null;
  publicKeyId: string;
  publicKeyPem: string;
  preferredUsername: string | null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 && v.length < 2048 ? v : null;
}

export function parseRemoteActor(doc: unknown): RemoteActor | null {
  if (!doc || typeof doc !== 'object') return null;
  const d = doc as Record<string, unknown>;
  const key = d.publicKey as Record<string, unknown> | undefined;
  const id = str(d.id);
  const inbox = str(d.inbox);
  const pem = str(key?.publicKeyPem) ?? (typeof key?.publicKeyPem === 'string' ? (key.publicKeyPem as string) : null);
  if (!id || !inbox || !pem || !id.startsWith('https://') || !inbox.startsWith('https://')) return null;
  // A key that names an owner must name this actor — otherwise the document
  // is claiming somebody else's key (or lending its key to somebody else).
  const owner = key?.owner;
  if (owner !== undefined && owner !== id) return null;
  // Deliveries go to the inboxes an actor names, so they must be the actor's
  // own: an inbox on another origin would let anyone point this server's
  // signed POSTs at a third party (Mastodon, GoToSocial, Pleroma and Misskey
  // all serve inbox and shared inbox on the actor's origin). A foreign inbox
  // refuses the actor; a foreign shared inbox is dropped.
  if (!sameOrigin(inbox, id)) return null;
  const endpoints = d.endpoints as Record<string, unknown> | undefined;
  const shared = str(endpoints?.sharedInbox);
  return {
    id,
    inbox,
    sharedInbox: shared && shared.startsWith('https://') && sameOrigin(shared, id) ? shared : null,
    // No guessed default: the key id must be stated so it can be bound to the
    // signature's keyId (see resolveSigner).
    publicKeyId: str(key?.id) ?? '',
    publicKeyPem: pem,
    preferredUsername: str(d.preferredUsername),
  };
}

const stripFragment = (u: string) => u.split('#')[0]!;

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Same scheme, host and port. */
export function sameOrigin(a: string, b: string): boolean {
  const oa = originOf(a);
  return oa !== null && oa === originOf(b);
}

/** Thrown when a fetch budget is spent; the sender should retry later. */
export class FetchBudgetError extends Error {
  constructor(readonly host: string) {
    super(`Fetch budget for ${host} exhausted.`);
  }
}

/** Thrown (with `transientAsError`) when a fetch failed for a passing reason: timeout, 5xx, 429. */
export class TransientFetchError extends Error {
  constructor(readonly url: string) {
    super(`Fetching ${url} failed for now.`);
  }
}

export interface ActorFetchOptions {
  fetcher?: Fetcher;
  cache?: CacheProvider | null;
  /** Throw {@link TransientFetchError} for a transient failure (fresh or cached) instead of returning null. */
  transientAsError?: boolean;
  /**
   * Called right before a network fetch (after the cache): false refuses it
   * with {@link FetchBudgetError}. The inbox passes its budgets here.
   */
  admit?: (url: string) => Promise<boolean>;
}

/**
 * The canonical form of an https URL without fragment (lower-case host, no
 * default port), or null. Actor and key ids must already be in this form, so
 * `https://EVIL.example:443/…` cannot pass as a different actor than
 * `https://evil.example/…`.
 */
export function canonicalUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    // A DNS name only: no trailing-dot spelling of a host, no IP literal
    // (neither has a domain to count a follower cap against).
    const h = u.hostname;
    if (h.endsWith('.') || h.startsWith('[') || /^[\d.]+$/.test(h)) return null;
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

/**
 * The per-IP budget key for a client: an IPv4 address as is, an IPv6 address
 * by its /64 (one end site normally holds a whole /64).
 */
export function ipBucket(ip: string): string {
  if (!ip.includes(':')) return ip;
  const lower = ip.toLowerCase();
  // A dotted IPv4 tail (`::ffff:192.0.2.1`) counts as two groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  const v6 = dotted ? `${lower.slice(0, -dotted.length)}0:0` : lower;
  const compressed = v6.includes('::');
  const [head = '', tail = ''] = v6.split('::');
  const h = head ? head.split(':') : [];
  const t = compressed && tail ? tail.split(':') : [];
  const groups = compressed ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : v6.split(':');
  // An IPv4-mapped address (::ffff:a.b.c.d) is that IPv4 client.
  if (groups.length === 8 && groups.slice(0, 5).every((g) => /^0*$/.test(g)) && /^0*ffff$/.test(groups[5]!)) {
    if (dotted) return dotted;
    const hi = Number.parseInt(groups[6] || '0', 16);
    const lo = Number.parseInt(groups[7] || '0', 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((g) => (g || '0').toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/**
 * Fetch (and cache for an hour) a remote actor document. A definite failure
 * is cached for {@link ACTOR_MISS_TTL}, a transient one for
 * {@link ACTOR_TRANSIENT_MISS_TTL}; the body is capped while streaming;
 * `opts.admit` may refuse the fetch ({@link FetchBudgetError}, not cached).
 */
export async function fetchActor(url: string, opts: ActorFetchOptions): Promise<RemoteActor | null> {
  const actorUrl = stripFragment(url);
  if (!isFetchableKeyId(actorUrl)) return null;
  const key = `ap-actor:${actorUrl}`;
  const missKey = `ap-actor-miss:${actorUrl}`;
  if (opts.cache) {
    try {
      const cached = await opts.cache.get<RemoteActor>(key);
      if (cached && typeof cached === 'object') return cached;
      const missed = await opts.cache.get<string>(missKey);
      if (missed) {
        if (opts.transientAsError && String(missed) === 't') throw new TransientFetchError(actorUrl);
        return null;
      }
    } catch {
      /* cache outage → fetch */
    }
  }
  if (opts.admit && !(await opts.admit(actorUrl))) throw new FetchBudgetError(new URL(actorUrl).host);
  const miss = async (transient = false): Promise<null> => {
    if (opts.cache) {
      try {
        await opts.cache.set(missKey, transient ? 't' : '1', { ttl: transient ? ACTOR_TRANSIENT_MISS_TTL : ACTOR_MISS_TTL });
      } catch {
        /* best effort */
      }
    }
    if (transient && opts.transientAsError) throw new TransientFetchError(actorUrl);
    return null;
  };
  let res: Response;
  try {
    res = await (opts.fetcher ?? defaultFetcher)(actorUrl, { headers: { accept: ACCEPT } });
  } catch (err) {
    console.warn('[activitypub] actor fetch failed', formatSafeError(err));
    return miss(true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return miss(res.status >= 500 || res.status === 429 || res.status === 408);
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_ACTOR_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return miss();
  }
  const text = await readCappedText(res.body, MAX_ACTOR_BYTES).catch(() => null);
  if (text === null) return miss();
  let actor: RemoteActor | null = null;
  try {
    actor = parseRemoteActor(JSON.parse(text));
  } catch {
    return miss();
  }
  // A document may only speak for its own URL, or — for a standalone key
  // document fetched at the key id — be the key's owner stub. Anything else
  // (a doc at evil.example claiming id https://victim.example/users/bob) is
  // refused here so it can neither be used nor cached.
  if (actor && actor.id !== actorUrl && stripFragment(actor.publicKeyId) !== actorUrl) actor = null;
  if (!actor) return miss();
  if (opts.cache) {
    try {
      await opts.cache.set(key, JSON.stringify(actor), { ttl: ACTOR_CACHE_TTL });
    } catch {
      /* best effort */
    }
  }
  return actor;
}

/**
 * Resolve the actor that owns `keyId`, proving the binding keyId ⇄ key ⇄ actor:
 * - the document served at the actor's own id must say that id (a host cannot
 *   serve a document claiming another host's actor),
 * - that actor must declare exactly `keyId` as its key, and the key's owner
 *   (when stated) must be that actor.
 * A keyId on a separate key document (`…/main-key`) is followed to its owner,
 * and the owner document is fetched from the owner's own URL and must declare
 * the same key — so the verifying PEM always comes from the actor's origin.
 */
export async function resolveSigner(keyId: string, opts: ActorFetchOptions): Promise<RemoteActor | null> {
  if (!isFetchableKeyId(keyId)) return null;
  let actor = await fetchActor(keyId, opts);
  if (!actor) return null;
  if (actor.id !== stripFragment(keyId)) {
    // keyId is a standalone key document: it must point at its owner, and
    // the owner — fetched from its own id — must vouch for the key.
    if (actor.publicKeyId !== keyId) return null;
    actor = await fetchActor(actor.id, opts);
    if (!actor) return null;
  }
  // The document at the actor's own URL must describe that actor.
  if (actor.publicKeyId !== keyId) return null;
  return actor;
}

export type InboxOutcome =
  | { status: 202; handled: 'follow' | 'unfollow' | 'actor-deleted' | 'ignored' | 'duplicate' }
  | { status: 401; reason: string }
  | { status: 400; reason: string }
  | { status: 429; reason: 'FOLLOWER_LIMIT'; retryAfterSeconds: number }
  | { status: 503; reason: 'FETCH_BUDGET' | 'KEY_FETCH_FAILED' | 'RATE_LIMIT_UNAVAILABLE'; retryAfterSeconds: number };

type InboxAction = 'follow' | 'unfollow' | 'actor-deleted';

/** How long a seen signature is remembered: the whole window a `Date` is accepted in, both ways. */
const REPLAY_TTL_S = Math.ceil((2 * MAX_CLOCK_SKEW_MS) / 1000);
/** A current follower's re-Follow (new id) is answered with at most one Accept per this many seconds. */
const REFOLLOW_ACCEPT_TTL_S = 60 * 60;
/** Retry-After for a Follow refused by a full follower cap: retryable, so a Fediverse server tries again later. */
const FOLLOWER_LIMIT_RETRY_S = 6 * 60 * 60;

async function sha256Hex(value: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The fetch admission for one inbox request (see {@link FetchBudgets}). Each
 * bucket is a per-minute fixed window; the first that refuses stops the
 * check, so a requester over its own budget spends nothing shared. A limiter
 * that is unavailable admits, unless `failClosed`.
 *
 * Unverified traffic is charged to the client (IPv6 by /64), the site, the
 * deployment and the (site, host) pair. The global bucket cannot shut a site
 * out entirely: a site's first {@link SITE_GLOBAL_RESERVE} fetches a minute
 * are admitted even when other sites have spent it. The "known follower"
 * buckets (per actor, per site and host) are used only for a request signed
 * with the key id stored when that follower's Follow was verified.
 */
function fetchAdmission(input: {
  rateLimiter: RateLimiterProvider | null | undefined;
  budgets: FetchBudgets;
  failClosed: boolean;
  siteId: string;
  clientIp: string | null;
  knownActor: string | null;
}): (url: string) => Promise<boolean> {
  return async (url) => {
    const host = new URL(url).host;
    const b = input.budgets;
    const take = async (max: number, key: string): Promise<'ok' | 'over' | number> => {
      if (max <= 0) return 'ok';
      const verdict = await consumeRateLimit(input.rateLimiter ?? undefined, key, max, 60);
      if (verdict.status === 'block') return 'over';
      if (verdict.status === 'unavailable') return input.failClosed ? 'over' : 'ok';
      return verdict.limit - verdict.remaining;
    };
    if (input.knownActor) {
      if ((await take(b.perKnownActor, `rl:${input.siteId}:ap-fetch-actor:${(await sha256Hex(input.knownActor)).slice(0, 32)}`)) === 'over') return false;
      return (await take(b.perHostKnown, `rl:${input.siteId}:ap-fetch-known:${host}`)) !== 'over';
    }
    if (input.clientIp && (await take(b.perIp, `rl:ap-fetch-ip:${ipBucket(input.clientIp)}`)) === 'over') return false;
    const siteUsed = await take(b.perSite, `rl:${input.siteId}:ap-fetch`);
    if (siteUsed === 'over') return false;
    const global = await take(b.global, 'rl:ap-fetch:global');
    if (global === 'over' && !(typeof siteUsed === 'number' && siteUsed <= SITE_GLOBAL_RESERVE)) return false;
    return (await take(b.perHost, `rl:${input.siteId}:ap-fetch-host:${host}`)) !== 'over';
  };
}

/**
 * Record a delivery outcome on the followers it was for (their inbox or
 * shared inbox): success resets the failure streak, a final failure answered
 * by the remote over HTTP extends it. The history lives on the follower row,
 * so pruning does not depend on delivery rows that retention deletes. A
 * success for a follower already in good standing, noted in the last hour, is
 * not rewritten.
 */
async function noteFollowerDelivery(db: Database, siteId: string, inboxUrl: string, ok: boolean, at: Date): Promise<void> {
  const target = and(eq(apFollowers.siteId, siteId), or(eq(apFollowers.inboxUrl, inboxUrl), eq(apFollowers.sharedInboxUrl, inboxUrl)));
  const iso = at.toISOString();
  if (ok) {
    await db
      .update(apFollowers)
      .set({ lastDeliveredAt: at, failureStreak: 0, firstFailureAt: null, lastFailureAt: null })
      .where(
        and(
          target,
          sql`(${apFollowers.failureStreak} > 0 OR ${apFollowers.lastDeliveredAt} IS NULL OR ${apFollowers.lastDeliveredAt} < ${iso}::timestamp - interval '1 hour')`,
        ),
      );
    return;
  }
  await db
    .update(apFollowers)
    .set({
      failureStreak: sql`${apFollowers.failureStreak} + 1`,
      firstFailureAt: sql`coalesce(${apFollowers.firstFailureAt}, ${iso}::timestamp)`,
      lastFailureAt: at,
    })
    .where(target);
}

/**
 * Handle one POST to the inbox. The signature must verify against the key of
 * the actor that signed it, and that actor must be the activity's `actor` —
 * nobody can follow or unfollow on someone else's behalf.
 *
 * Fetching the signer's key is the one outward-facing step, so it comes
 * last: first every check that costs no network (Date window, Digest, signed
 * headers, keyId shape, canonical ids, keyId on the actor's origin), then
 * whether the activity would do anything here at all (a Follow of this actor,
 * an Undo or Delete from an actual follower). Everything else is answered
 * `202 ignored` without a fetch, and the fetch itself is admitted against
 * {@link FetchBudgets}. A follower's Undo or Delete signed with the key id
 * of its Follow is verified against the key pinned at Follow time and needs
 * no fetch. An Undo or Delete that fails verification is answered `202`. A
 * verified request is remembered for the Date window so a replay is not
 * acted on twice.
 */
export async function handleInbox(input: {
  service: ActivityPubService;
  baseUrl: string;
  method: string;
  path: string;
  getHeader: (name: string) => string | null;
  body: string;
  fetcher?: Fetcher;
  cache?: CacheProvider | null;
  rateLimiter?: RateLimiterProvider | null;
  budgets?: Partial<FetchBudgets>;
  /** The client IP, when known (`null`/`'unknown'` = not charged per IP). */
  clientIp?: string | null;
  /** Refuse fetches while the limiter is unavailable (`LUMIBASE_RATE_LIMIT_FAIL_CLOSED`). */
  failClosed?: boolean;
  limits?: Partial<FollowerLimits>;
  now?: number;
}): Promise<InboxOutcome> {
  let activity: Record<string, unknown>;
  try {
    activity = JSON.parse(input.body) as Record<string, unknown>;
  } catch {
    return { status: 400, reason: 'INVALID_JSON' };
  }
  if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return { status: 400, reason: 'INVALID_ACTIVITY' };
  const pre = await precheckRequest({ method: input.method, getHeader: input.getHeader, body: input.body, now: input.now });
  if (!pre.ok) return { status: 401, reason: pre.reason };
  const signature = pre.signature;
  const actorId = typeof activity.actor === 'string' ? activity.actor : (activity.actor as { id?: unknown } | null | undefined)?.id;
  if (typeof actorId !== 'string') return { status: 401, reason: 'ACTOR_MISMATCH' };

  // First decide whether the activity would do anything here; an irrelevant
  // one (a Like, a broadcast from a stranger) is ignored whatever its ids.
  const self = ActivityPubService.actorId(input.baseUrl);
  const objectId = (o: unknown) => (typeof o === 'string' ? o : (o as { id?: string } | null)?.id);
  const inner = activity.object as Record<string, unknown> | undefined;
  const isUnfollow = activity.type === 'Undo' && inner?.type === 'Follow' && objectId(inner.object) === self;
  const isActorDelete = activity.type === 'Delete' && objectId(activity.object) === actorId;
  const ip = input.clientIp && input.clientIp !== 'unknown' ? input.clientIp : null;
  let action: InboxAction | null = null;
  let follower: { keyId: string | null; publicKeyPem: string | null } | null = null;
  if (activity.type === 'Follow' && objectId(activity.object) === self) action = 'follow';
  else if (isUnfollow && (follower = await input.service.getFollower(actorId))) action = 'unfollow';
  else if (isActorDelete && (follower = await input.service.getFollower(actorId))) {
    // The Fediverse broadcasts account deletions to every known inbox; only a
    // follower's is worth a key fetch.
    action = 'actor-deleted';
  }
  // An Undo / Delete naming an actor who does not follow: nothing to do, no
  // fetch, no budget (the inbox's per-IP limiter is the only bound). Account
  // purges are broadcast to every known inbox, so this path must stay cheap.
  // Accepted trade-off: the answers for followers (verification, budgets)
  // can differ from this one, so an unverified Undo/Delete can reveal whether
  // a public actor follows the site — low-sensitivity next to a working
  // unfollow.
  if (!action) return { status: 202, handled: 'ignored' };
  // An Undo/Delete that does not verify is ignored (202).
  const refuse = (reason: string): InboxOutcome => (action === 'follow' ? { status: 401, reason } : { status: 202, handled: 'ignored' });

  if (!isFetchableKeyId(actorId)) return refuse('ACTOR_MISMATCH');
  // Ids must be canonical: one actor has one spelling, so caps and caches
  // keyed by it cannot be dodged with case, a default port or a trailing dot.
  if (canonicalUrl(actorId) !== actorId || canonicalUrl(signature.keyId) !== stripFragment(signature.keyId)) return refuse('NON_CANONICAL_ID');
  // The key lives with its actor: a keyId on another origin is never fetched.
  if (!sameOrigin(signature.keyId, actorId)) return refuse('ACTOR_MISMATCH');

  // A follower's Undo / Delete signed with the key id its Follow used is
  // checked against the key pinned then: no fetch, so no budget anyone else
  // can spend. If it does not verify (a forgery, or the actor rotated its
  // key), the request goes on as unverified traffic below.
  if (action !== 'follow' && follower?.keyId === signature.keyId && follower.publicKeyPem) {
    const byPin = await verifyRequest({ method: input.method, path: input.path, getHeader: input.getHeader, body: input.body, publicKeyPem: follower.publicKeyPem, now: input.now });
    if (byPin.ok) return act(input, action, actorId, signature.signature);
  }

  let signer: RemoteActor | null;
  try {
    signer = await resolveSigner(signature.keyId, {
      fetcher: input.fetcher,
      cache: input.cache,
      admit: fetchAdmission({
        rateLimiter: input.rateLimiter,
        budgets: { ...DEFAULT_FETCH_BUDGETS, ...input.budgets },
        failClosed: input.failClosed ?? false,
        siteId: input.service.siteId,
        clientIp: ip,
        // "Known" only for a follower stored before keys were pinned, signed
        // with the key id stored at Follow time; anything else naming a
        // follower (a pinned key that did not verify included) is unverified.
        knownActor: follower && follower.keyId && !follower.publicKeyPem && follower.keyId === signature.keyId ? actorId : null,
      }),
      transientAsError: true,
    });
  } catch (err) {
    // Retryable: the sender tries again later, so a real Undo is not lost to
    // a spent budget or a remote that is briefly down.
    if (err instanceof FetchBudgetError) return { status: 503, reason: 'FETCH_BUDGET', retryAfterSeconds: 60 };
    if (err instanceof TransientFetchError) return { status: 503, reason: 'KEY_FETCH_FAILED', retryAfterSeconds: 60 };
    throw err;
  }
  if (!signer) return refuse('UNKNOWN_ACTOR');
  const verified = await verifyRequest({
    method: input.method,
    path: input.path,
    getHeader: input.getHeader,
    body: input.body,
    publicKeyPem: signer.publicKeyPem,
    now: input.now,
  });
  if (!verified.ok) return refuse(verified.reason);
  if (actorId !== signer.id) return refuse('ACTOR_MISMATCH');
  if (action !== 'follow') return act(input, action, actorId, signature.signature);
  if (await replayed(input, signature.signature)) return { status: 202, handled: 'duplicate' };

  const host = new URL(signer.id).host;
  const followId = typeof activity.id === 'string' && activity.id.length <= 2048 ? activity.id : null;
  const outcome = await input.service.addFollower(
    {
      actorUri: signer.id,
      inboxUrl: signer.inbox,
      sharedInboxUrl: signer.sharedInbox,
      handle: signer.preferredUsername ? `@${signer.preferredUsername}@${host}` : null,
      followActivityId: followId,
      keyId: signature.keyId,
      publicKeyPem: signer.publicKeyPem,
    },
    input.limits,
  );
  if (outcome === 'limit') return { status: 429, reason: 'FOLLOWER_LIMIT', retryAfterSeconds: FOLLOWER_LIMIT_RETRY_S };
  // The same Follow again (a retry, or a re-sign of it) is not accepted
  // twice — unless the first attempt never got as far as its Accept.
  const retryWithoutAccept = outcome === 'unchanged';
  if (retryWithoutAccept && (!followId || (await input.service.hasAcceptFor(followId)))) return { status: 202, handled: 'follow' };
  // A current follower's re-Follow under a new id: one Accept per interval.
  if (input.cache) {
    try {
      const n = await input.cache.increment(`ap-accept:${input.service.siteId}:${(await sha256Hex(signer.id)).slice(0, 32)}`, 1, { ttl: REFOLLOW_ACCEPT_TTL_S });
      if (outcome === 'updated' && n > 1) return { status: 202, handled: 'follow' };
    } catch {
      /* no counter: accept */
    }
  }
  // The Accept names the Follow; it does not carry the sender's body.
  const follow = { ...(followId ? { id: followId } : {}), type: 'Follow', actor: signer.id, object: self };
  await input.service.emit(
    'Accept',
    { '@context': AP_CONTEXT, id: `${self}#accept-${crypto.randomUUID()}`, type: 'Accept', actor: self, object: follow },
    [signer.inbox],
    false,
  );
  return { status: 202, handled: 'follow' };
}

/** Replay: the same signed request inside the Date window is acted on once. */
async function replayed(input: { service: ActivityPubService; cache?: CacheProvider | null }, signature: string): Promise<boolean> {
  if (!input.cache) return false; // no counter: Follow is idempotent on its own, unfollowing twice is harmless
  try {
    return (await input.cache.increment(`ap-seen:${input.service.siteId}:${await sha256Hex(signature)}`, 1, { ttl: REPLAY_TTL_S })) > 1;
  } catch {
    return false;
  }
}

/** Apply a verified Undo / Delete from a follower. */
async function act(
  input: { service: ActivityPubService; cache?: CacheProvider | null },
  action: Exclude<InboxAction, 'follow'>,
  actorId: string,
  signature: string,
): Promise<InboxOutcome> {
  if (await replayed(input, signature)) return { status: 202, handled: 'duplicate' };
  await input.service.removeFollower(actorId);
  return { status: 202, handled: action === 'unfollow' ? 'unfollow' : 'actor-deleted' };
}

/** Minutes until the next try after `attempts` failures (1, 2, 4 … capped at 6 h). */
export function backoffMs(attempts: number): number {
  return Math.min(6 * 60, 2 ** Math.max(0, attempts - 1)) * 60_000;
}

/** The host part of an inbox URL, for per-host grouping (`''` if unparsable). */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * Deliver due activities. Runs on the system connection across sites; each
 * delivery is signed with its own site's actor key. A 4xx other than 408/429
 * is final (the inbox refuses it); anything else is retried with backoff up
 * to {@link MAX_ATTEMPTS}.
 *
 * Fair and bounded: one tick takes at most {@link PER_SITE_PER_TICK} rows per
 * site and {@link PER_HOST_PER_TICK} per (site, remote host), interleaving
 * sites oldest-first, so one site's backlog or one slow host cannot starve
 * the rest. Hosts are worked {@link DELIVERY_CONCURRENCY} at a time, each
 * host's rows one after another; the first transient failure on a host (a
 * timeout, a 5xx, a 429) ends that host for this tick — its remaining rows
 * go back to the queue without spending an attempt.
 */
export async function runDeliveryTick(deps: {
  db: Database;
  keys?: KeyProvider;
  fetcher?: Fetcher;
  now?: () => Date;
  budgetMs: number;
  batch?: number;
  perSite?: number;
  perHost?: number;
  concurrency?: number;
  /** The sites `db` serves (#1110). */
  scope?: SiteScope;
}): Promise<{ delivered: number; failed: number; retried: number; deferred: number }> {
  const started = Date.now();
  const now = deps.now ?? (() => new Date());
  const out = { delivered: 0, failed: 0, retried: 0, deferred: 0 };
  const at = now();
  // Rank each due row within its (site, inbox host) and keep the host's
  // quota first; then rank the survivors within their site — round-robin over
  // hosts (host rank first) — and keep the site's quota. One host's backlog
  // can therefore never fill a site's slots, and low site ranks first
  // interleave sites.
  const hostExpr = sql.raw(`lower(substring(d.inbox_url from '^https?://(?:[^@/?#]*@)?([^/?#]+)'))`);
  const ranked = sql`
    SELECT id, site_id FROM (
      SELECT id, site_id, next_attempt_at,
        row_number() OVER (PARTITION BY site_id ORDER BY host_rank, next_attempt_at, id) AS site_rank
      FROM (
        SELECT d.id, d.site_id, d.next_attempt_at,
          row_number() OVER (PARTITION BY d.site_id, ${hostExpr} ORDER BY d.next_attempt_at, d.id) AS host_rank
        FROM ${apDeliveries} d
        WHERE d.status = 'pending' AND d.next_attempt_at <= ${at.toISOString()}::timestamp${andSiteScope(sql`d.site_id`, deps.scope)}
      ) by_host
      WHERE host_rank <= ${deps.perHost ?? PER_HOST_PER_TICK}
    ) by_site
    WHERE site_rank <= ${deps.perSite ?? PER_SITE_PER_TICK}
    ORDER BY site_rank, next_attempt_at, id
    LIMIT ${deps.batch ?? 100}`;
  const result = await deps.db.execute(ranked);
  const rows = (result as unknown as { rows?: Array<{ id: string; site_id: string }> }).rows ?? (result as unknown as Array<{ id: string; site_id: string }>);
  const pickedIds = rows.map((r) => r.id);
  if (pickedIds.length === 0) return out;
  const bySite = new Map<string, string[]>();
  for (const r of rows) {
    const list = bySite.get(r.site_id);
    if (list) list.push(r.id);
    else bySite.set(r.site_id, [r.id]);
  }
  // Claim with a lease, per site: an overlapping tick (two Worker
  // invocations) skips rows another one took, so a delivery is not sent twice.
  const claimedIds: string[] = [];
  for (const [siteId, ids] of bySite) {
    const claimed = await deps.db
      .update(apDeliveries)
      .set({ nextAttemptAt: new Date(at.getTime() + CLAIM_LEASE_MS) })
      .where(and(eq(apDeliveries.siteId, siteId), inArray(apDeliveries.id, ids), eq(apDeliveries.status, 'pending'), lte(apDeliveries.nextAttemptAt, at)))
      .returning({ id: apDeliveries.id });
    claimedIds.push(...claimed.map((r) => r.id));
  }
  if (claimedIds.length === 0) return out;
  const due = await deps.db
    .select({ delivery: apDeliveries, activity: apActivities.activity, baseUrl: apSettings.baseUrl, enabled: apSettings.enabled })
    .from(apDeliveries)
    .innerJoin(apActivities, eq(apActivities.id, apDeliveries.activityId))
    .innerJoin(apSettings, eq(apSettings.siteId, apDeliveries.siteId))
    .where(and(inArray(apDeliveries.siteId, [...bySite.keys()]), inArray(apDeliveries.id, claimedIds)));
  const order = new Map(pickedIds.map((id, i) => [id, i]));
  due.sort((a, b) => order.get(a.delivery.id)! - order.get(b.delivery.id)!);

  // One queue per (site, host), in first-seen order.
  const queues = new Map<string, typeof due>();
  for (const row of due) {
    const k = `${row.delivery.siteId} ${hostOf(row.delivery.inboxUrl)}`;
    const q = queues.get(k);
    if (q) q.push(row);
    else queues.set(k, [row]);
  }

  const keyBySite = new Map<string, Promise<string | null>>();
  const siteKey = (siteId: string) => {
    let p = keyBySite.get(siteId);
    if (!p) {
      p = new ActivityPubService({ db: deps.db, siteId, keys: deps.keys }).privateKeyPem().catch(() => null);
      keyBySite.set(siteId, p);
    }
    return p;
  };

  /** Follower bookkeeping, applied once the tick knows whether any host answered. */
  const notes: Array<{ siteId: string; inboxUrl: string; ok: boolean }> = [];
  /** Hosts tried, and hosts that accepted something, per site. */
  const triedHosts = new Map<string, Set<string>>();
  const okHosts = new Map<string, Set<string>>();
  const mark = (m: Map<string, Set<string>>, siteId: string, url: string) => {
    const set = m.get(siteId) ?? new Set<string>();
    set.add(hostOf(url));
    m.set(siteId, set);
  };

  /** Deliver one row; true when the host should be left alone for this tick. */
  const deliver = async (row: (typeof due)[number]): Promise<boolean> => {
    const d = row.delivery;
    mark(triedHosts, d.siteId, d.inboxUrl);
    const finish = async (set: Partial<typeof apDeliveries.$inferInsert>) => {
      await deps.db.update(apDeliveries).set(set).where(and(eq(apDeliveries.siteId, d.siteId), eq(apDeliveries.id, d.id)));
    };
    if (!row.enabled || !row.baseUrl) {
      await finish({ status: 'failed', lastError: 'ActivityPub disabled' });
      out.failed += 1;
      return false;
    }
    const privateKeyPem = await siteKey(d.siteId);
    const attempts = d.attempts + 1;
    if (!privateKeyPem) {
      await finish({ attempts, lastError: 'Signing key unavailable', nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)) });
      out.retried += 1;
      return false;
    }
    const body = JSON.stringify(row.activity);
    let error: string | null = null;
    let final = false;
    let answered = false;
    try {
      const headers = await signRequest({
        method: 'POST',
        url: d.inboxUrl,
        body,
        keyId: `${ActivityPubService.actorId(row.baseUrl)}#main-key`,
        privateKeyPem,
        date: now(),
      });
      const res = await (deps.fetcher ?? defaultFetcher)(d.inboxUrl, {
        method: 'POST',
        headers: { ...headers, 'content-type': AP_CONTENT_TYPE, accept: ACCEPT },
        body,
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) {
        await finish({ status: 'delivered', attempts, deliveredAt: now(), lastError: null });
        notes.push({ siteId: d.siteId, inboxUrl: d.inboxUrl, ok: true });
        mark(okHosts, d.siteId, d.inboxUrl);
        out.delivered += 1;
        return false;
      }
      error = `HTTP ${res.status}`;
      // What counts against a follower: the remote saying it is gone (404,
      // 410) or failing (5xx) until attempts run out — not 429/408, 3xx or a
      // 403/401/400 that may be a WAF or a passing policy.
      answered = res.status === 404 || res.status === 410 || res.status >= 500;
      final = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408;
    } catch (err) {
      // Signing, DNS, egress, the SSRF guard, a timeout: nothing the remote
      // said — never held against the follower.
      error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
    if (final || attempts >= MAX_ATTEMPTS) {
      await finish({ status: 'failed', attempts, lastError: error });
      if (answered) notes.push({ siteId: d.siteId, inboxUrl: d.inboxUrl, ok: false });
      out.failed += 1;
      // A refusal is about this activity, not the host.
      return !final;
    }
    await finish({ attempts, lastError: error, nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)) });
    out.retried += 1;
    return true;
  };

  const pending = [...queues.values()];
  const leftover: Array<{ siteId: string; id: string }> = [];
  const worker = async () => {
    for (let q = pending.shift(); q; q = pending.shift()) {
      for (let i = 0; i < q.length; i += 1) {
        if (Date.now() - started > deps.budgetMs) {
          leftover.push(...q.slice(i).map((r) => ({ siteId: r.delivery.siteId, id: r.delivery.id })));
          break;
        }
        if (await deliver(q[i]!)) {
          leftover.push(...q.slice(i + 1).map((r) => ({ siteId: r.delivery.siteId, id: r.delivery.id })));
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, deps.concurrency ?? DELIVERY_CONCURRENCY) }, () => worker()));
  // When several of a site's hosts were tried and none accepted anything, the trouble is
  // more likely ours (egress, a proxy, our key) than every remote at once:
  // such a tick's failures are not held against followers.
  const everyHostFailed = (siteId: string) => (triedHosts.get(siteId)?.size ?? 0) >= 2 && !okHosts.get(siteId)?.size;
  for (const n of notes) {
    if (!n.ok && everyHostFailed(n.siteId)) continue;
    await noteFollowerDelivery(deps.db, n.siteId, n.inboxUrl, n.ok, now());
  }
  // Rows not tried this tick go back to the queue, attempt count untouched.
  if (leftover.length) {
    const back = new Map<string, string[]>();
    for (const l of leftover) back.set(l.siteId, [...(back.get(l.siteId) ?? []), l.id]);
    for (const [siteId, ids] of back) {
      await deps.db
        .update(apDeliveries)
        .set({ nextAttemptAt: new Date(now().getTime() + backoffMs(1)) })
        .where(and(eq(apDeliveries.siteId, siteId), inArray(apDeliveries.id, ids), eq(apDeliveries.status, 'pending')));
    }
    out.deferred = leftover.length;
  }
  return out;
}

/** One tick: sync every enabled site (and keep its follower rows current), then deliver what is due. */
export async function runActivityPubTick(deps: {
  db: Database;
  keys?: KeyProvider;
  fetcher?: Fetcher;
  now?: () => Date;
  budgetMs: number;
  scope?: SiteScope;
}) {
  const started = Date.now();
  const sites = await deps.db.select({ siteId: apSettings.siteId }).from(apSettings).where(and(eq(apSettings.enabled, true), siteScopeWhere(apSettings.siteId, deps.scope)));
  const synced: Record<string, unknown> = {};
  for (const { siteId } of sites) {
    if (Date.now() - started > deps.budgetMs / 2) break;
    try {
      const svc = new ActivityPubService({ db: deps.db, siteId, keys: deps.keys, now: deps.now });
      synced[siteId] = await svc.sync();
      await svc.prune();
      await svc.refreshFollowerDomains();
    } catch (err) {
      console.error('[activitypub] sync failed', { siteId }, formatSafeError(err));
    }
  }
  const delivered = await runDeliveryTick({ ...deps, budgetMs: Math.max(0, deps.budgetMs - (Date.now() - started)) });
  return { synced, delivered };
}
