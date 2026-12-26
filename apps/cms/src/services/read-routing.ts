/**
 * Which connection serves an item read (#928, ADR-872).
 *
 * {@link serveItemRead} wraps the item list and detail handlers. The replica
 * is used only when every condition below holds; otherwise the read runs on
 * the primary, exactly as without a replica:
 *
 * - a read connection is configured and the last probe found it healthy;
 * - the principal has not written within the read-your-writes window;
 * - nobody has written the collection within that window (see
 *   `collection-write-marker.ts`): a write makes other parties read again;
 * - an administrator did not ask for the primary (`x-lumibase-read-primary: 1`).
 *
 * {@link withReadYourWrites} records writes. It marks the principal after ANY
 * method that is not GET/HEAD/OPTIONS, whatever the status: a failed or
 * timed-out request may still have committed. A publishable key is in every
 * visitor's browser, so its mark is kept per key AND client address: one
 * visitor's write (or failed write) does not move the other visitors' reads.
 *
 * The record lives in two places:
 *
 * - the shared cache, when it has strong reads (Redis). It covers every client
 *   of the principal;
 * - the `X-LumiBase-Read-After` response header, which the client sends back.
 *   Workers KV is not strongly consistent, so there the header is the only
 *   record and covers the client that sends it. A signed-in client that does
 *   not send it is always served by the primary.
 *
 * Worker-safe. No promise is shared between requests: Workers forbid awaiting
 * another request's I/O, so only the probe's verdict is kept in module state.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { unscopedSqlOf } from '@lumibase/runtime';
import { resolveDbRlsMode } from '../config/db-rls';
import { REPLICA_PROBE_INTERVAL_MS, resolveReadReplicaConfig } from '../config/read-replica';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { isSiteAdmin } from '../middleware/site-admin';
import { dbClientOf, primaryProbeSql, readReplicaSql, replicaProbeSql } from '../middleware/db';
import { dbReadsTotal, dbReplicaLagSeconds, dbReplicaUsable } from '../routes/metrics';
import { isPublishablePrefix } from './api-key-publishable';
import { clientHashSecret, hashClientIdentifier } from './client-ip-hash';
import { collectionWriteUnrecordedUntil, recentCollectionWrite, resetCollectionWriteMarkers } from './collection-write-marker';
import type { DbReadDecision, PrimaryReason, ReadDatabase } from './read-database';
import { probeReplica, type ProbeSql, type ReplicaStatus } from './replica-probe';

/** Response: "send this back". Request: epoch ms until which to read the primary. */
export const READ_AFTER_HEADER = 'X-LumiBase-Read-After';
/** Administrators only: serve this read from the primary. */
export const READ_PRIMARY_HEADER = 'x-lumibase-read-primary';

type Ctx = Context<AppEnv>;

// ── Replica verdict ─────────────────────────────────────────────────────────

interface Monitor {
  status: ReplicaStatus | null;
  /** Epoch ms the running probe started, or 0. */
  probingSince: number;
  /** Epoch ms until which every read of this process uses the primary. */
  suspendedUntil: number;
}

/** One read connection per deployment, so one verdict per process or isolate. */
const monitor: Monitor = { status: null, probingSince: 0, suspendedUntil: 0 };

/** A probe is time-boxed below this; an older one belongs to a dead request. */
const PROBE_ABANDONED_MS = 4_000;

/** What `/health` and the ops diagnostics last measured themselves. */
const health: { status: ReplicaStatus | null; probingSince: number } = { status: null, probingSince: 0 };

/** Test-only. */
export function resetReadRouting(): void {
  monitor.status = null;
  monitor.probingSince = 0;
  monitor.suspendedUntil = 0;
  health.status = null;
  health.probingSince = 0;
  resetCollectionWriteMarkers();
}

/** Last known verdict. */
export function lastReplicaStatus(): ReplicaStatus | null {
  return monitor.status;
}

type ProbePair = { primary: ProbeSql; replica: ProbeSql };

