import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import {
  backendTemplateInstallations,
  collections,
  items,
  sites,
  systemState,
  users,
  type Database,
} from '@lumibase/database';
import app from '../index';
import { STANDARD_LOCKOUT_POLICY } from '../modules/setup/policy-codec';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * #1366 (epic #900, BT09-AC07): backend templates against a LIVE CMS.
 *
 * The Chromium E2E of the Studio install review (`apps/studio/e2e/
 * backend-templates.e2e.mjs`) answers /api with a stateful fake. This suite
 * closes that gap on the server side: the real Hono `app`, every global and
 * authenticated middleware layer, a real login, real PostgreSQL and Redis
 * (docker runtime), over HTTP:
 *
 *   setup → login → plan official `wordpress-alike` → install (+ replay)
 *   → create content in the installed collections → uninstall → back to the
 *   pre-install schema fingerprint.
 *
 * "Uninstall": the CMS has no destructive uninstall verb by design
 * (requirements: "no destructive rollback claim without content-aware
 * migrations"). Removing an installed template is the ordinary schema API —
 * delete its relations, then its collections — which this test drives; the
 * installation row stays as provenance.
 *
 * Runs in CI in the `e2e-golden-path` job (Postgres 16 + Redis 7 services).
 * Needs: LUMIBASE_RUNTIME=docker, LUMIBASE_ENV=development, JWT_SECRET,
 * DATABASE_URL, REDIS_URL. Skips without DATABASE_URL; fails if it is set but
 * the database does not answer.
 */

const SITE = '__default__';
const ADMIN_EMAIL = 'templates-live@example.test';
const ADMIN_PASSWORD = 'Templates-Live-E2E-1!';
const PREFIX = 'wp_';

const ENV = { ...process.env } as unknown as Record<string, unknown>;
let bearer = '';

async function request(path: string, init?: RequestInit): Promise<Response> {
  return app.request(path, init, ENV);
}

function headers(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-lumi-site': SITE, authorization: bearer };
}

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await request(`/api/v1${path}`, { method, headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

type Plan = { data: { id: string; status: string; targetFingerprint: string; report: { conflicts?: string[] } } };
type Installation = { data: { id: string; status: string; resources: { collections: string[]; relations: number } }; meta?: { replayed: boolean } };

describe.skipIf(!hasDbIntegrationUrl)('Backend templates on a live CMS: install → content → uninstall (#1366)', () => {
  let db: Database;

  // Same reset as the golden path: uninitialized instance, default site gone.
  async function resetFixture(): Promise<void> {
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(users).where(eq(users.isBootstrap, true)).catch(() => undefined);
    await db.delete(systemState).catch(() => undefined);
  }

  beforeAll(async () => {
    db = await connectDbIntegration('backend-templates-live-e2e');
    await resetFixture();

    const complete = await request('/api/v1/setup/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        account: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, firstName: 'Templates', lastName: 'Live' },
        adminPath: '/lumi-e2e-templates',
        policy: STANDARD_LOCKOUT_POLICY,
        project: { defaultLanguage: 'en', siteUrl: 'https://templates.example.test', displayTitle: 'Templates E2E' },
      }),
    });
    expect(complete.status).toBe(201);

    const login = await request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lumi-site': SITE },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    expect(login.status).toBe(200);
    bearer = `Bearer ${((await login.json()) as { data: { token: string } }).data.token}`;
  });

  afterAll(async () => {
    if (db) await resetFixture();
  });

  it('installs wordpress-alike, takes content, and uninstalls back to the original schema', async () => {
    // ── 0. A pre-existing collection the template must leave alone ──────────
    expect((await call('POST', '/collections', { name: 'notes' })).status).toBe(201);
    const note = await call<{ data: { id: string } }>('POST', '/items/notes', { data: { text: 'before the template' }, status: 'published' });
    expect(note.status).toBe(201);

    // ── 1. The official catalog lists the template ──────────────────────────
    const official = await call<{ data: Array<{ slug: string; versions: string[] }> }>('GET', '/backend-templates/official');
    expect(official.status).toBe(200);
    const wp = official.body.data.find((t) => t.slug === 'wordpress-alike');
    expect(wp, 'official wordpress-alike template').toBeTruthy();

    // ── 2. Plan (schema only, namespaced) ───────────────────────────────────
    const planInput = { template: { source: 'official', slug: 'wordpress-alike', version: wp!.versions[0]! }, targetSiteId: SITE, namespace: { prefix: PREFIX } };
    const plan = await call<Plan>('POST', '/backend-templates/plans', planInput);
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    expect(plan.body.data.status).toBe('planned');
    const fingerprintBefore = plan.body.data.targetFingerprint;

    // ── 3. Install, then replay the same key ────────────────────────────────
    const key = 'e2e-live-install-1';
    const install = await call<Installation>('POST', '/backend-templates/installations', { planId: plan.body.data.id, idempotencyKey: key });
    expect(install.status, JSON.stringify(install.body)).toBe(201);
    expect(install.body.data.status).toBe('completed');
    const installed = install.body.data.resources.collections;
    expect([...installed].sort()).toEqual(
      ['authors', 'categories', 'comments', 'pages', 'post_categories', 'post_tags', 'posts', 'tags'].map((n) => `${PREFIX}${n}`).sort(),
    );
    const replay = await call<Installation>('POST', '/backend-templates/installations', { planId: plan.body.data.id, idempotencyKey: key });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ data: { id: install.body.data.id }, meta: { replayed: true } });

    const listed = await call<{ data: Array<{ name: string }> }>('GET', '/collections');
    expect(listed.body.data.map((c) => c.name)).toEqual(expect.arrayContaining([...installed, 'notes']));

    // ── 4. Content in the installed collections, through the item API ──────
    const author = await call<{ data: { id: string } }>('POST', `/items/${PREFIX}authors`, { data: { name: 'Ada Lovelace', slug: 'ada' } });
    expect(author.status, JSON.stringify(author.body)).toBe(201);
    const post = await call<{ data: { id: string } }>('POST', `/items/${PREFIX}posts`, {
      data: { title: 'Hello from a template', slug: 'hello', author: author.body.data.id },
      status: 'published',
    });
    expect(post.status, JSON.stringify(post.body)).toBe(201);
    // The template's rules are live: required fields and the m2o target.
    expect((await call('POST', `/items/${PREFIX}posts`, { data: { slug: 'no-title' } })).status).toBe(400);
    const dangling = await call('POST', `/items/${PREFIX}posts`, { data: { title: 'Dangling', slug: 'dangling', author: 'does-not-exist' } });
    expect(dangling.status).toBe(400);
    const read = await call<{ data: { id: string; data: Record<string, unknown> } }>('GET', `/items/${PREFIX}posts/${post.body.data.id}`);
    expect(read.status).toBe(200);
    expect(read.body.data.data).toMatchObject({ title: 'Hello from a template', author: author.body.data.id });

    // ── 5. Uninstall: relations first, then the installed collections ───────
    const rels = await call<{ data: Array<{ id: string; manyCollection: string; oneCollection: string | null }> }>('GET', '/relations');
    expect(rels.status).toBe(200);
    const ours = rels.body.data.filter((r) => installed.includes(r.manyCollection) || (r.oneCollection !== null && installed.includes(r.oneCollection)));
    expect(ours.length).toBe(install.body.data.resources.relations);
    for (const relation of ours) {
      expect((await call('DELETE', `/relations/${relation.id}`)).status).toBe(204);
    }
    for (const name of installed) {
      const removed = await call('DELETE', `/collections/${name}`);
      expect(removed.status, `${name}: ${JSON.stringify(removed.body)}`).toBe(204);
    }

    // ── 6. Back where we started ────────────────────────────────────────────
    const after = await call<{ data: Array<{ name: string }> }>('GET', '/collections');
    expect(after.body.data.map((c) => c.name)).toEqual(['notes']);
    expect((await call('GET', `/items/${PREFIX}posts/${post.body.data.id}`)).status).toBe(404);
    // No template collection or item is left in the database either.
    const left = await db.select().from(collections).where(and(eq(collections.siteId, SITE), inArray(collections.name, installed)));
    expect(left).toEqual([]);
    const contentLeft = await db.select({ id: items.id }).from(items).where(inArray(items.id, [author.body.data.id, post.body.data.id]));
    expect(contentLeft).toEqual([]);
    // The pre-existing content is untouched.
    const kept = await call<{ data: { data: Record<string, unknown> } }>('GET', `/items/notes/${note.body.data.id}`);
    expect(kept.body.data.data).toMatchObject({ text: 'before the template' });
    // A fresh plan sees exactly the pre-install schema, with no conflicts:
    // the template can be installed again.
    const again = await call<Plan>('POST', '/backend-templates/plans', planInput);
    expect(again.status).toBe(201);
    expect(again.body.data.targetFingerprint).toBe(fingerprintBefore);
    expect(again.body.data.report.conflicts ?? []).toEqual([]);
    // Provenance stays: the installation record is still readable.
    const record = await call<Installation>('GET', `/backend-templates/installations/${install.body.data.id}`);
    expect(record.status).toBe(200);
    const rows = await db.select().from(backendTemplateInstallations).where(eq(backendTemplateInstallations.siteId, SITE));
    expect(rows).toHaveLength(1);
  });
});
