import type { QueueProvider } from '@lumibase/runtime';
import { z } from 'zod';
import { ackHealthProbes, openWorkerQueueResources } from './cloudflare-queue-common';
import type { Bindings } from './env';
import {
  CONTENT_INDEXING_QUEUE,
  makeConfiguredSet,
  registerContentIndexingWorker,
  RETRIEVAL_RECONCILE_JOB,
  type RetrievalReconcileJob,
  type SearchIndexJob,
  type SearchRemoveJob,
} from './services/content-indexing-worker';
import { MAX_RECONCILE_BATCH } from './services/retrieval-index';
import { retrievalEngine, retrievalIndexEnabled, retrievalIndexerFor } from './services/retrieval-indexer';
import {
  REVALIDATION_DISPATCH_QUEUE,
  registerRevalidationWorker,
  type RevalidationDispatchJob,
} from './services/content-invalidation';

/** Retrieval chunk-index settings already applied in this isolate. */
const configuredRetrievalIndexes = new Set<string>();

/**
 * Cloudflare Workers consumers for the content side-effect queues (B131).
 *
 * `ItemService` enqueues `search:index` / `search:remove` on `content-indexing`
 * and `dispatchItemRevalidation` enqueues `dispatch` on `revalidation-dispatch`
 * after every write. Docker/Node consumes both in `serve.ts`. Before B131 the
 * Worker had neither a producer binding nor a consumer, so the enqueue threw,
 * the error was logged and swallowed, and on Workers the search index and the
 * ISR revalidation targets never saw a content change.
 *
 * Same pattern as `cloudflare-flow-queue.ts`: each batch registers the SAME
 * handler `serve.ts` registers and feeds each message through `handleMessage`,
 * so the processing code is shared by construction.
 *
 * Tenant: every job carries its `siteId`; the index name is
 * `{siteId}__{collection}` and the revalidation targets are read per site, as
 * on Docker. Workers-only: never import from serve.ts.
 */

const id = z.string().min(1);

const searchIndexData = z.object({
  siteId: id, collection: id, id,
  data: z.record(z.string(), z.unknown()),
  dataHash: z.string().min(1).optional(),
  envelope: z.boolean().optional(),
  retrievalBatched: z.boolean().optional(),
}) satisfies z.ZodType<SearchIndexJob>;
const searchRemoveData = z.object({ siteId: id, collection: id, id }) satisfies z.ZodType<SearchRemoveJob>;
const retrievalReconcileData = z.object({
  siteId: id, collection: id, ids: z.array(id).min(1).max(MAX_RECONCILE_BATCH),
  // Deferral number: without it a refused chain on Workers would never stop.
  attempt: z.number().int().min(1).max(100).optional(),
  notBefore: z.number().int().min(0).optional(),
  waits: z.number().int().min(0).max(100).optional(),
}) satisfies z.ZodType<RetrievalReconcileJob>;
const contentIndexingMessage = z.discriminatedUnion('jobName', [
  z.object({ id, jobName: z.literal('search:index'), data: searchIndexData }),
  z.object({ id, jobName: z.literal('search:remove'), data: searchRemoveData }),
  z.object({ id, jobName: z.literal(RETRIEVAL_RECONCILE_JOB), data: retrievalReconcileData }),
]);

const revalidationData = z.object({ siteId: id, collection: id }) satisfies z.ZodType<RevalidationDispatchJob>;
const revalidationMessage = z.object({ id, jobName: z.literal('dispatch'), data: revalidationData });

/**
 * Index names this isolate has already configured. Module scope because the
 * consumer registers per batch; a per-batch set re-applied the index settings
 * on every batch (#863). Index names are `{siteId}__{collection}`, so one set
 * is tenant-safe, and an isolate restart only costs one redundant settings call.
 */
const configuredIndexes = makeConfiguredSet();

type MessageHandlingQueue = QueueProvider & {
  handleMessage(queueName: string, body: { id: string; jobName: string; data: unknown }): Promise<void>;
};

function canHandleMessages(queue: QueueProvider): queue is MessageHandlingQueue {
  return typeof (queue as { handleMessage?: unknown }).handleMessage === 'function';
}

async function drain(
  batch: MessageBatch<unknown>,
  messages: readonly Message<unknown>[],
  queue: MessageHandlingQueue,
  logical: string,
  schema: z.ZodType<{ id: string; jobName: string; data: unknown }>,
  tag: string,
): Promise<void> {
  for (const message of messages) {
    try {
      const job = schema.parse(message.body);
      await queue.handleMessage(logical, job);
      message.ack();
    } catch {
      // Never log bodies: an index job carries the item's field values.
      // Poison jobs exhaust bounded retries into the configured DLQ.
      console.error(`[${tag}] message failed`, { queue: batch.queue, messageId: message.id });
      message.retry({ delaySeconds: 30 });
    }
  }
}

/** `content-indexing`: `search:index` / `search:remove` for the tenant search index. */
export async function processCloudflareContentIndexingQueue(
  batch: MessageBatch<unknown>,
  env: Bindings,
): Promise<void> {
  const messages = ackHealthProbes(batch.messages);
  if (messages.length === 0) return;
  // Search is optional. Without a Meilisearch host there is no index to keep in
  // step, so ack instead of retrying every write into the DLQ.
  const bindings = env as unknown as Record<string, unknown>;
  const pgvectorRetrieval = retrievalIndexEnabled(bindings) && retrievalEngine(bindings) === 'pgvector';
  if (!env.MEILISEARCH_HOST && !pgvectorRetrieval) {
    for (const message of messages) message.ack();
    return;
  }
  // The item row is re-read before a snapshot is applied (#857), so a retried
  // job can never resurrect a deleted item or overwrite a newer version.
  const { db, runtime, tenantGate } = openWorkerQueueResources(env, 'Content indexing queue');
  const queue = runtime.queue;
  // Infra misconfiguration: throw before claiming anything so Cloudflare retries the batch.
  if (!canHandleMessages(queue)) throw new Error('Content indexing queue requires the Cloudflare queue provider.');
  registerContentIndexingWorker(
    {
      db,
      // The provider exists even without a host; only use it when one is configured.
      search: env.MEILISEARCH_HOST ? runtime.search : undefined,
      queue,
      tenantGate,
      // Retrieval chunk index (ADR-016), opt-in with LUMIBASE_RETRIEVAL_INDEX.
      ...((() => {
        const retrieval = retrievalIndexerFor({
          db, search: env.MEILISEARCH_HOST ? runtime.search : undefined, env: bindings, runtime,
          configured: configuredRetrievalIndexes,
        });
        return retrieval ? { retrieval } : {};
      })()),
    },
    { configured: configuredIndexes },
  );
  await drain(batch, messages, queue, CONTENT_INDEXING_QUEUE, contentIndexingMessage, 'content-indexing-queue');
}

/** `revalidation-dispatch`: POST the site's ISR revalidation targets for a changed collection. */
export async function processCloudflareRevalidationQueue(
  batch: MessageBatch<unknown>,
  env: Bindings,
): Promise<void> {
  const messages = ackHealthProbes(batch.messages);
  if (messages.length === 0) return;
  const { db, runtime, tenantGate } = openWorkerQueueResources(env, 'Revalidation queue');
  const queue = runtime.queue;
  if (!canHandleMessages(queue)) throw new Error('Revalidation queue requires the Cloudflare queue provider.');
  registerRevalidationWorker({ db, queue, tenantGate });
  await drain(batch, messages, queue, REVALIDATION_DISPATCH_QUEUE, revalidationMessage, 'revalidation-queue');
}
