import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { healthRouter } from '../health';

function buildApp(options?: {
  unhealthy?: boolean;
  system?: 'up' | 'down';
  cacheValues?: Record<string, string>;
  realtimeState?: 'connected' | 'disconnected';
  realtimeTransport?: 'redis' | 'postgres' | 'in-process';
  /** Delay before the search probe answers; `'hang'` never answers. */
  searchDelayMs?: number | 'hang';
  /** `unknown`: a provider that cannot tell. */
  queue?: 'down' | 'unknown';
  enqueue?: () => Promise<string>;
}) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', {
      runtime: 'docker',
      database: {
        getConnection: () => async () => {
          if (options?.unhealthy) throw new Error('db down');
          return [{ ok: 1 }];
        },
        hasSystemConnection: () => options?.system !== undefined,
        getSystemConnection: () => async () => {
          if (options?.system === 'down') throw new Error('system db down');
          return [{ ok: 1 }];
        },
        close: async () => {},
      },
      cache: {
        get: async (key: string) => (options?.unhealthy ? null : (options?.cacheValues?.[key] ?? 'ok')),
        set: async () => {},
        delete: async () => {},
      },
      search: {
        getIndex: async () => {
          if (options?.searchDelayMs === 'hang') await new Promise(() => {});
          if (typeof options?.searchDelayMs === 'number') {
            await new Promise((resolve) => setTimeout(resolve, options.searchDelayMs as number));
          }
          if (options?.unhealthy) throw new Error('connection refused');
          throw new Error('index_not_found');
        },
      },
      storage: {
        list: async () => {
          if (options?.unhealthy) throw new Error('storage down');
          return [];
        },
      },
      queue: {
        enqueue: options?.enqueue ?? (async () => 'job_1'),
        ...(options?.queue === 'unknown' ? {} : { ping: async () => !options?.unhealthy && options?.queue !== 'down' }),
      },
      ...(options?.realtimeState
        ? {
            realtime: {
              isAvailable: () => true,
              publish: async () => {},
              transportStatus: () => ({
                transport: options.realtimeTransport ?? 'redis',
                state: options.realtimeState,
                nodeId: 'node-a',
                publishedRemote: 0,
                receivedRemote: 0,
                droppedPublishes: 0,
                rejectedMessages: 0,
              }),
            },
          }
        : {}),
    } as never);
    await next();
  });
  app.route('/health', healthRouter);
  return app;
}

function buildAppWithEnv(
  env: Record<string, string>,
  options?: { unhealthy?: boolean; cacheValues?: Record<string, string> },
) {
  const app = buildApp(options);
  // Layer a middleware that populates c.env (Workers-style bindings). The
  // healthy-runtime middleware from buildApp runs first via app.use, so both are
  // present by the time the route executes.
  const wrapped = new Hono<AppEnv>();
  wrapped.use('*', async (c, next) => {
    c.env = { ...(c.env ?? {}), ...env } as AppEnv['Bindings'];
    await next();
  });
  wrapped.route('/', app);
  return wrapped;
}

