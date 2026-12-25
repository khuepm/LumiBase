import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentApprovals, agentGoals, flowRuns, type Database } from '@lumibase/database';
import { itemsRouter } from '../routes/items';
import { sweepExpiredApprovals } from '../services/approval-claim-sweeper';
import { processFlowRunJob } from '../services/flow-run-service';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl, withDatabaseName } from './helpers/db-harness';
import { flowsApp } from './helpers/flows-db';

/**
 * Upgrades a database that LumiBase 2.6 has used to the newest migration of
 * this checkout, and checks that what 2.6 stored still means the same.
 *
 * The seed is plain SQL for the schema at `0093`, the last migration of 2.6.0:
 * today's services and Drizzle tables name columns that did not exist then. The
 * migrations run with the real CLI, and the target comes from the journal, so a
 * new migration is covered without a change here.
 *
 * Works in its own throwaway database; the role needs CREATEDB.
 */

const LAST_OF_2_6 = '0093_translation_permissions_backfill';
const DATABASE_PACKAGE = resolve(__dirname, '../../../../packages/database');
const journal = JSON.parse(readFileSync(resolve(DATABASE_PACKAGE, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: Array<{ tag: string }>;
};
const SHIPPED_IN_2_6 = journal.entries.findIndex((entry) => entry.tag === LAST_OF_2_6) + 1;

const PREFIX = 'upgrade26';
const SITE = 'site_upgrade26';
/** The user `contractFixture(db, PREFIX)` signs in as. */
const ADMIN = `usr_${PREFIX}_admin`;
const SCOPE = 'orchestra';
const TOKENS = { live: `lbk_${randomUUID()}`, organization: `lbo_${randomUUID()}`, revoked: `lbk_${randomUUID()}`, expired: `lbk_${randomUUID()}` };

type Rows = Record<string, Array<Record<string, unknown>>>;

function migrate(databaseUrl: string, env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  return new Promise((done, fail) => {
    let output = '';
    const child = spawn(resolve(DATABASE_PACKAGE, 'node_modules/.bin/tsx'), ['scripts/migrate.ts', 'apply'], {
      cwd: DATABASE_PACKAGE,
      env: { ...process.env, DATABASE_URL: databaseUrl, MIGRATIONS_FOLDER: './drizzle', ...env },
    });
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', fail);
    child.on('exit', (code) => done({ code: code ?? 1, output }));
  });
}

/** Every row of every table, as the database prints it. */
async function snapshot(sql: postgres.Sql): Promise<Rows> {
  const tables = await sql<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`;
  const rows: Rows = {};
  for (const { name } of tables) {
    const found = await sql.unsafe(`SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY to_jsonb(t)::text`);
    rows[name] = found.map((entry) => entry['row'] as Record<string, unknown>);
  }
  return rows;
}

const condition = (id: string, edges: Record<string, unknown>) => ({
  id, key: 'condition', options: { path: 'input.vip', operator: '==', value: true }, ...edges,
});
const marker = (id: string) => ({ id, key: 'transform', options: { set: { reached: id } } });
/** Flows as the 2.6 editor and API stored them. */
const FLOWS = {
  // Drawn with the NO handle, which 2.6 stored as `onError`.
  flow_no_edge: { entry: 'c', nodes: [condition('c', { next: 'yes', onError: 'no' }), marker('yes'), marker('no')] },
  flow_branched: { entry: 'c', nodes: [condition('c', { branches: { true: 'yes', false: 'no' } }), marker('yes'), marker('no')] },
  flow_mail: {
    entry: 'm',
    nodes: [{ id: 'm', key: 'mail', options: { to: 'ann@example.test', subject: 'Hello' }, next: 'after' }, marker('after')],
  },
};

async function seed(sql: postgres.Sql): Promise<void> {
  const json = (value: unknown) => sql.json(value as postgres.JSONValue);
  await sql`INSERT INTO lumibase_organizations (id, slug, name) VALUES ('org_upgrade26', 'upgrade26', 'Upgrade')`;
  await sql`INSERT INTO lumibase_sites (id, name, organization_id) VALUES (${SITE}, 'Upgrade', 'org_upgrade26')`;
  await sql`INSERT INTO lumibase_users (id, email, status) VALUES (${ADMIN}, 'admin@upgrade26.test', 'active')`;
  await sql`INSERT INTO lumibase_roles (id, site_id, system_key, name, admin_access, app_access)
    VALUES ('role_admin', ${SITE}, 'administrator', 'Administrator', true, true)`;
  await sql`INSERT INTO lumibase_user_sites (user_id, site_id, role_id) VALUES (${ADMIN}, ${SITE}, 'role_admin')`;
  await sql`INSERT INTO lumibase_settings (id, site_id, key, value) VALUES ('set_1', ${SITE}, 'project', ${json({ name: 'Upgrade' })})`;

  await sql`INSERT INTO lumibase_collections (id, site_id, name, label) VALUES ('col_posts', ${SITE}, 'posts', 'Posts')`;
  await sql`INSERT INTO lumibase_fields (id, site_id, collection_id, name, type, interface) VALUES
    ('fld_title', ${SITE}, 'col_posts', 'title', 'string', 'input'),
    ('fld_internal', ${SITE}, 'col_posts', 'internal', 'string', 'input')`;
  await sql`INSERT INTO lumibase_items (id, site_id, collection_id, status, data, published_at) VALUES
    ('itm_1', ${SITE}, 'col_posts', 'published', ${json({ title: 'First', internal: 'hidden' })}, '2026-10-01 08:00:00'),
    ('itm_2', ${SITE}, 'col_posts', 'draft', ${json({ title: 'Second', internal: 'hidden' })}, NULL)`;
  await sql`INSERT INTO lumibase_releases (id, site_id, name, status, publish_at) VALUES
    ('rel_1', ${SITE}, 'Autumn', 'draft', '2027-01-01 08:00:00')`;

  await sql`INSERT INTO lumibase_policies (id, site_id, key, name) VALUES ('pol_read', ${SITE}, 'read_posts', 'Read posts')`;
  await sql`INSERT INTO lumibase_permissions (id, site_id, policy_id, collection, action, fields)
    VALUES ('prm_read', ${SITE}, 'pol_read', 'posts', 'read', ${json(['id', 'title'])})`;
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  await sql`INSERT INTO lumibase_api_keys (id, site_id, name, prefix, token_hash, revoked_at, expires_at) VALUES
    ('key_live', ${SITE}, 'live', 'lbk_', ${hash(TOKENS.live)}, NULL, NULL),
    ('key_revoked', ${SITE}, 'revoked', 'lbk_', ${hash(TOKENS.revoked)}, '2026-10-01', NULL),
    ('key_expired', ${SITE}, 'expired', 'lbk_', ${hash(TOKENS.expired)}, NULL, '2026-10-01')`;
  await sql`INSERT INTO lumibase_api_key_policies (api_key_id, site_id, policy_id)
    SELECT id, site_id, 'pol_read' FROM lumibase_api_keys`;
  await sql`INSERT INTO lumibase_api_keys (id, organization_id, scope, name, prefix, token_hash)
    VALUES ('key_org', 'org_upgrade26', 'organization', 'org', 'lbo_', ${hash(TOKENS.organization)})`;

  // A caller of 2.6 could pick any assignee, also one that looks like a scope.
  await sql`INSERT INTO lumibase_agent_goals (id, site_id, title, source, created_by, assignee_agent, status) VALUES
    ('goal_lookalike', ${SITE}, 'Look-alike', 'api', ${ADMIN}, ${`ext:${SCOPE}`}, 'completed'),
    ('goal_approval', ${SITE}, 'Waits', 'copilot', ${ADMIN}, 'copilot', 'active')`;
  await sql`INSERT INTO lumibase_agent_runs (id, goal_id, site_id, agent_name, status, created_at) VALUES
    ('run_lookalike', 'goal_lookalike', ${SITE}, ${`ext:${SCOPE}`}, 'succeeded', '2026-10-01 08:00:00'),
    ('run_approval', 'goal_approval', ${SITE}, 'copilot', 'awaiting_approval', '2026-10-01 08:00:00')`;
  await sql`INSERT INTO lumibase_agent_approvals
    (id, run_id, site_id, subject_type, subject_id, status, kind, requested_by_agent, created_at) VALUES
    ('apr_old', 'run_approval', ${SITE}, 'tool_call', 'call_old', 'pending', 'approval', 'copilot', '2026-10-01 08:00:00')`;

  for (const [id, graph] of Object.entries(FLOWS)) {
    await sql`INSERT INTO lumibase_flows (id, site_id, name, status, trigger_type, graph)
      VALUES (${id}, ${SITE}, ${id}, 'active', 'manual', ${json(graph)})`;
    // Queued by 2.6, picked up by a worker of the new version.
    await sql`INSERT INTO lumibase_flow_runs (id, site_id, flow_id, status, input)
      VALUES (${`run_${id}`}, ${SITE}, ${id}, 'pending', ${json({ vip: false })})`;
  }
}

describe.skipIf(!hasDbIntegrationUrl)('upgrade of a 2.6 database — DB integration', { timeout: 120_000 }, () => {
  const name = `lb_upgrade26_${randomUUID().replaceAll('-', '')}`;
  let admin: postgres.Sql | undefined;
  let sql: postgres.Sql | undefined;
  let db: Database;
  let f: ContractFixture;
  let person: Caller;
  let before: Rows;
  let after: Rows;

  beforeAll(async () => {
    await connectDbIntegration('upgrade-from-2.6');
    admin = postgres(dbIntegrationUrl!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const target = withDatabaseName(dbIntegrationUrl!, name);

    const old = await migrate(target, { MIGRATE_TARGET: LAST_OF_2_6 });
    expect(old.code, old.output).toBe(0);
    sql = postgres(target, { max: 1, onnotice: () => {} });
    await seed(sql);
    before = await snapshot(sql);

    const upgrade = await migrate(target);
    expect(upgrade.code, upgrade.output).toBe(0);
    after = await snapshot(sql);

    db = await connectDbIntegration('upgrade-from-2.6', name);
    f = contractFixture(db, PREFIX);
    f.app.route('/api/v1/items', itemsRouter);
    person = await f.admin(SITE);
  }, 180_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  });

  const as = (token: string): Caller => ({ token, siteId: SITE });

  it('applies every migration after 0093', async () => {
    expect(SHIPPED_IN_2_6).toBe(94);
    const [applied] = await sql!<{ n: number }[]>`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(applied!.n).toBe(journal.entries.length);
    expect(Object.keys(after)).toEqual(
      expect.arrayContaining(['lumibase_form_submissions', 'lumibase_feature_changes', 'lumibase_flow_revisions', 'lumibase_flow_mail_sends']),
    );
  });

  it('changes no value 2.6 stored, and adds no row to its tables', () => {
    for (const table of ['lumibase_items', 'lumibase_flows', 'lumibase_agent_goals', 'lumibase_agent_approvals', 'lumibase_api_keys', 'lumibase_releases']) {
      expect(before[table]!.length, `${table} is seeded`).toBeGreaterThan(0);
    }
    for (const [table, rows] of Object.entries(before)) {
      const columns = Object.keys(rows[0] ?? {});
      const kept = (after[table] ?? []).map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
      const sorted = (list: Array<Record<string, unknown>>) =>
        list.map((row) => JSON.stringify(columns.map((column) => row[column]))).sort();
      expect(sorted(kept), table).toEqual(sorted(rows));
    }
  });

  it('never expires an approval that was already pending', async () => {
    const values = { runId: 'run_approval', siteId: SITE, subjectType: 'tool_call', kind: 'approval', status: 'pending' } as const;
    await db.insert(agentApprovals).values({ ...values, id: 'apr_new', subjectId: 'call_new', expiresAt: new Date('2027-01-01T00:00:00Z') });
    const swept = await sweepExpiredApprovals({ db, now: () => new Date('2099-01-01T00:00:00Z') });
    expect(swept.map((row) => row.approvalId)).toEqual(['apr_new']);
    const [old] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, 'apr_old'));
    expect(old).toMatchObject({ status: 'pending', expiresAt: null, decidedAt: null });
    const policy = await f.request(person, 'GET', '/api/v1/agent/approvals/policy');
    expect(policy).toMatchObject({ status: 200, body: { data: { counts: { pending: 1, pendingWithoutExpiry: 1 } } } });
    const decided = await f.request(person, 'POST', '/api/v1/agent/approvals/apr_old/decide', { decision: 'rejected' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
  });

  describe('flows', () => {
    const run = async (flowId: string) => {
      await processFlowRunJob(db, { runId: `run_${flowId}`, flowId, siteId: SITE, input: { vip: false } } as never);
      const [row] = await db.select().from(flowRuns).where(eq(flowRuns.id, `run_${flowId}`));
      return row!;
    };

    it('runs an old condition as before: a false one drawn with the NO handle still goes on to YES', async () => {
      const row = await run('flow_no_edge');
      expect(row).toMatchObject({ status: 'success', steps: { c: { pass: false }, yes: { reached: 'yes' } } });
      expect(row.steps).not.toHaveProperty('no');
      const branched = await run('flow_branched');
      expect(branched).toMatchObject({ status: 'success', steps: { c: { pass: false }, no: { reached: 'no' } } });
      expect(branched.steps).not.toHaveProperty('yes');
    });

    it('sends nothing from an old mail step, says so in the new shape, and goes on', async () => {
      const row = await run('flow_mail');
      expect(row).toMatchObject({ status: 'success', steps: { after: { reached: 'after' } } });
      expect((row.steps as Record<string, unknown>)['m']).toEqual({ sent: false, queued: false, skipped: true, code: 'FLOW_MAIL_DISABLED' });
      expect((await sql!`SELECT 1 FROM lumibase_flow_mail_sends`).length).toBe(0);
    });

    it('loads, reports and saves the old graphs', async () => {
      const call = flowsApp(db, SITE);
      for (const [id, graph] of Object.entries(FLOWS)) {
        expect((await call('GET', `/${id}`)).body.data, id).toMatchObject({ id, graph });
      }
      const doctor = await call('GET', '/doctor');
      expect(doctor.status).toBe(200);
      const report = JSON.stringify(doctor.body.data.upgrade);
      expect(report).toContain('CONDITION_LEGACY_NO_EDGE');
      expect(report).toContain('MAIL_LEGACY_NODE');
      expect(report).not.toContain('flow_branched');
      const saved = await call('PATCH', '/flow_no_edge', { name: 'Renamed' });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.data).toMatchObject({ name: 'Renamed', graph: FLOWS.flow_no_edge });
    });
  });

  it('keeps an old goal of `ext:<scope>` out of reach of a scoped key of that scope', async () => {
    await f.setFlag(true, SITE);
    const scoped = await f.key({ siteId: SITE, agentScope: SCOPE });
    const get = (caller: Caller, path: string) => f.request(caller, 'GET', `/api/v1/agent${path}`);
    expect(await get(scoped, '/goals')).toMatchObject({ status: 200, body: { data: [] } });
    expect(await get(scoped, '/runs')).toMatchObject({ status: 200, body: { data: [] } });
    for (const path of ['/goals/goal_lookalike', '/runs/run_lookalike', '/runs/run_lookalike/result']) {
      const own = await get(scoped, path);
      expect(own.status, path).toBe(404);
      expect(own, path).toEqual(await get(scoped, path.replace('_lookalike', '_missing')));
      expect((await get(person, path)).status, `${path} for an administrator`).toBe(200);
    }
    const [goal] = await db.select().from(agentGoals).where(eq(agentGoals.id, 'goal_lookalike'));
    expect(goal).toMatchObject({ ownerAgent: null, dispatchKey: null, assigneeAgent: `ext:${SCOPE}`, status: 'completed' });
  });

  it('keeps existing API keys working with the same rights, and dead ones dead', async () => {
    const items = await f.request(as(TOKENS.live), 'GET', '/api/v1/items/posts');
    expect(items.status, JSON.stringify(items.body)).toBe(200);
    expect(items.body.data).toHaveLength(2);
    expect(JSON.stringify(items.body)).toContain('First');
    expect(JSON.stringify(items.body)).not.toContain('hidden');
    expect((await f.request(as(TOKENS.live), 'PATCH', '/api/v1/items/posts/itm_1', { data: { title: 'x' } })).status).toBe(403);
    // An organization key administers its sites, agent routes included. It is not an agent-scoped key.
    const goals = await f.request(as(TOKENS.organization), 'GET', '/api/v1/agent/goals');
    expect(goals.status, JSON.stringify(goals.body)).toBe(200);
    expect(goals.body.data.map((goal: { id: string }) => goal.id).sort()).toEqual(['goal_approval', 'goal_lookalike']);
    expect((await f.request(as(TOKENS.live), 'GET', '/api/v1/agent/goals')).status).toBe(403);
    expect((await f.request(as(TOKENS.revoked), 'GET', '/api/v1/items/posts')).status).toBe(401);
    expect((await f.request(as(TOKENS.expired), 'GET', '/api/v1/items/posts')).status).toBe(401);
  });
});
