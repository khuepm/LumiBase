/**
 * Builds the retrieval indexer a queue consumer runs (ADR-016, R03/R04).
 *
 * Kept apart from `retrieval-index.ts` so the lifecycle stays free of provider
 * resolution: this module decides *which* embedder a site's chunks use, through
 * the single AI provider resolution path, and nothing else.
 */

import type { Database } from '@lumibase/database';
import type { RuntimeContext, SearchProvider } from '@lumibase/runtime';
import { backgroundUsageSource, runWithUsageScope, usageEnabled } from '../platform/usage';
import { backgroundAiScope, resolveEmbeddingProvider, resolveModelRoute } from './ai-provider-resolution';
import { reconcileRetrievalItem, type ChunkEmbedder, type ItemRef, type RetrievalIndexerDeps } from './retrieval-index';
import { readRetrievalPolicy } from './retrieval-policy';

/** Retrieval indexing is opt-in per deployment: it adds a second index per collection. */
export function retrievalIndexEnabled(env: Record<string, unknown> | undefined): boolean {
  const value = env?.LUMIBASE_RETRIEVAL_INDEX;
  return typeof value === 'string' && ['1', 'true', 'on'].includes(value.trim().toLowerCase());
}

export function createRetrievalIndexer(input: {
  db: Database;
  search: SearchProvider;
  env: Record<string, unknown> | undefined;
  runtime?: Partial<RuntimeContext>;
}): RetrievalIndexerDeps {
  const runtime = input.runtime ?? {};
  return {
    db: input.db,
    search: input.search,
    configured: new Set<string>(),
    policyFor: (siteId) => readRetrievalPolicy(input.db, siteId, input.env),
    embedderFor: async (siteId): Promise<ChunkEmbedder | null> => {
      const scope = backgroundAiScope({ runtime, env: input.env, siteId, db: input.db });
      const route = await resolveModelRoute(scope, 'document-embedding');
      if (!route) return null;
      const provider = await resolveEmbeddingProvider(scope, 'document-embedding');
      if (!provider) return null;
      return {
        model: provider.model,
        dimensions: provider.dimensions,
        destinationId: route.destinationId,
        embed: (texts) => provider.embed(texts),
      };
    },
  };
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
