---
version: 3
lastUpdated: 2026-12-26T03:56:37.887Z
sourceLang: en
contentHash: 047680da22be7a01
codeVerified: 2026-12-26T03:56:37.887Z
codeVerifiedHash: 047680da22be7a01
codeVerifiedClaims: 10
---

# ADR-872: Multi-region data — read replicas with bounded staleness

**Date:** 2026-12-16
**Status:** Accepted
**Epic:** #872 (slices #926–#932)

## Context

The CMS runs at the edge or in several containers, but every request talks to one PostgreSQL primary. Public delivery is absorbed by the application and edge caches. Authenticated item reads are not cached, so each one pays the round trip to the primary's region.

Before this decision the runtime `DatabaseProvider` had two connections: `getConnection()` (app role, request path) and `getSystemConnection()` (`BYPASSRLS`, background work). Nothing in the code knew about a replica.

Three facts constrain the design:

1. Under `LUMIBASE_DB_RLS=enforce` every request statement runs in its own transaction with `app.site_id` set. A replica connection without that wrapper, or with a role that bypasses RLS, is a cross-tenant leak.
2. The schema cache, the permission bundle cache and the delivery caches are shared between principals. If a lagging replica fills one of them right after it was purged, everyone sees the old value until it expires, the writer included.
3. An item read can write: decrypted `pii`/`phi` reads append to the field access log, and a decryption failure is audited. A standby rejects those writes.

## Decision

### 1. Target: read replicas only

One primary takes every write. One optional read connection points at a **physical streaming standby** of that primary. Promoting a standby is an operator procedure with a runbook, not something the application does.

### 2. Mechanism

| Runtime | Configuration |
|---|---|
| Docker | `DATABASE_READ_URL` (a second pool, sized by `DATABASE_READ_POOL_MAX`) |
| Workers | a `HYPERDRIVE_READ` binding: a Hyperdrive config whose origin is the standby |

There is one read connection per deployment. To serve several regions, run one deployment per region, each with its nearest standby, or put a geo-aware endpoint behind the URL. The application does not choose between replicas.

Create the `HYPERDRIVE_READ` config with query caching disabled. Hyperdrive's cache answers a `SELECT` without asking the database, so it adds staleness that the lag check cannot see.

With nothing configured, behaviour is unchanged.

### 3. What may be read from the replica

Only the **content rows of an item read**: the list, its count, the single item and its relation expansion, on `GET /api/v1/items/:collection` and `GET /api/v1/items/:collection/:id`. Anonymous reads through the `public` role use the same routes and are included.

Everything else stays on the primary:

- permissions, schema, settings and authentication, so a revoked grant takes effect immediately and no shared cache is filled from a replica;
- audit and field-access-log writes caused by a read;
- cached public delivery, for the cache reason above. A cache hit does not touch the database anyway;
- exports, GraphQL, revisions, content versions and every request that is not a `GET`;
- queue consumers, cron, the CDC outbox, setup and migrations;
- sites routed to another database by a registered database resolver.

### 4. Staleness contract

| Reader | May observe |
|---|---|
| Delivery | The same as before this decision |
| The principal that just wrote | Never older than its own last completed write |
| Anyone reading a collection that was written within the window (shared cache with strong reads) | Never older than that write |
| Another principal, otherwise | Up to the maximum lag plus one probe interval behind (10 seconds by default) |
| Permission checks | Never stale because of a replica |

### 5. Read-your-writes: a time window

After a mutating request, the principal's item reads go to the primary for a window (`LUMIBASE_DB_READ_YOUR_WRITES_MS`, default 15 seconds). The window is never shorter than the maximum accepted lag plus the probe interval. A shorter configured value is raised, because otherwise the guarantee would not hold.

The marker is kept in the shared cache when that cache gives strongly consistent reads (Redis). Workers KV does not: a key written in one place can stay invisible for a minute. There, a response header (`X-LumiBase-Read-After`) carries the marker and the client sends it back. A signed-in client that does not send the header is always served by the primary, so the failure mode is "no speed-up", not "stale read". On Workers the guarantee therefore covers the client that wrote; another client of the same user follows the "another principal" row above.

#### A write makes other parties read again

The principal's marker is not enough. A write tells other parties to read: ISR revalidation, a webhook, a realtime event. Their read carries another principal or none. On the replica it could come before the write is replayed, and a frontend would rebuild its page from the old row and keep it until the next write.

So every item write also marks its site and collection, in the same shared cache and for the same window, before anything is dispatched. While the mark is live, every item read of that collection in that site uses the primary, whoever asks. The item service writes the mark, so a write made by a queue worker or a cron sweep is covered like an HTTP request. A bulk write stores it at most once a second.

Limits of this mark:

- It needs a cache with strong reads. On Workers KV there is none, and the "another principal" row applies. A consumer that reads right after a write sends `X-LumiBase-Read-After` with a time in the near future, which any client may do.
- It follows the collection named in the request. A read of another collection that expands a relation into the written one is not covered.
- A row changed without the item service (direct SQL) leaves no mark.
- If the mark cannot be stored, the writing process stops using the replica for the window. Other processes do not know about the write.

Comparing log sequence numbers (LSN) per principal would be exact. It is recorded as a future option, not chosen now: the commit LSN has to be read in the writing session, and transaction-pooled connections such as Hyperdrive do not give the request that session after the commit.

### 6. When the replica is refused

The replica is used only while a periodic probe says all of these hold. Otherwise reads use the primary.

- It is reachable and is a standby (`pg_is_in_recovery()`).
- Its lag is at most `LUMIBASE_DB_READ_MAX_LAG_MS` (default 5 seconds).
- Its role matches the RLS mode: under `enforce` the role must **not** bypass RLS; with the flag off and policies installed, it must.

A statement that fails on the replica for a replica reason (connection lost, recovery conflict, a table or column not replayed yet) is run again on the primary.

### 7. Supported PostgreSQL offerings

| Offering | Status |
|---|---|
| Self-hosted streaming replication (PostgreSQL 16) | Tested in this repository with `docker/docker-compose.replica.yml` |
| RDS for PostgreSQL, Supabase, Neon read replicas | Expected to work where the standby functions below are available. **Not tested** |
| Logical replication | Not supported: it copies neither roles nor RLS policies, and the probe refuses it |

The probe needs `pg_is_in_recovery()`, `pg_last_wal_replay_lsn()` and `pg_last_xact_replay_timestamp()` on the replica, and `pg_current_wal_lsn()` on the primary. If a provider does not return them, the replica is refused.

## Out of scope

- Automatic failover of the primary, and any write to more than one region (multi-writer).
- Choosing between several replicas inside one deployment.
- Replicas for databases supplied by a database resolver.
- Replicating Redis, object storage or the search index between regions.

## Consequences

- Authenticated item reads can be served close to the reader. Permission and schema lookups still cross to the primary on a cache miss, so the gain depends on the cache hit rate.
- Each web process opens one more pool. Size it with the standby's connection limit in mind.
- The primary answers one small extra query per probe interval and process.
- A wrong setup (logical replica, wrong role, lagging standby) costs the speed-up and shows up in `/health` and the ops diagnostics. It does not change results.
- Scope of the slices: #928 routes item reads only, and #932 can only claim numbers for the regions it was measured in.
