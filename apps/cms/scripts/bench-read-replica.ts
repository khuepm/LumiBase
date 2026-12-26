#!/usr/bin/env tsx
/**
 * Latency of authenticated item reads, with and without a read replica
 * (#932, ADR-872). Two modes:
 *
 * 1. Simulated (default). Runs the real CMS app in this process against
 *    `docker/docker-compose.replica.yml` and puts a TCP proxy that adds a fixed
 *    round-trip time in front of each database. The result says how the request
 *    path reacts to database distance. It is NOT a measurement between regions.
 *
 *      docker compose -f docker/docker-compose.replica.yml up -d --wait
 *      DATABASE_URL=postgresql://lumibase:lumibase@localhost:55872/lumibase \
 *      LUMIBASE_TEST_REPLICA_URL=postgresql://lumibase:lumibase@localhost:55873/lumibase \
 *        pnpm -F @lumibase/cms exec tsx scripts/bench-read-replica.ts
 *
 *    Without LUMIBASE_TEST_REPLICA_URL only the primary is measured.
 *
 * 2. Deployed. Run it from the region you want to measure against a running CMS:
 *
 *      BENCH_BASE_URL=https://cms.example.com BENCH_TOKEN=… BENCH_SITE=… \
 *      BENCH_COLLECTION=articles BENCH_ITEM_ID=… tsx scripts/bench-read-replica.ts
 *
 *    Only reads are sent, unless BENCH_PATCH=1 (then BENCH_ITEM_ID is updated).
 *
 * Item reads are not cached by the CMS, so no cache has to be bypassed. Schema
 * and permission lookups are cached as in production, and the warm-up fills
 * those caches first.
 *
 * Options: BENCH_N (requests per scenario, 300), BENCH_CONCURRENCY (8),
 * BENCH_PRIMARY_RTT_MS (80), BENCH_REPLICA_RTT_MS (2), BENCH_ITEMS (2000).
 */
import { cpus } from 'node:os';

const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const N = num('BENCH_N', 300);
const C = num('BENCH_CONCURRENCY', 8);
const PRIMARY_RTT = num('BENCH_PRIMARY_RTT_MS', 80);
const REPLICA_RTT = num('BENCH_REPLICA_RTT_MS', 2);
const ITEMS = num('BENCH_ITEMS', 2000);

type Send = () => Promise<Response>;
interface Row {
  config: string;
  scenario: string;
  p50: number;
  p95: number;
  p99: number;
  /** Simulated mode only: item reads by connection and reason. */
  servedBy: string;
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
const round = (n: number) => Math.round(n * 10) / 10;

async function measure(config: string, scenario: string, send: Send, n = N, concurrency = C): Promise<Row> {
  const ms: number[] = [];
  let started = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (started < n) {
        started += 1;
        const t0 = performance.now();
        const res = await send();
        await res.arrayBuffer();
        ms.push(performance.now() - t0);
        if (!res.ok) throw new Error(`${scenario}: HTTP ${res.status}`);
      }
    }),
  );
  ms.sort((a, b) => a - b);
  return { config, scenario, p50: round(pct(ms, 50)), p95: round(pct(ms, 95)), p99: round(pct(ms, 99)), servedBy: '—' };
}

function print(rows: Row[], header: Record<string, unknown>) {
  console.log(JSON.stringify(header));
  console.log('| Configuration | Scenario | p50 (ms) | p95 (ms) | p99 (ms) | Served by |');
  console.log('|---|---|---|---|---|---|');
  for (const r of rows) {
    console.log(`| ${r.config} | ${r.scenario} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.servedBy} |`);
  }
}

async function deployed(baseUrl: string) {
  const need = (name: string) => {
    const v = process.env[name];
    if (!v) throw new Error(`${name} is required with BENCH_BASE_URL`);
    return v;
  };
  const headers = { authorization: `Bearer ${need('BENCH_TOKEN')}`, 'x-lumi-site': need('BENCH_SITE'), 'content-type': 'application/json' };
  const root = `${baseUrl.replace(/\/$/, '')}/api/v1/items/${need('BENCH_COLLECTION')}`;
  const id = process.env.BENCH_ITEM_ID;
  const list: Send = () => fetch(`${root}?limit=25`, { headers });
  for (let i = 0; i < 10; i += 1) await (await list()).arrayBuffer();
  const rows = [await measure('deployed', 'list', list)];
  if (id) rows.push(await measure('deployed', 'get', () => fetch(`${root}/${id}`, { headers })));
  if (id && process.env.BENCH_PATCH === '1') {
    rows.push(await measure('deployed', 'patch', () => fetch(`${root}/${id}`, { method: 'PATCH', headers, body: '{"data":{}}' }), 50, 1));
  }
  print(rows, { mode: 'deployed', n: N, concurrency: C });
}

