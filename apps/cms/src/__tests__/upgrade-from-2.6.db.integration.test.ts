import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { agentApprovals, agentGoals, agentRuns, aiApprovals, apiKeys, flowRuns, flows, items, releases, type Database } from '@lumibase/database';
import type { AppEnv } from '../env';
import { featureCatalogRouter } from '../modules/feature-catalog';
import { getPublicForm } from '../modules/forms/public-routes';
import { formsRouter } from '../modules/forms/routes';
import { itemsRouter } from '../routes/items';
import { releasesRouter } from '../routes/releases';
import { sweepExpiredApprovals } from '../services/approval-claim-sweeper';
import { sweepDueReleases } from '../services/release-service';
import { processFlowRunJob, sweepInterruptedFlowRuns } from '../services/flow-run-service';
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
const RLS_POLICIES = readFileSync(resolve(DATABASE_PACKAGE, 'migrations/rls-policies.sql'), 'utf8');
const TOKENS = {
  publishable: `lbk_pub_${randomUUID()}`,
  live: `lbk_${randomUUID()}`,
  organization: `lbo_${randomUUID()}`,
  revoked: `lbk_${randomUUID()}`,
  expired: `lbk_${randomUUID()}`,
};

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
/** What a site chose in 2.6. */
const SETTINGS = {
  contentOs: { mcp: true, agentReview: true, vetoWindow: true, agentReviewMinConfidence: 0.95 },
  aiDecisions: { enabled: true, flows: true },
  'release.flags': { 'content-environments': true },
};
/** Flows as the 2.6 editor and API stored them. */
const FLOWS = {
  // Drawn with the NO handle, which 2.6 stored as `onError`.
  flow_no_edge: { entry: 'c', nodes: [condition('c', { next: 'yes', onError: 'no' }), marker('yes'), marker('no')] },
  // Fails on every run: 2.6 followed `onError` then, and only then.
  flow_bad_path: {
    entry: 'c',
    nodes: [{ ...condition('c', { next: 'yes', onError: 'no' }), options: { path: 'vip', operator: '==', value: true } }, marker('yes'), marker('no')],
  },
  flow_branched: { entry: 'c', nodes: [condition('c', { branches: { true: 'yes', false: 'no' } }), marker('yes'), marker('no')] },
  flow_mail: {
    entry: 'm',
    nodes: [{ id: 'm', key: 'mail', options: { to: 'ann@example.test', subject: 'Hello' }, next: 'after' }, marker('after')],
  },
  // The first canvas saved React Flow's own shape.
  flow_canvas: { nodes: [{ id: 'x', type: 'log', position: { x: 0, y: 0 }, data: {} }], edges: [] },
};
/** Dangerous calls 2.6 parked for a person. */
const PARKED = {
  mint: { skill: 'createApiKey', args: { name: 'minted' } },
  edit: { skill: 'updateItem', args: { collection: 'posts', id: 'itm_2', data: { title: 'Approved title' } } },
  // Not reserved for a person until 2.7.
  drop: { skill: 'deleteFlow', args: { id: 'flow_unwanted' } },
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
  for (const [key, value] of Object.entries(SETTINGS)) {
    await sql`INSERT INTO lumibase_settings (id, site_id, key, value) VALUES (${`set_${key}`}, ${SITE}, ${key}, ${json(value)})`;
  }

  await sql`INSERT INTO lumibase_collections (id, site_id, name, label) VALUES ('col_posts', ${SITE}, 'posts', 'Posts')`;
  await sql`INSERT INTO lumibase_fields (id, site_id, collection_id, name, type, interface) VALUES
    ('fld_title', ${SITE}, 'col_posts', 'title', 'string', 'input'),
    ('fld_internal', ${SITE}, 'col_posts', 'internal', 'string', 'input')`;
  await sql`INSERT INTO lumibase_items (id, site_id, collection_id, status, data, published_at) VALUES
    ('itm_1', ${SITE}, 'col_posts', 'published', ${json({ title: 'First', internal: 'hidden' })}, '2026-10-01 08:00:00'),
    ('itm_2', ${SITE}, 'col_posts', 'draft', ${json({ title: 'Second', internal: 'hidden' })}, NULL),
    ('itm_3', ${SITE}, 'col_posts', 'draft', ${json({ title: 'Third', internal: 'hidden' })}, NULL)`;
  await sql`INSERT INTO lumibase_releases (id, site_id, name, status, publish_at) VALUES
    ('rel_1', ${SITE}, 'Autumn', 'draft', '2027-01-01 08:00:00'),
    ('rel_due', ${SITE}, 'Due during the upgrade', 'scheduled', '2026-10-01 08:00:00')`;
  await sql`INSERT INTO lumibase_release_items (id, site_id, release_id, collection, item_id) VALUES
    ('rli_1', ${SITE}, 'rel_due', 'posts', 'itm_3')`;

  await sql`INSERT INTO lumibase_policies (id, site_id, key, name) VALUES ('pol_read', ${SITE}, 'read_posts', 'Read posts')`;
  await sql`INSERT INTO lumibase_permissions (id, site_id, policy_id, collection, action, fields)
    VALUES ('prm_read', ${SITE}, 'pol_read', 'posts', 'read', ${json(['id', 'title'])})`;
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  await sql`INSERT INTO lumibase_api_keys (id, site_id, name, prefix, token_hash, revoked_at, expires_at) VALUES
    ('key_live', ${SITE}, 'live', 'lbk_', ${hash(TOKENS.live)}, NULL, NULL),
    ('key_publishable', ${SITE}, 'publishable', 'lbk_pub_', ${hash(TOKENS.publishable)}, NULL, NULL),
    ('key_revoked', ${SITE}, 'revoked', 'lbk_', ${hash(TOKENS.revoked)}, '2026-10-01', NULL),
    ('key_expired', ${SITE}, 'expired', 'lbk_', ${hash(TOKENS.expired)}, NULL, '2026-10-01')`;
  await sql`INSERT INTO lumibase_api_key_policies (api_key_id, site_id, policy_id)
    SELECT id, site_id, 'pol_read' FROM lumibase_api_keys`;
  await sql`INSERT INTO lumibase_api_keys (id, organization_id, scope, name, prefix, token_hash)
    VALUES ('key_org', 'org_upgrade26', 'organization', 'org', 'lbo_', ${hash(TOKENS.organization)})`;

  // A caller of 2.6 could pick any assignee, also one that looks like a scope.
  await sql`INSERT INTO lumibase_agent_goals (id, site_id, title, source, created_by, assignee_agent, status) VALUES
    ('goal_lookalike', ${SITE}, 'Look-alike', 'api', ${ADMIN}, ${`ext:${SCOPE}`}, 'completed'),
    ('goal_approval', ${SITE}, 'Waits', 'copilot', ${ADMIN}, 'copilot', 'active'),
    ('goal_question', ${SITE}, 'Asks', 'copilot', ${ADMIN}, 'copilot', 'active'),
    ('goal_queued', ${SITE}, 'Queued look-alike', 'api', ${ADMIN}, ${`ext:${SCOPE}`}, 'active')`;
  await sql`INSERT INTO lumibase_agent_runs (id, goal_id, site_id, agent_name, status, created_at) VALUES
    ('run_lookalike', 'goal_lookalike', ${SITE}, ${`ext:${SCOPE}`}, 'succeeded', '2026-10-01 08:00:00'),
    ('run_approval', 'goal_approval', ${SITE}, 'copilot', 'awaiting_approval', '2026-10-01 08:00:00'),
    ('run_question', 'goal_question', ${SITE}, 'copilot', 'waiting_user', '2026-10-01 08:00:00'),
    ('run_queued', 'goal_queued', ${SITE}, ${`ext:${SCOPE}`}, 'queued', '2026-10-01 08:00:00')`;
  await sql`INSERT INTO lumibase_agent_approvals
    (id, run_id, site_id, subject_type, subject_id, status, kind, requested_by_agent, created_at) VALUES
    ('apr_old', 'run_approval', ${SITE}, 'tool_call', 'call_old', 'pending', 'approval', 'copilot', '2026-10-01 08:00:00')`;
  // A question, whose deadline passed while the site was being upgraded.
  await sql`INSERT INTO lumibase_agent_approvals
    (id, run_id, site_id, subject_type, subject_id, status, kind, approval_policy, requested_by_agent, expires_at, created_at) VALUES
    ('apr_question', 'run_question', ${SITE}, 'tool_call', 'call_question', 'pending', 'question', 'answer_required', 'copilot',
      '2026-10-01 09:00:00', '2026-10-01 08:00:00')`;
  // The linked rows the 2.6 harness wrote when it parked a call (`parkForApproval`).
  for (const [id, { skill, args }] of Object.entries(PARKED)) {
    await sql`INSERT INTO lumibase_agent_goals (id, site_id, title, source, created_by, assignee_agent, status)
      VALUES (${`goal_${id}`}, ${SITE}, ${skill}, 'copilot', ${ADMIN}, 'copilot', 'active')`;
    await sql`INSERT INTO lumibase_agent_runs (id, goal_id, site_id, agent_name, status, created_at)
      VALUES (${`run_${id}`}, ${`goal_${id}`}, ${SITE}, 'copilot', 'awaiting_approval', '2026-10-01 08:00:00')`;
    await sql`INSERT INTO lumibase_ai_approvals (id, site_id, agent_name, skill_name, arguments, status, context)
      VALUES (${`ai_${id}`}, ${SITE}, 'copilot', ${skill}, ${json(args)}, 'pending', 'please')`;
    await sql`INSERT INTO lumibase_agent_tool_calls (id, run_id, site_id, tool_name, input, output, status, risk, approval_id)
      VALUES (${`call_${id}`}, ${`run_${id}`}, ${SITE}, ${skill}, ${json(args)},
        ${json({ approvalId: `ai_${id}`, agentApprovalId: `apr_${id}` })}, 'pending_approval', 'dangerous', ${`apr_${id}`})`;
    await sql`INSERT INTO lumibase_agent_approvals
      (id, run_id, site_id, legacy_approval_id, subject_type, subject_id, status, approval_policy, requested_by_agent, requested_by_principal, created_at)
      VALUES (${`apr_${id}`}, ${`run_${id}`}, ${SITE}, ${`ai_${id}`}, 'tool_call', ${`call_${id}`}, 'pending', 'before_execute', 'copilot',
        ${json({ kind: 'principal', ref: { type: 'user', siteId: SITE, userId: ADMIN } })}, '2026-10-01 08:00:00')`;
  }

  for (const [id, graph] of Object.entries(FLOWS)) {
    await sql`INSERT INTO lumibase_flows (id, site_id, name, status, trigger_type, graph)
      VALUES (${id}, ${SITE}, ${id}, 'active', 'manual', ${json(graph)})`;
    // Queued by 2.6, picked up by a worker of the new version.
    await sql`INSERT INTO lumibase_flow_runs (id, site_id, flow_id, status, input)
      VALUES (${`run_${id}`}, ${SITE}, ${id}, 'pending', ${json({ vip: false })})`;
  }
  await sql`INSERT INTO lumibase_flows (id, site_id, name, status, trigger_type, graph)
    VALUES ('flow_unwanted', ${SITE}, 'Unwanted', 'inactive', 'manual', ${json(FLOWS.flow_branched)})`;
  await sql`INSERT INTO lumibase_flow_runs (id, site_id, flow_id, status, input) VALUES
    ('run_flow_no_edge_true', ${SITE}, 'flow_no_edge', 'pending', ${json({ vip: true })})`;
  // Its 2.6 worker died.
  await sql`INSERT INTO lumibase_flow_runs (id, site_id, flow_id, status, input, started_at, created_at) VALUES
    ('run_dead', ${SITE}, 'flow_no_edge', 'running', ${json({ vip: false })}, '2026-10-01 08:00:00', '2026-10-01 08:00:00')`;
}

