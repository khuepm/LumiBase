/**
 * A statement that runs too long on the read connection is really canceled on
 * the server, not only abandoned by the client (#872). Needs a PostgreSQL in
 * `DATABASE_URL`; a standby is not required, the client options are the same.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { READ_QUERY_TIMEOUT_S } from '@lumibase/runtime';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import { replicaFailure } from '../services/read-routing';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';

describe.skipIf(!hasDbIntegrationUrl)('read connection statement timeout (#872)', () => {
  const provider = hasDbIntegrationUrl
    ? new PostgresDatabaseProvider(dbIntegrationUrl!, undefined, { url: dbIntegrationUrl!, max: 2 })
    : null;
  let close: (() => Promise<void>) | undefined;
  // Fails loudly when DATABASE_URL is set and the server does not answer.
  beforeAll(async () => {
    const db = await connectDbIntegration('read-replica-statement-timeout');
    close = (db as unknown as { $client?: { end?: () => Promise<void> } }).$client?.end;
  });
  afterAll(async () => {
    await provider?.close();
    await close?.();
  });

  const running = async (marker: string): Promise<number> => {
    const rows = await provider!.getConnection()`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE state = 'active' AND pid <> pg_backend_pid() AND query LIKE ${`%${marker}%`}
    `;
    return (rows[0] as { n: number }).n;
  };

  it.each([
    ['a plain statement', false],
    ['a statement in a transaction, as the site-scoped client sends it', true],
  ])('%s is canceled on the server and classified as a statement failure', async (_name, inTransaction) => {
    const read = provider!.getReadConnection();
    const marker = `rr_timeout_${inTransaction ? 'tx' : 'plain'}_${Date.now()}`;
    const statement = `SELECT pg_sleep(30) /* ${marker} */`;
    const startedAt = Date.now();
    const err: unknown = await (inTransaction
      ? read.begin(async (tx) => {
          await tx`SELECT set_config('app.site_id', 'x', true)`;
          return tx.unsafe(statement).values();
        })
      : read.unsafe(statement).values()
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(Date.now() - startedAt).toBeLessThan((READ_QUERY_TIMEOUT_S + 4) * 1000);
    expect((err as { code?: string } | null)?.code).toBe('QUERY_TIMEOUT');
    expect((err as { cause?: { code?: string } }).cause?.code).toBe('57014');
    // The read falls back to the primary and the replica stays in use.
    expect(replicaFailure(err)).toBe('statement');
    expect(await running(marker)).toBe(0);
  }, 30_000);
});
