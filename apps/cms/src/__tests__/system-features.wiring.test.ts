import { afterEach, describe, expect, it } from 'vitest';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import app from '../index';
import { setRuntimeFactory } from '../middleware/runtime';
import type { AppEnv } from '../env';

/**
 * The feature discovery endpoint on the real composed app (#1107 review,
 * finding 3). `features.test.ts` mounts the router on a bare app, so only this
 * file pins that the endpoint stays behind `withAuth`/`withSiteMembership` and
 * that the public `/system/version` keeps winning.
 */

const env = { LUMIBASE_RUNTIME: 'docker' } as AppEnv['Bindings'];

afterEach(() => setRuntimeFactory(null));

/**
 * A database that is never reachable: every query fails. Enough for the chain
 * to run — `withTenantExists` fails open, `withAuth` refuses before any query —
 * and proof that nothing here needs a database to refuse.
 */
function unreachableSql() {
  // A thenable rather than a rejected promise: it fails only when awaited, so a
  // query something builds but never runs leaves no unhandled rejection.
  const fail = () => ({
    then: (_ok: unknown, ko: (err: Error) => unknown) => ko(new Error('database unreachable')),
  });
  const sql = Object.assign(fail, {
    options: { parsers: {}, serializers: {} },
    unsafe: fail,
    begin: fail,
    reserve: fail,
  });
  return sql;
}

function withRuntime() {
  setRuntimeFactory(() => ({
    cache: new MemoryCacheProvider(),
    database: { getConnection: unreachableSql, getSystemConnection: unreachableSql, hasSystemConnection: () => false },
  }) as unknown as RuntimeContext);
}

describe('GET /api/v1/system/features on the composed app', () => {
  it('is refused without a credential', async () => {
    withRuntime();
    const res = await app.request('/api/v1/system/features', { headers: { 'X-Lumi-Site': 'site_a' } }, env);
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toMatch(/"features"/);
  });

  it('is refused without a site', async () => {
    withRuntime();
    const res = await app.request('/api/v1/system/features', {}, env);
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toMatch(/"features"/);
  });

  it('does not shadow the public version endpoint', async () => {
    withRuntime();
    const res = await app.request('/api/v1/system/version', {}, env);
    expect(res.status).toBe(200);
  });
});
