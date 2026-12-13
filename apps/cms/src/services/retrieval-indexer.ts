/**
 * Builds the retrieval indexer a queue consumer runs (ADR-016, R03/R04).
 *
 * Kept apart from `retrieval-index.ts` so the lifecycle stays free of provider
 * resolution: this module decides *which* embedder a site's chunks use, through
 * the single AI provider resolution path, and nothing else.
 */

import type { Database } from '@lumibase/database';
import type { RuntimeContext, SearchProvider } from '@lumibase/runtime';
import { jobDbFor } from '../platform/database';
import { backgroundUsageSource, runWithUsageScope, usageEnabled } from '../platform/usage';
import { backgroundAiScope, resolveEmbedding } from './ai-provider-resolution';
import { embeddingBudgetForJob, withEmbeddingQuota } from './embedding-quota';
import { PgEmbeddingCache } from './retrieval-embedding-cache';
import {
  reconcileRetrievalItem,
  reconcileRetrievalItems,
  type ChunkEmbedder,
  type ItemRef,
  type ReconcileBatchResult,
  type RetrievalIndexerDeps,
} from './retrieval-index';
import { readRetrievalPolicy } from './retrieval-policy';
import { PgVectorStore } from './retrieval-vector-store';

/** Retrieval indexing is opt-in per deployment: it adds a second index per collection. */
export function retrievalIndexEnabled(env: Record<string, unknown> | undefined): boolean {
  const value = env?.LUMIBASE_RETRIEVAL_INDEX;
  return typeof value === 'string' && ['1', 'true', 'on'].includes(value.trim().toLowerCase());
}

/** `meili` (default) or `pgvector` (R05; needs migration 0076 on a pgvector server). */
export function retrievalEngine(env: Record<string, unknown> | undefined): 'meili' | 'pgvector' {
  return env?.LUMIBASE_RETRIEVAL_ENGINE === 'pgvector' ? 'pgvector' : 'meili';
}

/** The indexer for the configured engine, or null when that engine is not available. */
export function retrievalIndexerFor(input: {
  db: Database;
  search: SearchProvider | undefined;
  env: Record<string, unknown> | undefined;
  runtime?: Partial<RuntimeContext>;
  configured?: Set<string>;
}): RetrievalIndexerDeps | null {
  if (!retrievalIndexEnabled(input.env)) return null;
  if (retrievalEngine(input.env) === 'pgvector') return createRetrievalIndexer({ ...input, search: undefined });
  return input.search ? createRetrievalIndexer({ ...input, search: input.search }) : null;
}

export function createRetrievalIndexer(input: {
  db: Database;
  search?: SearchProvider;
  env: Record<string, unknown> | undefined;
  runtime?: Partial<RuntimeContext>;
  configured?: Set<string>;
}): RetrievalIndexerDeps {
  const runtime = input.runtime ?? {};
  const configured = input.configured ?? new Set<string>();
  const indexer: RetrievalIndexerDeps = {
    db: input.db,
    forSite: async (siteId) => {
      const db = await jobDbFor(input.db, siteId);
      return db === input.db ? indexer : createRetrievalIndexer({ ...input, db, configured });
    },
    ...(input.search ? { search: input.search } : { vectorStore: new PgVectorStore(input.db) }),
    embeddingCache: new PgEmbeddingCache(input.db),
    ...(runtime.cache ? { cache: runtime.cache } : {}),
    configured,
    policyFor: (siteId) => readRetrievalPolicy(input.db, siteId, input.env),
    embedderFor: async (siteId): Promise<ChunkEmbedder | null> => {
      const scope = backgroundAiScope({ runtime, env: input.env, siteId, db: input.db });
      // One resolution, so `destinationId` (checked by the indexer before it
      // sends chunks) names the provider `embed` actually sends to.
      const resolved = await resolveEmbedding(scope, 'document-embedding');
      if (!resolved) return null;
      const { route, provider } = resolved;
      // Every document-embedding call is charged to the site's embedding
      // budget BEFORE the provider is called; no cache or an unreadable limit
      // refuses it (fail closed). `embedding-quota.wiring.test.ts` pins this.
      const budget = embeddingBudgetForJob({ db: input.db, siteId, cache: runtime.cache, env: input.env });
      return withEmbeddingQuota({
        model: provider.model,
        dimensions: provider.dimensions,
        destinationId: route.destinationId,
        embed: (texts: string[]) => provider.embed(texts),
        reportedUsageTokens: () => provider.lastUsageTokens,
      }, budget);
    },
  };
  return indexer;
}

/** Reconcile one item inside a usage scope for its site, so embedding tokens are attributed. */
export async function reconcileInUsageScope(
  deps: RetrievalIndexerDeps,
  ref: ItemRef,
  runtime: Partial<RuntimeContext> = {},
): Promise<void> {
  if (!usageEnabled()) {
    await reconcileRetrievalItem(deps, ref);
    return;
  }
  await runWithUsageScope(
    backgroundUsageSource({ runtime: runtime as RuntimeContext, db: deps.db, siteId: ref.siteId }),
    async () => { await reconcileRetrievalItem(deps, ref); },
  );
}

/** Reconcile several items of one collection inside a usage scope for their site. */
export async function reconcileItemsInUsageScope(
  deps: RetrievalIndexerDeps,
  siteId: string,
  collection: string,
  ids: readonly string[],
  runtime: Partial<RuntimeContext> = {},
): Promise<ReconcileBatchResult> {
  if (!usageEnabled()) return reconcileRetrievalItems(deps, siteId, collection, ids);
  let result: ReconcileBatchResult | undefined;
  await runWithUsageScope(
    backgroundUsageSource({ runtime: runtime as RuntimeContext, db: deps.db, siteId }),
    async () => { result = await reconcileRetrievalItems(deps, siteId, collection, ids); },
  );
  return result!;
}
