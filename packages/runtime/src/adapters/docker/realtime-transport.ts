/**
 * Choosing the cross-replica realtime transport of the Docker runtime (#354).
 */
import postgres from 'postgres';
import type { RealtimeTransport } from './realtime';
import {
  DEFAULT_PG_REALTIME_CHANNEL_PREFIX,
  PostgresRealtimeTransport,
} from './realtime-postgres';
import { createRedisRealtimeTransport, type RealtimePubSubClient } from './realtime-redis';

export interface RealtimeTransportEnvOptions {
  logger?: Pick<Console, 'warn' | 'info'>;
  /**
   * Override Redis client construction (tests). `lazy` is `true` for the
   * subscriber, which the transport opens on the first site subscription.
   */
  createClient?: (url: string, lazy: boolean) => RealtimePubSubClient;
  /** Override postgres.js client construction (tests). */
  createSql?: (url: string) => postgres.Sql;
}

/** The connection string the Postgres transport uses, most specific first. */
export function realtimeDatabaseUrl(env: Record<string, string | undefined>): string | undefined {
  return env.LUMIBASE_REALTIME_DATABASE_URL || env.DATABASE_SYSTEM_URL || env.DATABASE_URL || undefined;
}

/**
 * Choose the realtime transport from the environment
 * (`LUMIBASE_REALTIME_TRANSPORT`):
 *
 * - `memory`   → in-process only (one replica).
 * - `redis`    → Redis pub/sub; warns and stays in-process without `REDIS_URL`.
 * - `postgres` → Postgres `LISTEN/NOTIFY`; warns and stays in-process without
 *                a database URL.
 * - unset / `auto` → Redis when `REDIS_URL` is set, else Postgres when a
 *                database URL is set, else in-process.
 *
 * Returns `null` when the hub should stay in-process.
 */
export function createRealtimeTransportFromEnv(
  env: Record<string, string | undefined>,
  options: RealtimeTransportEnvOptions = {},
): RealtimeTransport | null {
  const logger = options.logger ?? console;
  let mode = (env.LUMIBASE_REALTIME_TRANSPORT || 'auto').toLowerCase();
  if (mode === 'pg') mode = 'postgres';
  if (!['auto', 'redis', 'postgres', 'memory'].includes(mode)) {
    logger.warn(
      `[realtime] Invalid LUMIBASE_REALTIME_TRANSPORT="${mode}" — expected auto|redis|postgres|memory; using auto`,
    );
    mode = 'auto';
  }
  if (mode === 'memory') {
    logger.info('[realtime] transport=memory — realtime fan-out is in-process (single replica only)');
    return null;
  }

  const redisUrl = env.REDIS_URL;
  const databaseUrl = realtimeDatabaseUrl(env);
  const inProcess =
    'realtime fan-out is in-process; with more than one replica, clients connected to another replica will miss events';

  if (mode === 'redis' || (mode === 'auto' && redisUrl)) {
    if (!redisUrl) {
      logger.warn(`[realtime] transport=redis but REDIS_URL is unset — ${inProcess}`);
      return null;
    }
    return createRedisRealtimeTransport(redisUrl, env, options);
  }

  if (!databaseUrl) {
    const msg = `[realtime] no REDIS_URL and no database URL — ${inProcess}`;
    if (mode === 'postgres') logger.warn(msg);
    else logger.info(msg);
    return null;
  }
  const sql =
    options.createSql?.(databaseUrl) ??
    postgres(databaseUrl, {
      // One connection for publishes is enough; `listen` opens its own.
      max: 2,
      idle_timeout: 30,
      connect_timeout: 5,
      onnotice: () => {},
    });
  return new PostgresRealtimeTransport({
    sql,
    channelPrefix: env.LUMIBASE_REALTIME_CHANNEL_PREFIX || DEFAULT_PG_REALTIME_CHANNEL_PREFIX,
    logger,
  });
}
