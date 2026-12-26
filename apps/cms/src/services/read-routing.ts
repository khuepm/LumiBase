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
 * timed-out request may still have committed.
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
import { dbClientOf, readReplicaSql } from '../middleware/db';
import { dbReadsTotal, dbReplicaLagSeconds, dbReplicaUsable } from '../routes/metrics';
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

/** Test-only. */
export function resetReadRouting(): void {
  monitor.status = null;
  monitor.probingSince = 0;
  monitor.suspendedUntil = 0;
  resetCollectionWriteMarkers();
}

/** Last known verdict. */
export function lastReplicaStatus(): ReplicaStatus | null {
  return monitor.status;
}

/** Probe now and store the verdict for the next reads. */
async function refreshReplicaStatus(
  c: Ctx,
  sql: { primary: ProbeSql; replica: ProbeSql },
  timeoutMs?: number,
): Promise<ReplicaStatus> {
  const startedAt = Date.now();
  monitor.probingSince = startedAt;
  const { maxLagMs } = resolveReadReplicaConfig(c.env);
  try {
    const status = await probeReplica({
      ...sql,
      rlsMode: resolveDbRlsMode(c.env),
      // Hysteresis: a replica that fell behind is used again only once it is
      // well inside the limit, so a lag around the limit does not flap.
      maxLagMs: monitor.status?.state === 'lagging' ? maxLagMs / 2 : maxLagMs,
      timeoutMs,
    });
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

/**
 * Probe for `/health` and the ops diagnostics; `null` without a replica. One
 * failed probe is repeated before it counts, so a single lost packet does not
 * report a degraded deployment.
 */
export async function checkReadReplica(c: Ctx): Promise<ReplicaStatus | null> {
  const database = c.get('runtime')?.database;
  const replica = database && readReplicaSql(c);
  if (!replica) return null;
  const sql = { primary: database.getConnection() as ProbeSql, replica: replica as unknown as ProbeSql };
  const first = await refreshReplicaStatus(c, sql, HEALTH_REPLICA_TIMEOUT_MS);
  return first.state === 'healthy' ? first : refreshReplicaStatus(c, sql, HEALTH_REPLICA_TIMEOUT_MS);
}

const rawSql = (db: object): ProbeSql =>
  unscopedSqlOf(dbClientOf(db) as Parameters<typeof unscopedSqlOf>[0]) as unknown as ProbeSql;

/**
 * The verdict if it is still fresh. Past half its life a new probe starts in
 * the background, so steady traffic never waits for one and never runs out.
 */
function currentVerdict(c: Ctx): ReplicaStatus | null {
  const now = Date.now();
  const age = monitor.status ? now - monitor.status.checkedAt : Number.POSITIVE_INFINITY;
  const probing = monitor.probingSince !== 0 && now - monitor.probingSince < PROBE_ABANDONED_MS;
  if (age >= REPLICA_PROBE_INTERVAL_MS / 2 && !probing) {
    monitor.probingSince = now;
    const sql = { primary: rawSql(c.get('db')), replica: rawSql(c.get('readDb')!) };
    runDetached(c, refreshReplicaStatus(c, sql).catch(() => undefined));
  }
  return age < REPLICA_PROBE_INTERVAL_MS ? monitor.status : null;
}

// ── Read your writes ────────────────────────────────────────────────────────

/**
 * Cache key of the principal's last write, or `null` for an anonymous visitor
 * (no write to protect). `undefined`: signed in, but with no stable id.
 *
 * Deliberately without the site id: one request may write to a second site
 * (an environment merge), and the marker holds no tenant data.
 */
function markerKey(c: Ctx): string | null | undefined {
  const auth = c.get('auth');
  if (!auth || auth.type === 'anonymous') return null;
  if (auth.apiKeyId) return `db:ryw:key:${auth.apiKeyId}`;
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
  const key = markerKey(c);
  const cache = c.get('runtime')?.cache;
  if (key === null || !cache?.strongReads) return;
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

/** Epoch ms from the request header; `null` when absent or malformed. */
function readAfterHeader(c: Ctx): number | null {
  const raw = c.req.header(READ_AFTER_HEADER);
  return raw !== undefined && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

async function decide(c: Ctx, collection: string | undefined): Promise<DbReadDecision> {
  const primary = (reason: PrimaryReason): DbReadDecision => ({ connection: 'primary', reason });
  const now = Date.now();

  // First, so that a verdict is ready even while this principal is on the primary.
  const verdict = currentVerdict(c);

  const readAfter = readAfterHeader(c);
  if (readAfter !== null && readAfter > now) return primary('recent_write');
  if (Math.max(monitor.suspendedUntil, collectionWriteUnrecordedUntil()) > now) return primary('marker_unavailable');

  // Before the principal's own marker: it also applies to anonymous readers.
  if (collection) {
    const written = await recentCollectionWrite(c.get('runtime')?.cache, c.get('siteId'), collection, now);
    if (written === 'unavailable') return primary('marker_unavailable');
    if (written === 'recent') return primary('collection_write');
  }

  const key = markerKey(c);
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
  if (verdict.state !== 'healthy') return primary('replica_unhealthy');
  if (c.req.header(READ_PRIMARY_HEADER) === '1' && (await isSiteAdmin(c))) return primary('override');
  return { connection: 'replica', reason: 'healthy' };
}

// ── Serving ─────────────────────────────────────────────────────────────────

/** Longer than any healthy item query; a black-holed connection never answers. */
const REPLICA_ATTEMPT_TIMEOUT_MS = 10_000;

class ReplicaTimeoutError extends Error {}

const CONNECTION_CODES = new Set([
  'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT',
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN',
  // The server is stopping or starting.
  '57P01', '57P02', '57P03',
]);

const STATEMENT_CODES = new Set([
  '40001', // canceling statement due to conflict with recovery
  '53300', // too many connections
  // A migration that has not been replayed yet.
  '42P01', '42703',
  // Read-only transaction: a write reached the replica. A bug, logged below.
  '25006',
]);

type ReplicaFailure = 'connection' | 'statement' | null;

/** Is this failure about the replica, so that the primary may answer? */
export function replicaFailure(err: unknown): ReplicaFailure {
  let current: unknown = err;
  for (let depth = 0; current && typeof current === 'object' && depth < 6; depth += 1) {
    if (current instanceof ReplicaTimeoutError) return 'connection';
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (CONNECTION_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code)) return 'connection';
      if (code === '25006') console.error('[db] a write reached the read replica connection; it ran on the primary instead');
      if (STATEMENT_CODES.has(code)) return 'statement';
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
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
 * that fails on the replica runs again on the primary. An item the replica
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
    record(c, { connection: 'primary', reason: failure ? 'fallback' : 'not_found' });
    return read();
  }
}
