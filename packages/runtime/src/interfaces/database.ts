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
  /**
   * An app-role connection to the primary that request traffic never uses
   * (#872). The replica health probe runs on it, so a request pool with no
   * free connection does not make the probe time out. Optional: a provider
   * without it (one connection per request, as on Workers) has nothing to
   * separate, and the probe uses `getConnection()`.
   */
  getProbeConnection?(): unknown;
  /**
   * The same for the replica side of the probe: a connection to the read
   * replica that item reads never use. Only where `hasReadConnection()`.
   */
  getReadProbeConnection?(): unknown;
  close(): Promise<void>;
}
