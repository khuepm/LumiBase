---
version: 7
sourceLang: en
lastUpdated: 2026-12-26T17:06:39.136Z
contentHash: c0e38dc4678807a3
codeVerified: 2026-12-26T17:06:39.136Z
codeVerifiedHash: c0e38dc4678807a3
codeVerifiedClaims: 20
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

Each process opens up to `DATABASE_READ_POOL_MAX` more connections (default 10), all of them to the standby, and for the replica check one more connection to the primary and one more to the standby. The check has its own connections so that it still gets an answer while every connection of the request pools is busy. `DATABASE_READ_URL_FILE` reads the value from a file.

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
| `primary-unreachable` | The primary did not answer, or not within those 2 seconds, so the replica cannot be judged |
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
| Anyone reading a collection that was just written (Docker) | Never data older than that write |
| Anyone else | Data up to the maximum lag plus one 5-second check behind: 10 seconds by default |

An item the replica does not have yet is looked up on the primary, so a new record is not reported as missing.

### After a write

After any request that is not a `GET`, the item reads of that user or API key go to the primary for `LUMIBASE_DB_READ_YOUR_WRITES_MS` (15 seconds by default).

- **Docker (Redis).** The write is recorded in Redis and holds for every client of that user or key. A publishable key (`lbk_pub_…`) is the exception: every visitor of the site sends it, so the write is recorded for the key and the client address together. One visitor's write does not send the other visitors to the primary. This needs the real client address: behind a reverse proxy, list the proxy in `LUMIBASE_TRUSTED_PROXIES`. Otherwise every visitor arrives with the proxy's address and shares one record, and one visitor's request that is not a `GET` sends all visitors of that key to the primary for the window.
- **Workers.** Workers KV is too slow to share this, so the client carries it: LumiBase answers with an `X-LumiBase-Read-After` header, and the client sends the largest value it has received with each request. `@lumibase/sdk` does this. The guarantee then covers the client that wrote, not a second browser of the same user. A signed-in client that does not send the header always reads from the primary. Anonymous visitors need no header.

A write also sends other readers to the primary. When an item is written, a frontend may be told to revalidate, or a webhook or realtime consumer may read the item back. That read must not reach a replica that has not replayed the write.

- **Docker (Redis).** Each item write marks its site and collection in Redis. For the same window, every item read of that collection in that site goes to the primary, for every caller, signed in or not. This also holds for writes made by workers and cron. A page rebuilt right after a publish therefore gets the new content.
- **Workers.** There is no such mark. A revalidation handler or webhook consumer that reads right after a write must send `X-LumiBase-Read-After` with a time a few seconds ahead (epoch milliseconds, for example now plus 15 000). Any client may send it.

The header is believed only as far as the server could have set it. A value further ahead than the window plus 5 minutes is ignored, so one made-up value does not keep a caller on the primary. The 5 minutes allow for a client clock that runs ahead.

The header is not signed. A caller that sends a time in the near future with every request has every one of its item reads served by the primary. That is the load the same caller puts on the primary without a replica, and the rate limit applies to it as to any request.

The mark follows the collection in the request URL. A read of another collection that expands a relation into the written one can still come from the replica. A row changed by direct SQL leaves no mark.

An administrator can send `x-lumibase-read-primary: 1` to read from the primary once. For everyone else the header has no effect.

### See what served a read

- The metric `lumibase_db_reads_total` counts item reads by `connection` (`primary`, `replica`) and `reason`.
- The request log line has `dbRead` with the same two values.

| Reason | Meaning |
|---|---|
| `healthy` | Served by the replica |
| `recent_write` | The caller wrote within the window |
| `collection_write` | Somebody wrote this collection within the window |
| `no_marker` | The caller cannot be tracked: the header is missing (Workers), or the login has no stable id |
| `marker_unavailable` | The shared cache did not answer, or a write could not be recorded in it |
| `replica_unknown` | No check result from the last 5 seconds, for example on the first request of a process |
| `replica_unhealthy` | The last check refused the replica |
| `primary_unreachable` | The primary did not answer the last check in time, so the replica's lag is unknown. The replica is not at fault |
| `not_found` | The replica did not have the item; the primary answered |
| `fallback` | The query failed or ran out of time on the replica; the primary answered |
| `override` | An administrator asked for the primary |

On Workers each isolate keeps its own check result. An isolate that gets less than one request every few seconds answers mostly from the primary.

### Slow queries and known costs

