import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import { getTableColumns, sql } from 'drizzle-orm';
import { shares } from '@lumibase/database';
import type { DatabaseResolution } from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { appErrorHandler } from '../lib/app-error-handler';
import { withDb } from '../middleware/db';
import { isDatabaseUnavailableError } from '../middleware/db-routing';
import { withLogger } from '../middleware/logger';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import {
  recordingDatabase,
  scopedSitesOn,
  statementsOn,
  type Answer,
  type RecordingDatabase,
  type Statement,
} from '../platform/__tests__/fixtures/recording-sql';
import { isSourceSiteAdmin, sourceSiteDb } from '../routes/backend-templates';
import { sharePublicRouter } from '../routes/shares';
import { shareTokenSite, siteBoundShareToken } from '../services/share-service';

/**
 * B246 (#1110): the two paths that learn their site after the request starts
 * — public share links (site from the token / share row) and cross-site
 * backend templates (source site from the template reference) — resolve that
 * site's database before running on it, fail closed, and never fall back to
 * the default database. Databases are instrumented fakes (`recording-sql.ts`).
 */

const PROD = { LUMIBASE_ENV: 'production' } as AppEnv['Bindings'];

/** A `lumibase_shares` row as drizzle reads it (`.values()`, schema column order). */
function shareValues(siteId: string): unknown[] {
  const row: Record<string, unknown> = {
    id: 'share_1',
    siteId,
    collection: 'posts',
    itemId: 'item_1',
    roleId: 'role_share',
    tokenHash: 'hash',
    passwordHash: null,
    validFrom: null,
    validUntil: null,
    maxUses: null,
    usedCount: 0,
    revokedAt: null,
    revokedBy: null,
    createdBy: 'user_1',
    lastUsedAt: null,
    createdAt: '2026-06-05T08:00:00.000Z',
  };
  return Object.keys(getTableColumns(shares)).map((key) => row[key] ?? null);
}

/** Answers the share-token lookup with a row of `siteId`; everything else gets no rows. */
const shareLookup = (siteId: string): Answer => (text) =>
  text.includes('from "lumibase_shares"') && text.includes('"token_hash"') ? [shareValues(siteId)] : undefined;

function shareApp(runtimeDb: RecordingDatabase) {
  const app = new Hono<AppEnv>();
  app.use('*', withLogger());
  app.use('*', async (c, next) => {
    c.set('runtime', { database: runtimeDb, cache: undefined } as unknown as AppEnv['Variables']['runtime']);
    await next();
  });
  app.use('/api/v1/shares/*', withDb());
  app.route('/api/v1/shares', sharePublicRouter);
  app.onError(appErrorHandler);
  return app;
}

const PLAIN_TOKEN = 'a'.repeat(64);

describe('B246 — site-bound share tokens', () => {
  it('round-trip any site id, including ids that are not URL-safe', () => {
    for (const siteId of ['site-a', 'site_1', 'acme.example', 'sité/ü', 'x'.repeat(100)]) {
      const token = siteBoundShareToken(siteId);
      expect(token).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
      expect(shareTokenSite(token)).toBe(siteId);
    }
  });

  it('a plain token, or anything malformed, names no site', () => {
    expect(shareTokenSite(PLAIN_TOKEN)).toBeNull();
    expect(shareTokenSite('share-token')).toBeNull();
    expect(shareTokenSite(`.${PLAIN_TOKEN}`)).toBeNull();
    expect(shareTokenSite(`c2l0ZS1h.${'a'.repeat(63)}`)).toBeNull();
    expect(shareTokenSite(`%%%.${PLAIN_TOKEN}`)).toBeNull();
    // Valid base64url that is not UTF-8.
    expect(shareTokenSite(`_w.${PLAIN_TOKEN}`)).toBeNull();
  });
});

