import { Hono, type Context } from 'hono';
import type { RealtimeTransportStatus, RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { canReadObservabilityDetail } from './metrics';
import {
  getCacheOperationalStatus,
  markCacheConnectivityProbeFailed,
  markCacheConnectivityProbeSucceeded,
} from '../services/cache-observability';
import { readPullHealth, type ReleasePullHealth } from '../modules/release-flags/pull-status';
import { checkReadReplica } from '../services/read-routing';
import type { ReplicaState } from '../services/replica-probe';
import { manifestUrlAllowed, releaseEnvFromRecord } from '../modules/release-flags/service';

type ServiceStatus = 'healthy' | 'unhealthy';
type CacheServiceStatus = 'healthy' | 'degraded' | 'unhealthy';
type OverallStatus = 'healthy' | 'degraded';
type ServiceName = keyof HealthResponse['services'];

export interface HealthResponse {
  status: OverallStatus;
  services: {
    database: ServiceStatus;
    cache: CacheServiceStatus;
    search: ServiceStatus;
    storage: ServiceStatus;
    queue: ServiceStatus;
  };
  /**
   * Release-manifest pull channel (#897). Informational: a failing pull keeps
   * the accepted manifest in force, so it never degrades `status`.
   */
  releaseManifest: ReleaseManifestHealth;
  /**
   * Realtime cross-replica transport (#354), when the runtime reports one
   * (Docker). Informational: a disconnected transport (Redis or Postgres) marks the overall
   * status `degraded` but not unready — sessions on this replica still get
   * their events; only cross-replica delivery is down.
   */
  realtime?: RealtimeTransportStatus;
  /**
   * The read replica (#931), checked by `/health` only. A replica that cannot
   * be used makes `status` degraded but never fails `/health/ready`: reads fall
   * back to the primary. Absent when none is configured.
   */
  readReplica?: ReadReplicaHealth;
  /** Where this process runs: `LUMIBASE_REGION`, and the data centre on Workers. */
  region: { name: string | null; colo: string | null };
}

export interface ReadReplicaHealth {
  state: ReplicaState;
  lagMs: number | null;
  checkedAt: string;
}

function regionOf(c: Context<AppEnv>): HealthResponse['region'] {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const colo = (c.req.raw as { cf?: { colo?: unknown } }).cf?.colo;
  return {
    name: (c.env?.LUMIBASE_REGION ?? proc.LUMIBASE_REGION)?.trim() || null,
    colo: typeof colo === 'string' ? colo : null,
  };
}

async function readReplicaHealth(c: Context<AppEnv>): Promise<ReadReplicaHealth | undefined> {
  const status = await checkReadReplica(c);
  return status
    ? { state: status.state, lagMs: status.lagMs, checkedAt: new Date(status.checkedAt).toISOString() }
    : undefined;
}

export interface ReleaseManifestHealth extends ReleasePullHealth {
  /**
   * `not-configured` (no LUMIBASE_RELEASE_MANIFEST_URL), `pending` (no attempt
   * recorded yet), `ok` (last attempt succeeded), `failing` (one or more
   * consecutive failures).
   */
  pull: 'not-configured' | 'pending' | 'ok' | 'failing';
}

async function releaseManifestHealth(c: Context<AppEnv>, runtime: RuntimeContext): Promise<ReleaseManifestHealth> {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const env = releaseEnvFromRecord({ ...proc, ...((c.env ?? {}) as unknown as Record<string, unknown>) });
  const history = await readPullHealth(runtime.cache);
  const pull = !manifestUrlAllowed(env.LUMIBASE_RELEASE_MANIFEST_URL)
    ? 'not-configured'
    : !history.lastAttemptAt
      ? 'pending'
      : history.consecutiveFailures > 0
        ? 'failing'
        : 'ok';
  return { pull, ...history };
}

/**
 * Health check route.
 *
 * Cache probe returns `healthy` / `degraded` / `unhealthy` based on
 * connectivity plus a 60s operational error-rate window (>50% errors →
 * degraded). `/health/ready` returns 503 when cache is degraded or down.
 */
export const healthRouter = new Hono<AppEnv>();

const HEALTH_PROBE_TIMEOUT_MS = 750;

/**
 * Budget for probes of dependencies that may sit across a network hop: the
 * database, the queue and the search engine. Meilisearch is often a separate
 * host (on Cloudflare it is reached over the public internet, and in the
 * Enterprise deployment through a Cloudflare Tunnel), where a healthy
 * `/indexes/_health/stats` round trip regularly takes 0.5–1.7 s. At 750 ms
 * those slow-but-alive answers were reported as `unhealthy` and made
 * `/health/ready` flap to 503. Matching the database budget keeps the
 * endpoint's worst-case latency unchanged (the probes run in parallel).
 */
const REMOTE_PROBE_TIMEOUT_MS = 3000;

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('health probe timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function probeService(
  check: () => Promise<boolean>,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<ServiceStatus> {
  try {
    return (await withTimeout(check(), timeoutMs)) ? 'healthy' : 'unhealthy';
  } catch {
    return 'unhealthy';
  }
}

async function probeCache(runtime: RuntimeContext): Promise<CacheServiceStatus> {
  try {
    const healthKey = '__lumibase_health_check__';
    await runtime.cache.set(healthKey, JSON.stringify('ok'), { ttl: 60 });
    const val = await runtime.cache.get(healthKey);
    if (val === null) {
      markCacheConnectivityProbeFailed();
      return 'unhealthy';
    }
    markCacheConnectivityProbeSucceeded();
  } catch {
    markCacheConnectivityProbeFailed();
    return 'unhealthy';
  }

  const operational = getCacheOperationalStatus();
  if (operational === 'down') return 'unhealthy';
  if (operational === 'degraded') return 'degraded';
  return 'healthy';
}

/**
 * @param opts.replica  also check the read replica. Not for readiness: a dead
 *   replica would add its timeouts to a probe it must not influence.
 */
export async function collectHealth(
  c: Context<AppEnv>,
  opts: { replica?: boolean } = {},
): Promise<HealthResponse> {
  const runtime = c.get('runtime');

  const [database, cache, search, storage, queue, readReplica] = await Promise.all([
    probeService(async () => {
      // Probe the app connection (the request path) and, when a dedicated
      // one is configured, the system connection that workers and system
      // routes use (B130). Either failing marks the database unhealthy.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sql = runtime.database.getConnection() as any;
      await sql`SELECT 1`;
      if (runtime.database.hasSystemConnection?.()) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const system = runtime.database.getSystemConnection() as any;
        await system`SELECT 1`;
      }
      return true;
    }, REMOTE_PROBE_TIMEOUT_MS),
    probeCache(runtime),
    probeService(async () => {
      try {
        await runtime.search.getIndex('_health');
        return true;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return message.includes('index_not_found') || message.includes('not found');
      }
    }, REMOTE_PROBE_TIMEOUT_MS),
    probeService(async () => {
      await runtime.storage.list('__health__');
      return true;
    }),
    probeService(async () => {
      const jobId = await runtime.queue.enqueue(
        '_health',
        'health_check',
        { ts: Date.now() },
        { attempts: 1 },
      );
      return Boolean(jobId);
    }, REMOTE_PROBE_TIMEOUT_MS),
    opts.replica ? readReplicaHealth(c) : undefined,
  ]);

  const results: HealthResponse['services'] = {
    database,
    cache,
    search,
    storage,
    queue,
  };

  const cacheBlocksReady = cache === 'unhealthy' || cache === 'degraded';
  const otherUnhealthy = Object.entries(results)
    .filter(([name]) => name !== 'cache')
    .some(([, status]) => status === 'unhealthy');

  let realtime: RealtimeTransportStatus | undefined;
  try {
    realtime = runtime.realtime?.transportStatus?.();
  } catch {
    realtime = undefined;
  }
  const realtimeDown = !!realtime && realtime.transport !== 'in-process' && realtime.state === 'disconnected';

  const response: HealthResponse = {
    status: cacheBlocksReady || otherUnhealthy || realtimeDown || (readReplica && readReplica.state !== 'healthy') ? 'degraded' : 'healthy',
    services: results,
    releaseManifest: await releaseManifestHealth(c, runtime),
    ...(readReplica ? { readReplica } : {}),
    region: regionOf(c),
  };
  if (realtime) response.realtime = realtime;

  return response;
}

/** Strip the per-subsystem detail unless the caller is trusted. */
function shapeHealth(c: Context<AppEnv>, full: HealthResponse): HealthResponse | { status: OverallStatus } {
  if (canReadObservabilityDetail(c.env, c.req.header('authorization'))) {
    return full;
  }
  return { status: full.status };
}

function isReady(response: HealthResponse): boolean {
  return response.services.cache !== 'degraded' && response.services.cache !== 'unhealthy'
    && Object.entries(response.services)
      .filter(([name]) => name !== 'cache')
      .every(([, status]) => status === 'healthy');
}

healthRouter.get('/', async (c) => c.json(shapeHealth(c, await collectHealth(c, { replica: true })), 200));

/**
 * Liveness: the process is up and answering HTTP. Probes no dependency, so it
 * answers in milliseconds even while PostgreSQL, Redis or S3 are unreachable.
 * `/` waits up to 3 s on the database and queue probes when they are down,
 * which is longer than a liveness/HEALTHCHECK timeout: an orchestrator would
 * restart (or mark unhealthy) a healthy process because a dependency is out.
 * Dependency state belongs to readiness (`/ready`), not to liveness.
 */
healthRouter.get('/live', (c) => c.json({ status: 'ok' as const }, 200));

healthRouter.get('/ready', async (c) => {
  const response = await collectHealth(c);
  return c.json(shapeHealth(c, response), isReady(response) ? 200 : 503);
});
