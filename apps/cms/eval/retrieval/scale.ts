/**
 * R06 step 6 scale test for the Gate A choice, E2.5 (Meilisearch hybrid with
 * Voyage embeddings) (ADR-016 decision 9, criteria.v1.json `latency.measuredAt`).
 *
 *   pnpm -F @lumibase/cms eval:retrieval:scale -- [--chunks 10000] [--clients 8]
 *     [--seconds 180] [--writes-per-second 2] [--out <dir>]
 *
 * Needs MEILI_HOST / MEILI_API_KEY (Meilisearch 1.11+) and VOYAGE_API_KEY
 * (with VOYAGE_API_BASE_URL for an Atlas-issued key), as the runner does.
 *
 * 1. Builds a corpus of at least `--chunks` chunks for site A: the 46 fixture
 *    items plus deterministic synthetic home-energy articles (about 5% drafts),
 *    and a smaller site B in its own index on the same instance. Chunks are
 *    built, embedded and written through the same functions the indexer uses.
 * 2. Scores the reviewed held-out split once on the large corpus, serially.
 * 3. Runs `--clients` concurrent retrieval clients (hybrid, k = 3) for
 *    `--seconds`, while one writer creates, updates and deletes items at
 *    `--writes-per-second` through the indexing path (embed + index + delete).
 *
 * The write load drives the retrieval index path a CMS write triggers, not
 * the CMS HTTP API or PostgreSQL: it measures contention on the engine and the
 * embedding endpoint, which is what the retrieval latency budget depends on.
 * Synthetic content only is sent to the embedding endpoint.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@lumibase/database';
import { MeiliSearchProvider } from '@lumibase/runtime/docker';
import { backgroundAiScope, resolveEmbeddingProvider, resolveModelRoute } from '../../src/services/ai-provider-resolution';
import type { CompiledPermission } from '../../src/services/permission-service';
import {
  buildItemChunks, chunkIndexSettings, embedChunks, removeItemChunks, retrievalIndexName, syncItemChunks,
  type ChunkEmbedder, type IndexableField, type ItemSnapshot, type RetrievalChunk,
} from '../../src/services/retrieval-index';
import type { RetrievalPolicy } from '../../src/services/retrieval-policy';
import { fieldReadable, RetrievalService, type RetrievalServiceDeps } from '../../src/services/retrieval-service';
import { voyageDestinationId } from '../../src/services/embedding-service';
import { aggregate, byCategory, percentile, scoreQuery, type QueryCase, type QueryScore } from './metrics';

interface CorpusItem {
  key: string;
  site: 'A' | 'B';
  status: string;
  title: string;
  body: string;
  internalNote?: string;
}

interface Dataset {
  version: string;
  review: { status: string };
  k: number;
  principal: { fields: string[]; rowRule: Record<string, unknown> };
  schema: Array<{ name: string; type: string; classification: string }>;
  corpus: CorpusItem[];
  queries: QueryCase[];
}

const here = import.meta.dirname;
const dataset = JSON.parse(readFileSync(join(here, 'dataset.v2.json'), 'utf8')) as Dataset;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const targetChunks = Number(arg('chunks', '10000'));
const clients = Number(arg('clients', '8'));
const seconds = Number(arg('seconds', '180'));
const writesPerSecond = Number(arg('writes-per-second', '2'));
const outDir = arg('out', join(here, 'results'));
const MEILI_HOST = (process.env.MEILI_HOST ?? 'http://localhost:7700').replace(/\/+$/, '');
const MEILI_KEY = process.env.MEILI_API_KEY;
if (!process.env.VOYAGE_API_KEY) throw new Error('the scale test needs VOYAGE_API_KEY');
if (dataset.review.status !== 'reviewed') throw new Error(`dataset ${dataset.version} is not reviewed`);

const FIELDS: IndexableField[] = dataset.schema.map((f) => ({ ...f, encrypted: false, searchable: true }));
const COLLECTION = 'articles';
const runId = `scale${Date.now().toString(36)}`;
const SITE = { A: `${runId}_A`, B: `${runId}_B` } as const;
const VOYAGE_DESTINATION = voyageDestinationId(process.env.VOYAGE_API_BASE_URL);

const permission = {
  collection: COLLECTION, action: 'read', rule: dataset.principal.rowRule, fields: dataset.principal.fields,
  presets: {}, validation: {}, sources: [],
} as unknown as CompiledPermission;

function policy(siteId: string): RetrievalPolicy {
  return {
    siteId,
    indexDestination: null,
    semanticRatio: Number(process.env.RETRIEVAL_SEMANTIC_RATIO ?? 0.5),
    grants: (['none', 'internal'] as const).flatMap((dataClass) => [
      { siteId, dataClass, action: 'index' as const },
      { siteId, dataClass, action: 'transfer' as const, destinationId: VOYAGE_DESTINATION },
    ]),
  };
}

// ── Synthetic corpus ────────────────────────────────────────────────────────

/** mulberry32: a small seeded PRNG, so every run builds the same corpus. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SUBJECTS = [
  'air-to-water heat pump', 'hybrid inverter', 'rooftop solar array', 'lithium battery bank', 'smart meter',
  'induction hob', 'heat recovery ventilator', 'cavity wall insulation', 'solar thermal collector', 'EV wallbox',
  'ground-source loop', 'electric radiator', 'heat battery', 'balcony solar kit', 'condensing boiler',
  'dehumidifier', 'LED retrofit', 'loft hatch seal', 'hot water cylinder', 'power diverter',
];
const ASPECTS = [
  'commissioning checklist', 'maintenance log', 'noise complaint', 'firmware update', 'installer quote',
  'monthly usage review', 'tenant handover note', 'warranty registration', 'efficiency test', 'safety inspection',
  'planning permission', 'supplier comparison', 'fault report', 'retrofit survey', 'energy audit',
];
const SENTENCES = [
  'The {s} was serviced in {m} and the engineer recorded a reading of {n} units.',
  'Owners in block {b} reported that the {s} behaved differently after the {a}.',
  'A follow-up visit for the {s} is planned once the {a} is signed off.',
  'Readings from the {s} were compared with the previous {a} over {n} days.',
  'The {a} lists {n} actions; most concern cabling and labelling around the {s}.',
  'Residents asked whether the {s} could be moved before the next {a}.',
  'Costs for the {s} came in at {n} hundred, including the {a}.',
  'The {a} notes that the {s} meets the current standard with a margin of {n} percent.',
];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function syntheticItem(r: () => number, key: string, site: 'A' | 'B', revision = 0): CorpusItem {
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const s = pick(SUBJECTS);
  const a = pick(ASPECTS);
  const sentences = 3 + Math.floor(r() * 5);
  const body = Array.from({ length: sentences }, () => pick(SENTENCES)
    .replaceAll('{s}', s).replaceAll('{a}', a).replaceAll('{m}', pick(MONTHS))
    .replaceAll('{b}', String(1 + Math.floor(r() * 40))).replaceAll('{n}', String(2 + Math.floor(r() * 97)))).join(' ');
  return {
    key, site,
    status: r() < 0.05 ? 'draft' : 'published',
    title: `${s[0]!.toUpperCase()}${s.slice(1)}: ${a} ${key}${revision ? ` (rev ${revision})` : ''}`,
    body,
  };
}

const items = new Map<string, CorpusItem>();
for (const c of dataset.corpus) items.set(c.key, c);
const r = rng(1029);
let synthetic = 0;
const fixtureChunksA = dataset.corpus.filter((c) => c.site === 'A').length * 2;
// Each synthetic item yields one title and one body chunk (bodies stay under 1,200 characters).
while (fixtureChunksA + synthetic * 2 < targetChunks) {
  const key = `s${String(synthetic).padStart(5, '0')}`;
  items.set(key, syntheticItem(r, key, 'A'));
  synthetic += 1;
}
for (let i = 0; i < Math.ceil(synthetic / 10); i++) {
  const key = `sb${String(i).padStart(4, '0')}`;
  items.set(key, syntheticItem(r, key, 'B'));
}

function snapshot(c: CorpusItem, version = 1): ItemSnapshot {
  const data: Record<string, unknown> = { title: c.title, body: c.body };
  if (c.internalNote) data.internalNote = c.internalNote;
  return { siteId: SITE[c.site], collection: COLLECTION, itemId: c.key, version, status: c.status, data };
}

/** ItemService stand-in: id filter, row rule, field mask, site scope. */
function itemReader() {
  const status = (dataset.principal.rowRule as { status?: { _eq?: string } }).status?._eq;
  return {
    async list(_collection: string, params: Record<string, unknown>) {
      const ids = (params.filter as { id: { _in: string[] } }).id._in;
      return {
        data: ids.map((id) => items.get(id))
          .filter((c): c is CorpusItem => !!c && c.site === 'A' && (!status || c.status === status))
          .map((c) => ({
            id: c.key, version: 1, status: c.status,
            data: Object.fromEntries(Object.entries({ title: c.title, body: c.body, internalNote: c.internalNote })
              .filter(([k, v]) => v !== undefined && fieldReadable(permission, k))),
          })),
      };
    },
  };
}