describe('B246 — public share read', () => {
  let log: Statement[];

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  it('no resolver: the token lookup and the read run on the default database, as before', async () => {
    const main = recordingDatabase(log, 'default', { system: true, answer: shareLookup('site-a') });
    const res = await shareApp(main).request(`/api/v1/shares/${PLAIN_TOKEN}`, {}, PROD);
    // The fake answers no permission rows, so the read stops at the role check.
    expect(res.status).toBe(403);
    expect(statementsOn(log, 'default').length).toBeGreaterThan(1);
  });

  it('no resolver: a site-bound-looking token is just a token (no resolution, default database)', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    const res = await shareApp(main).request(`/api/v1/shares/${siteBoundShareToken('site-a')}`, {}, PROD);
    expect(res.status).toBe(404);
    expect(statementsOn(log, 'default')).toHaveLength(1);
  });

  it('throwing resolver + site-bound token: 503 and zero statements anywhere', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    registerPlatformSeams({ database: { resolve: () => { throw new Error('lookup down'); } } });
    const res = await shareApp(main).request(`/api/v1/shares/${siteBoundShareToken('site-a')}`, {}, PROD);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ errors: [{ code: 'DATABASE_UNAVAILABLE', message: expect.any(String) }] });
    expect(log).toHaveLength(0);
  });

  it('routed site + site-bound token: the lookup and every read run on the site database only', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    const dbB = recordingDatabase(log, 'db-b', { system: true, answer: shareLookup('site-a') });
    const asked: Array<string | null> = [];
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant): DatabaseResolution => {
          asked.push(tenant.siteId);
          return tenant.siteId === 'site-a' ? dbB : 'default';
        },
      },
    });
    const res = await shareApp(main).request(`/api/v1/shares/${siteBoundShareToken('site-a')}`, {}, PROD);
    expect(res.status).toBe(403);
    expect(asked).toEqual(['site-a']);
    expect(statementsOn(log, 'db-b').length).toBeGreaterThan(1);
    expect(statementsOn(log, 'default')).toHaveLength(0);
  });

  it('a site-bound token whose row belongs to another site is not found, and that site is never touched', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    const dbB = recordingDatabase(log, 'db-b', { system: true, answer: shareLookup('site-c') });
    const dbC = recordingDatabase(log, 'db-c', { system: true });
    registerPlatformSeams({
      database: { resolve: (_ctx, tenant) => (tenant.siteId === 'site-a' ? dbB : tenant.siteId === 'site-c' ? dbC : 'default') },
    });
    const res = await shareApp(main).request(`/api/v1/shares/${siteBoundShareToken('site-a')}`, {}, PROD);
    expect(res.status).toBe(404);
    expect(statementsOn(log, 'db-b')).toHaveLength(1);
    expect(statementsOn(log, 'db-c')).toHaveLength(0);
    expect(statementsOn(log, 'default')).toHaveLength(0);
  });

  it('plain token whose row (on the default database) is a routed site: a stale copy, not found, never read there', async () => {
    const main = recordingDatabase(log, 'default', { system: true, answer: shareLookup('site-a') });
    const dbB = recordingDatabase(log, 'db-b', { system: true });
    registerPlatformSeams({ database: { resolve: (_ctx, tenant) => (tenant.siteId === 'site-a' ? dbB : 'default') } });
    const res = await shareApp(main).request(`/api/v1/shares/${PLAIN_TOKEN}`, {}, PROD);
    expect(res.status).toBe(404);
    // Only the token lookup: nothing of site-a runs on the default database, nothing on db-b.
    expect(statementsOn(log, 'default')).toHaveLength(1);
    expect(statementsOn(log, 'db-b')).toHaveLength(0);
  });

  it('plain token whose site the resolver keeps on the default database: read as before', async () => {
    const main = recordingDatabase(log, 'default', { system: true, answer: shareLookup('site-a') });
    registerPlatformSeams({ database: { resolve: () => 'default' } });
    const res = await shareApp(main).request(`/api/v1/shares/${PLAIN_TOKEN}`, {}, PROD);
    expect(res.status).toBe(403);
    expect(statementsOn(log, 'default').length).toBeGreaterThan(1);
  });

  it('plain token + throwing resolver: 503 after the token lookup, no site statement on the default database', async () => {
    const main = recordingDatabase(log, 'default', { system: true, answer: shareLookup('site-a') });
    registerPlatformSeams({ database: { resolve: () => { throw new Error('lookup down'); } } });
    const res = await shareApp(main).request(`/api/v1/shares/${PLAIN_TOKEN}`, {}, PROD);
    expect(res.status).toBe(503);
    expect(statementsOn(log, 'default')).toHaveLength(1);
  });
});