function probe(c: Ctx, sql: ProbePair, timeoutMs?: number): Promise<ReplicaStatus> {
  const { maxLagMs } = resolveReadReplicaConfig(c.env);
  return probeReplica({
    ...sql,
    rlsMode: resolveDbRlsMode(c.env),
    // Hysteresis: a replica that fell behind is used again only once it is
    // well inside the limit, so a lag around the limit does not flap.
    maxLagMs: monitor.status?.state === 'lagging' ? maxLagMs / 2 : maxLagMs,
    timeoutMs,
  });
}

/** Probe now and store the verdict for the next reads. */
async function refreshReplicaStatus(c: Ctx, sql: ProbePair): Promise<ReplicaStatus> {
  const startedAt = Date.now();
  monitor.probingSince = startedAt;
  try {
    const status = await probe(c, sql);
    // A slower, older probe must not overwrite a newer verdict.
    if (!monitor.status || monitor.status.checkedAt <= status.checkedAt) {
      monitor.status = status;
      dbReplicaUsable.set(status.state === 'healthy' ? 1 : 0);
      if (status.lagMs !== null) dbReplicaLagSeconds.set(status.lagMs / 1000);
    }
    return status;
  } finally {
    if (monitor.probingSince === startedAt) monitor.probingSince = 0;
  }
}

/** Two of these fit in the time `/health` gives its slowest probe. */
const HEALTH_REPLICA_TIMEOUT_MS = 1_200;
const HEALTH_WAIT_STEP_MS = 50;

const isFresh = (status: ReplicaStatus | null, now: number): status is ReplicaStatus =>
  status !== null && now - status.checkedAt < REPLICA_PROBE_INTERVAL_MS;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * The replica's state for `/health` and the ops diagnostics; `null` without a
 * replica.
 *
 * `/health` is public and not rate limited, so it must cost the databases
 * nothing per call and must not decide for the read routing:
 *
 * - a verdict the routing already holds, or one measured here within the last
 *   interval, is returned as it is. At most one measurement runs per interval
 *   and process, however many callers ask;
 * - a measurement made here is kept apart from the routing's verdict. It has a
 *   shorter time limit, and a caller of `/health` must not be able to take the
 *   replica out of use, or put it into use.
 *
 * One failed probe is repeated before it counts, so a single lost packet does
 * not report a degraded deployment.
 */
export async function checkReadReplica(c: Ctx): Promise<ReplicaStatus | null> {
  const database = c.get('runtime')?.database;
  const replica = database && readReplicaSql(c);
  if (!replica) return null;

  const known = (): ReplicaStatus | null => {
    const now = Date.now();
    if (isFresh(monitor.status, now)) return monitor.status;
    return isFresh(health.status, now) ? health.status : null;
  };
  let status = known();
  if (status) return status;

  // Another request is measuring. Its promise cannot be awaited here (Workers
  // forbid awaiting another request's I/O), so look again until it is done.
  const waitUntil = Date.now() + 2 * HEALTH_REPLICA_TIMEOUT_MS;
  while (health.probingSince !== 0 && Date.now() - health.probingSince < PROBE_ABANDONED_MS) {
    // Two time limits passed without an answer. An older result is not reported as current.
    if (Date.now() >= waitUntil) return { state: 'unreachable', lagMs: null, checkedAt: health.probingSince };
    await sleep(HEALTH_WAIT_STEP_MS);
    status = known();
    if (status) return status;
  }

  const startedAt = Date.now();
  health.probingSince = startedAt;
  try {
    const sql: ProbePair = {
      primary: (primaryProbeSql(c) ?? database.getConnection()) as unknown as ProbeSql,
      replica: (replicaProbeSql(c) ?? replica) as unknown as ProbeSql,
    };
    let measured = await probe(c, sql, HEALTH_REPLICA_TIMEOUT_MS);
    if (measured.state !== 'healthy') measured = await probe(c, sql, HEALTH_REPLICA_TIMEOUT_MS);
    health.status = measured;
    return measured;
  } finally {
    if (health.probingSince === startedAt) health.probingSince = 0;
  }
}

