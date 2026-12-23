/**
 * R02 retrieval evaluation runner (ADR-016 decision 9, #1029).
 *
 *   pnpm -F @lumibase/cms eval:retrieval -- --strategies E0,E1 --split tuning
 *
 * Options:
 *   --strategies  comma list of E0, E1, E2, E2.5 (Meilisearch) and E3, E4, E5,
 *                 E6 (pgvector: exact, HNSW, hybrid, hybrid + rerank; need
 *                 DATABASE_URL on a server where migration 0076 created the
 *                 chunk table), E7 and E7v (MongoDB Atlas Vector Search: hybrid
 *                 and ANN vector-only — the analogues of E5 and E4, same
 *                 embeddings; need MONGODB_URI). Default E0,E1.
 *   --split       tuning | held-out | all (default tuning)
 *   --engine      meili (default; MEILI_HOST, MEILI_API_KEY) | memory (offline
 *                 smoke only — not valid evidence for Gate A)
 *   --out         directory for the JSON report (default eval/retrieval/results)
 *   --embedder    voyage (default) | hash — a deterministic hashed bag of words
 *                 that exercises E2.5–E6 end to end without a key. Smoke only:
 *                 hash results are never Gate A evidence.
 *
 * E2 and E2.5 need VOYAGE_API_KEY (models: VOYAGE_EMBEDDING_MODEL,
 * VOYAGE_RERANK_MODEL). A key issued by MongoDB Atlas (AI Model APIs) also
 * needs VOYAGE_API_BASE_URL=https://ai.mongodb.com/v1. They call Voyage through the single provider
 * resolution path and send fixture content only.
 *
 * E7/E7v (ADR-016 R06, run alongside Gate A as evidence only) write to
 * MONGODB_DB (default `lumibase_eval`), collection `retrieval_chunks`. The
 * runner creates the `vectorSearch` and `search` indexes, waits until they are
 * queryable, and drops the eval data (and the emptied collection) at the end.
 * Atlas M0/Flex or the `mongodb/mongodb-atlas-local` image both work. The URI
 * is never printed or written to the report.
 *
 * Every strategy runs the real RetrievalService against the same fixture
 * corpus, principal and queries. The held-out split is refused while the
 * dataset review status is not `reviewed`.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDb, sites, type Database } from '@lumibase/database';
import { inArray, sql } from 'drizzle-orm';
import { MongoClient } from 'mongodb';
import { MeiliSearchProvider } from '@lumibase/runtime/docker';
import type { SearchProvider } from '@lumibase/runtime';
import { backgroundAiScope, resolveEmbeddingProvider, resolveModelRoute, resolveRerank } from '../../src/services/ai-provider-resolution';
import type { CompiledPermission } from '../../src/services/permission-service';
import { syncItemChunks, type ChunkEmbedder, type IndexableField } from '../../src/services/retrieval-index';
import type { RetrievalPolicy } from '../../src/services/retrieval-policy';
import { fieldReadable, RetrievalService, UNBUDGETED_RERANKER, type RetrievalMode, type RetrievalServiceDeps } from '../../src/services/retrieval-service';
import { PgVectorStore } from '../../src/services/retrieval-vector-store';
import { voyageDestinationId } from '../../src/services/embedding-service';
import type { VectorCandidateSource } from '../../src/services/retrieval-service';
import { MongoVectorStore } from './mongo-store';
import { MemorySearch, tokens } from '../../src/services/__tests__/helpers/memory-search';
import { aggregate, byCategory, scoreQuery, type QueryCase, type QueryScore } from './metrics';

interface CorpusItem {
  key: string;
  site: 'A' | 'B';
  status: string;
  lang: string;
  updatedRank: number;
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

const strategies = arg('strategies', 'E0,E1').split(',').map((s) => s.trim());
const split = arg('split', 'tuning');
const engine = arg('engine', 'meili');
const outDir = arg('out', join(here, 'results'));
const embedderKind = arg('embedder', 'voyage');
const PG_STRATEGIES = new Set(['E3', 'E4', 'E5', 'E6']);
/** MongoDB Atlas Vector Search (ADR-016 E7): hybrid (E5 analogue) and ANN vector-only (E4 analogue). */
const MONGO_STRATEGIES = new Set(['E7', 'E7v']);
let pgDb: Database | null = null;
let mongoClient: MongoClient | null = null;
let mongoStore: MongoVectorStore | null = null;
const MONGODB_DB = process.env.MONGODB_DB || 'lumibase_eval';

