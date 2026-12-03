import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import app from '../index';
import type { AppEnv } from '../env';
import { setRuntimeFactory } from '../middleware/runtime';
import { recordingDatabase, statementsOn, type RecordingDatabase, type Statement } from '../platform/__tests__/fixtures/recording-sql';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';

/**
 * Fail-closed database routing through the REAL app (#1110): the whole
 * middleware stack of `index.ts`, not a hand-built one. The runtime database
 * is an instrumented fake that records every statement and every connection
 * request; no real Postgres is involved.
 */

const env = { LUMIBASE_RUNTIME: 'docker', LUMIBASE_ENV: 'production' } as AppEnv['Bindings'];

describe('database resolver seam — real app, throwing resolver', () => {
  let log: Statement[];
  let main: RecordingDatabase;

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true });
    setRuntimeFactory(() => ({ cache: new MemoryCacheProvider(), database: main }) as unknown as RuntimeContext);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    registerPlatformSeams({
      database: {
        resolve: () => {
          throw new Error('lookup down');
        },
      },
    });
  });
  afterEach(() => {
    setRuntimeFactory(null);
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  const cases: Array<[string, string, RequestInit]> = [
    ['authenticated API (site from X-Lumi-Site)', '/api/v1/items/posts', { headers: { 'x-lumi-site': 'site-a', authorization: 'Bearer lbk_test' } }],
    ['site-addressed MCP (site from the path)', '/api/v1/mcp/sites/site-a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
    ['delivery (site from the URL)', '/api/v1/deliver/page/site-a/home', {}],
    ['pageview hit (site from the URL)', '/api/v1/pageviews/site-a/hit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"path":"/"}' }],
  ];

  for (const [label, path, init] of cases) {
    it(`${label}: 503 DATABASE_UNAVAILABLE and zero queries on the default database`, async () => {
      const res = await app.request(path, init, env);
      await new Promise((r) => setTimeout(r, 10));

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        errors: [{ code: 'DATABASE_UNAVAILABLE', message: expect.any(String) }],
      });
      expect(statementsOn(log, 'default')).toHaveLength(0);
      expect(log).toHaveLength(0);
    });
  }

  it('the same requests do reach the default database once the resolver answers "default"', async () => {
    resetPlatformSeamsForTests();
    registerPlatformSeams({ database: { resolve: () => 'default' } });
    const res = await app.request('/api/v1/items/posts', { headers: { 'x-lumi-site': 'site-a', authorization: 'Bearer lbk_test' } }, env);
    await new Promise((r) => setTimeout(r, 10));
    expect(res.status).not.toBe(503);
    expect(statementsOn(log, 'default').length).toBeGreaterThan(0);
  });
});
