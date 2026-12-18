---
version: 3
lastUpdated: 2026-12-15T21:33:19.665Z
sourceLang: en
contentHash: 4a24caa5fdb6fd81
codeVerified: 2026-12-15T21:33:19.665Z
codeVerifiedHash: 4a24caa5fdb6fd81
codeVerifiedClaims: 8
---

# Performance tuning — operator guide

High-load-cache-readiness (Req 16.6): index strategy and safe rollout for
production Postgres instances.

## Built-in indexes (migration `0013_high_load_flow_runs_items_idx`)

| Index | Purpose |
|-------|---------|
| `items_site_coll_updated_idx` | Default list sort `(site_id, collection_id, updated_at)` |
| `items_deliver_idx` | Partial deliver publish-window filter (`deleted_at IS NULL`) |
| `flow_runs_site_flow_created_idx` | Flow run history by site + flow |

### Large-instance rollout (`CONCURRENTLY`)

Drizzle migrations run inside a transaction. **`CREATE INDEX CONCURRENTLY` cannot
run in a transaction.** For tables with millions of rows:

1. Apply the migration on a staging clone and note build time.
2. On production, run the index DDL manually **outside** the migration runner:

```sql
-- One index per maintenance window; monitor disk and `pg_stat_progress_create_index`.
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_site_coll_updated_idx
  ON lumibase_items (site_id, collection_id, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS items_deliver_idx
  ON lumibase_items (site_id, collection_id, status, publish_at, unpublish_at)
  WHERE deleted_at IS NULL;
```

3. If the migration runner already created non-concurrent indexes, skip step 2.

## Hot JSON field expression indexes

LumiBase stores item fields in `lumibase_items.data` (JSONB). Equality filters on
a frequently queried field benefit from an expression index **per site workload**
(operators add these manually — not shipped in core migrations).

### Identify candidates

```sql
-- Example: find slow filters (requires pg_stat_statements)
SELECT query, calls, mean_exec_time
FROM pg_stat_statements
WHERE query ILIKE '%lumibase_items%'
ORDER BY mean_exec_time DESC
LIMIT 20;
```

### Sample: index a hot string field

Replace `posts` / `slug` / `site_id` with your collection and field names.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_site_posts_slug_idx
  ON lumibase_items (site_id, (data->>'slug'))
  WHERE deleted_at IS NULL;
```

### Sample: numeric sort key inside JSON

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_site_products_price_idx
  ON lumibase_items (site_id, ((data->>'price')::numeric))
  WHERE deleted_at IS NULL;
```

### Multi-tenant safety

Always include `site_id` as the leading column so the index supports tenant-scoped
queries and stays smaller per site.

### Verify with EXPLAIN

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, data
FROM lumibase_items
WHERE site_id = 'YOUR_SITE_ID'
  AND collection_id = 'YOUR_COLLECTION_ID'
  AND deleted_at IS NULL
  AND data->>'slug' = 'hello-world'
LIMIT 20;
```

Look for `Index Scan` using your expression index, not `Seq Scan` on the partition.

## Env knobs (P2)

| Variable | Default | Effect |
|----------|---------|--------|
| `LUMIBASE_BULK_MAX` | `500` | Max items per `POST /items/:collection/bulk` |
| `LUMIBASE_FLOW_SYNC_TIMEOUT` | `30000` | Sync flow run ceiling (ms) when no queue worker |

See `docs/en/deployment/environment-variables.md` for the full list.

## Distance to the database (read replica benchmark)

An authenticated item read is not cached, so its latency follows the distance between the CMS and PostgreSQL. `apps/cms/scripts/bench-read-replica.ts` measures it for an item list (25 rows with a total) and a single item, plus the latency of an update.

```bash
docker compose -f docker/docker-compose.replica.yml up -d --wait
DATABASE_URL=postgresql://lumibase:lumibase@localhost:55872/lumibase \
LUMIBASE_TEST_REPLICA_URL=postgresql://lumibase:lumibase@localhost:55873/lumibase \
  pnpm -F @lumibase/cms exec tsx scripts/bench-read-replica.ts
```

**These numbers are simulated.** The CMS and both databases run on one machine, and a TCP proxy adds a fixed round-trip time. They show how many round trips a request pays for, not what a user in another region sees. To measure a real deployment, run the same script from the region in question with `BENCH_BASE_URL`, `BENCH_TOKEN`, `BENCH_SITE` and `BENCH_COLLECTION` set.

Baseline, before any read replica support (2026-12-16, Apple M3, Node 24, PostgreSQL 16, 2,000 items per site, 300 requests per read scenario at concurrency 8, updates one at a time):

| Added round-trip time | Scenario | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---|---|---|---|
| 2 ms | list | 119.2 | 241.6 | 268.3 |
| 2 ms | get | 63.2 | 104.9 | 119.1 |
| 2 ms | update | 222.6 | 355.7 | 433.4 |
| 80 ms | list | 600.5 | 737.4 | 956.3 |
| 80 ms | get | 428.8 | 528.5 | 712.0 |
| 80 ms | update | 2739.8 | 3724.3 | 7055.1 |

With 80 ms of distance, a list costs about seven sequential round trips and a single item about five. The database client takes two round trips for a query with parameters, so a list spends about four of them on its two content queries.

### With a read replica

The same script with a [read replica](../operations/read-replicas.md), later the same day on a quieter machine. Compare rows within this table, not with the baseline above.

| Round-trip time to the primary | To the replica | Scenario | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---|---|---|---|---|
| 2 ms | — | list | 35.0 | 45.1 | 62.0 |
| 2 ms | — | get | 24.3 | 36.2 | 56.1 |
| 2 ms | — | update | 110.0 | 301.6 | 393.5 |
| 80 ms | — | list | 529.7 | 598.4 | 782.3 |
| 80 ms | — | get | 388.0 | 517.4 | 755.4 |
| 80 ms | — | update | 2682.9 | 2863.0 | 3916.5 |
| 80 ms | 2 ms | list | 186.8 | 202.7 | 386.7 |
| 80 ms | 2 ms | get | 182.1 | 190.4 | 203.3 |
| 80 ms | 2 ms | update | 2674.7 | 2842.7 | 3751.4 |

- **Reads:** with the primary 80 ms away and the replica near, the median list took 65% less time and the median single item 53% less. The replica served all 600 of these reads.
- **What remains:** about 180 ms, two round trips. Sign-in and access checks still ask the primary.
- **Writes:** no change (2,675 ms against 2,683 ms). Every write still goes to the primary.
- **Near the primary there is nothing to gain:** when the primary is as close as the replica, leave the read connection unset.
- **Replication lag** under about 1,400 updates per second: p50 4.3 ms, p95 15.2 ms, maximum 98 ms, with both servers on one machine.

Not measured: two real regions, a managed database, Cloudflare Workers with Hyperdrive, and `LUMIBASE_DB_RLS=enforce`, which adds round trips to each statement.
