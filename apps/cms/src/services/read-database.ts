/**
 * The read-replica database type (#930, ADR-872).
 *
 * `ReadDatabase` offers `select` and nothing else, so a function that takes a
 * `Database` (every worker, sweep and write path) does not accept it: passing
 * the replica where a write-capable db is expected is a compile error. At run
 * time any other member throws {@link ReadReplicaWriteError} before a
 * statement is sent. PostgreSQL would refuse the write on a standby as well
 * (SQLSTATE 25006); this names the mistake instead.
 *
 * Worker-safe: types and a proxy only.
 */
import type { Database } from '@lumibase/database';

declare const READ_REPLICA: unique symbol;

export type ReadDatabase = Pick<Database, 'select'> & { readonly [READ_REPLICA]: true };

/** What a read-only query needs; both databases satisfy it. */
export type SelectDatabase = Pick<Database, 'select'>;

// Why a read used the connection it did. Here, not in `read-routing.ts`, because
// `env.ts` needs the type and must not import the middleware graph.
export type PrimaryReason =
  | 'recent_write'
  /** Somebody wrote this collection within the window; see `collection-write-marker.ts`. */
  | 'collection_write'
  | 'override'
  /** A signed-in client that did not send the header, on a cache without strong reads. */
  | 'no_marker'
  | 'marker_unavailable'
  | 'replica_unknown'
  | 'replica_unhealthy'
  /** The primary did not answer the probe, so the replica's lag is unknown. Not the replica's fault. */
  | 'primary_unreachable'
  /** The replica answered "not found": confirmed on the primary. */
  | 'not_found'
  /** The statement failed on the replica and ran again on the primary. */
  | 'fallback';

export interface DbReadDecision {
  connection: 'primary' | 'replica';
  reason: PrimaryReason | 'healthy';
}

export class ReadReplicaWriteError extends Error {
  readonly code = 'READ_REPLICA_WRITE';
  constructor(member: string) {
    super(
      `db.${member}() is not available on the read replica connection: only select() is. ` +
        "Use the primary (c.get('db')) for writes, transactions, locks and raw SQL.",
    );
    this.name = 'ReadReplicaWriteError';
  }
}

/** Members that carry no statement: identity and what inspection touches. */
const PASSTHROUGH = new Set<PropertyKey>(['select', '$client', 'then', 'toJSON', 'constructor']);

export function toReadDatabase(db: Database): ReadDatabase {
  return new Proxy(db as object, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof prop === 'symbol' || PASSTHROUGH.has(prop)) {
        // Not `$client`: a bound copy would lose the site-scope marker on it.
        return prop === 'select' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
      return () => {
        throw new ReadReplicaWriteError(prop);
      };
    },
  }) as unknown as ReadDatabase;
}