describe('B246 — cross-site backend template source', () => {
  let log: Statement[];

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  /** A request for `site-a` that runs `probe` with the source site `site-b`. */
  async function run(runtimeDb: RecordingDatabase, probe: (c: Context<AppEnv>) => Promise<unknown>) {
    const app = new Hono<AppEnv>();
    let outcome: { ok: true; value: unknown } | { ok: false; err: unknown } | undefined;
    app.use('*', withLogger());
    app.use('*', async (c, next) => {
      c.set('runtime', { database: runtimeDb, cache: undefined } as unknown as AppEnv['Variables']['runtime']);
      c.set('siteId', 'site-a');
      c.set('auth', { type: 'user', userId: 'user_1', roles: [], raw: {} } as unknown as AppEnv['Variables']['auth']);
      await next();
    });
    app.use('*', withDb());
    app.get('*', async (c) => {
      try {
        outcome = { ok: true, value: await probe(c) };
      } catch (err) {
        outcome = { ok: false, err };
      }
      return c.json({ data: 'ok' });
    });
    app.onError(appErrorHandler);
    const res = await app.request('/', {}, PROD);
    expect(res.status).toBe(200);
    return outcome!;
  }

  it('no resolver: the source db is the request db, as before', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    const out = await run(main, async (c) => (await sourceSiteDb(c, 'site-b')) === c.get('db'));
    expect(out).toEqual({ ok: true, value: true });
  });

  it('routed source site: its catalog and admin check run on its own database', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    const dbB = recordingDatabase(log, 'db-b', { system: true });
    registerPlatformSeams({ database: { resolve: (_ctx, tenant) => (tenant.siteId === 'site-b' ? dbB : 'default') } });
    // Each helper alone, in a fresh request: neither relies on the other to resolve.
    expect(await run(main, async (c) => (await sourceSiteDb(c, 'site-b')).execute(sql`select 1`))).toMatchObject({ ok: true });
    expect(statementsOn(log, 'db-b')).toHaveLength(1);
    log.length = 0;
    const out = await run(main, (c) => isSourceSiteAdmin(c, 'site-b'));
    expect(out).toEqual({ ok: true, value: false });
    expect(statementsOn(log, 'db-b').length).toBeGreaterThan(0);
    // Site data of site-b never goes to the default database (control-plane
    // reads of the user may, by design).
    expect(scopedSitesOn(log, 'default')).not.toContain('site-b');
    expect(statementsOn(log, 'default').filter((s) => s.params.includes('site-b') && s.role === 'app')).toHaveLength(0);
  });

  it('throwing resolver for the source site: DatabaseUnavailableError, zero statements', async () => {
    const main = recordingDatabase(log, 'default', { system: true });
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant) => {
          if (tenant.siteId === 'site-b') throw new Error('lookup down');
          return 'default';
        },
      },
    });
    for (const probe of [(c: Context<AppEnv>) => sourceSiteDb(c, 'site-b'), (c: Context<AppEnv>) => isSourceSiteAdmin(c, 'site-b')]) {
      log.length = 0;
      const out = await run(main, probe);
      expect(out.ok).toBe(false);
      expect(isDatabaseUnavailableError((out as { err: unknown }).err)).toBe(true);
      expect(log).toHaveLength(0);
    }
  });
});
