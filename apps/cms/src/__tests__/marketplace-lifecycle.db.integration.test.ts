import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  auditLog,
  extensions,
  notifications,
  publisherKeys,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { marketplaceRouter } from '../routes/marketplace';
import { marketplaceLifecycleRouter } from '../routes/marketplace-lifecycle';
import { actionMessage, type LifecycleAction } from '../services/marketplace-lifecycle';
import type { AppEnv, Bindings } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * #646 (epic #643 M03) — yank / unpublish / deprecate against a real Postgres
 * (skipped without DATABASE_URL) with real Ed25519 publish signatures and
 * real signed owner proofs.
 */

const SITE = 'site_life646';
const ENV = {} as unknown as Bindings;

interface Signer {
  keyId: string;
  pem: string;
  sign(bytes: Uint8Array<ArrayBuffer>): Promise<string>;
}

async function makeSigner(keyId: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return {
    keyId,
    pem: `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString('base64')}\n-----END PUBLIC KEY-----`,
    async sign(bytes) {
      return Buffer.from(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes))).toString('base64');
    },
  };
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).toString('hex');
}

const bundles = new Map<string, Uint8Array<ArrayBuffer>>();
const realFetch = globalThis.fetch;

async function pkg(signer: Signer, slug: string, version: string, body?: string) {
  const bytes = new TextEncoder().encode(body ?? `export default "${slug}@${version}";`);
  const bundleUrl = `https://cdn.example.com/${slug}/${version}/${await sha256Hex(bytes)}.js`;
  bundles.set(bundleUrl, bytes);
  return {
    name: slug,
    version,
    type: 'hook',
    marketplaceSlug: slug,
    publisher: 'Acme',
    bundleUrl,
    bundleSha256: await sha256Hex(bytes),
    signature: await signer.sign(bytes),
    signatureAlg: 'ed25519',
    publisherKeyId: signer.keyId,
    manifest: { marketplace: { description: `${slug} for tests` } },
  };
}

