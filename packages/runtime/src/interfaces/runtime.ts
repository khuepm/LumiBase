import type { CacheProvider } from './cache';
import type { EdgeCacheProvider } from './edge-cache';
import type { StorageProvider } from './storage';
import type { DatabaseProvider } from './database';
import type { SearchProvider } from './search';
import type { QueueProvider } from './queue';
import type { MediaProcessor } from './media';
import type { KeyProvider } from './keys';
import type { SigningKeyProvider } from './signing-keys';
import type { RealtimeProvider } from './realtime';
import type { RateLimiterProvider } from './rate-limiter';
import type { ClamdClient } from './clamd';
import type { MembershipFilterProvider } from './membership-filter';
import type { CaptchaVerifier } from './captcha';

export interface RuntimeContext {
  cache: CacheProvider;
  /** Distributed fixed-window rate limiter (Redis / cache.increment / memory). */
  rateLimiter: RateLimiterProvider;
  edgeCache: EdgeCacheProvider;
  storage: StorageProvider;
  database: DatabaseProvider;
  search: SearchProvider;
  queue: QueueProvider;
  media: MediaProcessor;
  keys: KeyProvider;
  /**
   * Asymmetric token-signing keys. Optional so an existing custom runtime keeps
   * compiling; absent means the same as none configured.
   */
  signingKeys?: SigningKeyProvider;
  realtime: RealtimeProvider;
  /** Native ClamAV client; Docker only, when `CLAMD_HOST` is configured (#707). */
  clamd?: ClamdClient;
  /**
   * Bloom-filter membership (#1183). Optional: detect with
   * `hasMembershipFilter(runtime)` and fall back to the database.
   */
  membershipFilter?: MembershipFilterProvider;
  /**
   * Captcha verification for public auth endpoints (#1261). Optional
   * so an existing custom runtime keeps compiling; absent means a site that
   * turns captcha on is treated as if the provider were down (its failure
   * policy applies).
   */
  captcha?: CaptchaVerifier;
  runtime: 'cloudflare' | 'docker';
}
