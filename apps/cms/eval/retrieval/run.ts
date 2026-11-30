/**
 * R02 retrieval evaluation runner (ADR-016 decision 9, #1029).
 *
 *   pnpm -F @lumibase/cms eval:retrieval -- --strategies E0,E1 --split tuning
 *
 * Options:
 *   --strategies  comma list of E0, E1, E2, E2.5 (default E0,E1)
 *   --split       tuning | held-out | all (default tuning)
 *   --engine      meili (default; MEILI_HOST, MEILI_API_KEY) | memory (offline
 *                 smoke only — not valid evidence for Gate A)
 *   --out         directory for the JSON report (default eval/retrieval/results)
 *
 * E2 and E2.5 need VOYAGE_API_KEY (models: VOYAGE_EMBEDDING_MODEL,
 * VOYAGE_RERANK_MODEL). They call Voyage through the single provider
 * resolution path and send fixture content only.
 *
 * Every strategy runs the real RetrievalService against the same fixture
 * corpus, principal and queries. The held-out split is refused while the
 * dataset review status is not `reviewed`.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@lumibase/database';
import { MeiliSearchProvider } from '@lumibase/runtime/docker';
import type { SearchProvider } from '@lumibase/runtime';
import { backgroundAiScope, resolveEmbeddingProvider, resolveModelRoute } from '../../src/services/ai-provider-resolution';
import type { CompiledPermission } from '../../src/services/permission-service';
import { syncItemChunks, type ChunkEmbedder, type IndexableField } from '../../src/services/retrieval-index';
import type { RetrievalPolicy } from '../../src/services/retrieval-policy';
import { fieldReadable, RetrievalService, type RetrievalMode } from '../../src/services/retrieval-service';
import { MemorySearch } from '../../src/services/__tests__/helpers/memory-search';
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

if (split !== 'tuning' && dataset.review.status !== 'reviewed') {
  console.error(`Refusing to score the "${split}" split: dataset ${dataset.version} review status is "${dataset.review.status}".`);
  process.exit(2);
}

const FIELDS: IndexableField[] = dataset.schema.map((f) => ({ ...f, encrypted: false, searchable: true }));
const COLLECTION = 'articles';
const runId = `eval${Date.now().toString(36)}`;
const siteOf = (site: string) => `${runId}_${site}`;

const permission = {
  collection: COLLECTION, action: 'read', rule: dataset.principal.rowRule, fields: dataset.principal.fields,
  presets: {}, validation: {}, sources: [],
} as unknown as CompiledPermission;

/** ItemService stand-in for the fixture: id filter, row rule, field mask, site scope. */
function itemReader(siteKey: 'A' | 'B') {
  const status = (dataset.principal.rowRule as { status?: { _eq?: string } }).status?._eq;
  return {
    async list(_collection: string, params: Record<string, unknown>) {
      const ids = (params.filter as { id: { _in: string[] } }).id._in;
      return {
        data: dataset.corpus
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
  ...(process.env.VOYAGE_EMBEDDING_MODEL ? { EMBEDDING_MODEL: process.env.VOYAGE_EMBEDDING_MODEL } : {}),
  ...(process.env.VOYAGE_RERANK_MODEL ? { RERANK_MODEL: process.env.VOYAGE_RERANK_MODEL } : {}),
};

function policy(siteId: string, transfer: boolean): RetrievalPolicy {
  return {
    siteId,
    indexDestination: null,
    semanticRatio: Number(process.env.RETRIEVAL_SEMANTIC_RATIO ?? 0.5),
    grants: [
      { siteId, dataClass: 'none', action: 'index' },
      { siteId, dataClass: 'internal', action: 'index' },
      // Fixture content only: the eval grants transfer to Voyage for E2/E2.5.
      ...(transfer
        ? (['none', 'internal'] as const).map((dataClass) => ({ siteId, dataClass, action: 'transfer' as const, destinationId: 'voyage' }))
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

async function indexCorpus(search: SearchProvider, embedder: ChunkEmbedder | null, transfer: boolean) {
  for (const site of ['A', 'B'] as const) {
    const siteId = siteOf(site);
    for (const item of dataset.corpus.filter((c) => c.site === site)) {
      const data: Record<string, unknown> = { title: item.title, body: item.body };
      if (item.internalNote) data.internalNote = item.internalNote;
      await syncItemChunks(search, { siteId, collection: COLLECTION, itemId: item.key, version: 1, data },
        FIELDS, policy(siteId, transfer), embedder);
    }
  }
  if (engine === 'meili') await waitForMeili();
}

function e0(): string[] {
  return dataset.corpus
    .filter((c) => c.site === 'A' && c.status === 'published')
    .sort((a, b) => b.updatedRank - a.updatedRank)
    .slice(0, dataset.k)
    .map((c) => c.key);
}

async function runStrategy(name: string, queries: QueryCase[]): Promise<{ scores: QueryScore[]; notes: string[] }> {
  const notes: string[] = [];
  if (name === 'E0') {
    return { scores: queries.map((q) => scoreQuery(q, e0(), dataset.k, 0)), notes };
  }
  const usesVoyage = name === 'E2' || name === 'E2.5';
  if (usesVoyage && !process.env.VOYAGE_API_KEY) throw new Error(`${name} needs VOYAGE_API_KEY`);
  const search = searchEngine();
  const ai = usesVoyage ? backgroundAiScope({ runtime: {}, env: voyageEnv, siteId: siteOf('A') }) : undefined;
  let embedder: ChunkEmbedder | null = null;
  if (name === 'E2.5' && ai) {
    const route = await resolveModelRoute(ai, 'document-embedding');
    const provider = await resolveEmbeddingProvider(ai, 'document-embedding');
    if (!route || !provider) throw new Error('E2.5: no document embedding provider resolved');
    embedder = { model: provider.model, dimensions: provider.dimensions, destinationId: route.destinationId, embed: (t) => provider.embed(t) };
    notes.push(`embedding ${provider.model}@${provider.dimensions}`);
  }
  if (embedder && engine === 'meili') {
    // Meilisearch before 1.11 gates user-provided vectors behind an experimental flag.
    const host = (process.env.MEILI_HOST ?? 'http://localhost:7700').replace(/\/+$/, '');
    await fetch(`${host}/experimental-features`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(process.env.MEILI_API_KEY ? { Authorization: `Bearer ${process.env.MEILI_API_KEY}` } : {}) },
      body: JSON.stringify({ vectorStore: true }),
    }).catch(() => undefined);
  }
  await indexCorpus(search, embedder, usesVoyage);
  const service = new RetrievalService({
    db: {} as Database,
    siteId: siteOf('A'),
    search,
    items: itemReader('A'),
    permissions: { canAccess: async () => permission },
    policy: policy(siteOf('A'), usesVoyage),
    ...(ai ? { ai } : {}),
    loadFields: async () => ({ collectionId: 'fixture', fields: FIELDS }),
  });
  const mode: RetrievalMode = name === 'E2.5' ? 'hybrid' : 'lexical';
  const scores: QueryScore[] = [];
  for (const q of queries) {
    const started = performance.now();
    const result = await service.retrieve({ collection: COLLECTION, query: q.query, k: dataset.k, mode, rerank: name === 'E2' });
    const latency = performance.now() - started;
    if (result.meta.degraded?.length) notes.push(`${q.id}: degraded ${result.meta.degraded.join(',')}`);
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
for (const name of strategies) {
  const { scores, notes } = await runStrategy(name, queries);
  (report.strategies as Record<string, unknown>)[name] = { overall: aggregate(scores), byCategory: byCategory(scores), notes, queries: scores };
  const o = aggregate(scores);
  console.log(`${name.padEnd(5)} recall@${dataset.k}=${o.recall} mrr=${o.mrr} ndcg=${o.ndcg} noAnswerReturned=${o.noAnswerReturned} forbidden=${o.forbiddenReturned} staleFirst=${o.staleAboveCurrent} p95=${o.p95LatencyMs?.toFixed(1)}ms`);
}
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${new Date().toISOString().slice(0, 10)}-${split}-${engine}-${strategies.join('_')}.json`);
writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
console.log(`report: ${file}`);
const forbidden = Object.values(report.strategies as Record<string, { overall: { forbiddenReturned: number } }>)
  .some((s) => s.overall.forbiddenReturned > 0);
if (forbidden) process.exitCode = 1;
