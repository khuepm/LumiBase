import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  collections,
  permissions as permissionsTable,
  policies,
  rolePolicies,
  roles,
  sites,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { tmRouter } from '../routes/translation-memory';
import { PermissionService } from '../services/permission-service';

/**
 * Migration 0092 (security hardening round 2, A-B3), REAL PostgreSQL: the
 * migration file itself is executed against seeded roles and policies, then
 * `/api/v1/tm` is asked through the real permission service. Every DeepL
 * request is a stubbed `fetch`.
 *
 * Before 0092, `/tm` needed `lumibase_translation_memory` /
 * `lumibase_machine_translation` grants that nothing had ever written, so the
 * upgrade took translation away from every existing non-admin editor and key.
 */
const SITE = 'tmgrant_site';
const KEY = 'tmgrant-test-deepl-key';
const MIGRATION = fileURLToPath(new URL('../../../../packages/database/drizzle/0092_translation_permissions_backfill.sql', import.meta.url));

const ROLE = {
  editor: 'tmgrant_role_editor',
  deleter: 'tmgrant_role_deleter',
  reader: 'tmgrant_role_reader',
  access: 'tmgrant_role_access',
  none: 'tmgrant_role_none',
} as const;
const user = (role: keyof typeof ROLE) => ({ userId: `u_tmgrant_${role}`, siteId: SITE, roles: [], roleId: ROLE[role] });
const editorKey = { type: 'api_key', apiKeyId: 'k_tmgrant', siteId: SITE, roles: [], roleId: ROLE.editor, apiKey: { id: 'k_tmgrant', prefix: 'lbk_tmgrant', scope: 'site' } };

type Body = { data?: Record<string, unknown>; errors?: Array<{ code: string }> };

describe.skipIf(!hasDbIntegrationUrl)('0092 translation permission backfill (real PostgreSQL)', () => {
  let db: Database;
  const cache = new MemoryCacheProvider();
  const policyIds: Record<string, string> = {};

  const call = async (method: string, path: string, auth: Record<string, unknown>, body?: unknown) => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('runtime', { cache } as unknown as AppEnv['Variables']['runtime']);
      c.set('auth', auth as never);
      await next();
    });
    app.route('/api/v1/tm', tmRouter);
    const res = await app.request(
      `https://cms.example/api/v1/tm${path}`,
      { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      { DEEPL_API_KEY: KEY } as never,
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
  const lookup = (auth: Record<string, unknown>) => call('POST', '/lookup', auth, { query: 'Hello', sourceLang: 'en', targetLang: 'vi' });
  const translate = (auth: Record<string, unknown>) => call('POST', '/translate', auth, { text: 'Hello there', from: 'en', to: 'vi' });
  const learn = (auth: Record<string, unknown>, sourceText: string) =>
    call('POST', '', auth, { sourceLang: 'en', targetLang: 'vi', sourceText, targetText: `vi:${sourceText}` });

  const runMigration = async () => {
    const statements = readFileSync(MIGRATION, 'utf8').split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
    for (const statement of statements) await db.execute(sql.raw(statement));
    // A running instance picks the rows up when its cached bundles expire
    // (60 s); the test moves the site's permission version instead of waiting.
    await PermissionService.bumpVersion(cache, SITE);
  };
  const grantsOf = (policyId: string) =>
    db
      .select({ collection: permissionsTable.collection, action: permissionsTable.action })
      .from(permissionsTable)
      .where(and(
        eq(permissionsTable.siteId, SITE),
        eq(permissionsTable.policyId, policyId),
        inArray(permissionsTable.collection, ['lumibase_translation_memory', 'lumibase_machine_translation']),
      ))
      .orderBy(permissionsTable.collection, permissionsTable.action);

  beforeAll(async () => {
    db = await connectDbIntegration('translation-permissions-backfill');
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE, defaultLanguage: 'en' });
    await db.insert(collections).values({ siteId: SITE, name: 'posts' });
    const content = (actions: string[]) => actions.map((action) => ({ collection: 'posts', action }));
    const shapes: Record<keyof typeof ROLE, Array<{ collection: string; action: string }>> = {
      editor: content(['read', 'create', 'update']),
      deleter: content(['read', 'update', 'delete']),
      reader: content(['read']),
      // Updating a system collection is not editing content.
      access: [{ collection: 'roles', action: 'update' }, { collection: 'policies', action: 'delete' }],
      none: [],
    };
    for (const [name, rows] of Object.entries(shapes) as Array<[keyof typeof ROLE, typeof shapes.editor]>) {
      await db.insert(roles).values({ id: ROLE[name], siteId: SITE, name, adminAccess: false, appAccess: true });
      const [policy] = await db.insert(policies).values({ siteId: SITE, name, adminAccess: false, appAccess: true }).returning();
      policyIds[name] = policy!.id;
      if (rows.length > 0) await db.insert(permissionsTable).values(rows.map((row) => ({ siteId: SITE, policyId: policy!.id, ...row, fields: ['*'] })));
      await db.insert(rolePolicies).values({ roleId: ROLE[name], policyId: policy!.id, priority: 0 });
    }
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { text: string[]; target_lang: string };
      return new Response(JSON.stringify({ translations: body.text.map((text) => ({ text: `[${body.target_lang}] ${text}` })) }), { status: 200 });
    }));
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db) await db.delete(sites).where(eq(sites.id, SITE));
  });

  it('grants translation to every policy that edits content, and only to those, idempotently', async () => {
    // Before: an editor with content update lost translation in the upgrade.
    expect((await lookup(user('editor'))).status).toBe(403);
    expect((await translate(user('editor'))).status).toBe(403);
    expect((await lookup(editorKey)).status).toBe(403);

    await runMigration();

    const tm = (action: string) => ({ collection: 'lumibase_translation_memory', action });
    const editorGrants = [{ collection: 'lumibase_machine_translation', action: 'create' }, tm('create'), tm('read'), tm('update')];
    expect(await grantsOf(policyIds['editor']!)).toEqual(editorGrants);
    expect(await grantsOf(policyIds['deleter']!)).toEqual([
      { collection: 'lumibase_machine_translation', action: 'create' }, tm('create'), tm('delete'), tm('read'), tm('update'),
    ]);
    expect(await grantsOf(policyIds['reader']!)).toEqual([]);
    expect(await grantsOf(policyIds['access']!)).toEqual([]);
    expect(await grantsOf(policyIds['none']!)).toEqual([]);

    // Re-runnable: a second run changes nothing.
    await runMigration();
    expect(await grantsOf(policyIds['editor']!)).toEqual(editorGrants);
  });

  it('after the backfill: editors and their keys translate again; delete follows content delete', async () => {
    expect((await lookup(user('editor'))).status).toBe(200);
    expect((await translate(user('editor'))).status).toBe(200);
    expect((await learn(user('editor'), 'Good morning')).status).toBe(201);
    expect((await lookup(editorKey)).status).toBe(200);
    expect((await translate(editorKey)).status).toBe(200);

    const created = await learn(user('deleter'), 'Good night');
    const id = (created.body.data as { id: string }).id;
    expect((await call('DELETE', `/${id}`, user('editor'))).status).toBe(403);
    expect((await call('DELETE', `/${id}`, user('deleter'))).status).toBe(200);
  });

  it('still refused: a zero-permission member, a read-only member, and a system-collection manager', async () => {
    for (const role of ['none', 'reader', 'access'] as const) {
      expect((await lookup(user(role))).status).toBe(403);
      expect((await translate(user(role))).status).toBe(403);
      expect((await learn(user(role), `nope ${role}`)).status).toBe(403);
    }
  });
});