describe.skipIf(!hasDbIntegrationUrl)('marketplace version lifecycle (#646)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let actingUserId: string | null = null;
  let acme: Signer;
  let other: Signer;
  let official: Signer;

  beforeAll(async () => {
    db = await connectDbIntegration('marketplace-lifecycle');
    acme = await makeSigner('acme-1');
    other = await makeSigner('other-1');
    official = await makeSigner('lumibase-official-v1');
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bytes = bundles.get(url);
      if (!bytes) return new Response('not found', { status: 404 });
      // A real bundle host declares a JavaScript type; the hardened fetch (#647) requires one.
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/javascript' } });
    });
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('requestId', 'req_646');
      c.set('runtime', { cache: undefined } as never);
      if (actingUserId) c.set('auth', { userId: actingUserId, email: 'mod@example.com', roles: [] } as never);
      await next();
    });
    app.route('/api/v1/marketplace', marketplaceRouter);
    app.route('/api/v1/marketplace', marketplaceLifecycleRouter);
  });

  afterAll(() => {
    vi.stubGlobal('fetch', realFetch);
  });

  beforeEach(async () => {
    actingUserId = null;
    bundles.clear();
    await db.execute(
      sql`TRUNCATE TABLE lumibase_sites, lumibase_extensions, lumibase_user_sites, lumibase_users, lumibase_roles, lumibase_notifications, lumibase_publisher_keys, lumibase_audit_log RESTART IDENTITY CASCADE`,
    );
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Lifecycle site',
    });
    await db.insert(publisherKeys).values([
      { keyId: acme.keyId, publicKeyPem: acme.pem, publisher: 'Acme' },
      { keyId: other.keyId, publicKeyPem: other.pem, publisher: 'Other Corp' },
      { keyId: official.keyId, publicKeyPem: official.pem, publisher: 'LumiBase', official: true },
    ]);
  });

  async function seedUser(email: string, adminAccess: boolean): Promise<string> {
    const [role] = await db.insert(roles).values({ siteId: SITE, name: `Role ${email}`, adminAccess }).returning();
    const [usr] = await db.insert(users).values({ email, status: 'active' }).returning();
    await db.insert(userSites).values({ userId: usr!.id, siteId: SITE, roleId: role!.id });
    return usr!.id;
  }

  async function asModerator(): Promise<void> {
    actingUserId = await seedUser(`mod-${Math.random().toString(36).slice(2)}@example.com`, true);
  }

  const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  function publish(body: unknown) {
    return app.request('/api/v1/marketplace/publish', json(body), ENV);
  }

  async function proof(signer: Signer, action: LifecycleAction, slug: string, version: string | null, issuedAt = new Date().toISOString()) {
    const bytes = new TextEncoder().encode(actionMessage(action, slug, version, issuedAt));
    return { publisherKeyId: signer.keyId, signatureAlg: 'ed25519', issuedAt, signature: await signer.sign(bytes) };
  }

  async function yank(signer: Signer, slug: string, version: string, extra: Record<string, unknown> = {}) {
    return app.request(
      `/api/v1/marketplace/extensions/${slug}/versions/${version}/yank`,
      json({ reason: 'broken build', ...extra, ...(await proof(signer, 'yank', slug, version)) }),
      ENV,
    );
  }

  async function unpublish(signer: Signer, slug: string) {
    return app.request(`/api/v1/marketplace/extensions/${slug}/unpublish`, json(await proof(signer, 'unpublish', slug, null)), ENV);
  }

  async function detail(slug: string) {
    const res = await app.request(`/api/v1/marketplace/extensions/${slug}`);
    return { status: res.status, body: (await res.json()) as { data?: { latestVersion: string; versions: Array<{ version: string }>; deprecated: unknown } } };
  }

  async function install(slug: string, version: string, enabled = true) {
    const [src] = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.marketplaceSlug, slug), isNull(extensions.siteId), eq(extensions.version, version)));
    await db.insert(extensions).values({
      siteId: SITE,
      key: slug,
      name: slug,
      version,
      type: 'hook',
      enabled,
      bundleUrl: src!.bundleUrl,
      manifest: {},
      bundleSha256: src!.bundleSha256,
      marketplaceSlug: slug,
    });
  }

  async function seedTwoVersions() {
    await asModerator();
    expect((await publish(await pkg(acme, 'acme-seo', '1.0.0'))).status).toBe(201);
    expect((await publish(await pkg(acme, 'acme-seo', '1.1.0'))).status).toBe(201);
  }

  it('yanking the latest recomputes latest from the remaining versions; last yank unlists the listing', async () => {
    await seedTwoVersions();
    const res = await yank(acme, 'acme-seo', '1.1.0');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { latestVersion: string; listingState: string } }).data).toMatchObject({
      latestVersion: '1.0.0',
      listingState: 'listed',
    });
    const d = await detail('acme-seo');
    expect(d.body.data!.latestVersion).toBe('1.0.0');
    expect(d.body.data!.versions.map((v) => v.version)).toEqual(['1.0.0']);

    const last = await yank(acme, 'acme-seo', '1.0.0');
    expect(((await last.json()) as { data: { latestVersion: string | null; listingState: string } }).data).toMatchObject({
      latestVersion: null,
      listingState: 'unlisted',
    });
    expect((await detail('acme-seo')).status).toBe(404);
  });

  it('yank is idempotent and never rewrites the first yank', async () => {
    await seedTwoVersions();
    await yank(acme, 'acme-seo', '1.1.0', { reason: 'first' });
    const again = await yank(acme, 'acme-seo', '1.1.0', { reason: 'second' });
    expect(again.status).toBe(200);
    const [row] = await db.select().from(extensions).where(and(eq(extensions.version, '1.1.0'), isNull(extensions.siteId)));
    expect(row!.yankedReason).toBe('first');
    const entries = await db.select().from(auditLog).where(eq(auditLog.event, 'marketplace_version_yanked'));
    expect(entries).toHaveLength(1);
  });

  it('re-publishing a yanked version is 409 VERSION_YANKED (same or different bytes); a bump works', async () => {
    await seedTwoVersions();
    await yank(acme, 'acme-seo', '1.1.0');
    const same = await publish(await pkg(acme, 'acme-seo', '1.1.0'));
    expect(same.status).toBe(409);
    expect(((await same.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VERSION_YANKED');
    const diff = await publish(await pkg(acme, 'acme-seo', '1.1.0', 'export default "changed";'));
    expect(diff.status).toBe(409);
    expect((await publish(await pkg(acme, 'acme-seo', '1.1.1'))).status).toBe(201);
    expect((await detail('acme-seo')).body.data!.latestVersion).toBe('1.1.1');
  });

  it('an install of a yanked version keeps running, is notified, and /updates suggests the highest published version', async () => {
    await seedTwoVersions();
    await seedUser('site-admin@example.com', true);
    await install('acme-seo', '1.1.0');
    expect((await yank(acme, 'acme-seo', '1.1.0')).status).toBe(200);

    const [inst] = await db.select().from(extensions).where(eq(extensions.siteId, SITE));
    expect(inst!.enabled).toBe(true);
    const notes = await db.select().from(notifications);
    expect(notes.some((n) => n.subject === 'Extension Version Removed' && n.message?.includes('Upgrade to 1.0.0'))).toBe(true);

    const updates = await app.request('/api/v1/marketplace/updates', {}, ENV);
    const body = (await updates.json()) as { data: Array<{ currentVersion: string; latestVersion: string | null; yanked?: { reason: string } }> };
    expect(body.data[0]).toMatchObject({ currentVersion: '1.1.0', latestVersion: '1.0.0', yanked: { reason: 'broken build' } });
  });

  it('disableInstalled=true forces enabled=false on every site and audits it', async () => {
    await seedTwoVersions();
    await install('acme-seo', '1.1.0', true);
    await install('acme-seo', '1.0.0', true);
    const res = await yank(acme, 'acme-seo', '1.1.0', { disableInstalled: true });
    expect(((await res.json()) as { data: { disabledInstalls: number } }).data.disabledInstalls).toBe(1);
    const installs = await db.select().from(extensions).where(eq(extensions.siteId, SITE));
    expect(installs.find((i) => i.version === '1.1.0')!.enabled).toBe(false);
    expect(installs.find((i) => i.version === '1.0.0')!.enabled).toBe(true);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.event, 'marketplace_version_yanked'));
    expect(entry!.metadata).toMatchObject({ slug: 'acme-seo', version: '1.1.0', disableInstalled: true, disabledInstalls: 1 });
    expect(entry!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/); // uuidv7
  });

  it('unpublish hides the whole listing inside the window, keeps history, and never frees the version numbers', async () => {
    await seedTwoVersions();
    const res = await unpublish(acme, 'acme-seo');
    expect(res.status).toBe(200);
    expect((await detail('acme-seo')).status).toBe(404);
    expect(await db.select().from(extensions).where(and(eq(extensions.marketplaceSlug, 'acme-seo'), isNull(extensions.siteId)))).toHaveLength(2);
    // same version, and any new version of an unpublished listing, are refused
    expect((await publish(await pkg(acme, 'acme-seo', '1.0.0'))).status).toBe(200); // idempotent same bytes, still hidden
    expect((await detail('acme-seo')).status).toBe(404);
    const next = await publish(await pkg(acme, 'acme-seo', '1.2.0'));
    expect(next.status).toBe(409);
    expect(((await next.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('LISTING_UNPUBLISHED');
    // the slug cannot be claimed by someone else either
    const squat = await publish(await pkg(other, 'acme-seo', '9.0.0'));
    expect(squat.status).toBe(403);
    // unpublish is idempotent
    expect((await unpublish(acme, 'acme-seo')).status).toBe(200);
    expect(await db.select().from(auditLog).where(eq(auditLog.event, 'marketplace_listing_unpublished'))).toHaveLength(1);
  });

  it('unpublish is refused after the window; yank still works', async () => {
    await seedTwoVersions();
    await db.execute(sql`UPDATE lumibase_extensions SET published_at = now() - interval '5 days' WHERE site_id IS NULL`);
    const res = await unpublish(acme, 'acme-seo');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('UNPUBLISH_WINDOW_EXPIRED');
    expect((await yank(acme, 'acme-seo', '1.0.0')).status).toBe(200);
  });

  it('deprecate stores since/message/replacedBy, shows in the catalog, and clear removes it', async () => {
    await seedTwoVersions();
    const res = await app.request(
      '/api/v1/marketplace/extensions/acme-seo/deprecate',
      json({ message: 'Use acme-seo-2', replacedBy: 'acme-seo-2', ...(await proof(acme, 'deprecate', 'acme-seo', null)) }),
      ENV,
    );
    expect(res.status).toBe(200);
    expect((await detail('acme-seo')).body.data!.deprecated).toMatchObject({ message: 'Use acme-seo-2', replacedBy: 'acme-seo-2' });
    const cleared = await app.request(
      '/api/v1/marketplace/extensions/acme-seo/deprecate',
      json({ clear: true, ...(await proof(acme, 'deprecate', 'acme-seo', null)) }),
      ENV,
    );
    expect(cleared.status).toBe(200);
    expect((await detail('acme-seo')).body.data!.deprecated).toBeNull();
    const missing = await app.request('/api/v1/marketplace/extensions/acme-seo/deprecate', json(await proof(acme, 'deprecate', 'acme-seo', null)), ENV);
    expect(missing.status).toBe(400);
  });

  it('only the slug owner: another publisher key, a forged/expired/mismatched proof, a non-moderator and an unknown slug are refused', async () => {
    await seedTwoVersions();
    const code = async (r: Response) => ((await r.json()) as { errors: Array<{ code: string }> }).errors[0]!.code;

    const notOwner = await yank(other, 'acme-seo', '1.1.0');
    expect(notOwner.status).toBe(403);
    expect(await code(notOwner)).toBe('NOT_SLUG_OWNER');

    // proof signed for a different version/action does not verify
    const wrongVersion = await app.request(
      '/api/v1/marketplace/extensions/acme-seo/versions/1.1.0/yank',
      json({ reason: 'x', ...(await proof(acme, 'yank', 'acme-seo', '1.0.0')) }),
      ENV,
    );
    expect(wrongVersion.status).toBe(403);
    expect(await code(wrongVersion)).toBe('PROOF_INVALID');
    const wrongAction = await app.request(
      '/api/v1/marketplace/extensions/acme-seo/unpublish',
      json(await proof(acme, 'yank', 'acme-seo', null)),
      ENV,
    );
    expect(await code(wrongAction)).toBe('PROOF_INVALID');

    const old = new Date(Date.now() - 3_600_000).toISOString();
    const expired = await app.request(
      '/api/v1/marketplace/extensions/acme-seo/versions/1.1.0/yank',
      json({ reason: 'x', ...(await proof(acme, 'yank', 'acme-seo', '1.1.0', old)) }),
      ENV,
    );
    expect(expired.status).toBe(400);
    expect(await code(expired)).toBe('PROOF_EXPIRED');

    expect((await app.request('/api/v1/marketplace/extensions/nope/unpublish', json(await proof(acme, 'unpublish', 'nope', null)), ENV)).status).toBe(404);

    actingUserId = await seedUser('plain@example.com', false);
    expect((await yank(acme, 'acme-seo', '1.1.0')).status).toBe(403);

    // nothing changed
    expect((await detail('acme-seo')).body.data!.latestVersion).toBe('1.1.0');
  });

  it('a reserved lumibase-* listing can only be changed with an official key', async () => {
    await asModerator();
    expect((await publish(await pkg(official, 'lumibase-core', '1.0.0'))).status).toBe(201);
    const res = await yank(acme, 'lumibase-core', '1.0.0');
    expect(res.status).toBe(403);
    expect((await yank(official, 'lumibase-core', '1.0.0')).status).toBe(200);
  });
});