async function meili(path: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${MEILI_HOST}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(MEILI_KEY ? { Authorization: `Bearer ${MEILI_KEY}` } : {}), ...init.headers },
  });
  return res.json();
}

async function waitForMeili(): Promise<void> {
  for (let i = 0; i < 6000; i++) {
    const body = (await meili('/tasks?statuses=enqueued,processing&limit=1')) as { results?: unknown[] };
    if ((body.results?.length ?? 0) === 0) return;
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error('Meilisearch tasks did not finish');
}

// ── Setup ───────────────────────────────────────────────────────────────────

const ai = backgroundAiScope({
  runtime: {},
  env: {
    EMBEDDING_PROVIDER: 'voyage',
    VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
    ...(process.env.VOYAGE_API_BASE_URL ? { VOYAGE_API_BASE_URL: process.env.VOYAGE_API_BASE_URL } : {}),
    ...(process.env.VOYAGE_EMBEDDING_MODEL ? { EMBEDDING_MODEL: process.env.VOYAGE_EMBEDDING_MODEL } : {}),
  },
  siteId: SITE.A,
});
const docRoute = await resolveModelRoute(ai, 'document-embedding');
const docProvider = await resolveEmbeddingProvider(ai, 'document-embedding');
const queryRoute = await resolveModelRoute(ai, 'query-embedding');
const queryProvider = await resolveEmbeddingProvider(ai, 'query-embedding');
if (!docRoute || !docProvider || !queryRoute || !queryProvider) throw new Error('no Voyage embedding provider resolved');
const embedder: ChunkEmbedder = {
  model: docProvider.model, dimensions: docProvider.dimensions, destinationId: docRoute.destinationId,
  embed: (t) => docProvider.embed(t),
};
// As in the runner: no database behind the AI scope, so the query embedder is
// handed over directly instead of being refused by unaccountable quota.
const queryEmbedding: RetrievalServiceDeps['queryEmbedding'] = { destinationId: queryRoute.destinationId, provider: queryProvider };

const search = new MeiliSearchProvider(MEILI_HOST, MEILI_KEY);
const version = (await meili('/version')) as { pkgVersion?: string };
// Meilisearch 1.11 still gates user-provided vectors behind this flag, as in the runner.
await meili('/experimental-features', { method: 'PATCH', body: JSON.stringify({ vectorStore: true }) });
const configured = new Set<string>();

console.log(`corpus: ${items.size} items (${synthetic} synthetic in site A), Meilisearch ${version.pkgVersion}, ${embedder.model}@${embedder.dimensions}`);
const indexStarted = performance.now();
let embedMs = 0;
const chunkCounts = { A: 0, B: 0 };
for (const site of ['A', 'B'] as const) {
  const siteItems = [...items.values()].filter((c) => c.site === site);
  const chunks: RetrievalChunk[] = [];
  for (const c of siteItems) chunks.push(...(await buildItemChunks(snapshot(c), FIELDS, policy(SITE[site]))));
  const e = performance.now();
  await embedChunks(chunks, policy(SITE[site]), embedder);
  embedMs += performance.now() - e;
  const indexName = retrievalIndexName(SITE[site], COLLECTION);
  await search.configureIndex(indexName, chunkIndexSettings(embedder));
  configured.add(`${indexName}#${embedder.model}`);
  for (let i = 0; i < chunks.length; i += 500) await search.index(indexName, chunks.slice(i, i + 500));
  chunkCounts[site] = chunks.length;
}
await waitForMeili();
const indexMs = performance.now() - indexStarted;
const stats = (await meili(`/indexes/${retrievalIndexName(SITE.A, COLLECTION)}/stats`)) as { numberOfDocuments?: number };
console.log(`indexed ${chunkCounts.A} chunks in site A (${stats.numberOfDocuments} documents) and ${chunkCounts.B} in site B in ${(indexMs / 1000).toFixed(1)} s (embedding ${(embedMs / 1000).toFixed(1)} s)`);
if ((stats.numberOfDocuments ?? 0) < targetChunks) throw new Error(`site A index holds ${stats.numberOfDocuments} chunks, below ${targetChunks}`);

function service(): RetrievalService {
  return new RetrievalService({
    db: {} as Database,
    siteId: SITE.A,
    search,
    items: itemReader(),
    permissions: { canAccess: async () => permission },
    policy: policy(SITE.A),
    ai,
    queryEmbedding,
    loadFields: async () => ({ collectionId: 'fixture', fields: FIELDS }),
  });
}

async function retrieveOnce(svc: RetrievalService, query: string) {
  const started = performance.now();
  const result = await svc.retrieve({ collection: COLLECTION, query, k: dataset.k, mode: 'hybrid', rerank: false, ann: true });
  const latency = performance.now() - started;
  const unembedded = result.meta.degraded?.find((d) => d === 'query-embedding-quota' || d === 'query-embedding-unavailable');
  if (unembedded) throw new Error(`query not embedded (${unembedded}); the result would be lexical, not hybrid`);
  return { ids: result.items.map((i) => i.id), latency, degraded: result.meta.degraded ?? [] };
}

// ── Phase 1: held-out relevance on the large corpus, serial ─────────────────

const heldOut = dataset.queries.filter((q) => q.split === 'held-out');
const serialSvc = service();
const serialScores: QueryScore[] = [];
for (const q of heldOut) {
  const { ids, latency } = await retrieveOnce(serialSvc, q.query);
  serialScores.push(scoreQuery(q, ids, dataset.k, latency));
}
const serial = aggregate(serialScores);
console.log(`held-out at scale (serial): recall@3=${serial.recall} mrr=${serial.mrr} forbidden=${serial.forbiddenReturned} p95=${serial.p95LatencyMs?.toFixed(1)}ms`);

// ── Phase 2: concurrent clients plus write load ─────────────────────────────

/** Every dataset query, plus synthetic look-ups phrased as an editor would search; only held-out ones are scored. */
const pool: Array<{ query: string; scored?: QueryCase }> = [
  ...dataset.queries.map((q) => ({ query: q.query, ...(q.split === 'held-out' ? { scored: q } : {}) })),
  ...Array.from({ length: 120 }, () => {
    const c = items.get(`s${String(Math.floor(r() * synthetic)).padStart(5, '0')}`)!;
    return { query: c.title.replace(/ s\d+$/, '').toLowerCase() };
  }),
];
const deadline = performance.now() + seconds * 1000;
const searchLatencies: number[] = [];
const loadScores: QueryScore[] = [];
const errors: string[] = [];
const degradedCounts: Record<string, number> = {};

async function client(n: number): Promise<void> {
  const svc = service();
  const local = rng(7 + n);
  while (performance.now() < deadline) {
    const q = pool[Math.floor(local() * pool.length)]!;
    try {
      const { ids, latency, degraded } = await retrieveOnce(svc, q.query);
      searchLatencies.push(latency);
      for (const d of degraded) degradedCounts[d] = (degradedCounts[d] ?? 0) + 1;
      if (q.scored) loadScores.push(scoreQuery(q.scored, ids, dataset.k, latency));
    } catch (err) {
      errors.push(`search: ${(err as Error).message}`.slice(0, 200));
    }
  }
}

const writeLatencies: Record<'create' | 'update' | 'delete', number[]> = { create: [], update: [], delete: [] };
let created = 0;
async function writer(): Promise<void> {
  const w = rng(42);
  const interval = 1000 / writesPerSecond;
  let next = performance.now();
  while (performance.now() < deadline) {
    const roll = w();
    const op: 'create' | 'update' | 'delete' = roll < 0.5 ? 'create' : roll < 0.85 ? 'update' : 'delete';
    const started = performance.now();
    try {
      if (op === 'create') {
        const key = `w${String(created++).padStart(5, '0')}`;
        const c = syntheticItem(w, key, 'A');
        items.set(key, c);
        await syncItemChunks(search, snapshot(c), FIELDS, policy(SITE.A), embedder, configured);
      } else if (op === 'update') {
        const key = `s${String(Math.floor(w() * synthetic)).padStart(5, '0')}`;
        const c = syntheticItem(w, key, 'A', 2);
        items.set(key, c);
        await syncItemChunks(search, snapshot(c, 2), FIELDS, policy(SITE.A), embedder, configured);
      } else {
        const key = `s${String(Math.floor(w() * synthetic)).padStart(5, '0')}`;
        items.delete(key);
        await removeItemChunks(search, SITE.A, COLLECTION, key);
      }
      writeLatencies[op].push(performance.now() - started);
    } catch (err) {
      errors.push(`${op}: ${(err as Error).message}`.slice(0, 200));
    }
    next += interval;
    const wait = next - performance.now();
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
  }
}

console.log(`load: ${clients} clients for ${seconds} s, ${writesPerSecond} writes/s`);
const loadStarted = performance.now();
await Promise.all([...Array.from({ length: clients }, (_, n) => client(n)), writer()]);
const loadMs = performance.now() - loadStarted;
// A load phase that overran its window by half (the host slept, the network
// dropped) measured a stall, not the workload: the report says so and the run fails.
const stalled = loadMs > seconds * 1500;
if (stalled) console.error(`load phase took ${(loadMs / 1000).toFixed(0)} s for a ${seconds} s window: the run is not valid evidence`);
await waitForMeili();

const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
const latencySummary = (xs: number[]) => ({
  count: xs.length, p50Ms: round(percentile(xs, 50)), p95Ms: round(percentile(xs, 95)), p99Ms: round(percentile(xs, 99)),
  maxMs: xs.length ? round(Math.max(...xs)) : null,
});
const underLoad = aggregate(loadScores);
const report = {
  kind: 'retrieval-scale-test',
  dataset: dataset.version,
  reviewStatus: dataset.review.status,
  strategy: 'E2.5',
  engine: `meilisearch ${version.pkgVersion}`,
  embedding: `${embedder.model}@${embedder.dimensions}`,
  semanticRatio: policy(SITE.A).semanticRatio,
  k: dataset.k,
  ranAt: new Date().toISOString(),
  corpus: {
    siteAChunks: chunkCounts.A, siteBChunks: chunkCounts.B, items: items.size, syntheticItemsSiteA: synthetic,
    indexSeconds: round(indexMs / 1000), embedSeconds: round(embedMs / 1000),
  },
  serialHeldOut: { overall: serial, byCategory: byCategory(serialScores) },
  load: {
    clients, seconds, writesPerSecond: writesPerSecond,
    elapsedSeconds: round(loadMs / 1000),
    stalled,
    retrievalsPerSecond: round(searchLatencies.length / (loadMs / 1000)),
    retrieval: latencySummary(searchLatencies),
    heldOutUnderLoad: { scored: loadScores.length, recall: underLoad.recall, mrr: underLoad.mrr, forbiddenReturned: underLoad.forbiddenReturned },
    writes: { create: latencySummary(writeLatencies.create), update: latencySummary(writeLatencies.update), delete: latencySummary(writeLatencies.delete) },
    degraded: degradedCounts,
    errors: errors.length,
    errorSamples: [...new Set(errors)].slice(0, 10),
  },
  budget: { p95MsHybrid: 800 },
};
const p95 = report.load.retrieval.p95Ms;
console.log(`retrieval under load: ${report.load.retrieval.count} calls, ${report.load.retrievalsPerSecond}/s, p50=${report.load.retrieval.p50Ms}ms p95=${p95}ms p99=${report.load.retrieval.p99Ms}ms errors=${errors.length}`);
console.log(`writes: create p95=${report.load.writes.create.p95Ms}ms (${report.load.writes.create.count}) update p95=${report.load.writes.update.p95Ms}ms (${report.load.writes.update.count}) delete p95=${report.load.writes.delete.p95Ms}ms (${report.load.writes.delete.count})`);
console.log(`held-out under load: recall@3=${underLoad.recall} mrr=${underLoad.mrr} forbidden=${underLoad.forbiddenReturned} (${loadScores.length} scored)`);

for (const site of ['A', 'B'] as const) await meili(`/indexes/${retrievalIndexName(SITE[site], COLLECTION)}`, { method: 'DELETE' });
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${new Date().toISOString().slice(0, 10)}-scale-E2.5-${chunkCounts.A}chunks-${clients}clients.json`);
writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
console.log(`report: ${file}`);
process.exit(stalled || errors.length > 0 || p95 === null || p95 > report.budget.p95MsHybrid ? 1 : 0);
