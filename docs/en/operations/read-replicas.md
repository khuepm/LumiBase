---
version: 3
sourceLang: en
lastUpdated: 2026-12-15T20:48:14.030Z
contentHash: 3c737903f0eb0100
codeVerified: 2026-12-15T20:48:14.030Z
codeVerifiedHash: 3c737903f0eb0100
codeVerifiedClaims: 10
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

## Which reads use the replica

Only `GET /api/v1/items/:collection` and `GET /api/v1/items/:collection/:id`. Permissions, schema and authentication are always read from the primary, so a revoked grant takes effect at once. Exports, GraphQL, revisions, public delivery, workers and cron never use the replica.

| Reader | May see |
|---|---|
| Someone who just wrote | Never data older than their own write |
| Anyone else | Data up to the maximum lag plus one 5-second check behind: 10 seconds by default |

An item the replica does not have yet is looked up on the primary, so a new record is not reported as missing. A list can miss it until the replica catches up.

### After a write

After any request that is not a `GET`, the item reads of that user or API key go to the primary for `LUMIBASE_DB_READ_YOUR_WRITES_MS` (15 seconds by default).

- **Docker (Redis).** The write is recorded in Redis and holds for every client of that user or key.
- **Workers.** Workers KV is too slow to share this, so the client carries it: LumiBase answers with an `X-LumiBase-Read-After` header, and the client sends the largest value it has received with each request. `@lumibase/sdk` does this. The guarantee then covers the client that wrote, not a second browser of the same user. A signed-in client that does not send the header always reads from the primary. Anonymous visitors need no header.

An administrator can send `x-lumibase-read-primary: 1` to read from the primary once. For everyone else the header has no effect.

### See what served a read

- The metric `lumibase_db_reads_total` counts item reads by `connection` (`primary`, `replica`) and `reason`.
- The request log line has `dbRead` with the same two values.

| Reason | Meaning |
|---|---|
| `healthy` | Served by the replica |
| `recent_write` | The caller wrote within the window |
| `no_marker` | The caller cannot be tracked: the header is missing (Workers), or the login has no stable id |
| `marker_unavailable` | The shared cache did not answer |
| `replica_unknown` | No check result from the last 5 seconds, for example on the first request of a process |
| `replica_unhealthy` | The last check refused the replica |
| `not_found` | The replica did not have the item; the primary answered |
| `fallback` | The query failed on the replica; the primary answered |
| `override` | An administrator asked for the primary |

On Workers each isolate keeps its own check result. An isolate that gets less than one request every few seconds answers mostly from the primary.