describe.skipIf(!hasDbIntegrationUrl)('upgrade of a 2.6 database — DB integration', { timeout: 120_000 }, () => {
  const name = `lb_upgrade26_${randomUUID().replaceAll('-', '')}`;
  let admin: postgres.Sql | undefined;
  let sql: postgres.Sql | undefined;
  let db: Database;
  let f: ContractFixture;
  let person: Caller;
  let target: string;
  let before: Rows;
  let after: Rows;

  beforeAll(async () => {
    await connectDbIntegration('upgrade-from-2.6');
    admin = postgres(dbIntegrationUrl!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    target = withDatabaseName(dbIntegrationUrl!, name);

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
    f.app.route('/api/v1/releases', releasesRouter);
    f.app.route('/api/v1/system/feature-catalog', featureCatalogRouter);
    f.app.route('/api/v1/forms', formsRouter);
    person = await f.admin(SITE);
  }, 180_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  });

  const as = (token: string): Caller => ({ token, siteId: SITE });

  // @covers forms-landing 1.4
  it('applies every migration after 0093', async () => {
    expect(SHIPPED_IN_2_6).toBe(94);
    const [applied] = await sql!<{ n: number }[]>`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(applied!.n).toBe(journal.entries.length);
    const added = Object.keys(after).filter((table) => !(table in before));
    expect(added).toEqual(expect.arrayContaining([
      'lumibase_form_definitions', 'lumibase_form_consent_versions', 'lumibase_form_submissions',
      'lumibase_feature_changes', 'lumibase_flow_revisions', 'lumibase_flow_mail_sends',
    ]));
    // 0094 marks every existing site as pruned up to the upgrade, so a cursor from
    // before it keeps the old expiry rule. Every other new table starts empty.
    const pruned = 'lumibase_cdc_pruned';
    expect(added).toContain(pruned);
    expect(after[pruned]!.map((row) => [row.site_id, row.event_id]).sort())
      .toEqual(before['lumibase_sites']!.map((row) => [row.id, '']).sort());
    for (const table of added.filter((name) => name !== pruned)) expect(after[table], `${table} starts empty`).toEqual([]);
  });

  // @covers flows-reliability 3.4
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

  // @covers approval-integrity 2.3
  it('never expires an approval that was already pending', async () => {
    const values = { runId: 'run_approval', siteId: SITE, subjectType: 'tool_call', kind: 'approval', status: 'pending' } as const;
    await db.insert(agentApprovals).values({ ...values, id: 'apr_new', subjectId: 'call_new', expiresAt: new Date('2027-01-01T00:00:00Z') });
    const swept = await sweepExpiredApprovals({ db, now: () => new Date('2099-01-01T00:00:00Z') });
    expect(swept.map((row) => row.approvalId)).toEqual(['apr_new']);
    const [old] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, 'apr_old'));
    expect(old).toMatchObject({ status: 'pending', expiresAt: null, decidedAt: null });
    // A question ends through its own timeout, not through the approval sweep.
    const [question] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, 'apr_question'));
    expect(question).toMatchObject({ kind: 'question', status: 'pending', decidedAt: null });
    const policy = await f.request(person, 'GET', '/api/v1/agent/approvals/policy');
    expect(policy).toMatchObject({ status: 200, body: { data: { counts: { pending: 4, pendingWithoutExpiry: 4 } } } });
    const decided = await f.request(person, 'POST', '/api/v1/agent/approvals/apr_old/decide', { decision: 'rejected' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
  });

  it.each(Object.keys(PARKED))('lets only a person approve a call that 2.6 parked, and runs it once: %s', async (id) => {
    const decide = (caller: Caller) => f.request(caller, 'POST', `/api/v1/agent/approvals/apr_${id}/decide`, { decision: 'approved' });
    const state = async () => ({
      approval: (await db.select().from(agentApprovals).where(eq(agentApprovals.id, `apr_${id}`)))[0]!,
      legacy: (await db.select().from(aiApprovals).where(eq(aiApprovals.id, `ai_${id}`)))[0]!,
      run: (await db.select().from(agentRuns).where(eq(agentRuns.id, `run_${id}`)))[0]!,
      minted: await db.select().from(apiKeys).where(eq(apiKeys.name, 'minted')),
      item: (await db.select().from(items).where(eq(items.id, 'itm_2')))[0]!,
      unwanted: await db.select().from(flows).where(eq(flows.id, 'flow_unwanted')),
    });
    const parked = await state();
    expect(await decide(as(TOKENS.organization))).toMatchObject({ status: 403, body: { errors: [{ code: 'HUMAN_APPROVAL_REQUIRED' }] } });
    expect(await state()).toEqual(parked);

    const approved = await decide(person);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const done = await state();
    expect(done.approval).toMatchObject({ status: 'approved', decidedBy: ADMIN, expiresAt: null, approvalPolicy: 'before_execute' });
    expect(done.run.status).toBe('succeeded');
    if (id === 'mint') {
      expect(done.minted).toHaveLength(1);
      expect(done.minted[0]).toMatchObject({ siteId: SITE, agentScope: null });
    } else if (id === 'drop') {
      expect(parked.unwanted).toHaveLength(1);
      expect(done.unwanted).toEqual([]);
    } else {
      expect(done.item.data).toEqual({ title: 'Approved title', internal: 'hidden' });
    }

    expect((await decide(person)).status).toBe(409);
    expect(await state()).toEqual(done);
  });

  it('does not publish a release that 2.6 scheduled, says why, and publishes it once it is scheduled again', async () => {
    const release = async () => (await db.select().from(releases).where(eq(releases.id, 'rel_due')))[0]!;
    const item = async () => (await db.select().from(items).where(eq(items.id, 'itm_3')))[0]!;
    const untouched = await item();
    expect(await release()).toMatchObject({ status: 'scheduled', createdByPrincipal: null, scheduledByPrincipal: null });

    expect(await sweepDueReleases({ db })).toBe(0);
    expect(await release()).toMatchObject({ status: 'failed', statusReason: expect.stringMatching(/^SCHEDULER_UNKNOWN/), publishedAt: null });
    expect(await item()).toEqual(untouched);
    expect(await sweepDueReleases({ db })).toBe(0);
    const shown = await f.request(person, 'GET', '/api/v1/releases/rel_due');
    expect(shown.body.data.statusReason).toMatch(/^SCHEDULER_UNKNOWN/);

    const at = Date.now() + 3_600_000;
    const again = await f.request(person, 'PATCH', '/api/v1/releases/rel_due', { publishAt: new Date(at).toISOString() });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await release()).toMatchObject({ status: 'scheduled', statusReason: null, scheduledByPrincipal: { type: 'user', siteId: SITE, userId: ADMIN } });
    expect(await sweepDueReleases({ db }, new Date(at + 60_000))).toBe(1);
    expect(await release()).toMatchObject({ status: 'published', statusReason: null });
    expect(await item()).toMatchObject({ status: 'published', data: untouched.data });
  });

  it('keeps what the site chose, and leaves what it never chose off', async () => {
    const feature = async (key: string) => {
      const res = await f.request(person, 'GET', `/api/v1/system/feature-catalog/features/${key}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data;
    };
    const value = (data: { config: Array<{ id: string; value: unknown }> }, id: string) => data.config.find((field) => field.id === id)?.value;
    const review = await feature('content-os-agent-review');
    expect(review).toMatchObject({ enabled: true, flag: { siteValue: true } });
    expect(await feature('content-os-veto-window')).toMatchObject({ enabled: true, flag: { siteValue: true } });
    expect(await feature('content-os-reconciler')).toMatchObject({ enabled: false, flag: { siteValue: null } });
    expect(value(review, 'minConfidence')).toBe(0.95);
    const decisions = await feature('ai-decisions');
    expect(value(decisions, 'enabled')).toBe(true);
    expect(decisions.subFlags).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'ai-decisions.flows', siteValue: true, enabled: true }),
      expect.objectContaining({ key: 'ai-decisions.drift', siteValue: null, enabled: false }),
    ]));
    expect(await feature('content-os-mcp')).toMatchObject({ enabled: true, flag: { siteValue: true } });
    expect(await feature('content-environments')).toMatchObject({ flag: { siteValue: true } });
    expect((await sql!`SELECT 1 FROM lumibase_feature_changes`).length).toBe(0);
    expect(await feature('forms')).toMatchObject({ enabled: false, flag: { siteValue: null } });
    const staff = await f.request(person, 'GET', '/api/v1/forms');
    expect(staff.status, JSON.stringify(staff.body)).toBe(404);
    const site = new Hono<AppEnv>();
    site.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      await next();
    });
    site.get('/forms/:formId/public', getPublicForm);
    // The deployment has released forms and the form is published; the site's own choice is missing.
    await sql!`INSERT INTO lumibase_form_definitions (id, site_id, key, name, status) VALUES ('form_1', ${SITE}, 'contact', 'Contact', 'published')`;
    const visit = () => site.request('/forms/contact/public', {}, { LUMIBASE_RELEASE_FLAGS: 'forms=on' } as never);
    expect((await visit()).status).toBe(404);
    await sql!`UPDATE lumibase_settings SET value = value || '{"forms": true}' WHERE site_id = ${SITE} AND key = 'release.flags'`;
    expect((await visit()).status).toBe(200);
  });

  describe('flows', () => {
    const run = async (flowId: string, runId = `run_${flowId}`, vip = false) => {
      await processFlowRunJob(db, { runId, flowId, siteId: SITE, input: { vip } } as never);
      const [row] = await db.select().from(flowRuns).where(eq(flowRuns.id, runId));
      return row!;
    };

    // @covers flows-reliability 3.3
    it('runs an old condition as before: a false one drawn with the NO handle still goes on to YES', async () => {
      const row = await run('flow_no_edge');
      expect(row).toMatchObject({ status: 'success', steps: { c: { pass: false }, yes: { reached: 'yes' } } });
      expect(row.steps).not.toHaveProperty('no');
      const yes = await run('flow_no_edge', 'run_flow_no_edge_true', true);
      expect(yes).toMatchObject({ status: 'success', steps: { c: { pass: true }, yes: { reached: 'yes' } } });
      expect(yes.steps).not.toHaveProperty('no');
      const failing = await run('flow_bad_path');
      expect(failing).toMatchObject({ status: 'success', steps: { no: { reached: 'no' } } });
      expect(failing.steps).not.toHaveProperty('yes');
      const branched = await run('flow_branched');
      expect(branched).toMatchObject({ status: 'success', steps: { c: { pass: false }, no: { reached: 'no' } } });
      expect(branched.steps).not.toHaveProperty('yes');
    });

    it('closes a run whose 2.6 worker died, and does not run it again', async () => {
      expect(await run('flow_no_edge', 'run_dead')).toMatchObject({ status: 'running' });
      expect(await sweepInterruptedFlowRuns({ db })).toBe(1);
      const row = await run('flow_no_edge', 'run_dead');
      expect(row.status).toBe('error');
      expect(row.error).toContain('FLOW_RUN_INTERRUPTED');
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
      expect(report).toContain('LEGACY_CANVAS_GRAPH');
      expect(report).not.toContain('flow_branched');
      const saved = await call('PATCH', '/flow_no_edge', { name: 'Renamed' });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.data).toMatchObject({ name: 'Renamed', graph: FLOWS.flow_no_edge });
    });
  });

  // @covers agent-run-contract 8.5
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
    const cancel = (caller: Caller, run: string) => f.request(caller, 'POST', `/api/v1/agent/runs/${run}/cancel`);
    const refused = await cancel(scoped, 'run_queued');
    expect(refused).toMatchObject({ status: 409, body: { errors: [{ code: 'NOT_CANCELLABLE' }] } });
    expect(refused).toEqual(await cancel(scoped, 'run_missing'));
    const [queued] = await db.select().from(agentRuns).where(eq(agentRuns.id, 'run_queued'));
    expect(queued).toMatchObject({ status: 'queued', principalAgentScope: null });
    expect((await cancel(person, 'run_queued')).status).toBe(200);
    const [goal] = await db.select().from(agentGoals).where(eq(agentGoals.id, 'goal_lookalike'));
    expect(goal).toMatchObject({ ownerAgent: null, dispatchKey: null, assigneeAgent: `ext:${SCOPE}`, status: 'completed' });
  });

  it('keeps existing API keys working with the same rights, and dead ones dead', async () => {
    const items = await f.request(as(TOKENS.live), 'GET', '/api/v1/items/posts');
    expect(items.status, JSON.stringify(items.body)).toBe(200);
    expect(items.body.data).toHaveLength(3);
    expect(JSON.stringify(items.body)).toContain('First');
    expect(JSON.stringify(items.body)).not.toContain('hidden');
    expect((await f.request(as(TOKENS.live), 'PATCH', '/api/v1/items/posts/itm_1', { data: { title: 'x' } })).status).toBe(403);
    expect((await f.request(as(TOKENS.publishable), 'GET', '/api/v1/items/posts')).body).toEqual(items.body);
    expect(after['lumibase_api_keys']!.map((key) => key['agent_scope'])).toEqual(after['lumibase_api_keys']!.map(() => null));
    // An organization key administers its sites, agent routes included. It is not an agent-scoped key.
    const goals = await f.request(as(TOKENS.organization), 'GET', '/api/v1/agent/goals');
    expect(goals.status, JSON.stringify(goals.body)).toBe(200);
    expect(goals.body.data.map((goal: { id: string }) => goal.id).sort()).toEqual([
      'goal_approval', 'goal_drop', 'goal_edit', 'goal_lookalike', 'goal_mint', 'goal_question', 'goal_queued',
    ]);
    expect((await f.request(as(TOKENS.live), 'GET', '/api/v1/agent/goals')).status).toBe(403);
    expect((await f.request(as(TOKENS.revoked), 'GET', '/api/v1/items/posts')).status).toBe(401);
    expect((await f.request(as(TOKENS.expired), 'GET', '/api/v1/items/posts')).status).toBe(401);
  });

  it('can be migrated again, and take the RLS policies twice, without touching a row', async () => {
    const policies = () => sql!`SELECT tablename, policyname, permissive, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2`;
    const rows = await snapshot(sql!);
    const again = await migrate(target);
    expect(again.code, again.output).toBe(0);
    expect(again.output).toContain('Nothing to apply');
    await sql!.unsafe(RLS_POLICIES);
    const first = [...(await policies())];
    expect(first.filter((policy) => policy['tablename'] === 'lumibase_flow_revisions')).toHaveLength(2);
    await sql!.unsafe(RLS_POLICIES);
    expect([...(await policies())]).toEqual(first);
    expect(await snapshot(sql!)).toEqual(rows);
  });
});
