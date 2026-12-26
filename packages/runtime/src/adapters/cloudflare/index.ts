import type { RuntimeContext } from '../../interfaces';
import { CloudflareCacheProvider, type KVNamespace } from './cache';
import { CloudflareMembershipFilter } from './membership-filter';
import { CloudflareEdgeCacheProvider } from './edge-cache';
import { CloudflareStorageProvider, type R2Bucket } from './storage';
import { CloudflareDatabaseProvider, type Hyperdrive } from './database';
import { CloudflareSearchProvider } from './search';
import { CloudflareQueueProvider, type CloudflareQueue } from './queue';
import { CloudflareMediaProcessor } from './media';
import { createCloudflareKeyProvider, createCloudflareSigningKeyProvider } from './keys';
import { createCaptchaVerifier } from '../captcha';
import { CloudflareRealtimeProvider, type DurableObjectNamespaceLike } from './realtime';
import { CacheBackedRateLimiter } from '../cache-rate-limiter';
import { MemoryRateLimiter } from '../../memory-rate-limiter';

export { CloudflareRealtimeProvider } from './realtime';
export { CloudflareCacheProvider } from './cache';
export { CloudflareEdgeCacheProvider } from './edge-cache';
export { CloudflareMembershipFilter } from './membership-filter';
export { CloudflarePageviewCounter } from './counter';
export { CloudflareStorageProvider } from './storage';
export { CloudflareDatabaseProvider } from './database';
export { CloudflareSearchProvider } from './search';
export { CloudflareQueueProvider } from './queue';
export { CloudflareMediaProcessor } from './media';
export { createCloudflareKeyProvider, createCloudflareSigningKeyProvider } from './keys';
export { CacheBackedRateLimiter } from '../cache-rate-limiter';

/**
 * Expected Cloudflare Worker environment bindings.
 */
interface CloudflareEnv {
  CONFIG_CACHE: KVNamespace;
  MEDIA: R2Bucket;
  HYPERDRIVE: Hyperdrive;
  /** Optional system-role (BYPASSRLS) Hyperdrive config (B130). */
  HYPERDRIVE_SYSTEM?: Hyperdrive;
  /** Optional read replica (#872). Query caching must be disabled on its config. */
  HYPERDRIVE_READ?: Hyperdrive;
  MEILISEARCH_HOST: string;
  MEILISEARCH_API_KEY: string;
  // Either a pre-built map (legacy) or individual Queue producer bindings
  // (e.g. REALTIME_QUEUE) wired in wrangler.toml. See collectQueues().
  QUEUES?: Record<string, CloudflareQueue>;
  REALTIME_QUEUE?: CloudflareQueue;
  AGENT_RUNS_QUEUE?: CloudflareQueue;
  /** Producer for manual flow runs and async AI chat (logical `flow-runs`, B118). */
  FLOW_RUNS_QUEUE?: CloudflareQueue;
  /** Producer for event and schedule flow runs (logical `flow-events`, B118). */
  FLOW_EVENTS_QUEUE?: CloudflareQueue;
  /** Producer for search index/remove jobs (logical `content-indexing`, B131). */
  CONTENT_INDEXING_QUEUE?: CloudflareQueue;
  /** Producer for ISR revalidation dispatch jobs (logical `revalidation-dispatch`, B131). */
  REVALIDATION_QUEUE?: CloudflareQueue;
  /** Producer for envelope-encryption migration continuations (logical `encryption-envelope-migration`, B131). */
  ENVELOPE_MIGRATION_QUEUE?: CloudflareQueue;
  MEDIA_BASE_URL?: string;
  /** Zone id for global edge purge (#392). Absent → colo-local purge only. */
  CF_PURGE_ZONE_ID?: string;
  /** API token with the `Cache Purge` permission on that zone. */
  CF_PURGE_API_TOKEN?: string;
  /** SiteRoom Durable Object namespace — realtime fan-out hub. */
  SITE_ROOM?: DurableObjectNamespaceLike;
  /** PageviewCounter Durable Object namespace — atomic hot-counter/HLL backend. */
  PAGEVIEW_COUNTER?: DurableObjectNamespaceLike;
  /** MembershipFilter Durable Object namespace — Bloom filter bits (#1183). */
  MEMBERSHIP_FILTER?: DurableObjectNamespaceLike;
}