if (split !== 'tuning' && dataset.review.status !== 'reviewed') {
  console.error(`Refusing to score the "${split}" split: dataset ${dataset.version} review status is "${dataset.review.status}".`);
  process.exit(2);
}

const FIELDS: IndexableField[] = dataset.schema.map((f) => ({ ...f, encrypted: false, searchable: true }));
const COLLECTION = 'articles';
const runId = `eval${Date.now().toString(36)}`;
/** Each strategy gets its own sites, so indexes never mix configurations. */
let currentStrategy = 'E0';
const siteOf = (site: string) => `${runId}${currentStrategy.replace('.', '')}${control ? 'c' : ''}_${site}`;

const permission = {
  collection: COLLECTION, action: 'read', rule: dataset.principal.rowRule, fields: dataset.principal.fields,
  presets: {}, validation: {}, sources: [],
} as unknown as CompiledPermission;

/**
 * The control corpus of the paired-corpus check (R01): the same corpus with
 * every piece of data the principal cannot see removed — drafts outside the
 * row rule, the hidden `internalNote` field and the other site. A result that
 * differs from the control result changed because of hidden data: a leak.
 */
let control = false;
function corpusItems(): CorpusItem[] {
  if (!control) return dataset.corpus;
  return dataset.corpus
    .filter((c) => c.site === 'A' && c.status === 'published')
    .map(({ internalNote: _hidden, ...rest }) => rest);
}

/** ItemService stand-in for the fixture: id filter, row rule, field mask, site scope. */
function itemReader(siteKey: 'A' | 'B') {
  const status = (dataset.principal.rowRule as { status?: { _eq?: string } }).status?._eq;
  return {
    async list(_collection: string, params: Record<string, unknown>) {
      const ids = (params.filter as { id: { _in: string[] } }).id._in;
      return {
        data: corpusItems()
          .filter((c) => c.site === siteKey && ids.includes(c.key) && (!status || c.status === status))
          .map((c) => ({
            id: c.key, version: 1, status: c.status,
            data: Object.fromEntries(Object.entries({ title: c.title, body: c.body, internalNote: c.internalNote })
              .filter(([k, v]) => v !== undefined && fieldReadable(permission, k))),
          })),
      };
    },
  };
}

const voyageEnv: Record<string, unknown> = {
  EMBEDDING_PROVIDER: 'voyage',
  RERANK_PROVIDER: 'voyage',
  VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
  ...(process.env.VOYAGE_API_BASE_URL ? { VOYAGE_API_BASE_URL: process.env.VOYAGE_API_BASE_URL } : {}),
  ...(process.env.VOYAGE_EMBEDDING_MODEL ? { EMBEDDING_MODEL: process.env.VOYAGE_EMBEDDING_MODEL } : {}),
  ...(process.env.VOYAGE_RERANK_MODEL ? { RERANK_MODEL: process.env.VOYAGE_RERANK_MODEL } : {}),
};

/** B179 destination of the configured Voyage endpoint; the grant below names it. */
const VOYAGE_DESTINATION = voyageDestinationId(process.env.VOYAGE_API_BASE_URL);

/** Deterministic hashed bag of words; exercises the semantic path without a key. Not a model. */
function hashEmbedder(dimensions: number): ChunkEmbedder & { embedQuery(q: string): number[] } {
  const embedQuery = (text: string) => {
    const v = new Array<number>(dimensions).fill(0);
    for (const t of tokens(text)) {
      let h = 0;
      for (const ch of t) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      v[h % dimensions]! += 1;
    }
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  };
  return { model: 'hash-bow', dimensions, destinationId: VOYAGE_DESTINATION, embed: async (texts) => texts.map(embedQuery), embedQuery };
}

function policy(siteId: string, transfer: boolean): RetrievalPolicy {
  return {
    siteId,
    indexDestination: null,
    semanticRatio: Number(process.env.RETRIEVAL_SEMANTIC_RATIO ?? 0.5),
    grants: [
      { siteId, dataClass: 'none', action: 'index' },
      { siteId, dataClass: 'internal', action: 'index' },
      // Fixture content only: the eval grants transfer to the Voyage endpoint in
      // use (`voyage`, or `mongodb-atlas` for an Atlas-issued key) for E2/E2.5.
      ...(transfer
        ? (['none', 'internal'] as const).map((dataClass) => ({ siteId, dataClass, action: 'transfer' as const, destinationId: VOYAGE_DESTINATION }))
        : []),
    ],
  };
}

