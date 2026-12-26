/**
 * Is the read connection a usable replica of the primary right now? (#927,
 * ADR-872.) One answer for the read routing, `/health` and the ops
 * diagnostics.
 *
 * The probe is strict on purpose: anything it cannot confirm means "do not use
 * the replica", which costs speed and never correctness.
 *
 * Worker-safe: no Node built-ins.
 */
import type { DbRlsMode } from '../config/db-rls';
import { rootSqlState, sanitizeError } from '../modules/ops/sanitize';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ProbeSql = (strings: TemplateStringsArray, ...values: any[]) => PromiseLike<any[]>;

export type ReplicaState =
  | 'healthy'
  /** Behind the primary by more than the accepted lag. */
  | 'lagging'
  /** No connection, or no answer within the time limit. */
  | 'unreachable'
  /** The primary did not answer, so nothing can be said about the replica. */
  | 'primary-unreachable'
  /** Not in recovery: a primary, a promoted standby or a logical replica. */
  | 'not-standby'
  /** A standby of another database or another cluster. */
  | 'wrong-database'
  /** The role does not fit `LUMIBASE_DB_RLS` (see {@link probeReplica}). */
  | 'role-mismatch'
  /** The server does not report the positions the probe needs. */
  | 'unsupported';

export interface ReplicaStatus {
  state: ReplicaState;
  /** Replay lag; `null` when unknown. */
  lagMs: number | null;
  /** Epoch ms at the START of the probe: what it saw is at least this recent. */
  checkedAt: number;
}

const PROBE_TIMEOUT_MS = 2_000;
/** A standby replaying normally catches up with a fresh position within these retries. */
const CATCH_UP_RETRIES = 3;
const CATCH_UP_DELAY_MS = 40;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function within<T>(work: PromiseLike<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('replica probe timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 42883 undefined_function, 0A000 feature_not_supported, 42501 insufficient_privilege. */
const isUnsupported = (err: unknown) => ['42883', '0A000', '42501'].includes(rootSqlState(sanitizeError(err)) ?? '');

/** `pg_control_system()` may be restricted by a provider: unknown is `null`. */
async function clusterId(sql: ProbeSql): Promise<string | null> {
  try {
    const [row] = (await sql`SELECT system_identifier::text AS id FROM pg_control_system()`) as Array<{ id: string }>;
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Probe both unscoped app-role connections.
 *
 * Lag compares WAL positions first. `now() - pg_last_xact_replay_timestamp()`
 * alone grows without bound on an idle primary, so it is used only when the
 * standby has not replayed the position the primary was at. Both timestamps
 * then come from the primary's clock, so clock skew between servers does not
 * matter. A standby cut off from an otherwise idle primary reads as healthy,
 * correctly: it has everything there is. It stops being healthy with the next
 * write.
 *
 * Role check. Under `enforce` a role that bypasses RLS would read every
 * tenant's rows. With the flag off and the policies installed, a role that
 * does NOT bypass RLS would see no rows at all, and lists would be silently
 * empty.
 */
export async function probeReplica(deps: {
  primary: ProbeSql;
  replica: ProbeSql;
  rlsMode: DbRlsMode;
  maxLagMs: number;
  timeoutMs?: number;
}): Promise<ReplicaStatus> {
  const checkedAt = Date.now();
  const status = (state: ReplicaState, lagMs: number | null = null): ReplicaStatus => ({ state, lagMs, checkedAt });

  // Who had answered when the time ran out: a primary that is too busy to
  // answer must not be reported as a replica that is down.
  let primaryAnswered = false;
  let replicaAnswered = false;

  const run = async (): Promise<ReplicaStatus> => {
    const { primary, replica } = deps;
    const primaryRow = (async () =>
      (
        await primary`
          SELECT pg_is_in_recovery() AS standby,
                 CASE WHEN pg_is_in_recovery() THEN NULL ELSE pg_current_wal_lsn()::text END AS lsn,
                 (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms,
                 current_database() AS db
        `
      )[0] as { standby: boolean; lsn: string | null; now_ms: number; db: string })().catch((err: unknown) => {
      if (isUnsupported(err)) throw err;
      return null;
    });
    const roleRow = (async () =>
      (
        await replica`
          SELECT pg_is_in_recovery() AS standby,
                 current_database() AS db,
                 (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypasses,
                 EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'site_isolation_permit') AS policies
        `
      )[0] as { standby: boolean; db: string; bypasses: boolean; policies: boolean })();
    const [p, r, primaryId, replicaId] = await Promise.all([
      primaryRow.then((row) => {
        primaryAnswered = true;
        return row;
      }),
      roleRow.then((row) => {
        replicaAnswered = true;
        return row;
      }),
      clusterId(primary),
      clusterId(replica),
    ]);
    if (!p) return status('primary-unreachable');

    if (!r.standby) return status('not-standby');
    if (p.standby || !p.lsn) return status('unsupported');
    if (p.db !== r.db || (primaryId && replicaId && primaryId !== replicaId)) return status('wrong-database');
    if (deps.rlsMode === 'enforce' ? r.bypasses : !r.bypasses && r.policies) return status('role-mismatch');

    for (let attempt = 0; ; attempt += 1) {
      const [pos] = (await replica`
        SELECT pg_last_wal_replay_lsn() >= ${p.lsn}::text::pg_lsn AS caught_up,
               (extract(epoch FROM pg_last_xact_replay_timestamp()) * 1000)::float8 AS replayed_ms
      `) as Array<{ caught_up: boolean | null; replayed_ms: number | null }>;
      if (!pos || pos.caught_up === null) return status('unsupported');
      if (pos.caught_up) return status('healthy', 0);
      if (attempt < CATCH_UP_RETRIES) {
        await sleep(CATCH_UP_DELAY_MS);
        continue;
      }
      // Nothing replayed yet since the standby started: the lag is unknown.
      if (pos.replayed_ms === null) return status('lagging');
      const lagMs = Math.max(0, Math.round(p.now_ms - pos.replayed_ms));
      return status(lagMs > deps.maxLagMs ? 'lagging' : 'healthy', lagMs);
    }
  };

  try {
    return await within(run(), deps.timeoutMs ?? PROBE_TIMEOUT_MS);
  } catch (err) {
    if (isUnsupported(err)) return status('unsupported');
    return status(replicaAnswered && !primaryAnswered ? 'primary-unreachable' : 'unreachable');
  }
}