describe('health routes', () => {
  it('keeps /health as a 200 degraded-info endpoint', async () => {
    const res = await buildApp({ unhealthy: true }).request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'degraded' });
  });

  it('exposes /health/ready with a 503 when dependencies are degraded', async () => {
    const res = await buildApp({ unhealthy: true }).request('/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: 'degraded' });
  });

  it('returns 200 from /health/ready when all probes are healthy', async () => {
    const res = await buildApp().request('/health/ready');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'healthy' });
  });

  it('never adds a job, whether or not the queue can be pinged', async () => {
    const enqueue = vi.fn(async () => 'job');
    for (const app of [buildApp({ enqueue }), buildApp({ enqueue, queue: 'unknown' })]) {
      for (let i = 0; i < 50; i++) expect((await app.request('/health/ready')).status).toBe(200);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a queue that does not answer makes the instance not ready', async () => {
    const res = await buildApp({ queue: 'down' }).request('/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ services: { queue: 'unhealthy', database: 'healthy' } });
  });

  it('hides per-subsystem detail from anonymous callers when a token is configured', async () => {
    const app = buildAppWithEnv({ METRICS_TOKEN: 'sekret' });
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ status: 'healthy' });
    expect(body.services).toBeUndefined();
  });

  it('reveals per-subsystem detail to a caller with the observability token', async () => {
    const app = buildAppWithEnv({ METRICS_TOKEN: 'sekret' });
    const res = await app.request('/health', {
      headers: { authorization: 'Bearer sekret' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; services?: Record<string, string> };
    expect(body.status).toBe('healthy');
    expect(body.services).toMatchObject({ database: 'healthy' });
  });

  it('reports the release-manifest pull to trusted callers without degrading health (#897)', async () => {
    const history = {
      lastAttemptAt: '2026-11-19T10:05:00.000Z',
      lastSuccessAt: '2026-11-19T10:00:00.000Z',
      acceptedIssuedAt: '2026-11-19T09:59:59.000Z',
      consecutiveFailures: 1,
      lastError: 'HTTP_503',
    };
    const app = buildAppWithEnv(
      { METRICS_TOKEN: 'sekret', LUMIBASE_RELEASE_MANIFEST_URL: 'https://releases.example.test/flags/x.json' },
      { cacheValues: { 'release-flags:pull-status': JSON.stringify(history) } },
    );
    const res = await app.request('/health', { headers: { authorization: 'Bearer sekret' } });
    const body = (await res.json()) as { status: string; releaseManifest?: Record<string, unknown> };
    expect(body.status).toBe('healthy');
    expect(body.releaseManifest).toEqual({ pull: 'failing', ...history });

    const anonymous = (await (await app.request('/health')).json()) as Record<string, unknown>;
    expect(anonymous.releaseManifest).toBeUndefined();
  });

  it('reports the pull as not configured without LUMIBASE_RELEASE_MANIFEST_URL', async () => {
    const app = buildAppWithEnv({ METRICS_TOKEN: 'sekret' });
    const res = await app.request('/health', { headers: { authorization: 'Bearer sekret' } });
    const body = (await res.json()) as { releaseManifest?: { pull: string; consecutiveFailures: number } };
    expect(body.releaseManifest).toMatchObject({ pull: 'not-configured', consecutiveFailures: 0 });
  });

  it('denies detail to a caller with a wrong token', async () => {
    const app = buildAppWithEnv({ METRICS_TOKEN: 'sekret' });
    const res = await app.request('/health', {
      headers: { authorization: 'Bearer nope' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.services).toBeUndefined();
  });

  it('probes a dedicated system connection too (B130): healthy when both answer', async () => {
    const res = await buildApp({ system: 'up' }).request('/health/ready');
    expect(res.status).toBe(200);
  });

  it('reports the database unhealthy when the system connection fails (B130)', async () => {
    const res = await buildApp({ system: 'down' }).request('/health/ready');
    expect(res.status).toBe(503);
  });

  it('reports the realtime transport (#354); a Redis outage degrades /health but not readiness', async () => {
    const up = await buildApp({ realtimeState: 'connected' }).request('/health/ready');
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({ status: 'healthy', realtime: { transport: 'redis', state: 'connected' } });

    const down = await buildApp({ realtimeState: 'disconnected' }).request('/health/ready');
    // Sessions on this replica still get events: stay in rotation, say degraded.
    expect(down.status).toBe(200);
    expect(await down.json()).toMatchObject({ status: 'degraded', realtime: { state: 'disconnected' } });
  });

  it('a disconnected Postgres realtime transport degrades too; the in-process hub never does', async () => {
    const down = await buildApp({ realtimeState: 'disconnected', realtimeTransport: 'postgres' }).request('/health/ready');
    expect(down.status).toBe(200);
    expect(await down.json()).toMatchObject({ status: 'degraded', realtime: { transport: 'postgres', state: 'disconnected' } });

    const local = await buildApp({ realtimeState: 'disconnected', realtimeTransport: 'in-process' }).request('/health');
    expect(await local.json()).toMatchObject({ status: 'healthy' });
  });

  it('omits the realtime field when the runtime reports no transport', async () => {
    const res = await buildApp().request('/health');
    expect(await res.json()).not.toHaveProperty('realtime');
  });

  it('answers /health/live at once without touching any dependency', async () => {
    // A runtime whose every dependency call throws if reached: liveness must
    // not depend on them (a down database used to keep the container
    // HEALTHCHECK and the Kubernetes liveness probe waiting ~3 s per probe).
    const touched: string[] = [];
    const trap = (name: string) => () => {
      touched.push(name);
      return new Promise<never>(() => {});
    };
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('runtime', {
        runtime: 'docker',
        database: { getConnection: () => trap('database')(), close: async () => {} },
        cache: { get: trap('cache'), set: trap('cache'), delete: trap('cache') },
        search: { getIndex: trap('search') },
        storage: { list: trap('storage') },
        queue: { enqueue: trap('queue') },
      } as never);
      await next();
    });
    app.route('/health', healthRouter);

    const started = Date.now();
    const res = await app.request('/health/live');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(Date.now() - started).toBeLessThan(200);
    expect(touched).toEqual([]);
  });

  describe('search probe budget (slow remote Meilisearch)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function readyAfter(app: ReturnType<typeof buildApp>, ms: number) {
      const pending = app.request('/health/ready');
      await vi.advanceTimersByTimeAsync(ms);
      return pending;
    }

    it('keeps readiness at 200 when search answers slowly but answers (1.5 s over a tunnel)', async () => {
      vi.useFakeTimers();
      const res = await readyAfter(buildApp({ searchDelayMs: 1500 }), 1500);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'healthy' });
    });

    it('still marks search unhealthy and readiness 503 when search never answers', async () => {
      vi.useFakeTimers();
      const res = await readyAfter(buildApp({ searchDelayMs: 'hang' }), 3000);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ status: 'degraded' });
    });

    it('/health/live answers without waiting on a hung search probe', async () => {
      vi.useFakeTimers();
      const res = await buildApp({ searchDelayMs: 'hang' }).request('/health/live');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
    });
  });
});