- A statement that takes longer than 8 seconds on the replica is given up, and the read runs again on the primary (`fallback`). The 8 seconds include the time the statement waits for a free connection of the read pool, so a read that waits behind slow ones can be given up before it has run. LumiBase asks PostgreSQL to cancel the statement. On a direct connection (Docker) this is tested; through Hyperdrive on Workers it is not verified, and there the statement may run to its end on the standby. This says nothing about the replica's health: the other readers keep using it. Only a lost connection, or a failed check, takes the replica out of use.
- The read that runs again on the primary has no time limit of its own, the same as any other read on the primary.
- An item the replica does not have costs two queries, one on the replica and one on the primary. The primary carries the same load for it as without a replica.
- If Redis stops answering, every signed-in item read goes to the primary at once (`marker_unavailable`), because nobody can tell who just wrote. Size the primary for the full read load; the replica adds speed and capacity, and is not a substitute for that.

## Health

`GET /health` reports the replica and shows `readReplica` (`state`, `lagMs`, `checkedAt`) and `region` to a caller that may see the detail. It uses the result the read routing already has when that is at most 5 seconds old; otherwise it checks once and keeps its own result for 5 seconds, however many callers ask. Its own check never changes which connection serves reads. A replica that fails two checks in a row makes `status` `degraded`. `GET /health/ready` ignores the replica, so an orchestrator does not restart or drain instances because of it.

After the lag has passed the limit, the replica is used again only when the lag is below half the limit. This stops it from switching back and forth.

Alert on `lumibase_db_replica_usable == 0` for a few minutes, and watch `lumibase_db_replica_lag_seconds`.

## Runbook: the replica is down or lagging

No action is urgent: item reads use the primary. Check that the primary can carry the extra load.

1. Read the state in `/health` or the ops diagnostics.
2. `unreachable`: check that the standby runs and that the CMS can reach it.
3. `lagging`: look at replay on the standby, and end a query that blocks it if there is one:
   ```sql
   SELECT now() - pg_last_xact_replay_timestamp() AS lag;
   SELECT pid, now() - query_start AS running, left(query, 80) FROM pg_stat_activity WHERE state = 'active' ORDER BY query_start;
   ```
4. On the primary, confirm that the standby is connected: `SELECT client_addr, state, replay_lag FROM pg_stat_replication;`
5. If the standby is beyond repair, unset `DATABASE_READ_URL` (or remove the `HYPERDRIVE_READ` binding), redeploy, and build a new standby.

LumiBase starts using the replica again by itself. No restart is needed.

A network path that drops packets silently can leave dead connections in the pool for several minutes after it recovers. Restart the CMS if the replica stays `unreachable` while `psql` reaches it.

## Runbook: the primary is lost

LumiBase never promotes a standby. While the primary is down, writes fail and `/health/ready` answers 503. Item reads fail too, because sign-in and permissions need the primary. A request with a valid session is answered with 401 during that time, so signed-in users may have to sign in again.

Streaming replication is asynchronous by default: **writes that had not reached the standby are lost.** Decide whether to wait for the primary or to promote.

1. **Stop the old primary for good.** Make sure it cannot accept a write again: stop the server and its automatic restart, or block its network. Two servers that accept writes cannot be merged.
2. Note the last position of the standby:
   ```sql
   SELECT pg_last_wal_replay_lsn(), pg_last_xact_replay_timestamp();
   ```
3. Promote it: `SELECT pg_promote(true, 60);`. Then `SELECT pg_is_in_recovery();` must return `f`.
4. Point the CMS at the promoted server: `DATABASE_URL` and `DATABASE_SYSTEM_URL` (Docker), or the origins of the `HYPERDRIVE` and `HYPERDRIVE_SYSTEM` configs. Roles, passwords and RLS policies are already there.
5. Unset `DATABASE_READ_URL` / `HYPERDRIVE_READ`. If you forget, the replica check reports `not-standby` and does not use it.
6. Restart or redeploy every CMS process and worker.
7. Check `GET /health/ready` (200), sign in, read an item and save an item.
8. Build a new standby from the promoted server with `pg_basebackup`, then set the read connection again.

With a managed database, use the provider's own promotion instead of steps 1 to 3.

### Drill record

Run on 2026-12-16 with `docker/docker-compose.replica.yml` (PostgreSQL 16, one machine, 20 items per site, `LUMIBASE_DB_RLS=enforce`) and the CMS running against it. It proves the steps, not the timing of a real failover.

| Step | Result |
|---|---|
| Normal operation | List 200, save 200, `/health` `healthy`, replica `healthy` |
| Stop the standby | List 200, save 200, `/health` `degraded`, `/health/ready` 200 |
| Start the standby | Replica `healthy` again without a CMS restart |
| Stop the primary | Save fails, `/health/ready` 503 |
| `SELECT pg_promote(true, 60)` on the standby | `t`, then `pg_is_in_recovery()` is `f` |
| Start the CMS with both URLs on the promoted server and no read connection | List 200, save 200, `/health/ready` 200, `/health` `healthy` |
| Look for the three edits made before the primary stopped | All three present (the standby had caught up) |

Not covered: a primary that fails while the standby is behind, a network partition, managed databases, and rebuilding the standby.
