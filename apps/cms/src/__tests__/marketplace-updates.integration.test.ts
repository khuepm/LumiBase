import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  createDb,
  extensions,
  roles,
  sites,
  userSites,
  users,
  notifications,
  type Database,
} from '@lumibase/database';
import { marketplaceRouter } from '../routes/marketplace';
import type { AppEnv } from '../env';
import { ExtensionVerifierService } from '../services/extension-verifier';

const TEST_DATABASE_URL = process.env.DATABASE_URL;

// Third-party (non-reserved) publish: the bundle URL is unreachable in tests,
// so `warn` keeps signature verification non-blocking while still exercising
// the real gate + verify code path. Reserved `lumibase-*` would still be
// fail-closed regardless of this.
const PUBLISH_ENV = { LUMIBASE_EXT_SIGNATURE_POLICY: 'warn' } as unknown as Record<string, unknown>;

describe('Marketplace Versioning & Updates — integration', () => {
  let db: Database;
  let canConnect = false;
  let app: Hono<AppEnv>;
  // Mutable per-test auth principal + membership role, read by the middleware.
  let actingUserId: string | null = null;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    try {
      db = createDb(TEST_DATABASE_URL);
      await db.execute(sql`SELECT 1`);
      canConnect = true;
    } catch {
      canConnect = false;
    }

    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', 'site_demo');
      c.set('requestId', 'req_test');
      // PermissionService reads the cache off the runtime; undefined is fine.
      c.set('runtime', { cache: undefined } as never);
      // Admin-bypass comes from the user's `user_sites` role in the DB, resolved
      // by PermissionService — not from anything on the request context.
      if (actingUserId) c.set('auth', { userId: actingUserId, roles: [] } as never);
      await next();
    });
    app.route('/api/v1/marketplace', marketplaceRouter);
  });

  beforeEach(async () => {
    if (!canConnect) return;
    actingUserId = null;
    await db.execute(
      sql`TRUNCATE TABLE lumibase_sites, lumibase_extensions, lumibase_user_sites, lumibase_users, lumibase_roles, lumibase_notifications RESTART IDENTITY CASCADE`,
    );
    // Every site-scoped row (roles, user_sites, installed extensions) FKs to
    // this row, so create it up front — the suite must not depend on seed data.
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: 'site_demo', name: 'Demo Site' });
  });

  /** Seed an admin-bypass role in site_demo and a user holding it. */
  async function seedAdmin(email: string): Promise<{ userId: string; roleId: string }> {
    const [role] = await db
      .insert(roles)
      .values({ siteId: 'site_demo', name: `Admin ${email}`, adminAccess: true })
      .returning();
    const [usr] = await db.insert(users).values({ email, status: 'active' }).returning();
    await db.insert(userSites).values({ userId: usr!.id, siteId: 'site_demo', roleId: role!.id });
    return { userId: usr!.id, roleId: role!.id };
  }

  it('correctly discovers updates for installed extensions', async () => {
    if (!canConnect) {
      console.warn('Skipping: DATABASE_URL not set or database not reachable');
      return;
    }

    // 1. Insert global marketplace extensions (siteId IS NULL)
    // - seo-plugin version 1.0.0
    // - seo-plugin version 1.1.0
    // - seo-plugin version 1.2.0 (latest)
    // - another-plugin version 2.0.0
    await db.insert(extensions).values([
      {
        siteId: null,
        name: 'SEO Plugin',
        version: '1.0.0',
        type: 'module',
        bundleUrl: 'http://cdn/seo-1.0.0.js',
        marketplaceSlug: 'seo-plugin',
        publishedAt: new Date(),
      },
      {
        siteId: null,
        name: 'SEO Plugin',
        version: '1.2.0',
        type: 'module',
        bundleUrl: 'http://cdn/seo-1.2.0.js',
        marketplaceSlug: 'seo-plugin',
        publishedAt: new Date(),
      },
      {
        siteId: null,
        name: 'SEO Plugin',
        version: '1.1.0',
        type: 'module',
        bundleUrl: 'http://cdn/seo-1.1.0.js',
        marketplaceSlug: 'seo-plugin',
        publishedAt: new Date(),
      },
      {
        siteId: null,
        name: 'Another Plugin',
        version: '2.0.0',
        type: 'module',
        bundleUrl: 'http://cdn/another-2.0.0.js',
        marketplaceSlug: 'another-plugin',
        publishedAt: new Date(),
      },
    ]);

    // 2. Insert installed extension on site_demo (siteId = 'site_demo')
    // - seo-plugin installed with current version 1.0.0
    // - another-plugin installed with current version 2.0.0 (already up-to-date)
    await db.insert(extensions).values([
      {
        siteId: 'site_demo',
        name: 'SEO Plugin',
        version: '1.0.0',
        type: 'module',
        bundleUrl: 'http://cdn/seo-1.0.0.js',
        marketplaceSlug: 'seo-plugin',
        enabled: true,
      },
      {
        siteId: 'site_demo',
        name: 'Another Plugin',
        version: '2.0.0',
        type: 'module',
        bundleUrl: 'http://cdn/another-2.0.0.js',
        marketplaceSlug: 'another-plugin',
        enabled: true,
      },
    ]);

    // 3. Request updates
    const res = await app.request('/api/v1/marketplace/updates');
    expect(res.status).toBe(200);

    const body = (await res.json()) as { data: Array<{ name: string; currentVersion: string; latestVersion: string; bundleUrl: string }> };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      name: 'SEO Plugin',
      currentVersion: '1.0.0',
      latestVersion: '1.2.0',
      bundleUrl: 'http://cdn/seo-1.2.0.js',
    });
  });

  it('triggers updates notification when publishing a new version', async () => {
    if (!canConnect) {
      console.warn('Skipping: DATABASE_URL not set or database not reachable');
      return;
    }

    // 1. Insert an admin user linked to site_demo (also the acting publisher).
    const { userId } = await seedAdmin('admin@example.com');
    const usr = { id: userId };
    actingUserId = userId;

    // 2. Create a global extension row representing the unpublished draft
    const [draft] = await db.insert(extensions).values({
      siteId: null,
      name: 'Analytics Tool',
      version: '2.0.0',
      type: 'module',
      bundleUrl: 'http://cdn/analytics-2.0.0.js',
      marketplaceSlug: 'analytics-tool',
      publishedAt: null, // draft
    }).returning();

    // 3. Create an installed outdated extension on site_demo
    await db.insert(extensions).values({
      siteId: 'site_demo',
      name: 'Analytics Tool',
      version: '1.0.0',
      type: 'module',
      bundleUrl: 'http://cdn/analytics-1.0.0.js',
      marketplaceSlug: 'analytics-tool',
      enabled: true,
    });

    // 4. Publish the draft via POST /publish
    const publishPayload = {
      extensionId: draft!.id,
      marketplaceSlug: 'analytics-tool',
      publisher: 'Acme Corp',
      signature: 'sig-abc-123',
      signatureAlg: 'ed25519',
      publisherKeyId: 'acme-key-2025',
      bundleSha256: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    };


    const res = await app.request('/api/v1/marketplace/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(publishPayload),
    }, PUBLISH_ENV);

    expect(res.status).toBe(200);

    // 5. Verify a notification was channelling/persisted for usr.id in site_demo
    const notifyRows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipient, usr!.id));

    expect(notifyRows).toHaveLength(1);
    expect(notifyRows[0]!.subject).toBe('Extension Update Available');
    expect(notifyRows[0]!.message).toContain("A new version 2.0.0 of extension 'Analytics Tool' is available. You are currently running 1.0.0.");
    expect(notifyRows[0]!.siteId).toBe('site_demo');
  });

  // ── Security regression: /publish is a privileged, moderated write ─────────
  // Guards the fix for the v0.18.0→HEAD security review finding — publishing to
  // the shared global catalog must require the `extensions:configure`
  // capability and must not skip community moderation.

  async function seedDraft(overrides: Record<string, unknown> = {}): Promise<string> {
    const [draft] = await db
      .insert(extensions)
      .values({
        siteId: null,
        name: 'Analytics Tool',
        version: '2.0.0',
        type: 'module',
        bundleUrl: 'http://cdn/analytics-2.0.0.js',
        marketplaceSlug: 'analytics-tool',
        publishedAt: null,
        ...overrides,
      })
      .returning();
    return draft!.id;
  }

  function publishReq(extensionId: string) {
    return app.request(
      '/api/v1/marketplace/publish',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          extensionId,
          marketplaceSlug: 'analytics-tool',
          publisher: 'Acme Corp',
          signature: 'sig-abc-123',
          signatureAlg: 'ed25519',
          publisherKeyId: 'acme-key-2025',
          bundleSha256: 'a'.repeat(64),
        }),
      },
      PUBLISH_ENV,
    );
  }

  it('rejects publish from a caller without extensions:configure (was: any signed-in user)', async () => {
    if (!canConnect) return;
    const draftId = await seedDraft();

    // A signed-in user who is a plain member (no admin/configure) of the site.
    const [role] = await db
      .insert(roles)
      .values({ siteId: 'site_demo', name: 'Member', adminAccess: false, appAccess: true })
      .returning();
    const [usr] = await db.insert(users).values({ email: 'member@example.com', status: 'active' }).returning();
    await db.insert(userSites).values({ userId: usr!.id, siteId: 'site_demo', roleId: role!.id });
    actingUserId = usr!.id;

    const res = await publishReq(draftId);
    expect(res.status).toBe(403);

    // The row stays unpublished — the badge/catalog can't be spoofed.
    const [row] = await db.select().from(extensions).where(eq(extensions.id, draftId));
    expect(row!.publishedAt).toBeNull();
  });

  it('refuses to publish a community submission that has not been approved', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('mod@example.com');
    actingUserId = userId;

    const pendingId = await seedDraft({ submissionStatus: 'pending', submittedBy: userId });
    const res = await publishReq(pendingId);
    expect(res.status).toBe(409);

    const [row] = await db.select().from(extensions).where(eq(extensions.id, pendingId));
    expect(row!.publishedAt).toBeNull();

    // Once approved, the same moderator can publish it.
    await db
      .update(extensions)
      .set({ submissionStatus: 'approved' })
      .where(eq(extensions.id, pendingId));
    const ok = await publishReq(pendingId);
    expect(ok.status).toBe(200);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── One installed copy per site (migration 0095) ───────────────────────────

  it('lets one of several concurrent installs of a slug through', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('installer@example.com');
    actingUserId = userId;
    await seedDraft({ publishedAt: new Date() });
    // Every request passes the early "already installed?" check before any of
    // them inserts; only the unique index is left to refuse the extra rows.
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { ok: true, reason: 'ok', isOfficial: false };
    });

    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.request('/api/v1/marketplace/extensions/analytics-tool/install', { method: 'POST' }, PUBLISH_ENV),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);

    const rows = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.siteId, 'site_demo'), eq(extensions.marketplaceSlug, 'analytics-tool')));
    expect(rows).toHaveLength(1);
  });

  // ── Submissions list is paged ──────────────────────────────────────────────

  it('pages the submissions list and filters on published', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('mod@example.com');
    actingUserId = userId;
    await seedDraft({ marketplaceSlug: 'a', submissionStatus: 'approved', submittedBy: userId });
    await seedDraft({ marketplaceSlug: 'b', submissionStatus: 'approved', submittedBy: userId });
    await seedDraft({ marketplaceSlug: 'c', submissionStatus: 'approved', submittedBy: userId, publishedAt: new Date() });
    await seedDraft({ marketplaceSlug: 'd', submissionStatus: 'pending', submittedBy: userId });
    // An installed copy on a site is never a submission row.
    await db.insert(extensions).values({
      siteId: 'site_demo', name: 'X', version: '1.0.0', type: 'module', bundleUrl: 'http://cdn/x.js',
      marketplaceSlug: 'a', submissionStatus: 'approved',
    });

    type Page = { data: Array<{ marketplaceSlug: string }>; meta: { page: number; perPage: number; total: number; totalPages: number } };
    const get = async (query: string) => {
      const res = await app.request(`/api/v1/marketplace/submissions?${query}`, {}, PUBLISH_ENV);
      return { status: res.status, body: (await res.json()) as Page };
    };

    const first = await get('status=approved&published=false&perPage=1');
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(1);
    expect(first.body.meta).toEqual({ page: 1, perPage: 1, total: 2, totalPages: 2 });
    const second = await get('status=approved&published=false&perPage=1&page=2');
    expect(second.body.data).toHaveLength(1);
    expect([first.body.data[0]!.marketplaceSlug, second.body.data[0]!.marketplaceSlug].sort()).toEqual(['a', 'b']);

    expect((await get('status=approved')).body.meta.total).toBe(3);
    expect((await get('')).body.data.map((r) => r.marketplaceSlug)).toEqual(['d']);
    // perPage is capped.
    expect((await get('perPage=100000')).body.meta.perPage).toBe(100);
    expect((await get('status=everything')).status).toBe(400);
  });

  const submitReq = (slug: string, version = '1.0.0') =>
    app.request(
      '/api/v1/marketplace/submit',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'One More', version, type: 'module', marketplaceSlug: slug, bundleUrl: `https://cdn.example/${slug}.js` }),
      },
      PUBLISH_ENV,
    );

  it('survives a page number far past the end', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('mod@example.com');
    actingUserId = userId;
    await seedDraft({ submissionStatus: 'pending', submittedBy: userId });
    const res = await app.request('/api/v1/marketplace/submissions?page=99999999999999999999&perPage=100', {}, PUBLISH_ENV);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown[]; meta: { total: number } })).toMatchObject({ data: [], meta: { total: 1 } });
  });

  it('caps open submissions per submitter', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('author@example.com');
    const [other] = await db.insert(users).values({ email: 'other@example.com', status: 'active' }).returning();
    actingUserId = userId;
    for (let i = 0; i < 9; i += 1) {
      await seedDraft({ marketplaceSlug: `mine-${i}`, submissionStatus: 'pending', submittedBy: userId });
    }
    // An approved row that is not published yet still occupies a slot.
    await seedDraft({ marketplaceSlug: 'mine-9', submissionStatus: 'approved', submittedBy: userId });
    expect((await submitReq('one-more')).status).toBe(429);
    // Replacing one of the ten is not an eleventh.
    expect((await submitReq('mine-3', '1.0.1')).status).toBe(200);

    // Another account is not affected, and a reviewed submission frees a slot.
    actingUserId = other!.id;
    expect((await submitReq('theirs')).status).toBe(201);
    actingUserId = userId;
    await db
      .update(extensions)
      .set({ submissionStatus: 'rejected' })
      .where(eq(extensions.marketplaceSlug, 'mine-0'));
    expect((await submitReq('one-more')).status).toBe(201);
  });

  it('holds the cap when many submissions arrive at once', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('burst@example.com');
    actingUserId = userId;
    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => submitReq(`burst-${i}`)));
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(10);
    const rows = await db.select().from(extensions).where(eq(extensions.submittedBy, userId));
    expect(rows).toHaveLength(10);
  });

  it('keeps one row per submitter and slug, and one open submission per slug', async () => {
    if (!canConnect) return;
    const { userId: first } = await seedAdmin('first@example.com');
    const { userId: second } = await seedAdmin('second@example.com');
    actingUserId = first;
    const responses = await Promise.all([submitReq('same-slug'), submitReq('same-slug', '1.0.1'), submitReq('same-slug', '1.0.2')]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(await db.select().from(extensions).where(eq(extensions.marketplaceSlug, 'same-slug'))).toHaveLength(1);

    actingUserId = second;
    expect((await submitReq('same-slug')).status).toBe(409);

    // Rejected submissions are kept, the newest 20 per account.
    actingUserId = first;
    for (let i = 0; i < 25; i += 1) {
      await seedDraft({
        marketplaceSlug: `old-${i}`, submissionStatus: 'rejected', submittedBy: first,
        installedAt: new Date(Date.UTC(2026, 0, 1 + i)),
      });
    }
    expect((await submitReq('fresh')).status).toBe(201);
    const rejected = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.submittedBy, first), eq(extensions.submissionStatus, 'rejected')));
    expect(rejected.map((r) => r.marketplaceSlug).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `old-${i + 5}`).sort());
  });

  // ── A published slug stays with its publisher ──────────────────────────────

  function publishAs(extensionId: string, marketplaceSlug: string) {
    return app.request(
      '/api/v1/marketplace/publish',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          extensionId, marketplaceSlug, publisher: 'Acme Corp', signature: 'sig-abc-123', signatureAlg: 'ed25519',
          publisherKeyId: 'acme-key-2025', bundleSha256: 'a'.repeat(64),
        }),
      },
      PUBLISH_ENV,
    );
  }
  const errorCode = async (res: Response) => ((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code;

  it('refuses to publish under a slug another submitter already published', async () => {
    if (!canConnect) return;
    const { userId: owner } = await seedAdmin('owner@example.com');
    const { userId: intruder } = await seedAdmin('intruder@example.com');
    await seedDraft({ version: '1.0.0', submissionStatus: 'approved', submittedBy: owner, publishedAt: new Date() });

    // The intruder's approved submission sits under another slug: the request
    // cannot move it onto the owner's.
    const theirs = await seedDraft({ version: '9.0.0', marketplaceSlug: 'something-else', submissionStatus: 'approved', submittedBy: intruder });
    actingUserId = intruder;
    const moved = await publishAs(theirs, 'analytics-tool');
    expect(moved.status).toBe(409);
    expect(await errorCode(moved)).toBe('SLUG_MISMATCH');
    // Nor can they submit the owner's slug ...
    expect((await submitReq('analytics-tool', '9.0.0')).status).toBe(409);
    // ... and a row that carries it anyway (written before these checks) stays out.
    const planted = await seedDraft({ version: '9.0.1', submissionStatus: 'approved', submittedBy: intruder });
    const refused = await publishAs(planted, 'analytics-tool');
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe('SLUG_TAKEN');
    for (const id of [theirs, planted]) {
      const [row] = await db.select().from(extensions).where(eq(extensions.id, id));
      expect(row!.publishedAt).toBeNull();
    }

    // The owner submits and publishes the next version under the same slug.
    actingUserId = owner;
    const submitted = await submitReq('analytics-tool', '1.1.0');
    expect(submitted.status).toBe(201);
    const next = ((await submitted.json()) as { data: { id: string } }).data.id;
    expect((await publishAs(next, 'analytics-tool')).status).toBe(409); // still pending
    await db.update(extensions).set({ submissionStatus: 'approved' }).where(eq(extensions.id, next));
    expect((await publishAs(next, 'analytics-tool')).status).toBe(200);
  });

  it('lets one of two rows take a free slug when both are published at once', async () => {
    if (!canConnect) return;
    const { userId: one } = await seedAdmin('one@example.com');
    const { userId: two } = await seedAdmin('two@example.com');
    const a = await seedDraft({ submissionStatus: 'approved', submittedBy: one });
    const b = await seedDraft({ submissionStatus: 'approved', submittedBy: two });
    actingUserId = one;
    const responses = await Promise.all([publishAs(a, 'analytics-tool'), publishAs(b, 'analytics-tool')]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const live = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.marketplaceSlug, 'analytics-tool'), sql`${extensions.publishedAt} is not null`));
    expect(live).toHaveLength(1);
  });

  it('does not publish a reserved slug without an official signature', async () => {
    if (!canConnect) return;
    const { userId } = await seedAdmin('mod@example.com');
    actingUserId = userId;
    // A row that was never given a slug: the request names a reserved one.
    const id = await seedDraft({ marketplaceSlug: null, submissionStatus: 'approved', submittedBy: userId });
    const res = await publishAs(id, 'lumibase-pageview-counter');
    expect(res.status).toBe(400);
    const [row] = await db.select().from(extensions).where(eq(extensions.id, id));
    expect(row!.publishedAt).toBeNull();
  });
});
