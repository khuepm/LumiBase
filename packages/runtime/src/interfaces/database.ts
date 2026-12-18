export interface DatabaseProvider {
  /** The app-role connection (a postgres.js `Sql`). Request path. */
  getConnection(): unknown;
  /**
   * The system-role connection (BYPASSRLS) for worker, cron, queue and system
   * routes (B130). Without a dedicated system connection this returns
   * `getConnection()`, which keeps existing single-role deployments unchanged.
   */
  getSystemConnection(): unknown;
  /** True when a dedicated system connection is configured. */
  hasSystemConnection(): boolean;
  /**
   * The app-role connection to a read replica (#872). Only for item reads that
   * may be slightly stale; the caller decides whether the replica is usable.
   * Without a replica this returns `getConnection()`.
   *
   * Optional so that providers written before it stay valid: a provider
   * without these two methods has no replica.
   */
  getReadConnection?(): unknown;
  /** True when a read replica connection is configured. Never opens it. */
  hasReadConnection?(): boolean;
  close(): Promise<void>;
}
