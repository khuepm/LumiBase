/**
 * Request wiring for governed retrieval (ADR-016).
 *
 * Retrieval is available when the deployment opted in
 * (`LUMIBASE_RETRIEVAL_INDEX`) and has a search engine. The service is built
 * lazily, once per request, with the request's ItemService and
 * PermissionService — the same authorization the items API applies.
 */

import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { aiScopeFor } from './ai-provider-resolution';
import type { ListItemsParams } from './item-service';
import { itemServiceForRequest, permissionServiceForRequest } from './item-service-factory';
import { retrievalEngine, retrievalIndexEnabled } from './retrieval-indexer';
import { PgVectorStore } from './retrieval-vector-store';
import { readRetrievalPolicy } from './retrieval-policy';
import { RetrievalService } from './retrieval-service';

export function retrievalServiceForRequest(c: Context<AppEnv>): () => Promise<RetrievalService | null> {
  let built: Promise<RetrievalService | null> | undefined;
  return () => {
    built ??= (async () => {
      const env = (c.env ?? {}) as unknown as Record<string, unknown>;
      const search = c.get('runtime')?.search;
      if (!retrievalIndexEnabled(env)) return null;
      const pgvector = retrievalEngine(env) === 'pgvector';
      if (!pgvector && !search) return null;
      const db = c.get('db');
      const siteId = c.get('siteId');
      const itemService = itemServiceForRequest(c);
      const permissions = permissionServiceForRequest(c);
      return new RetrievalService({
        db,
        siteId,
        ...(pgvector ? { vectorStore: new PgVectorStore(db) } : { search }),
        items: { list: (collection, params) => itemService.list(collection, params as ListItemsParams) },
        permissions: { canAccess: (collection, action) => permissions.canAccess(collection, action) },
        policy: await readRetrievalPolicy(db, siteId, env),
        ai: aiScopeFor(c),
      });
    })();
    return built;
  };
}
