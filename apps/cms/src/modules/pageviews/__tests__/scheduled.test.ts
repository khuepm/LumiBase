import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { CloudflareCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import { CounterStore, handleCounterRequest, type CounterSql } from '../../../pageviews/counter-store';
import { DecisionGovernanceError, DecisionQuotaLedger } from '../../../services/decision-governance';
import { DECISION_REFUSAL_KEY_PREFIX, refusalDedupKey } from '../../../services/decision-refusal-audit';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { rawEventRollupStatements, runScheduledPageviewFlush } from '../scheduled';

/**
 * #511: the 5-minute pageview flush drains each site's PageviewCounter DO with
 * `prefix=pv`. The same DO holds the decision quota (`dq:`), the API rate
 * limiters (`rl:`, including the /api/v1/ai IP limit `rl:{site}:aiip:`) and the
 * decision refusal dedup counters (`dra:`, #564), so the flush must roll up
 * `pv:`/`pvu:` and leave the others untouched — otherwise every tick would hand each site a fresh decision
 * budget. Everything below the flush is real: CloudflareCacheProvider, one
 * CounterStore on SQLite per DO name, and DecisionQuotaLedger. Only the
 * rollup sink and the site list are faked.
 *
 * Negative check: setting `PAGEVIEW_DRAIN_PREFIX` to `''` in
 * packages/runtime/src/adapters/cloudflare/cache.ts makes the quota
 * assertion below fail (the drain empties `dq:` too), and the refusal dedup
 * assertion in the second case fail (it empties `dra:` and `rl:` too).
 */
const addToDaily = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('../rollup', () => ({ addToDaily }));

/** Adapts Node's SQLite to the `ctx.storage.sql.exec` cursor surface. */
function sqlite(db = new DatabaseSync(':memory:')): CounterSql {
  return {
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
      return { one: () => rows[0] as T, toArray: () => rows };
    },
  };
}

const NOW = Date.UTC(2026, 9, 12, 8, 30);
const DAY = '2026-10-12';
const quota = { requestsPerHour: 1, maxConcurrent: 4, budgetPerDay: 1_000_000 };

function cloudflareCache() {
  const stores = new Map<string, CounterStore>();
  const storeFor = (name: string) => {
    let store = stores.get(name);
    if (!store) {
      store = new CounterStore(sqlite(), () => NOW);
      stores.set(name, store);
    }
    return store;
  };
  const fetches: Array<{ doName: string; url: string }> = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: (input: string, init?: RequestInit) => {
        fetches.push({ doName: String(id), url: input });
        return handleCounterRequest(storeFor(String(id)), new Request(input, init));
      },
    }),
  };
  const kv = { get: async () => null, put: async () => undefined, delete: async () => undefined };
  return { cache: new CloudflareCacheProvider(kv as never, namespace), fetches };
}

function fakeDb(siteIds: string[]): Database {
  return {
    execute: async () => ({ rowCount: 0 }),
    select: () => ({ from: async () => siteIds.map((id) => ({ id })) }),
  } as unknown as Database;
}

async function quotaCode(ledger: DecisionQuotaLedger): Promise<string> {
  try {
    await ledger.reserve(10);
    return 'OK';
  } catch (error) {
    return (error as DecisionGovernanceError).code;
  }
}

