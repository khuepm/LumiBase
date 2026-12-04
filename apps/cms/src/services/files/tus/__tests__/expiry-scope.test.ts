import { and, eq, lt, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { uploadSessions, type Database } from '@lumibase/database';
import type { StorageProvider } from '@lumibase/runtime';
import type { SiteScope } from '../../../../platform/site-scope';
import { sweepExpiredUploads } from '../expiry';
import type { UploadSession } from '../session-repo';

/** #1110: the expired-upload sweep runs once per database, on its own sites only. */
const NOW = new Date('2026-11-18T10:00:00Z');
const dialect = new PgDialect();

function session(siteId: string, id: string): UploadSession {
  return { siteId, id } as UploadSession;
}

async function sweepWithSeams(scope?: SiteScope) {
  const aborted: string[] = [];
  const storage = { abortMultipartUpload: async () => undefined, delete: async () => undefined } as unknown as StorageProvider;
  const result = await sweepExpiredUploads({
    db: {} as Database,
    storage,
    now: () => NOW,
    findExpired: async () => [session('site_a', 'u1'), session('site_b', 'u2')],
    abort: async (siteId, id) => {
      aborted.push(`${siteId}:${id}`);
      return false; // lost the race: no storage cleanup, keeps the test to the selection
    },
    scope,
  });
  return { result, aborted };
}

/** The production query, recorded and answered empty. */
async function expiredQuery(scope?: SiteScope) {
  let where: SQL | undefined;
  const db = {
    select: () => ({
      from: () => ({
        where: (cond: SQL) => {
          where = cond;
          return { orderBy: () => ({ limit: async () => [] }) };
        },
      }),
    }),
  } as unknown as Database;
  await sweepExpiredUploads({ db, storage: {} as StorageProvider, now: () => NOW, scope });
  return dialect.sqlToQuery(where!);
}

describe('sweepExpiredUploads scope (#1110)', () => {
  it('unscoped: every expired session; the query is the legacy WHERE', async () => {
    expect((await sweepWithSeams()).aborted).toEqual(['site_a:u1', 'site_b:u2']);
    expect(await expiredQuery()).toEqual(
      dialect.sqlToQuery(and(eq(uploadSessions.status, 'active'), lt(uploadSessions.expiresAt, NOW))!),
    );
  });

  it('include: only the routed sites', async () => {
    expect((await sweepWithSeams({ include: ['site_b'] })).aborted).toEqual(['site_b:u2']);
    const q = await expiredQuery({ include: ['site_b'] });
    expect(q.sql).toContain('"lumibase_upload_sessions"."site_id" in (');
    expect(q.params).toContain('site_b');
  });

  it('exclude: routed sites are left for their own database', async () => {
    expect((await sweepWithSeams({ exclude: ['site_b'] })).aborted).toEqual(['site_a:u1']);
    const q = await expiredQuery({ exclude: ['site_b'] });
    expect(q.sql).toContain('"lumibase_upload_sessions"."site_id" not in (');
    expect(q.params).toContain('site_b');
  });
});
