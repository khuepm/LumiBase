import postgres from 'postgres';
import type { DatabaseProvider } from '../../interfaces';
import { READ_QUERY_TIMEOUT_S } from '../../read-connection';

export interface ReadPoolOptions {
  url?: string;
  /** `DATABASE_READ_POOL_MAX`. */
  max?: number;
}

const DEFAULT_READ_POOL_MAX = 10;
const READ_CONNECT_TIMEOUT_S = 3;
const READ_RETRY_MAX_S = 1;
/** The probe gives up after 2 s; a statement that is still waiting then is canceled. */
const PROBE_QUERY_TIMEOUT_S = 3;

/**
 * Seconds before connection attempt `retries` to the replica. postgres.js
 * decides that a host is down only when an attempt starts, and its default
 * wait grows to 20 s: a read then waited up to 10 s for a dead replica instead
 * of `READ_CONNECT_TIMEOUT_S`, and a replica that came back was not tried for
 * up to 20 s. With a wait of at most one second both are bounded by it.
 */
export const readRetryDelaySeconds = (retries: number): number => Math.min(0.05 * 2 ** retries, READ_RETRY_MAX_S);

/**
 * Docker/Node.js DatabaseProvider backed by postgres-js.
 *
 * The `postgres` library provides built-in connection pooling, so no
 * separate pool manager (e.g. pgBouncer) is needed for typical workloads.
 * The sql instance returned by `getConnection()` can be passed directly
 * to Drizzle ORM via `drizzle(sql, { schema })`.
 *
 * `systemUrl` (`DATABASE_SYSTEM_URL`) is an optional second pool for the
 * system role (BYPASSRLS) used by workers, cron and system routes when
 * `LUMIBASE_DB_RLS=enforce` (B130). postgres.js connects lazily, so the pool
 * opens no socket until the first query.
 *
 * `read.url` (`DATABASE_READ_URL`) is an optional pool for a streaming replica
 * (#872). It connects with a short timeout and a short retry wait: a replica
 * that does not answer must fail fast, because the read is then repeated on the
 * primary. A statement that runs longer than `READ_QUERY_TIMEOUT_S` is
 * canceled on the replica.
 *
 * `getProbeConnection()` and `getReadProbeConnection()` are one more
 * connection to the primary and one to the replica, opened with the first
 * replica health probe and used for nothing else. The probe compares
 * the replica with the primary; on the request pool it would wait behind
 * request statements, and a busy primary would read as a replica that cannot
 * be judged, which moves every replica read onto that same primary. The same
 * goes for the replica: with every connection of the read pool held by a slow
 * read, the probe would wait and report a healthy replica as unreachable.
 */
export class PostgresDatabaseProvider implements DatabaseProvider {
  private sql: postgres.Sql;
  private systemSql: postgres.Sql | null = null;
  private readSql: postgres.Sql | null = null;
  private probeSql: postgres.Sql | null = null;
  private readProbeSql: postgres.Sql | null = null;

  constructor(
    private readonly databaseUrl: string,
    private readonly systemUrl?: string,
    private readonly read: ReadPoolOptions = {},
  ) {
    this.sql = postgres(databaseUrl, {
      max: 20,
      idle_timeout: 20,
      connect_timeout: 10,
      prepare: false,
    });
  }

  getConnection(): postgres.Sql {
    return this.sql;
  }

  getSystemConnection(): postgres.Sql {
    if (!this.systemUrl) return this.sql;
    if (!this.systemSql) {
      this.systemSql = postgres(this.systemUrl, {
        max: 10,
        idle_timeout: 20,
        connect_timeout: 10,
        prepare: false,
      });
    }
    return this.systemSql;
  }

  hasSystemConnection(): boolean {
    return Boolean(this.systemUrl);
  }

  getReadConnection(): postgres.Sql {
    if (!this.read.url) return this.sql;
    if (!this.readSql) {
      this.readSql = postgres(this.read.url, {
        max: this.read.max ?? DEFAULT_READ_POOL_MAX,
        idle_timeout: 20,
        connect_timeout: READ_CONNECT_TIMEOUT_S,
        backoff: readRetryDelaySeconds,
        query_timeout: READ_QUERY_TIMEOUT_S,
        prepare: false,
      });
    }
    return this.readSql;
  }

  getProbeConnection(): postgres.Sql {
    if (!this.probeSql) {
      this.probeSql = postgres(this.databaseUrl, {
        max: 1,
        idle_timeout: 20,
        connect_timeout: READ_CONNECT_TIMEOUT_S,
        query_timeout: PROBE_QUERY_TIMEOUT_S,
        prepare: false,
      });
    }
    return this.probeSql;
  }

  getReadProbeConnection(): postgres.Sql {
    if (!this.read.url) return this.getProbeConnection();
    if (!this.readProbeSql) {
      this.readProbeSql = postgres(this.read.url, {
        max: 1,
        idle_timeout: 20,
        connect_timeout: READ_CONNECT_TIMEOUT_S,
        backoff: readRetryDelaySeconds,
        query_timeout: PROBE_QUERY_TIMEOUT_S,
        prepare: false,
      });
    }
    return this.readProbeSql;
  }

  hasReadConnection(): boolean {
    return Boolean(this.read.url);
  }

  async close(): Promise<void> {
    await Promise.all([this.sql.end(), this.systemSql?.end(), this.readSql?.end(), this.probeSql?.end(), this.readProbeSql?.end()]);
  }
}
