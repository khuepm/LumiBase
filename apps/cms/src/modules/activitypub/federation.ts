import { apActivities, apDeliveries, apSettings, type Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import { guardedFetch } from '../../services/ssrf-guard';
import { AP_CONTENT_TYPE, AP_CONTEXT, ActivityPubService } from './service';
import { parseSignatureHeader, signRequest, verifyRequest } from './http-signature';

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
const MAX_ATTEMPTS = 8;
const CLAIM_LEASE_MS = 5 * 60_000;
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
  const endpoints = d.endpoints as Record<string, unknown> | undefined;
  const shared = str(endpoints?.sharedInbox);
  return {
    id,
    inbox,
    sharedInbox: shared && shared.startsWith('https://') ? shared : null,
    // No guessed default: the key id must be stated so it can be bound to the
    // signature's keyId (see resolveSigner).
    publicKeyId: str(key?.id) ?? '',
    publicKeyPem: pem,
    preferredUsername: str(d.preferredUsername),
  };
}

const stripFragment = (u: string) => u.split('#')[0]!;

/** Fetch (and cache for an hour) a remote actor document. */
export async function fetchActor(url: string, opts: { fetcher?: Fetcher; cache?: CacheProvider | null }): Promise<RemoteActor | null> {
  const actorUrl = stripFragment(url);
  const key = `ap-actor:${actorUrl}`;
  if (opts.cache) {
    try {
      const cached = await opts.cache.get<RemoteActor>(key);
      if (cached && typeof cached === 'object') return cached;
    } catch {
      /* cache outage → fetch */
    }
  }
  let res: Response;
  try {
    res = await (opts.fetcher ?? defaultFetcher)(actorUrl, { headers: { accept: ACCEPT } });
  } catch (err) {
    console.warn('[activitypub] actor fetch failed', formatSafeError(err));
    return null;
  }
  if (!res.ok) return null;
  const text = await res.text();
  if (text.length > MAX_ACTOR_BYTES) return null;
  let actor: RemoteActor | null = null;
  try {
    actor = parseRemoteActor(JSON.parse(text));
  } catch {
    return null;
  }
  // A document may only speak for its own URL, or — for a standalone key
  // document fetched at the key id — be the key's owner stub. Anything else
  // (a doc at evil.example claiming id https://victim.example/users/bob) is
  // refused here so it can neither be used nor cached.
  if (actor && actor.id !== actorUrl && stripFragment(actor.publicKeyId) !== actorUrl) actor = null;
  if (actor && opts.cache) {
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
export async function resolveSigner(
  keyId: string,
  opts: { fetcher?: Fetcher; cache?: CacheProvider | null },
): Promise<RemoteActor | null> {
  if (!keyId.startsWith('https://')) return null;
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
  | { status: 202; handled: 'follow' | 'unfollow' | 'actor-deleted' | 'ignored' }
  | { status: 401; reason: string }
  | { status: 400; reason: string };

/**
 * Handle one POST to the inbox. The signature must verify against the key of
 * the actor that signed it, and that actor must be the activity's `actor` —
 * nobody can follow or unfollow on someone else's behalf.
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
  now?: number;
}): Promise<InboxOutcome> {
  let activity: Record<string, unknown>;
  try {
    activity = JSON.parse(input.body) as Record<string, unknown>;
  } catch {
    return { status: 400, reason: 'INVALID_JSON' };
  }
  const signature = parseSignatureHeader(input.getHeader('signature'));
  if (!signature) return { status: 401, reason: 'NO_SIGNATURE' };
  const signer = await resolveSigner(signature.keyId, { fetcher: input.fetcher, cache: input.cache });
  if (!signer) return { status: 401, reason: 'UNKNOWN_ACTOR' };
  const verified = await verifyRequest({
    method: input.method,
    path: input.path,
    getHeader: input.getHeader,
    body: input.body,
    publicKeyPem: signer.publicKeyPem,
    now: input.now,
  });
  if (!verified.ok) return { status: 401, reason: verified.reason };
  const actorId = typeof activity.actor === 'string' ? activity.actor : (activity.actor as { id?: string } | undefined)?.id;
  if (actorId !== signer.id) return { status: 401, reason: 'ACTOR_MISMATCH' };

  const self = ActivityPubService.actorId(input.baseUrl);
  const objectId = (o: unknown) => (typeof o === 'string' ? o : (o as { id?: string } | null)?.id);
  switch (activity.type) {
    case 'Follow': {
      if (objectId(activity.object) !== self) return { status: 202, handled: 'ignored' };
      const host = new URL(signer.id).host;
      await input.service.addFollower({
        actorUri: signer.id,
        inboxUrl: signer.inbox,
        sharedInboxUrl: signer.sharedInbox,
        handle: signer.preferredUsername ? `@${signer.preferredUsername}@${host}` : null,
        followActivityId: typeof activity.id === 'string' ? activity.id : null,
      });
      await input.service.emit(
        'Accept',
        { '@context': AP_CONTEXT, id: `${self}#accept-${crypto.randomUUID()}`, type: 'Accept', actor: self, object: activity },
        [signer.inbox],
        false,
      );
      return { status: 202, handled: 'follow' };
    }
    case 'Undo': {
      const inner = activity.object as Record<string, unknown> | undefined;
      if (inner?.type === 'Follow' && objectId(inner.object) === self) {
        await input.service.removeFollower(signer.id);
        return { status: 202, handled: 'unfollow' };
      }
      return { status: 202, handled: 'ignored' };
    }
    case 'Delete': {
      if (objectId(activity.object) === signer.id) {
        await input.service.removeFollower(signer.id);
        return { status: 202, handled: 'actor-deleted' };
      }
      return { status: 202, handled: 'ignored' };
    }
    default:
      return { status: 202, handled: 'ignored' };
  }
}

/** Minutes until the next try after `attempts` failures (1, 2, 4 … capped at 6 h). */
export function backoffMs(attempts: number): number {
  return Math.min(6 * 60, 2 ** Math.max(0, attempts - 1)) * 60_000;
}

/**
 * Deliver due activities, oldest first. Runs on the system connection across
 * sites; each delivery is signed with its own site's actor key. A 4xx other
 * than 429 is final (the inbox refuses it); anything else is retried with
 * backoff up to {@link MAX_ATTEMPTS}.
 */
export async function runDeliveryTick(deps: {
  db: Database;
  keys?: KeyProvider;
  fetcher?: Fetcher;
  now?: () => Date;
  budgetMs: number;
  batch?: number;
}): Promise<{ delivered: number; failed: number; retried: number }> {
  const started = Date.now();
  const now = deps.now ?? (() => new Date());
  const out = { delivered: 0, failed: 0, retried: 0 };
  const due = await deps.db
    .select({ delivery: apDeliveries, activity: apActivities.activity, baseUrl: apSettings.baseUrl, enabled: apSettings.enabled })
    .from(apDeliveries)
    .innerJoin(apActivities, eq(apActivities.id, apDeliveries.activityId))
    .innerJoin(apSettings, eq(apSettings.siteId, apDeliveries.siteId))
    .where(and(eq(apDeliveries.status, 'pending'), lte(apDeliveries.nextAttemptAt, now())))
    .orderBy(asc(apDeliveries.nextAttemptAt))
    .limit(deps.batch ?? 100);
  // Claim with a lease: an overlapping tick (two Worker invocations) skips
  // rows another one took, so a delivery is not sent twice at once.
  const claimed = due.length
    ? new Set(
        (
          await deps.db
            .update(apDeliveries)
            .set({ nextAttemptAt: new Date(now().getTime() + CLAIM_LEASE_MS) })
            .where(and(inArray(apDeliveries.id, due.map((r) => r.delivery.id)), eq(apDeliveries.status, 'pending'), lte(apDeliveries.nextAttemptAt, now())))
            .returning({ id: apDeliveries.id })
        ).map((r) => r.id),
      )
    : new Set<string>();
  const keyBySite = new Map<string, string | null>();
  for (const row of due) {
    if (!claimed.has(row.delivery.id)) continue;
    if (Date.now() - started > deps.budgetMs) break;
    const d = row.delivery;
    const finish = async (set: Partial<typeof apDeliveries.$inferInsert>) => {
      await deps.db.update(apDeliveries).set(set).where(eq(apDeliveries.id, d.id));
    };
    if (!row.enabled || !row.baseUrl) {
      await finish({ status: 'failed', lastError: 'ActivityPub disabled' });
      out.failed += 1;
      continue;
    }
    if (!keyBySite.has(d.siteId)) {
      try {
        keyBySite.set(d.siteId, await new ActivityPubService({ db: deps.db, siteId: d.siteId, keys: deps.keys }).privateKeyPem());
      } catch {
        keyBySite.set(d.siteId, null);
      }
    }
    const privateKeyPem = keyBySite.get(d.siteId);
    const attempts = d.attempts + 1;
    if (!privateKeyPem) {
      await finish({ attempts, lastError: 'Signing key unavailable', nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)) });
      out.retried += 1;
      continue;
    }
    const body = JSON.stringify(row.activity);
    let error: string | null = null;
    let final = false;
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
      if (res.ok) {
        await finish({ status: 'delivered', attempts, deliveredAt: now(), lastError: null });
        out.delivered += 1;
        continue;
      }
      error = `HTTP ${res.status}`;
      final = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408;
    } catch (err) {
      error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
    if (final || attempts >= MAX_ATTEMPTS) {
      await finish({ status: 'failed', attempts, lastError: error });
      out.failed += 1;
    } else {
      await finish({ attempts, lastError: error, nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)) });
      out.retried += 1;
    }
  }
  return out;
}

/** One tick: sync every enabled site, then deliver what is due. */
export async function runActivityPubTick(deps: {
  db: Database;
  keys?: KeyProvider;
  fetcher?: Fetcher;
  now?: () => Date;
  budgetMs: number;
}) {
  const started = Date.now();
  const sites = await deps.db.select({ siteId: apSettings.siteId }).from(apSettings).where(eq(apSettings.enabled, true));
  const synced: Record<string, unknown> = {};
  for (const { siteId } of sites) {
    if (Date.now() - started > deps.budgetMs / 2) break;
    try {
      synced[siteId] = await new ActivityPubService({ db: deps.db, siteId, keys: deps.keys, now: deps.now }).sync();
    } catch (err) {
      console.error('[activitypub] sync failed', { siteId }, formatSafeError(err));
    }
  }
  const delivered = await runDeliveryTick({ ...deps, budgetMs: Math.max(0, deps.budgetMs - (Date.now() - started)) });
  return { synced, delivered };
}
