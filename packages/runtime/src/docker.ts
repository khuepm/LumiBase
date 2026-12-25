// @lumibase/runtime/docker — Docker/Node.js adapters.
//
// Deliberately NOT re-exported from the package root: this subtree imports
// `bullmq`, `ioredis`, `@aws-sdk/client-s3`, `meilisearch` and Node built-ins as
// value imports. Pulling it into the Cloudflare Worker bundle broke Worker
// startup outright (see the note at the top of `./index.ts`), so the Worker path
// must never reach this file.
//
// Import it from Node entry points only (`apps/cms/src/serve.ts`, CLI scripts),
// or through an `await import()` on a branch that cannot execute under Workers.
export {
  createDockerRuntime,
  createDockerKeyProvider,
  createDockerSigningKeyProvider,
  DockerRealtimeProvider,
  InProcessRealtimeHub,
  getSharedRealtimeHub,
  RedisRealtimeTransport,
  PostgresRealtimeTransport,
  PG_NOTIFY_MAX_INLINE_BYTES,
  createRealtimeTransportFromEnv,
  NoOpEdgeCacheProvider,
  RedisCacheProvider,
  S3StorageProvider,
  PostgresDatabaseProvider,
  MeiliSearchProvider,
  RedisMembershipFilter,
  BullMQProvider,
  ImgproxyMediaProcessor,
  NodeClamdClient,
  clamdFromEnv,
  createNodePinnedTransport,
  pinnedFetch,
} from './adapters/docker';
export type {
  RealtimeEnvelope,
  RealtimeTransport,
  RealtimeTransportSink,
  RealtimePubSubClient,
  RealtimeTransportEnvOptions,
  PostgresRealtimeTransportOptions,
  PeerMessageHandler,
  SiteReadyInfo,
} from './adapters/docker';