describe('scheduled pageview flush vs decision quota (#511)', () => {
  it('rolls up pv/pvu, keeps the decision quota, isolates sites and drains once per site', async () => {
    const { cache, fetches } = cloudflareCache();

    for (let i = 0; i < 3; i += 1) await cache.increment(`pv:site_1:${DAY}:/a`, 1);
    await cache.addUnique(`pvu:site_1:${DAY}:/a`, 'v1');
    await cache.addUnique(`pvu:site_1:${DAY}:/a`, 'v2');
    await cache.increment('rl:site_1:user:u1', 1, { ttl: 60 });

    const site1 = new DecisionQuotaLedger(cache, 'site_1', quota, 60_000, () => NOW);
    const site2 = new DecisionQuotaLedger(cache, 'site_2', quota, 60_000, () => NOW);
    expect(await quotaCode(site1)).toBe('OK');
    expect(await quotaCode(site1)).toBe('DECISION_QUOTA_EXCEEDED');

    fetches.length = 0;
    const silent = { log: () => {}, error: () => {} };
    const result = await runScheduledPageviewFlush(fakeDb(['site_1', 'site_2']), { cache } as unknown as RuntimeContext, silent);

    expect(result.countersDrained).toBe(2);
    expect(addToDaily).toHaveBeenCalledWith(expect.anything(), 'site_1', DAY, '/a', 3, 0);
    expect(addToDaily).toHaveBeenCalledWith(expect.anything(), 'site_1', DAY, '/a', 0, 2);
    expect(addToDaily).toHaveBeenCalledTimes(2);

    // Exactly one drain subrequest per site (read before the quota checks add fetches).
    const drains = fetches.filter(({ url }) => url.includes('/drain'));
    const drainCount = fetches.length;

    // The drain did not hand site_1 a fresh hourly quota…
    expect(await quotaCode(site1)).toBe('DECISION_QUOTA_EXCEEDED');
    // …and site_1's exhausted quota never affected site_2.
    expect(await quotaCode(site2)).toBe('OK');
    expect(await quotaCode(site2)).toBe('DECISION_QUOTA_EXCEEDED');

    // The rate-limit window survives too (it expires by TTL, not by drain).
    expect(await cache.increment('rl:site_1:user:u1', 0, { ttl: 60 })).toBe(1);

    expect(drainCount).toBe(2);
    expect(drains.map(({ doName }) => doName).sort()).toEqual(['site_1', 'site_2']);
    expect(drains.every(({ url }) => new URL(url).searchParams.get('prefix') === 'pv')).toBe(true);
  });

  it('leaves the decision refusal dedup counters and the AI IP limiter alone (#564)', async () => {
    // A drained dedup key would let the next refusal write a fresh "first" row
    // every five minutes; a drained limiter key would reset the IP budget.
    expect(DECISION_REFUSAL_KEY_PREFIX.startsWith('pv')).toBe(false);
    expect('rl'.startsWith('pv')).toBe(false);
    const { cache } = cloudflareCache();
    const dedup = refusalDedupKey({
      siteId: 'site_1',
      window: 1,
      kind: 'ip',
      subjectHash: 'a'.repeat(16),
      reason: 'publishable_api_key',
    });
    const limiter = `rl:site_1:aiip:${'b'.repeat(16)}`;
    for (let i = 0; i < 3; i += 1) await cache.increment(dedup, 1, { ttl: 2 * 300 + 60 });
    await cache.increment(limiter, 1, { ttl: 60 });
    await cache.increment(`pv:site_1:${DAY}:/b`, 1);

    const silent = { log: () => {}, error: () => {} };
    const result = await runScheduledPageviewFlush(fakeDb(['site_1']), { cache } as unknown as RuntimeContext, silent);
    expect(result.countersDrained).toBe(1);

    expect(await cache.increment(dedup, 0, { ttl: 660 })).toBe(3);
    expect(await cache.increment(limiter, 0, { ttl: 60 })).toBe(1);
  });
});