const rawSql = (db: object): ProbeSql =>
  unscopedSqlOf(dbClientOf(db) as Parameters<typeof unscopedSqlOf>[0]) as unknown as ProbeSql;

/** Start a routing probe in the background, unless one is running. */
function startProbe(c: Ctx, now: number): void {
  if (monitor.probingSince !== 0 && now - monitor.probingSince < PROBE_ABANDONED_MS) return;
  monitor.probingSince = now;
  const sql: ProbePair = {
    // Not the request pool where there is one: see `primaryProbeSql`.
    primary: (primaryProbeSql(c) as unknown as ProbeSql | null) ?? rawSql(c.get('db')),
    replica: (replicaProbeSql(c) as unknown as ProbeSql | null) ?? rawSql(c.get('readDb')!),
  };
  runDetached(c, refreshReplicaStatus(c, sql).catch(() => undefined));
}

/**
 * The verdict if it is still fresh. Past half its life a new probe starts in
 * the background, so steady traffic never waits for one and never runs out.
 */
function currentVerdict(c: Ctx): ReplicaStatus | null {
  const now = Date.now();
  const age = monitor.status ? now - monitor.status.checkedAt : Number.POSITIVE_INFINITY;
  if (age >= REPLICA_PROBE_INTERVAL_MS / 2) startProbe(c, now);
  return age < REPLICA_PROBE_INTERVAL_MS ? monitor.status : null;
}

// ── Read your writes ────────────────────────────────────────────────────────

/**
 * Cache key of the principal's last write, or `null` for an anonymous visitor
 * (no write to protect). `undefined`: signed in, but with no stable id.
 *
 * Deliberately without the site id: one request may write to a second site
 * (an environment merge), and the marker holds no tenant data.
 *
 * A publishable key is not one party: every visitor of the site sends it. Its
 * mark is therefore kept per key and client address. With one mark per key,
 * anybody holding the key (it is public) could keep every visitor's reads on
 * the primary with one request, failing or not, per window. The writer's own
 * reads stay on the primary as before. The address is the one the audit
 * context resolved: visitors whose address is unknown, or who all arrive with
 * the address of a reverse proxy that `LUMIBASE_TRUSTED_PROXIES` does not
 * list, share one mark. Dropping the mark for them would lose the writer's own
 * read-your-writes, so the deployment has to resolve addresses instead.
 *
 * The key holds a keyed hash of the address (see `client-ip-hash.ts`): an
 * unkeyed hash of an IPv4 address is reversed by trying them all.
 */
async function markerKey(c: Ctx): Promise<string | null | undefined> {
  const auth = c.get('auth');
  if (!auth || auth.type === 'anonymous') return null;
  if (auth.apiKeyId) {
    const prefix = (auth.apiKey as { prefix?: unknown } | undefined)?.prefix;
    if (!isPublishablePrefix(typeof prefix === 'string' ? prefix : null)) return `db:ryw:key:${auth.apiKeyId}`;
    const client = await hashClientIdentifier(c.get('siteId') ?? '', c.get('ip') || 'unknown', clientHashSecret(c.env));
    return `db:ryw:key:${auth.apiKeyId}:${client}`;
  }
  if (auth.userId) return `db:ryw:user:${auth.userId}`;
  return undefined;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const withReadYourWrites = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (!c.get('readDb') || SAFE_METHODS.has(c.req.method)) {
    await next();
    return;
  }
  try {
    await next();
  } finally {
    // After the handler: the window must start once the write is committed.
    const { readYourWritesMs } = resolveReadReplicaConfig(c.env);
    const until = Date.now() + readYourWritesMs;
    c.header(READ_AFTER_HEADER, String(until));
    await recordWrite(c, until, readYourWritesMs);
  }
};

