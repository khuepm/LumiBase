/**
 * A throwaway database on the replica test stack
 * (`docker/docker-compose.replica.yml`), reachable on the primary and on its
 * streaming standby (#872).
 *
 * `LUMIBASE_TEST_REPLICA_URL` is the superuser URL of the STANDBY of
 * `DATABASE_URL`. Databases, roles and policies replicate, so every URL of the
 * fixture works on the standby with only host and port changed.
 */
import postgres from 'postgres';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../test-utils/rls-roles';
import { replicaIntegrationUrl } from './db-harness';

export interface ReplicaTestDatabase extends RlsTestDatabase {
  /** One of the fixture's URLs, on the standby. */
  onStandby(url: string): string;
  /** Resolves once the standby has replayed everything committed so far. */
  waitForReplay(): Promise<void>;
  /** Stop / resume replay on the standby, to make a known lag. */
  pauseReplay(): Promise<void>;
  resumeReplay(): Promise<void>;
}

export async function createReplicaTestDatabase(primaryAdminUrl: string): Promise<ReplicaTestDatabase> {
  if (!replicaIntegrationUrl) throw new Error('LUMIBASE_TEST_REPLICA_URL is required');
  const primary = postgres(primaryAdminUrl, { max: 1, prepare: false, onnotice: () => {} });
  const standby = postgres(replicaIntegrationUrl, { max: 1, prepare: false, onnotice: () => {} });
  const [role] = await standby`SELECT pg_is_in_recovery() AS standby`;
  if (!role?.standby) throw new Error('LUMIBASE_TEST_REPLICA_URL does not point at a standby');

  const waitForReplay = async () => {
    const [{ lsn }] = (await primary`SELECT pg_current_wal_lsn()::text AS lsn`) as unknown as [{ lsn: string }];
    for (let i = 0; i < 600; i += 1) {
      const [row] = await standby`SELECT pg_last_wal_replay_lsn() >= ${lsn}::text::pg_lsn AS done`;
      if (row?.done) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the standby did not replay ${lsn} within 30 s`);
  };

  const fx = await createRlsTestDatabase(primaryAdminUrl);
  await waitForReplay();
  return {
    ...fx,
    waitForReplay,
    onStandby(url) {
      const u = new URL(url);
      const target = new URL(replicaIntegrationUrl!);
      u.hostname = target.hostname;
      u.port = target.port;
      return u.toString();
    },
    async pauseReplay() {
      await standby`SELECT pg_wal_replay_pause()`;
    },
    async resumeReplay() {
      await standby`SELECT pg_wal_replay_resume()`;
    },
    async drop() {
      await standby`SELECT pg_wal_replay_resume()`.catch(() => {});
      await fx.drop();
      await Promise.all([primary.end({ timeout: 5 }), standby.end({ timeout: 5 })]);
    },
  };
}
