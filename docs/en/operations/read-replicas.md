---
version: 2
sourceLang: en
lastUpdated: 2026-12-15T20:20:01.108Z
contentHash: cbdf785dcf87ee88
codeVerified: 2026-12-15T20:20:01.108Z
codeVerifiedHash: cbdf785dcf87ee88
codeVerifiedClaims: 4
---

# Read replicas

A read replica is a copy of the database in another place that follows the primary. When one is configured, LumiBase can serve authenticated item reads from it. All writes, and every other read, stay on the primary. The design and its limits are in [ADR-872](../architecture/decisions/adr-872-multi-region-reads.md).

Nothing changes until you configure a read connection.

## Requirements

- A **physical streaming standby** of the primary. Logical replication is not supported: it copies neither roles nor row-level-security policies. A logical replica is detected and not used.
- The read connection uses the **same role** as the main connection. Roles and policies are replicated, so no extra grants are needed.
- The role can run `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` on the standby, and `pg_current_wal_lsn()` on the primary. A default PostgreSQL installation allows this.

## Configure it

**Docker.** Set the connection string and restart:

```bash
DATABASE_READ_URL=postgresql://lumibase:change-me@replica-host:5432/lumibase?sslmode=require
```

Each process opens up to `DATABASE_READ_POOL_MAX` more connections (default 10), all of them to the standby. `DATABASE_READ_URL_FILE` reads the value from a file.

**Workers.** Create a Hyperdrive config whose origin is the standby, with query caching disabled, and bind it as `HYPERDRIVE_READ` in `apps/cms/wrangler.toml`:

```bash
wrangler hyperdrive create lumibase-read --caching-disabled \
  --connection-string="postgresql://lumibase:change-me@replica-host:5432/lumibase"
```

Query caching must be off. A cached result is older than the replication lag, and the lag check cannot see it.

## Check it

`GET /api/v1/ops/diagnostics` reports `readReplica.configured`, `readReplica.state` and `readReplica.lagMs`. Any state other than `healthy` adds a `READ_REPLICA_UNUSABLE` finding with the fix:

| State | Meaning |
|---|---|
| `healthy` | A standby of the primary, within the accepted lag |
| `lagging` | Behind by more than `LUMIBASE_DB_READ_MAX_LAG_MS` |
| `unreachable` | No connection, or no answer within 2 seconds |
| `not-standby` | The server accepts writes: a primary, a promoted standby or a logical replica |
| `wrong-database` | A standby of another cluster, or another database name |
| `role-mismatch` | With `LUMIBASE_DB_RLS=enforce` the role bypasses RLS, or with `off` the policies are installed and the role does not bypass them |
| `unsupported` | The server does not report its replay position |

In every state except `healthy`, LumiBase does not use the replica. This costs speed and never changes results.