async function recordWrite(c: Ctx, until: number, windowMs: number): Promise<void> {
  const cache = c.get('runtime')?.cache;
  if (!cache?.strongReads) return;
  const key = await markerKey(c).catch(() => undefined);
  if (key === null) return;
  if (key) {
    try {
      await cache.set(key, String(until), { ttl: Math.ceil(windowMs / 1000) + 1 });
      // `set` fails soft, so read it back before relying on it.
      if ((await cache.getEntry<number>(key)).state === 'hit') return;
    } catch {
      /* handled below */
    }
  }
  // The write could not be recorded for other requests. This process at least
  // stops using the replica until the window is over.
  monitor.suspendedUntil = Math.max(monitor.suspendedUntil, until);
}

/**
 * How far past the window a `X-LumiBase-Read-After` value may lie. The server
 * never issues one beyond now + the window; a client that builds its own (a
 * revalidation handler, see the operations guide) uses its own clock, which
 * may run ahead.
 */
const READ_AFTER_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Epoch ms from the request header; `null` when absent, malformed or out of
 * range. The value is not signed and is read before the caller is known, so it
 * is believed only as far as the server could have issued it: one value must
 * not keep a caller on the primary for longer than the window it stands for.
 */
function readAfterHeader(c: Ctx, now: number, windowMs: number): number | null {
  const raw = c.req.header(READ_AFTER_HEADER);
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return null;
  const value = Number(raw);
  return value > now + windowMs + READ_AFTER_CLOCK_SKEW_MS ? null : value;
}

async function decide(c: Ctx, collection: string | undefined): Promise<DbReadDecision> {
  const primary = (reason: PrimaryReason): DbReadDecision => ({ connection: 'primary', reason });
  const now = Date.now();

  // First, so that a verdict is ready even while this principal is on the primary.
  const verdict = currentVerdict(c);

  const readAfter = readAfterHeader(c, now, resolveReadReplicaConfig(c.env).readYourWritesMs);
  if (readAfter !== null && readAfter > now) return primary('recent_write');
  if (Math.max(monitor.suspendedUntil, collectionWriteUnrecordedUntil()) > now) return primary('marker_unavailable');

  // Before the principal's own marker: it also applies to anonymous readers.
  if (collection) {
    const written = await recentCollectionWrite(c.get('runtime')?.cache, c.get('siteId'), collection, now);
    if (written === 'unavailable') return primary('marker_unavailable');
    if (written === 'recent') return primary('collection_write');
  }

  const key = await markerKey(c).catch(() => undefined);
  if (key !== null) {
    const cache = c.get('runtime')?.cache;
    if (cache?.strongReads) {
      if (!key) return primary('no_marker');
      const entry = await cache.getEntry<number>(key).catch(() => ({ state: 'unavailable' as const }));
      if (entry.state === 'unavailable') return primary('marker_unavailable');
      if (entry.state === 'hit' && !(Number(entry.value) <= now)) return primary('recent_write');
    } else if (readAfter === null) {
      return primary('no_marker');
    }
  }

  if (!verdict) return primary('replica_unknown');
  // The lag is measured against the primary. Without its answer the replica
  // cannot be used, but it is not the replica that failed.
  if (verdict.state === 'primary-unreachable') return primary('primary_unreachable');
  if (verdict.state !== 'healthy') return primary('replica_unhealthy');
  if (c.req.header(READ_PRIMARY_HEADER) === '1' && (await isSiteAdmin(c))) return primary('override');
  return { connection: 'replica', reason: 'healthy' };
}

// ── Serving ─────────────────────────────────────────────────────────────────

/**
 * Longer than any healthy item read. Each statement has its own, shorter limit
 * on the replica connection (`READ_QUERY_TIMEOUT_S`), which also cancels it on
 * the server; this one ends the wait when the connection does not even answer
 * that.
 */
const REPLICA_ATTEMPT_TIMEOUT_MS = 10_000;