/** Replay lag the primary reports while 8 connections update items for 10 seconds. */
async function lagUnderLoad(adminUrl: string, ownerUrl: string) {
  const { default: postgres } = await import('postgres');
  const admin = postgres(adminUrl, { max: 1, prepare: false });
  const writer = postgres(ownerUrl, { max: 8, prepare: false });
  const samples: number[] = [];
  let updates = 0;
  const end = Date.now() + 10_000;
  const load = Array.from({ length: 8 }, async (_, n) => {
    while (Date.now() < end) {
      await writer`UPDATE lumibase_items SET data = data || jsonb_build_object('n', ${updates}::int), updated_at = now()
                   WHERE id = ${`replica_site_a_${(updates * 8 + n) % ITEMS}`}`;
      updates += 1;
    }
  });
  while (Date.now() < end) {
    const [row] = await admin`SELECT coalesce(extract(epoch FROM replay_lag) * 1000, 0)::float8 AS ms FROM pg_stat_replication`;
    if (row) samples.push(row.ms as number);
    await new Promise((r) => setTimeout(r, 100));
  }
  await Promise.all(load);
  await Promise.all([admin.end(), writer.end()]);
  samples.sort((a, b) => a - b);
  return { updatesPerSecond: Math.round(updates / 10), p50Ms: round(pct(samples, 50)), p95Ms: round(pct(samples, 95)), maxMs: round(samples.at(-1)!) };
}

async function simulated() {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('DATABASE_URL (superuser on the replica test primary) is required');
  process.env.LUMIBASE_ENV = 'test';
  process.env.LUMIBASE_RUNTIME = 'docker';
  const { PostgresDatabaseProvider } = await import('@lumibase/runtime/docker');
  const { createRlsTestDatabase } = await import('../src/test-utils/rls-roles');
  const { startLatencyProxy } = await import('../src/__tests__/helpers/latency-proxy');
  const { dbReadsTotal } = await import('../src/routes/metrics');
  const { resetReadRouting } = await import('../src/services/read-routing');
  const { COLLECTION, READER, SITE_A, WRITER, createFixtureApp, itemId, seedItemReadFixture } = await import(
    '../src/__tests__/helpers/item-read-fixture'
  );

  const log = console.log;
  const fx = await createRlsTestDatabase(adminUrl);
  const far = await startLatencyProxy(adminUrl, 0);
  const replicaUrl = process.env.LUMIBASE_TEST_REPLICA_URL;
  const near = replicaUrl ? await startLatencyProxy(replicaUrl, REPLICA_RTT) : null;
  /** Run one scenario and note which connection served its reads. */
  const measured = async (...args: Parameters<typeof measure>) => {
    dbReadsTotal.reset();
    const row = await measure(...args);
    const served = (await dbReadsTotal.get()).values.filter((v) => v.value > 0);
    if (served.length) row.servedBy = served.map((v) => `${v.labels.connection} (${v.labels.reason}) ${v.value}`).join(', ');
    rows.push(row);
  };
  const rows: Row[] = [];
  try {
    await seedItemReadFixture(fx.ownerUrl, ITEMS);

    const run = async (config: string, primaryRtt: number, withReplica = false) => {
      far.setRtt(primaryRtt);
      // The system role bypasses RLS: the LUMIBASE_DB_RLS=off setup.
      const provider = new PostgresDatabaseProvider(far.rewrite(fx.sysUrl), undefined, {
        url: withReplica && near ? near.rewrite(fx.sysUrl) : undefined,
      });
      resetReadRouting();
      const app = createFixtureApp(provider);
      const path = `/api/v1/items/${COLLECTION}`;
      let i = 0;
      const list: Send = () => app.request(`${path}?limit=25`, { user: READER });
      const get: Send = () => app.request(`${path}/${itemId(SITE_A, (i += 7) % ITEMS)}`, { user: READER });
      const patch: Send = () =>
        app.request(`${path}/${itemId(SITE_A, (i += 7) % ITEMS)}`, { user: WRITER, method: 'PATCH', body: { data: { title: `edit ${i}` } } });
      console.log = () => {}; // the request logger prints one line per request
      try {
        for (let w = 0; w < 4 * C; w += 1) await Promise.all([list(), get()]);
        await measured(config, 'list', list);
        await measured(config, 'get', get);
        await measured(config, 'patch', patch, Math.min(N, 40), 1);
      } finally {
        console.log = log;
        await provider.close();
      }
    };

    await run('primary near', REPLICA_RTT);
    await run('primary far', PRIMARY_RTT);
    let lag: unknown = 'not measured';
    if (near) {
      await run('primary far, replica near', PRIMARY_RTT, true);
      lag = await lagUnderLoad(adminUrl, fx.ownerUrl);
    }
    print(rows, {
      mode: 'SIMULATED latency on one machine — not a regional measurement',
      n: N,
      concurrency: C,
      items: ITEMS,
      primaryRttMs: PRIMARY_RTT,
      replicaRttMs: REPLICA_RTT,
      replayLagUnderLoad: lag,
      node: process.version,
      cpu: cpus()[0]?.model,
    });
  } finally {
    console.log = log;
    await far.close();
    await near?.close();
    await fx.drop();
  }
}

const base = process.env.BENCH_BASE_URL;
(base ? deployed(base) : simulated()).then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
