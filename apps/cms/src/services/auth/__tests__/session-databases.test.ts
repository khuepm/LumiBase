import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../../env';
import { isDatabaseUnavailableError } from '../../../middleware/db-routing';
import { recordingDatabase, type Statement } from '../../../platform/__tests__/fixtures/recording-sql';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../../platform/registry';
import { revokeAllRefreshTokensEverywhere } from '../refresh-token';
import { sessionDatabases } from '../session-databases';

describe('sessionDatabases (#1110)', () => {
  beforeEach(() => {
    resetPlatformSeamsForTests();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  const run = async (log: Statement[]) => {
    const main = recordingDatabase(log, 'default', {
      system: true,
      answer: (text) =>
        /from "lumibase_user_sites"/.test(text) ? [['site-a'], ['site-c']] : /from "lumibase_sites"/.test(text) ? [['site-b']] : undefined,
    });
    let failure: unknown;
    const app = new Hono<AppEnv>();
    app.get('/', async (c) => {
      c.set('runtime', { database: main } as unknown as RuntimeContext);
      try {
        for (const db of await sessionDatabases(c, 'user-1', 'site-now')) await revokeAllRefreshTokensEverywhere(db, 'user-1');
      } catch (err) {
        failure = err;
      }
      return c.text('ok');
    });
    await app.request('/');
    return { failure, revokedOn: log.filter((s) => /^update "lumibase_refresh_tokens"/.test(s.text)).map((s) => s.database) };
  };

  it('without a resolver: the default database only, with no extra query', async () => {
    const log: Statement[] = [];
    expect((await run(log)).revokedOn).toEqual(['default']);
    expect(log).toHaveLength(1);
  });

  it('with one: the default, the current site, memberships and organization sites, each database once', async () => {
    const log: Statement[] = [];
    const handles = Object.fromEntries(['site-now', 'site-a', 'site-b'].map((id) => [id, recordingDatabase(log, `db-${id}`, { system: true })]));
    registerPlatformSeams({ database: { resolve: (_ctx, { siteId }) => (siteId ? handles[siteId] : undefined) ?? 'default' } });
    expect((await run(log)).revokedOn).toEqual(['default', 'db-site-now', 'db-site-a', 'db-site-b']);
  });

  it('refuses before anything is revoked when one database cannot be resolved', async () => {
    registerPlatformSeams({
      database: {
        resolve: (_ctx, { siteId }) => {
          if (siteId === 'site-b') throw new Error('down');
          return 'default';
        },
      },
    });
    const out = await run([]);
    expect(isDatabaseUnavailableError(out.failure)).toBe(true);
    expect(out.revokedOn).toEqual([]);
  });
});
