/**
 * Read replica settings (#872, ADR-872). Worker bindings win over
 * `process.env`, as for the other database settings.
 *
 * Worker-safe: no Node built-ins.
 */

/** How long one probe verdict may be used. Part of the staleness bound. */
export const REPLICA_PROBE_INTERVAL_MS = 5_000;

const DEFAULT_MAX_LAG_MS = 5_000;
const DEFAULT_READ_YOUR_WRITES_MS = 15_000;
/** Covers the time between the routing decision and the statement. */
const WINDOW_MARGIN_MS = 1_000;

export interface ReadReplicaEnv {
  LUMIBASE_DB_READ_MAX_LAG_MS?: string;
  LUMIBASE_DB_READ_YOUR_WRITES_MS?: string;
}

export interface ReadReplicaConfig {
  /** A replica further behind than this is not used. */
  maxLagMs: number;
  /**
   * How long a principal stays on the primary after its own write. Never below
   * `maxLagMs` + the probe interval + a margin: a verdict may be one interval
   * old, so a shorter window could show a principal data older than its write.
   */
  readYourWritesMs: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw?.trim() || Number.NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function resolveReadReplicaConfig(env: ReadReplicaEnv | undefined): ReadReplicaConfig {
  const proc: ReadReplicaEnv = typeof process !== 'undefined' ? (process.env as ReadReplicaEnv) : {};
  const maxLagMs = positiveInt(env?.LUMIBASE_DB_READ_MAX_LAG_MS ?? proc.LUMIBASE_DB_READ_MAX_LAG_MS, DEFAULT_MAX_LAG_MS);
  const wanted = positiveInt(
    env?.LUMIBASE_DB_READ_YOUR_WRITES_MS ?? proc.LUMIBASE_DB_READ_YOUR_WRITES_MS,
    DEFAULT_READ_YOUR_WRITES_MS,
  );
  return { maxLagMs, readYourWritesMs: Math.max(wanted, maxLagMs + REPLICA_PROBE_INTERVAL_MS + WINDOW_MARGIN_MS) };
}
