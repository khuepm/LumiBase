import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { createRlsTestDatabase, type RlsTestDatabase } from '../test-utils/rls-roles';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Migration 0097: `lumibase_flow_revisions` and `lumibase_flow_mail_sends` are
 * isolated by site at the database, for a role without BYPASSRLS (Req 6.7).
 */
const TABLES = ['lumibase_flow_revisions', 'lumibase_flow_mail_sends'] as const;

describe.skipIf(!hasDbIntegrationUrl)('flow history and mail ledger — site isolation in Postgres', () => {
  let fx: RlsTestDatabase;
  let owner: postgres.Sql;
  let app: postgres.Sql;

  beforeAll(async () => {
    await connectDbIntegration('flow-tables-rls');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    owner = postgres(fx.ownerUrl, { max: 1, prepare: false, onnotice: () => {} });
    app = postgres(fx.appUrl, { max: 1, prepare: false, onnotice: () => {} });
    for (const s of ['a', 'b']) {
      await owner`INSERT INTO lumibase_sites (id, name, organization_id) VALUES (${s}, ${s}, (SELECT id FROM lumibase_organizations WHERE slug = 'default'))`;
      await owner`INSERT INTO lumibase_flows (id, site_id, name, trigger_type) VALUES (${`f_${s}`}, ${s}, 'f', 'manual')`;
      await owner`INSERT INTO lumibase_flow_revisions (id, site_id, flow_id, snapshot, reason) VALUES (${`r_${s}`}, ${s}, ${`f_${s}`}, '{}', 'update')`;
      await owner`INSERT INTO lumibase_flow_mail_sends (id, site_id, run_id, node_id, recipient_count, recipients_hash) VALUES (${`m_${s}`}, ${s}, 'run', 'n1', 1, 'h')`;
    }
  }, 120_000);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
    await owner?.end({ timeout: 5 });
    await fx?.drop();
  });

  const as = <T>(site: string | null, fn: (tx: postgres.TransactionSql) => Promise<T>) =>
    app.begin(async (tx) => {
      await tx`SELECT set_config('app.site_id', ${site ?? ''}, true)`;
      return fn(tx);
    });

  it.each(TABLES)('%s: a site sees and changes only its own rows; without a site, none', async (table) => {
    for (const site of ['a', 'b']) {
      expect((await as(site, (tx) => tx`SELECT site_id FROM ${tx(table)}`)).map((r) => r['site_id'])).toEqual([site]);
    }
    expect(await as(null, (tx) => tx`SELECT site_id FROM ${tx(table)}`)).toHaveLength(0);
    expect((await as('a', (tx) => tx`DELETE FROM ${tx(table)} WHERE site_id = 'b'`)).count).toBe(0);
  });

  it('a site cannot write a row for another site', async () => {
    await expect(as('a', (tx) => tx`INSERT INTO lumibase_flow_revisions (id, site_id, flow_id, snapshot, reason) VALUES ('x', 'b', 'f_b', '{}', 'update')`))
      .rejects.toMatchObject({ code: '42501' });
    await expect(as('a', (tx) => tx`INSERT INTO lumibase_flow_mail_sends (id, site_id, run_id, node_id, recipient_count, recipients_hash) VALUES ('x', 'b', 'run2', 'n1', 1, 'h')`))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('one mail per run and node, per site', async () => {
    await expect(owner`INSERT INTO lumibase_flow_mail_sends (id, site_id, run_id, node_id, recipient_count, recipients_hash) VALUES ('dup', 'a', 'run', 'n1', 1, 'h')`)
      .rejects.toMatchObject({ code: '23505' });
  });
});
