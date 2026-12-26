import Redis from 'ioredis';
import type { RuntimeContext } from '../../interfaces';
import { RedisCacheProvider } from './cache';
import { RedisMembershipFilter } from './membership-filter';
import { NoOpEdgeCacheProvider } from './edge-cache';
import { S3StorageProvider, s3StorageConfigFromEnv } from './storage';
import { PostgresDatabaseProvider } from './database';
import { MeiliSearchProvider } from './search';
import { BullMQProvider } from './queue';
import { ImgproxyMediaProcessor } from './media';
import { createDockerKeyProvider, createDockerSigningKeyProvider } from './keys';
import { DockerRealtimeProvider, getSharedRealtimeHub } from './realtime';
import { RedisRateLimiter } from '../redis-rate-limiter';
import { clamdFromEnv } from './clamd';
import { createCaptchaVerifier } from '../captcha';

export {
  DockerRealtimeProvider,
  InProcessRealtimeHub,
  getSharedRealtimeHub,
} from './realtime';
export type {
  RealtimeEnvelope,
  RealtimeEnvelopeKind,
  RealtimeTransport,
  RealtimeTransportSink,
  PeerMessageHandler,
  SiteReadyInfo,
} from './realtime';
export {
  RedisRealtimeTransport,
  createRedisRealtimeTransport,
  realtimeRetryDelay,
  DEFAULT_REALTIME_CHANNEL_PREFIX,
  DEFAULT_REALTIME_MAX_MESSAGE_BYTES,
} from './realtime-redis';
export type { RealtimePubSubClient, RedisRealtimeTransportOptions } from './realtime-redis';
export {
  PostgresRealtimeTransport,
  pgRealtimeRetryDelay,
  PG_NOTIFY_MAX_INLINE_BYTES,
  PG_RELAY_TTL_SECONDS,
} from './realtime-postgres';
export type { PostgresRealtimeTransportOptions } from './realtime-postgres';
export { createRealtimeTransportFromEnv, realtimeDatabaseUrl } from './realtime-transport';
export type { RealtimeTransportEnvOptions } from './realtime-transport';
export { RedisCacheProvider } from './cache';
export { RedisMembershipFilter } from './membership-filter';
export { NoOpEdgeCacheProvider } from './edge-cache';
export { S3StorageProvider, s3StorageConfigFromEnv, DEFAULT_S3_REGION } from './storage';
export type { S3StorageConfig } from './storage';
export { PostgresDatabaseProvider } from './database';
export { MeiliSearchProvider } from './search';
export { BullMQProvider } from './queue';
export { ImgproxyMediaProcessor } from './media';
export { createDockerKeyProvider, createDockerSigningKeyProvider } from './keys';
export { RedisRateLimiter } from '../redis-rate-limiter';
export { NodeClamdClient, clamdFromEnv } from './clamd';
export { createNodePinnedTransport, pinnedFetch } from './pinned-fetch';

/** A whole number of at least 1, or `undefined` (the caller's default). */
function positiveInt(raw: unknown): number | undefined {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * Creates a RuntimeContext configured for Docker/Node.js environments.
 *
 * Reads connection details from environment variables and instantiates
 * Redis, S3/MinIO, PostgreSQL, MeiliSearch, BullMQ, and Imgproxy adapters.
 */
export function createDockerRuntime(env: Record<string, unknown>): RuntimeContext {
  const redisUrl = (env.REDIS_URL as string) || 'redis://localhost:6379';
  const databaseUrl = (env.DATABASE_URL as string) || '';
  const s3Config = s3StorageConfigFromEnv(env);
  const meiliHost = (env.MEILISEARCH_HOST as string) || 'http://localhost:7700';
  const meiliKey = (env.MEILISEARCH_API_KEY as string) || undefined;
  const imgproxyUrl = (env.IMGPROXY_URL as string) || 'http://localhost:8080';
  const imgproxyKey = (env.IMGPROXY_KEY as string) || '';
  const imgproxySalt = (env.IMGPROXY_SALT as string) || '';

  // Shared Redis connection for cache and queue.
  // maxRetriesPerRequest:0 + enableOfflineQueue:false ensures that when Redis
  // is unreachable (e.g. Wrangler sandbox blocks TCP connections to localhost),
  // operations fail immediately instead of hanging for ~10 s across 20 retries.
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    lazyConnect: true,
  });
  // Prevent unhandled 'error' events from crashing the process/worker when
  // Redis is temporarily unavailable; errors are handled per-operation in
  // RedisCacheProvider and BullMQProvider.
  redis.on('error', () => {/* intentionally silent — handled per-operation */});

  const cache = new RedisCacheProvider(redis);
  return {
    cache,
    rateLimiter: new RedisRateLimiter(redis),
    edgeCache: new NoOpEdgeCacheProvider(),
    storage: new S3StorageProvider(s3Config),
    database: new PostgresDatabaseProvider(databaseUrl, (env.DATABASE_SYSTEM_URL as string) || undefined, {
      url: (env.DATABASE_READ_URL as string) || undefined,
      max: positiveInt(env.DATABASE_READ_POOL_MAX),
    }),
    search: new MeiliSearchProvider(meiliHost, meiliKey),
    queue: new BullMQProvider(redis),
    media: new ImgproxyMediaProcessor(
      imgproxyUrl,
      imgproxyKey,
      imgproxySalt,
      `${s3Config.endpoint}/${s3Config.bucket}`,
    ),
    keys: createDockerKeyProvider(env),
    signingKeys: createDockerSigningKeyProvider(env),
    clamd: clamdFromEnv(env),
    realtime: new DockerRealtimeProvider(getSharedRealtimeHub()),
    captcha: createCaptchaVerifier(env, cache),
    // Reports itself unavailable on a Redis without the Bloom commands (Redis 7).
    membershipFilter: new RedisMembershipFilter(redis),
    runtime: 'docker',
  };
}