describe('scheduled pageview flush scope (#1110)', () => {
  const dialect = new PgDialect();
  const silent = { log: () => {}, error: () => {} };

  /** The pre-#1110 statements, verbatim. */
  const LEGACY_ROLLUP = sql`
    WITH agg AS (
      SELECT site_id,
             (occurred_at AT TIME ZONE 'UTC')::date AS day,
             path,
             count(*)::int AS views
      FROM lumibase_pageview_events
      GROUP BY site_id, day, path
    )
    INSERT INTO lumibase_pageview_daily (id, site_id, day, path, views, uniques, updated_at)
    SELECT
      substr(md5(random()::text || clock_timestamp()::text), 1, 21),
      agg.site_id, agg.day, agg.path, agg.views,
      COALESCE((
        SELECT count(*)::int FROM lumibase_pageview_uniques u
        WHERE u.site_id = agg.site_id AND u.day = agg.day
      ), 0),
      now()
    FROM agg
    ON CONFLICT (site_id, day, path) DO UPDATE
      SET views = lumibase_pageview_daily.views + excluded.views,
          updated_at = now();
  `;

  function recordingDb(siteIds: string[]) {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      execute: async (q: SQL) => {
        executed.push(dialect.sqlToQuery(q));
        return { rowCount: 0 };
      },
      select: () => ({ from: async () => siteIds.map((id) => ({ id })) }),
    } as unknown as Database;
    return { db, executed };
  }

  it('unscoped: the rollup and DELETE are the exact legacy statements', async () => {
    const { db, executed } = recordingDb([]);
    await runScheduledPageviewFlush(db, { cache: {} } as unknown as RuntimeContext, silent);
    expect(executed).toEqual([
      dialect.sqlToQuery(LEGACY_ROLLUP),
      dialect.sqlToQuery(sql`DELETE FROM lumibase_pageview_events;`),
    ]);
  });

  it('include: both statements filter site_id IN the routed sites', () => {
    const { rollup, purge } = rawEventRollupStatements({ include: ['s1'] });
    const r = dialect.sqlToQuery(rollup);
    const p = dialect.sqlToQuery(purge);
    expect(r.sql).toContain('FROM lumibase_pageview_events WHERE "lumibase_pageview_events"."site_id" in ($1)');
    expect(r.params).toEqual(['s1']);
    expect(p).toMatchObject({ sql: 'DELETE FROM lumibase_pageview_events WHERE "lumibase_pageview_events"."site_id" in ($1);', params: ['s1'] });
  });

  it('exclude: both statements skip the routed sites', () => {
    const p = dialect.sqlToQuery(rawEventRollupStatements({ exclude: ['s9'] }).purge);
    expect(p.sql).toMatch(/^DELETE FROM lumibase_pageview_events WHERE .*"site_id" not in \(\$1\)/);
    expect(p.params).toEqual(['s9']);
    expect(dialect.sqlToQuery(rawEventRollupStatements({ exclude: [] }).purge).sql).toBe('DELETE FROM lumibase_pageview_events;');
  });

  it('drains only in-scope sites; an out-of-scope site keeps its counters for its own pass', async () => {
    addToDaily.mockClear();
    const { cache, fetches } = cloudflareCache();
    await cache.increment(`pv:site_1:${DAY}:/a`, 2);
    await cache.increment(`pv:site_2:${DAY}:/b`, 5);
    const runtime = { cache } as unknown as RuntimeContext;
    fetches.length = 0;

    // The default database's pass: site_2 is routed elsewhere.
    const first = await runScheduledPageviewFlush(fakeDb(['site_1', 'site_2']), runtime, silent, { scope: { exclude: ['site_2'] } });
    expect(first.countersDrained).toBe(1);
    expect(fetches.filter(({ url }) => url.includes('/drain')).map(({ doName }) => doName)).toEqual(['site_1']);
    expect(addToDaily).toHaveBeenCalledTimes(1);
    expect(addToDaily).toHaveBeenCalledWith(expect.anything(), 'site_1', DAY, '/a', 2, 0);

    // site_2's own pass still finds its counters.
    addToDaily.mockClear();
    const second = await runScheduledPageviewFlush(fakeDb(['site_1', 'site_2']), runtime, silent, { scope: { include: ['site_2'] } });
    expect(second.countersDrained).toBe(1);
    expect(addToDaily).toHaveBeenCalledTimes(1);
    expect(addToDaily).toHaveBeenCalledWith(expect.anything(), 'site_2', DAY, '/b', 5, 0);
  });
});