/**
 * Cloudflare Queue producer bindings are flat env entries (one per queue),
 * not a nested `QUEUES` object. Collect any queue-shaped bindings into the
 * record the QueueProvider expects, keyed by both their binding name and a
 * generic `_health`/`default` alias so callers that don't know the concrete
 * binding name (e.g. the health probe) still resolve a queue.
 */
/** Dedicated producer binding → logical queue name the business code enqueues on. */
const LOGICAL_QUEUE_BINDINGS = [
  ['AGENT_RUNS_QUEUE', 'agent-runs'],
  ['FLOW_RUNS_QUEUE', 'flow-runs'],
  ['FLOW_EVENTS_QUEUE', 'flow-events'],
  ['CONTENT_INDEXING_QUEUE', 'content-indexing'],
  ['REVALIDATION_QUEUE', 'revalidation-dispatch'],
  ['ENVELOPE_MIGRATION_QUEUE', 'encryption-envelope-migration'],
] as const;

function logicalQueues(cfEnv: CloudflareEnv): Record<string, CloudflareQueue> {
  const queues: Record<string, CloudflareQueue> = {};
  for (const [binding, logical] of LOGICAL_QUEUE_BINDINGS) {
    const queue = cfEnv[binding];
    if (queue) queues[logical] = queue;
  }
  return queues;
}

function collectQueues(env: Record<string, unknown>): Record<string, CloudflareQueue> {
  const cfEnv = env as unknown as CloudflareEnv;
  if (cfEnv.QUEUES) return { ...cfEnv.QUEUES, ...logicalQueues(cfEnv) };

  const queues: Record<string, CloudflareQueue> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value && typeof (value as { send?: unknown }).send === 'function') {
      queues[key] = value as CloudflareQueue;
    }
  }

  // Business code addresses logical queues; binding names are platform config.
  Object.assign(queues, logicalQueues(cfEnv));

  // Provide generic aliases pointing at the first available queue so health
  // probes and queue-agnostic callers work without hardcoding a binding name.
  const first = Object.values(queues)[0];
  if (first) {
    queues._health ??= first;
    queues.default ??= first;
  }
  return queues;
}

/**
 * Creates a RuntimeContext configured for Cloudflare Workers.
 *
 * Expects the Worker's `env` bindings to include KV, R2, Hyperdrive,
 * and MeiliSearch configuration.
 */
export function createCloudflareRuntime(env: Record<string, unknown>): RuntimeContext {
  const cfEnv = env as unknown as CloudflareEnv;

  const cache = new CloudflareCacheProvider(cfEnv.CONFIG_CACHE, cfEnv.PAGEVIEW_COUNTER);
  return {
    cache,
    rateLimiter: new CacheBackedRateLimiter(cache, new MemoryRateLimiter()),
    // Global edge purge is opt-in: with no zone credentials the provider still
    // clears the local colo, and everything else expires on `s-maxage` exactly
    // as it did before (#392).
    edgeCache: new CloudflareEdgeCacheProvider(
      typeof cfEnv.CF_PURGE_ZONE_ID === 'string' &&
      cfEnv.CF_PURGE_ZONE_ID.length > 0 &&
      typeof cfEnv.CF_PURGE_API_TOKEN === 'string' &&
      cfEnv.CF_PURGE_API_TOKEN.length > 0
        ? { zoneId: cfEnv.CF_PURGE_ZONE_ID, apiToken: cfEnv.CF_PURGE_API_TOKEN }
        : undefined,
    ),
    storage: new CloudflareStorageProvider(cfEnv.MEDIA),
    database: new CloudflareDatabaseProvider(cfEnv.HYPERDRIVE, cfEnv.HYPERDRIVE_SYSTEM, cfEnv.HYPERDRIVE_READ),
    search: new CloudflareSearchProvider(
      cfEnv.MEILISEARCH_HOST,
      cfEnv.MEILISEARCH_API_KEY,
    ),
    queue: new CloudflareQueueProvider(collectQueues(env)),
    media: new CloudflareMediaProcessor(cfEnv.MEDIA_BASE_URL ?? ''),
    keys: createCloudflareKeyProvider(env),
    signingKeys: createCloudflareSigningKeyProvider(env),
    realtime: new CloudflareRealtimeProvider(cfEnv.SITE_ROOM),
    captcha: createCaptchaVerifier(env, cache),
    ...(cfEnv.MEMBERSHIP_FILTER
      ? { membershipFilter: new CloudflareMembershipFilter(cfEnv.MEMBERSHIP_FILTER) }
      : {}),
    runtime: 'cloudflare',
  };
}
