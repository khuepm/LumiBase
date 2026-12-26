import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { agentGoals, apiKeys, organizations, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Migration 0097 (#1116): what the database itself guarantees, on REAL PostgreSQL. */

const ORG = 'org_1116_schema';
const SITE = 'site_1116_schema';
const MIGRATION = resolve(__dirname, '../../../../packages/database/drizzle/0097_agent_run_contract.sql');

/** The constraint a rejected statement violated, wherever the driver put it. */
async function violated(statement: Promise<unknown>): Promise<string | undefined> {
  try {
    await statement;
    return undefined;
  } catch (error) {
    for (let e = error as Record<string, unknown> | undefined; e; e = e.cause as Record<string, unknown> | undefined) {
      const name = e.constraint_name ?? e.constraint;
      if (typeof name === 'string') return name;
    }
    throw error;
  }
}

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent run contract schema — DB integration', { timeout: 60_000 }, () => {
  let db: Database;
  let seq = 0;

  const key = (values: Partial<typeof apiKeys.$inferInsert>) => {
    seq += 1;
    return db.insert(apiKeys).values({ siteId: SITE, name: `k${seq}`, prefix: 'lbk_1116', tokenHash: `1116-schema-${seq}`, ...values });
  };
  const goal = (ownerAgent: string | null, dispatchKey: string | null) =>
    db.insert(agentGoals).values({ siteId: SITE, title: 'g', ownerAgent, dispatchKey });
  const clean = async () => {
    await db.delete(sites).where(inArray(sites.id, [SITE]));
    await db.delete(organizations).where(inArray(organizations.id, [ORG]));
  };

  beforeAll(async () => {
    db = await connectDbIntegration('agent-run-contract-schema');
  });
  beforeEach(async () => {
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: ORG });
    await db.insert(sites).values({ id: SITE, name: SITE, organizationId: ORG });
  });
  afterAll(async () => {
    if (db) await clean();
  });

  it('accepts a well-formed agent scope on a secret site key only', async () => {
    expect(await violated(key({ agentScope: 'orchestra' }))).toBeUndefined();
    expect(await violated(key({ agentScope: 'a-1' }))).toBeUndefined();
    expect(await violated(key({ agentScope: `a${'b'.repeat(47)}` }))).toBeUndefined();

    expect(await violated(key({ agentScope: 'orchestra', prefix: 'lbk_pub_abc' }))).toBe('api_keys_agent_scope_shape');
    expect(await violated(key({ agentScope: 'orchestra', scope: 'organization', siteId: null, organizationId: ORG }))).toBe(
      'api_keys_agent_scope_shape',
    );
    // The `_` in the publishable prefix is a literal, not a LIKE wildcard.
    expect(await violated(key({ agentScope: 'orchestra', prefix: 'lbk-pub-abc' }))).toBeUndefined();
  });

  it.each(['Ab', 'ab', '', 'Orchestra', '1abc', 'ext:abc', 'a b c', 'abc\n', `a${'b'.repeat(48)}`])(
    'refuses the malformed agent scope %j',
    async (agentScope) => {
      expect(await violated(key({ agentScope }))).toBe('api_keys_agent_scope_shape');
    },
  );

  it('makes a dispatch key unique per site and owner', async () => {
    await goal('x-y', 'job-1');
    expect(await violated(goal('x-y', 'job-1'))).toBe('agent_goals_dispatch_key_unique');
    expect(await violated(goal('x-z', 'job-1'))).toBeUndefined();
    expect(await violated(goal(null, 'job-1'))).toBeUndefined();
    expect(await violated(goal(null, 'job-1'))).toBe('agent_goals_dispatch_key_unique');
    // Goals without a key are never compared.
    await goal('x-y', null);
    expect(await violated(goal('x-y', null))).toBeUndefined();
  });

  it('can be applied again without an error', async () => {
    const statements = readFileSync(MIGRATION, 'utf8').split('--> statement-breakpoint');
    expect(statements).toHaveLength(8);
    for (let pass = 0; pass < 2; pass += 1) {
      for (const statement of statements) await db.execute(sql.raw(statement));
    }
    expect(await violated(key({ agentScope: 'Ab' }))).toBe('api_keys_agent_scope_shape');
  });
});