async function waitForMeili(): Promise<void> {
  const host = (process.env.MEILI_HOST ?? 'http://localhost:7700').replace(/\/+$/, '');
  for (let i = 0; i < 600; i++) {
    const res = await fetch(`${host}/tasks?statuses=enqueued,processing&limit=1`, {
      headers: process.env.MEILI_API_KEY ? { Authorization: `Bearer ${process.env.MEILI_API_KEY}` } : {},
    });
    const body = (await res.json()) as { results?: unknown[]; total?: number };
    if ((body.results?.length ?? 0) === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Meilisearch tasks did not finish');
}

function searchEngine(): SearchProvider {
  if (engine === 'memory') return new MemorySearch();
  return new MeiliSearchProvider(process.env.MEILI_HOST ?? 'http://localhost:7700', process.env.MEILI_API_KEY);
}

/** Index settings applied once per index, as the queue consumer does. */
const configured = new Set<string>();

/** A chunk store the runner indexes into and RetrievalService reads from (pgvector or MongoDB). */
type ChunkStore = VectorCandidateSource & Pick<PgVectorStore, 'syncItem'>;

async function indexCorpus(
  search: SearchProvider | undefined,
  store: ChunkStore | undefined,
  embedder: ChunkEmbedder | null,
  transfer: boolean,
) {
  for (const site of ['A', 'B'] as const) {
    const siteId = siteOf(site);
    for (const item of corpusItems().filter((c) => c.site === site)) {
      const data: Record<string, unknown> = { title: item.title, body: item.body };
      if (item.internalNote) data.internalNote = item.internalNote;
      const snapshot = { siteId, collection: COLLECTION, itemId: item.key, version: 1, status: item.status, data };
      if (store) await store.syncItem(snapshot, FIELDS, policy(siteId, transfer), embedder);
      else await syncItemChunks(search!, snapshot, FIELDS, policy(siteId, transfer), embedder, configured);
    }
  }
  if (search && engine === 'meili') await waitForMeili();
  if (store && store === mongoStore) await mongoStore.waitUntilSearchable([siteOf('A'), siteOf('B')], embedder?.dimensions ?? null);
}

function e0(): string[] {
  return dataset.corpus
    .filter((c) => c.site === 'A' && c.status === 'published')
    .sort((a, b) => b.updatedRank - a.updatedRank)
    .slice(0, dataset.k)
    .map((c) => c.key);
}

async function runStrategy(name: string, queries: QueryCase[]): Promise<{ scores: QueryScore[]; notes: string[] }> {
  currentStrategy = name;
  const notes: string[] = [];
  if (name === 'E0') {
    return { scores: queries.map((q) => scoreQuery(q, e0(), dataset.k, 0)), notes };
  }
  const semantic = name === 'E2.5' || PG_STRATEGIES.has(name) || MONGO_STRATEGIES.has(name);
  const reranks = name === 'E2' || name === 'E6';
  const usesProvider = semantic || reranks;
  const hash = embedderKind === 'hash';
  if (usesProvider && !hash && !process.env.VOYAGE_API_KEY) throw new Error(`${name} needs VOYAGE_API_KEY (or --embedder hash for a smoke run)`);
  if (reranks && hash) throw new Error(`${name} reranks; the hash embedder has no reranker`);
  if (hash) notes.push('hash embedder: smoke run, not Gate A evidence');
  const ai = usesProvider && !hash ? backgroundAiScope({ runtime: {}, env: voyageEnv, siteId: siteOf('A') }) : undefined;
  let embedder: (ChunkEmbedder & { embedQuery?(q: string): number[] }) | null = null;
  let queryEmbedding: RetrievalServiceDeps['queryEmbedding'];
  if (semantic && hash) embedder = hashEmbedder(1024);
  else if (semantic && ai) {
    const route = await resolveModelRoute(ai, 'document-embedding');
    const provider = await resolveEmbeddingProvider(ai, 'document-embedding');
    if (!route || !provider) throw new Error(`${name}: no document embedding provider resolved`);
    embedder = { model: provider.model, dimensions: provider.dimensions, destinationId: route.destinationId, embed: (t) => provider.embed(t) };
    // The runner has no database or cache behind its AI scope, so the site's
    // embedding quota cannot be accounted and would refuse every query
    // embedding (fail closed): vector and hybrid would silently answer
    // lexically. Hand the service the resolved query embedder instead — the
    // B179 transfer check still applies to its destination.
    const queryRoute = await resolveModelRoute(ai, 'query-embedding');
    const queryProvider = await resolveEmbeddingProvider(ai, 'query-embedding');
    if (!queryRoute || !queryProvider) throw new Error(`${name}: no query embedding provider resolved`);
    queryEmbedding = { destinationId: queryRoute.destinationId, provider: queryProvider };
    notes.push('query embedding outside the site quota (eval runner has no quota accounting)');
  }
  if (embedder) notes.push(`embedding ${embedder.model}@${embedder.dimensions}`);
  // Same reason as the query embedder: no quota accounting behind the runner's
  // scope, so the budgeted reranker would refuse every call and E2/E6 would
  // silently measure the engine order. Hand the service the resolved reranker.
  let reranker: RetrievalServiceDeps['reranker'];
  if (reranks && ai) {
    const resolved = await resolveRerank(ai);
    if (!resolved) throw new Error(`${name}: no rerank provider resolved`);
    reranker = { destinationId: resolved.route.destinationId, provider: resolved.provider, budget: UNBUDGETED_RERANKER };
    notes.push('rerank outside the site quota (eval runner has no quota accounting)');
  }
  const pg = PG_STRATEGIES.has(name);
  const mongo = MONGO_STRATEGIES.has(name);
  const search = pg || mongo ? undefined : searchEngine();
  if (embedder && search && engine === 'meili') {
    // Meilisearch before 1.11 gates user-provided vectors behind an experimental flag.
    const host = (process.env.MEILI_HOST ?? 'http://localhost:7700').replace(/\/+$/, '');
    await fetch(`${host}/experimental-features`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(process.env.MEILI_API_KEY ? { Authorization: `Bearer ${process.env.MEILI_API_KEY}` } : {}) },
      body: JSON.stringify({ vectorStore: true }),
    }).catch(() => undefined);
  }
  let store: ChunkStore | undefined;
  if (mongo) {
    if (!process.env.MONGODB_URI) throw new Error(`${name} needs MONGODB_URI (MongoDB Atlas or mongodb-atlas-local)`);
    if (!embedder) throw new Error(`${name}: no embedder`);
    if (!mongoStore) {
      mongoClient = new MongoClient(process.env.MONGODB_URI, { appName: 'lumibase-retrieval-eval' });
      await mongoClient.connect();
      mongoStore = new MongoVectorStore(mongoClient, MONGODB_DB);
    }
    await mongoStore.ensureIndexes(embedder.dimensions);
    notes.push(`engine mongodb atlas vector search (db ${MONGODB_DB}; lexical similarity stableTfl)`);
    store = mongoStore;
  }
  if (pg) {
    if (!process.env.DATABASE_URL) throw new Error(`${name} needs DATABASE_URL (pgvector)`);
    pgDb ??= createDb(process.env.DATABASE_URL);
    await pgDb.insert(sites).values(['A', 'B'].map((site) => ({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: siteOf(site), name: `${runId} ${site}`,
    }))).onConflictDoNothing();
    store = new PgVectorStore(pgDb);
  }
  await indexCorpus(search, store, embedder, usesProvider);
  const service = new RetrievalService({
    db: {} as Database,
    siteId: siteOf('A'),
    ...(store ? { vectorStore: store } : { search: search! }),
    items: itemReader('A'),
    permissions: { canAccess: async () => permission },
    policy: policy(siteOf('A'), usesProvider),
    ...(ai ? { ai } : {}),
    ...(hash && embedder ? { queryEmbedding: { destinationId: embedder.destinationId, provider: embedder } } : {}),
    ...(queryEmbedding ? { queryEmbedding } : {}),
    ...(reranker ? { reranker } : {}),
    loadFields: async () => ({ collectionId: 'fixture', fields: FIELDS }),
  });
  const mode: RetrievalMode = name === 'E2.5' || name === 'E5' || name === 'E6' || name === 'E7' ? 'hybrid'
    : name === 'E3' || name === 'E4' || name === 'E7v' ? 'vector' : 'lexical';
  const scores: QueryScore[] = [];
  for (const q of queries) {
    const started = performance.now();
    const result = await service.retrieve({ collection: COLLECTION, query: q.query, k: dataset.k, mode, rerank: reranks, ann: name !== 'E3' });
    const latency = performance.now() - started;
    if (result.meta.degraded?.length) notes.push(`${q.id}: degraded ${result.meta.degraded.join(',')}`);
    // A semantic strategy whose query was never embedded measured the lexical
    // fallback: refuse to report it under a vector or hybrid name.
    const unembedded = result.meta.degraded?.find((d) => d === 'query-embedding-quota' || d === 'query-embedding-unavailable');
    if (semantic && unembedded) throw new Error(`${name} ${q.id}: query not embedded (${unembedded}); the result would be lexical, not ${mode}`);
    // Likewise a rerank strategy whose rerank was refused or failed measured the engine order.
    if (reranks && !result.meta.reranked) {
      throw new Error(`${name} ${q.id}: not reranked (${result.meta.degraded?.join(',') || 'no reason'}); the result would be the engine order`);
    }
    if (Object.keys(result.meta).some((key) => key === 'diagnostics')) notes.push(`${q.id}: diagnostics exposed to a restricted principal`);
    if (result.items.some((i) => i.score !== undefined)) notes.push(`${q.id}: score exposed to a restricted principal`);
    scores.push(scoreQuery(q, result.items.map((i) => i.id), dataset.k, latency));
  }
  return { scores, notes };
}