class ReplicaTimeoutError extends Error {}

const CONNECTION_CODES = new Set([
  'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT',
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN',
  // The server is stopping or starting.
  '57P01', '57P02', '57P03',
  // postgres.js: the server did not answer a cancel request, and the connection was closed.
  'CANCEL_UNANSWERED',
]);

const STATEMENT_CODES = new Set([
  '40001', // canceling statement due to conflict with recovery
  '53300', // too many connections
  '57014', // canceled: the statement ran out of time (ours or the server's)
  // A migration that has not been replayed yet.
  '42P01', '42703',
  // Read-only transaction: a write reached the replica. A bug, logged below.
  '25006',
]);

/**
 * `connection`: the replica cannot be reached, so the next reads skip it.
 * `statement`: this statement failed; the replica stays in use.
 * `timeout`: no answer in time. That alone says nothing about the connection
 * (one slow statement looks the same), so the verdict is left to a probe.
 */
type ReplicaFailure = 'connection' | 'statement' | 'timeout' | null;

/** Is this failure about the replica, so that the primary may answer? */
export function replicaFailure(err: unknown): ReplicaFailure {
  let current: unknown = err;
  let queryTimedOut = false;
  for (let depth = 0; current && typeof current === 'object' && depth < 6; depth += 1) {
    if (current instanceof ReplicaTimeoutError) return 'timeout';
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (CONNECTION_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code)) return 'connection';
      if (code === '25006') console.error('[db] a write reached the read replica connection; it ran on the primary instead');
      if (STATEMENT_CODES.has(code)) return 'statement';
      // postgres.js `query_timeout`. Its cause says how the cancel went: 57014
      // (the server canceled the statement) or CANCEL_UNANSWERED (it did not answer).
      if (code === 'QUERY_TIMEOUT') queryTimedOut = true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return queryTimedOut ? 'statement' : null;
}

async function withAttemptTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReplicaTimeoutError('replica read timed out')), REPLICA_ATTEMPT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function record(c: Ctx, decision: DbReadDecision): void {
  c.set('dbRead', decision);
  dbReadsTotal.inc({ connection: decision.connection, reason: decision.reason });
}

const isNotFound = (err: unknown) => (err as { code?: unknown } | null)?.code === 'NOT_FOUND';

/**
 * Run an item read on the connection the rules above choose. `read` gets the
 * replica db, or `undefined` for the primary, and may be called twice: a read
 * that fails on the replica runs again on the primary. A read that only ran
 * out of time does so too, without a word on the replica's health: a slow
 * statement is not a lost connection, and must not take the replica away from
 * every other reader. An item the replica
 * does not have is looked up on the primary too, so a record somebody just
 * created and linked to is never reported as missing.
 *
 * `collection` is the collection the request reads. Without it a write by
 * another principal is not taken into account.
 *
 * GET handlers only.
 */
export async function serveItemRead<T>(
  c: Ctx,
  read: (readDb?: ReadDatabase) => Promise<T>,
  collection?: string,
): Promise<T> {
  const readDb = c.get('readDb');
  if (!readDb) return read();

  // Tells a client to take part in the header protocol; it keeps the largest value.
  c.header(READ_AFTER_HEADER, '0');
  const decision = await decide(c, collection);
  if (decision.connection === 'primary') {
    record(c, decision);
    return read();
  }
  try {
    const result = await withAttemptTimeout(read(readDb));
    record(c, decision);
    return result;
  } catch (err) {
    const failure = replicaFailure(err);
    if (!failure && !isNotFound(err)) {
      record(c, decision);
      throw err;
    }
    if (failure === 'connection') monitor.status = { state: 'unreachable', lagMs: null, checkedAt: Date.now() };
    // Slow statement or dead connection? A probe can tell; this read cannot.
    if (failure === 'timeout') startProbe(c, Date.now());
    record(c, { connection: 'primary', reason: failure ? 'fallback' : 'not_found' });
    return read();
  }
}