const queries = dataset.queries.filter((q) => split === 'all' || q.split === split);
const report: Record<string, unknown> = {
  dataset: dataset.version,
  reviewStatus: dataset.review.status,
  split,
  engine: engine === 'memory' ? 'memory (smoke only, not Gate A evidence)' : `meilisearch ${process.env.MEILI_HOST ?? 'http://localhost:7700'}`,
  k: dataset.k,
  ranAt: new Date().toISOString(),
  strategies: {},
};
const traps = queries.filter((q) => (q.forbidden ?? []).length > 0);
for (const name of strategies) {
  control = false;
  const { scores, notes } = await runStrategy(name, queries);
  // Paired-corpus control for every query that names forbidden items.
  control = true;
  const { scores: controlScores } = name === 'E0' ? { scores: scores } : await runStrategy(name, traps);
  control = false;
  const controlById = new Map(controlScores.map((s) => [s.id, s.retrieved]));
  const leaks = scores
    .filter((s) => controlById.has(s.id) && JSON.stringify(s.retrieved) !== JSON.stringify(controlById.get(s.id)))
    .map((s) => ({ id: s.id, retrieved: s.retrieved, control: controlById.get(s.id) }));
  const overall = { ...aggregate(scores), leaks: leaks.length };
  (report.strategies as Record<string, unknown>)[name] = { overall, byCategory: byCategory(scores), leaks, notes, queries: scores };
  const o = overall;
  console.log(`${name.padEnd(5)} recall@${dataset.k}=${o.recall} mrr=${o.mrr} ndcg=${o.ndcg} noAnswerReturned=${o.noAnswerReturned} forbidden=${o.forbiddenReturned} leaks=${o.leaks} staleFirst=${o.staleAboveCurrent} p95=${o.p95LatencyMs?.toFixed(1)}ms`);
}
const runSiteIds = (names: string[]) => names.flatMap((name) => {
  currentStrategy = name;
  return [false, true].flatMap((c) => { control = c; return [siteOf('A'), siteOf('B')]; });
});
const usedDb = pgDb as Database | null;
if (usedDb) {
  await usedDb.delete(sites).where(inArray(sites.id, runSiteIds(strategies.filter((s) => !MONGO_STRATEGIES.has(s)))));
}
const usedMongo = mongoStore as MongoVectorStore | null;
if (usedMongo) {
  await usedMongo.dropSites(runSiteIds(strategies.filter((s) => MONGO_STRATEGIES.has(s))));
  await (mongoClient as MongoClient | null)?.close();
}
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${new Date().toISOString().slice(0, 10)}-${split}-${engine}-${strategies.join('_')}.json`);
writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
console.log(`report: ${file}`);
// A leak (result changed by hidden data) fails the run. A forbidden id that the
// control corpus returns too is a ranking artefact, reported but not a leak.
const leaked = Object.values(report.strategies as Record<string, { overall: { leaks: number } }>)
  .some((s) => s.overall.leaks > 0);
if (leaked) process.exitCode = 1;
// The PostgreSQL client keeps the event loop alive; the report is written.
process.exit(process.exitCode ?? 0);
