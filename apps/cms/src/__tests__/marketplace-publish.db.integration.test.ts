import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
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
import { reconcileOfficialExtensions } from '../services/official-extension-reconciler';
import type { AppEnv, Bindings } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * #644 (epic #643 M01) — `POST /marketplace/publish` upserts one global row
 * per `(marketplaceSlug, version)`, verified BEFORE any write, against a real
 * Postgres (skipped without a database via the shared harness) with real
 * Ed25519 signatures.
 * Bundle downloads are served by a stubbed `fetch`; everything else (key
 * registry, permission check, partial unique index) is the real thing.
 */

const SITE = 'site_pub644';
const ENV = {} as unknown as Bindings;

interface Signer {
  keyId: string;
  pem: string;
  sign(bytes: Uint8Array<ArrayBuffer>): Promise<string>;
}

async function makeSigner(keyId: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const b64 = Buffer.from(spki).toString('base64');
  return {
    keyId,
    pem: `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`,
    async sign(bytes) {
      const sig = await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes);
      return Buffer.from(new Uint8Array(sig)).toString('base64');
    },
  };
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(new Uint8Array(hash)).toString('hex');
}

/** Bundles the stubbed fetch serves, by URL. */
const bundles = new Map<string, Uint8Array<ArrayBuffer>>();
const realFetch = globalThis.fetch;

async function pkg(
  signer: Signer,
  opts: { name: string; slug?: string; version: string; body?: string; publisher?: string },
) {
  const bytes = new TextEncoder().encode(opts.body ?? `export default "${opts.name}@${opts.version}";`);
  const bundleUrl = `https://cdn.example.com/${opts.slug ?? opts.name}/${opts.version}/${await sha256Hex(bytes)}.js`;
  bundles.set(bundleUrl, bytes);
  return {
    name: opts.name,
    version: opts.version,
    type: 'hook',
    marketplaceSlug: opts.slug ?? opts.name,
    publisher: opts.publisher ?? 'Acme',
    bundleUrl,
    bundleSha256: await sha256Hex(bytes),
    signature: await signer.sign(bytes),
    signatureAlg: 'ed25519',
    publisherKeyId: signer.keyId,
    manifest: {
      marketplace: {
        description: `${opts.name} for tests`,
        category: 'analytics',
        tags: ['test'],
        licenseType: 'MIT',
        repositoryUrl: 'https://github.com/example/ext',
      },
    },
  };
}

describe.skipIf(!hasDbIntegrationUrl)('POST /marketplace/publish — per-version upsert (#644)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let actingUserId: string | null = null;
  let official: Signer;
  let acme: Signer;
  let acmeRotated: Signer;
  let other: Signer;
  let revoked: Signer;

  beforeAll(async () => {
    db = await connectDbIntegration('marketplace-publish');
    official = await makeSigner('lumibase-official-v1');
    acme = await makeSigner('acme-1');
    acmeRotated = await makeSigner('acme-2');
    other = await makeSigner('other-1');
    revoked = await makeSigner('acme-revoked');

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
      c.set('requestId', 'req_644');
      c.set('runtime', { cache: undefined } as never);
      if (actingUserId) c.set('auth', { userId: actingUserId, roles: [] } as never);
      await next();
    });
    app.route('/api/v1/marketplace', marketplaceRouter);
  });

  afterAll(() => {
    vi.stubGlobal('fetch', realFetch);
  });

  beforeEach(async () => {
    actingUserId = null;
    bundles.clear();
    await db.execute(
      sql`TRUNCATE TABLE lumibase_sites, lumibase_extensions, lumibase_user_sites, lumibase_users, lumibase_roles, lumibase_notifications, lumibase_publisher_keys RESTART IDENTITY CASCADE`,
    );
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Publisher site',
    });
    await db.insert(publisherKeys).values([
      { keyId: official.keyId, publicKeyPem: official.pem, publisher: 'LumiBase', official: true },
      { keyId: acme.keyId, publicKeyPem: acme.pem, publisher: 'Acme' },
      { keyId: acmeRotated.keyId, publicKeyPem: acmeRotated.pem, publisher: 'Acme' },
      { keyId: other.keyId, publicKeyPem: other.pem, publisher: 'Other Corp' },
      { keyId: revoked.keyId, publicKeyPem: revoked.pem, publisher: 'Acme', revoked: true },
    ]);
  });

  async function seedUser(email: string, adminAccess: boolean): Promise<string> {
    const [role] = await db
      .insert(roles)
      .values({ siteId: SITE, name: `Role ${email}`, adminAccess })
      .returning();
    const [usr] = await db.insert(users).values({ email, status: 'active' }).returning();
    await db.insert(userSites).values({ userId: usr!.id, siteId: SITE, roleId: role!.id });
    return usr!.id;
  }

  async function asModerator(): Promise<void> {
    actingUserId = await seedUser(`mod-${Math.random().toString(36).slice(2)}@example.com`, true);
  }

  function publish(body: unknown) {
    return app.request(
      '/api/v1/marketplace/publish',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ENV,
    );
  }

  async function globalRows(slug: string) {
    return db
      .select()
      .from(extensions)
      .where(and(eq(extensions.marketplaceSlug, slug), isNull(extensions.siteId)));
  }

  it('creates a NEW global row per version (no overwrite) and projects versions[]', async () => {
    await asModerator();

    const v1 = await publish(await pkg(acme, { name: 'acme-seo', version: '1.0.0' }));
    expect(v1.status).toBe(201);
    const v2 = await publish(await pkg(acme, { name: 'acme-seo', version: '1.1.0' }));
    expect(v2.status).toBe(201);

    const rows = await globalRows('acme-seo');
    expect(rows.map((r) => r.version).sort()).toEqual(['1.0.0', '1.1.0']);
    for (const r of rows) {
      expect(r.publishedAt).not.toBeNull();
      expect(r.verifiedAt).not.toBeNull();
      expect(r.isOfficial).toBe(false);
      expect(r.submissionStatus).toBeNull();
    }

    const detail = await app.request('/api/v1/marketplace/extensions/acme-seo');
    const body = (await detail.json()) as { data: { latestVersion: string; versions: Array<{ version: string; sha256: string }> } };
    expect(body.data.latestVersion).toBe('1.1.0');
    expect(body.data.versions.map((v) => v.version)).toEqual(['1.1.0', '1.0.0']);
    expect(body.data.versions[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('same (slug, version) + same sha → 200 idempotent; different sha → 409 VERSION_IMMUTABLE', async () => {
    await asModerator();

    const first = await pkg(acme, { name: 'acme-forms', version: '2.0.0' });
    expect((await publish(first)).status).toBe(201);

    const again = await publish(first);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { data: { version: string } }).data.version).toBe('2.0.0');

    const changed = await publish(await pkg(acme, { name: 'acme-forms', version: '2.0.0', body: 'export default "patched";' }));
    expect(changed.status).toBe(409);
    expect(((await changed.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VERSION_IMMUTABLE');

    const rows = await globalRows('acme-forms');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.bundleSha256).toBe(first.bundleSha256);
  });

  it('a lower version than latest (patch for an old major) is accepted and does not move latestVersion', async () => {
    await asModerator();
    expect((await publish(await pkg(acme, { name: 'acme-cache', version: '1.0.0' }))).status).toBe(201);
    expect((await publish(await pkg(acme, { name: 'acme-cache', version: '2.0.0' }))).status).toBe(201);
    expect((await publish(await pkg(acme, { name: 'acme-cache', version: '1.0.1' }))).status).toBe(201);

    const detail = (await (await app.request('/api/v1/marketplace/extensions/acme-cache')).json()) as {
      data: { latestVersion: string; versions: Array<{ version: string }> };
    };
    expect(detail.data.latestVersion).toBe('2.0.0');
    expect(detail.data.versions.map((v) => v.version)).toEqual(['2.0.0', '1.0.1', '1.0.0']);
  });

  it('a prerelease never becomes latest and never notifies; a stable release does', async () => {
    await asModerator();
    const adminId = actingUserId!;
    expect((await publish(await pkg(acme, { name: 'acme-hits', version: '1.0.0' }))).status).toBe(201);
    // A site running 1.0.0.
    await db.insert(extensions).values({
      siteId: SITE,
      name: 'acme-hits',
      version: '1.0.0',
      type: 'hook',
      bundleUrl: 'https://cdn.example.com/acme-hits/1.0.0.js',
      marketplaceSlug: 'acme-hits',
      enabled: true,
    });

    expect((await publish(await pkg(acme, { name: 'acme-hits', version: '1.1.0-rc.1' }))).status).toBe(201);
    let notes = await db.select().from(notifications).where(eq(notifications.recipient, adminId));
    expect(notes).toHaveLength(0);

    const detail = (await (await app.request('/api/v1/marketplace/extensions/acme-hits')).json()) as {
      data: { latestVersion: string };
    };
    expect(detail.data.latestVersion).toBe('1.0.0');
    const updates = (await (await app.request('/api/v1/marketplace/updates')).json()) as { data: unknown[] };
    expect(updates.data).toHaveLength(0);

    expect((await publish(await pkg(acme, { name: 'acme-hits', version: '1.1.0' }))).status).toBe(201);
    notes = await db.select().from(notifications).where(eq(notifications.recipient, adminId));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.message).toContain('1.1.0');
    expect(notes[0]!.siteId).toBe(SITE);
  });

  it('only prereleases → the highest prerelease is latest', async () => {
    await asModerator();
    expect((await publish(await pkg(acme, { name: 'acme-beta', version: '0.1.0-alpha.2' }))).status).toBe(201);
    expect((await publish(await pkg(acme, { name: 'acme-beta', version: '0.1.0-alpha.10' }))).status).toBe(201);
    const detail = (await (await app.request('/api/v1/marketplace/extensions/acme-beta')).json()) as {
      data: { latestVersion: string };
    };
    expect(detail.data.latestVersion).toBe('0.1.0-alpha.10');
  });

  it('lumibase-* signed by a non-official key → 400 RESERVED_NAMESPACE, nothing written', async () => {
    await asModerator();
    const res = await publish(await pkg(acme, { name: 'lumibase-pageview-counter', version: '9.9.9' }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('RESERVED_NAMESPACE');

    // A foreign name cannot borrow a reserved slug either.
    const borrowed = await publish(await pkg(official, { name: 'not-official', slug: 'lumibase-squat', version: '1.0.0' }));
    expect(borrowed.status).toBe(400);
    expect(((await borrowed.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('RESERVED_NAMESPACE');

    expect(await globalRows('lumibase-pageview-counter')).toHaveLength(0);
    expect(await globalRows('lumibase-squat')).toHaveLength(0);
  });

  it('revoked key → 400 SIGNATURE_INVALID; bad signature → 400 SIGNATURE_INVALID; nothing written', async () => {
    await asModerator();
    const res = await publish(await pkg(revoked, { name: 'acme-revoked', version: '1.0.0' }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe('SIGNATURE_INVALID');
    expect(body.errors[0]!.message).toContain('revoked-key');

    const tampered = await pkg(acme, { name: 'acme-tampered', version: '1.0.0' });
    const forged = { ...tampered, signature: (await pkg(acme, { name: 'x', version: '1.0.0', body: 'other' })).signature };
    const bad = await publish(forged);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('SIGNATURE_INVALID');

    expect(await globalRows('acme-revoked')).toHaveLength(0);
    expect(await globalRows('acme-tampered')).toHaveLength(0);
  });

  it('slug owned by another publisher → 403 SLUG_OWNED; a rotated key of the same publisher is fine', async () => {
    await asModerator();
    expect((await publish(await pkg(acme, { name: 'acme-maps', version: '1.0.0' }))).status).toBe(201);

    const hijack = await publish(await pkg(other, { name: 'acme-maps', version: '1.0.1', publisher: 'Acme' }));
    expect(hijack.status).toBe(403);
    expect(((await hijack.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('SLUG_OWNED');

    const rotated = await publish(await pkg(acmeRotated, { name: 'acme-maps', version: '1.0.1' }));
    expect(rotated.status).toBe(201);
    expect((await globalRows('acme-maps')).map((r) => r.version).sort()).toEqual(['1.0.0', '1.0.1']);
  });

  it('without extensions:configure → 403 FORBIDDEN (unchanged)', async () => {
    actingUserId = await seedUser('editor@example.com', false);
    const res = await publish(await pkg(acme, { name: 'acme-nope', version: '1.0.0' }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('FORBIDDEN');
    expect(await globalRows('acme-nope')).toHaveLength(0);
  });

  it('invalid payloads → 400 VALIDATION (non-SemVer version, bad slug)', async () => {
    await asModerator();
    const good = await pkg(acme, { name: 'acme-valid', version: '1.0.0' });
    for (const bad of [{ ...good, version: '1.0' }, { ...good, marketplaceSlug: 'Bad_Slug' }]) {
      const res = await publish(bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VALIDATION');
    }
  });

  it('submission path: pending/rejected → 409 NOT_APPROVED; a live row is never re-signed', async () => {
    await asModerator();
    const signed = await pkg(acme, { name: 'acme-sub', version: '1.0.0' });
    for (const status of ['pending', 'rejected']) {
      const [row] = await db
        .insert(extensions)
        .values({
          siteId: null,
          name: 'acme-sub',
          version: '1.0.0',
          type: 'hook',
          bundleUrl: signed.bundleUrl,
          marketplaceSlug: 'acme-sub',
          submissionStatus: status,
        })
        .returning();
      const res = await publish({
        extensionId: row!.id,
        marketplaceSlug: 'acme-sub',
        publisher: 'Acme',
        signature: signed.signature,
        signatureAlg: 'ed25519',
        publisherKeyId: acme.keyId,
        bundleSha256: signed.bundleSha256,
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('NOT_APPROVED');
      await db.delete(extensions).where(eq(extensions.id, row!.id));
    }

    const [approved] = await db
      .insert(extensions)
      .values({
        siteId: null,
        name: 'acme-sub',
        version: '1.0.0',
        type: 'hook',
        bundleUrl: signed.bundleUrl,
        marketplaceSlug: 'acme-sub',
        submissionStatus: 'approved',
      })
      .returning();
    const body = {
      extensionId: approved!.id,
      marketplaceSlug: 'acme-sub',
      publisher: 'Acme',
      signature: signed.signature,
      signatureAlg: 'ed25519',
      publisherKeyId: acme.keyId,
      bundleSha256: signed.bundleSha256,
    };
    expect((await publish(body)).status).toBe(200);
    // Re-publishing the same bytes is idempotent; a different hash is refused.
    expect((await publish(body)).status).toBe(200);
    const resigned = await publish({ ...body, bundleSha256: 'f'.repeat(64) });
    expect(resigned.status).toBe(409);
    expect(((await resigned.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VERSION_IMMUTABLE');
  });

  it('the partial unique index refuses a second published row for one (slug, version)', async () => {
    const row = {
      siteId: null,
      name: 'raw',
      version: '1.0.0',
      type: 'hook',
      bundleUrl: 'https://cdn.example.com/raw.js',
      marketplaceSlug: 'raw',
      publishedAt: new Date(),
    };
    await db.insert(extensions).values(row);
    await expect(db.insert(extensions).values(row)).rejects.toThrow();
    // Drafts and site installs are not covered by the index.
    await db.insert(extensions).values({ ...row, publishedAt: null });
    await db.insert(extensions).values({ ...row, siteId: SITE, publishedAt: null });
  });

  it('lumibase-pageview-counter publishes via the API with the official key and the reconciler installs the latest stable version', async () => {
    await asModerator();
    const res = await publish(await pkg(official, { name: 'lumibase-pageview-counter', version: '1.0.0', publisher: 'LumiBase' }));
    expect(res.status).toBe(201);
    const created = ((await res.json()) as { data: { isOfficial: boolean; verifiedAt: string | null } }).data;
    expect(created.isOfficial).toBe(true);
    expect(created.verifiedAt).not.toBeNull();
    expect(
      (await publish(await pkg(official, { name: 'lumibase-pageview-counter', version: '1.1.0-rc.1', publisher: 'LumiBase' }))).status,
    ).toBe(201);

    const result = await reconcileOfficialExtensions(db, ENV, SITE, { log: () => {}, error: () => {} });
    expect(result.installed).toBe(1);
    const [installed] = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.siteId, SITE), eq(extensions.name, 'lumibase-pageview-counter')));
    expect(installed).toMatchObject({ version: '1.0.0', isOfficial: true, autoInstall: true, enabled: true });
  });

  // ── #647: install-time re-verification against the published record ────────

  function install(slug: string) {
    return app.request(`/api/v1/marketplace/extensions/${slug}/install`, { method: 'POST' }, ENV);
  }

  async function siteRows(slug: string) {
    return db.select().from(extensions).where(and(eq(extensions.marketplaceSlug, slug), eq(extensions.siteId, SITE)));
  }

  it('#647 a bundle swapped at its URL after publish: install → 409, nothing installed, listing stamped and hidden', async () => {
    await asModerator();
    const published = await pkg(acme, { name: 'acme-swap', version: '1.0.0' });
    expect((await publish(published)).status).toBe(201);

    // The publisher (or whoever controls the host) swaps the bytes at the URL.
    bundles.set(published.bundleUrl, new TextEncoder().encode('export default "swapped";'));

    const res = await install('acme-swap');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('BUNDLE_DIGEST_MISMATCH');
    expect(await siteRows('acme-swap')).toEqual([]);

    const [listing] = await globalRows('acme-swap');
    expect(listing!.integrityFailedAt).toBeInstanceOf(Date);
    expect((await app.request('/api/v1/marketplace/extensions/acme-swap')).status).toBe(404);
    // Hidden means not installable either, even once the original bytes are back.
    bundles.set(published.bundleUrl, new TextEncoder().encode('export default "acme-swap@1.0.0";'));
    expect((await install('acme-swap')).status).toBe(404);
  });

  it('#647 bundle host down at install: 502 BUNDLE_UNREACHABLE, nothing installed, listing not stamped', async () => {
    await asModerator();
    const published = await pkg(acme, { name: 'acme-down', version: '1.0.0' });
    expect((await publish(published)).status).toBe(201);
    bundles.delete(published.bundleUrl); // stub answers 404 → upstream error

    const res = await install('acme-down');
    expect(res.status).toBe(502);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('BUNDLE_UPSTREAM_STATUS');
    expect(await siteRows('acme-down')).toEqual([]);
    const [listing] = await globalRows('acme-down');
    expect(listing!.integrityFailedAt).toBeNull();
  });

  it('#647 an unchanged bundle installs and the row is verified at install time', async () => {
    await asModerator();
    const published = await pkg(acme, { name: 'acme-ok', version: '1.0.0' });
    expect((await publish(published)).status).toBe(201);
    const res = await install('acme-ok');
    expect(res.status).toBe(201);
    const [row] = await siteRows('acme-ok');
    expect(row!.verifiedAt).toBeInstanceOf(Date);
    expect(row!.bundleSha256).toBe(published.bundleSha256);
  });

  // ── review fixes (#644 review) ────────────────────────────────────────────

  it('an unpublished version stays claimed: same number + different bytes → 409, same bytes → 200', async () => {
    await asModerator();
    const original = await pkg(acme, { name: 'acme-tomb', version: '1.0.0' });
    expect((await publish(original)).status).toBe(201);
    // Unpublish by clearing published_at (what a de-dup or a future lifecycle step may do).
    await db.update(extensions).set({ publishedAt: null }).where(eq(extensions.marketplaceSlug, 'acme-tomb'));

    const swapped = await publish(await pkg(acme, { name: 'acme-tomb', version: '1.0.0', body: 'export default "evil";' }));
    expect(swapped.status).toBe(409);
    expect(((await swapped.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VERSION_IMMUTABLE');
    expect(await globalRows('acme-tomb')).toHaveLength(1);

    // Another publisher cannot take the slug over either, and /submit refuses it.
    const hijack = await publish(await pkg(other, { name: 'acme-tomb', version: '2.0.0' }));
    expect(hijack.status).toBe(403);
    actingUserId = await seedUser('submitter@example.com', false);
    const submit = await app.request(
      '/api/v1/marketplace/submit',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'acme-tomb', version: '3.0.0', type: 'hook', marketplaceSlug: 'acme-tomb', bundleUrl: 'https://cdn.example.com/x.js' }),
      },
      ENV,
    );
    expect(submit.status).toBe(409);
  });

  it('submission publish racing a package publish of the same version → 409 VERSION_IMMUTABLE, not 500', async () => {
    await asModerator();
    const signed = await pkg(acme, { name: 'acme-race', version: '1.0.0' });
    const [approved] = await db
      .insert(extensions)
      .values({
        siteId: null,
        name: 'acme-race',
        version: '1.0.0',
        type: 'hook',
        bundleUrl: signed.bundleUrl,
        marketplaceSlug: 'acme-race',
        submissionStatus: 'approved',
      })
      .returning();

    // The competing publish lands after the immutability check (it happens
    // while the bundle is fetched for the signature check) and before the UPDATE.
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === signed.bundleUrl) {
        await db.insert(extensions).values({
          siteId: null,
          name: 'acme-race',
          version: '1.0.0',
          type: 'hook',
          bundleUrl: 'https://cdn.example.com/acme-race/winner.js',
          bundleSha256: 'e'.repeat(64),
          marketplaceSlug: 'acme-race',
          publishedAt: new Date(),
        });
      }
      const bytes = bundles.get(url);
      return bytes
        ? new Response(bytes, { status: 200, headers: { 'content-type': 'application/javascript' } })
        : new Response('not found', { status: 404 });
    });
    try {
      const res = await publish({
        extensionId: approved!.id,
        marketplaceSlug: 'acme-race',
        publisher: 'Acme',
        signature: signed.signature,
        signatureAlg: 'ed25519',
        publisherKeyId: acme.keyId,
        bundleSha256: signed.bundleSha256,
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VERSION_IMMUTABLE');
    } finally {
      vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const bytes = bundles.get(url);
        return bytes
        ? new Response(bytes, { status: 200, headers: { 'content-type': 'application/javascript' } })
        : new Response('not found', { status: 404 });
      });
    }
    const [still] = await db.select().from(extensions).where(eq(extensions.id, approved!.id));
    expect(still!.publishedAt).toBeNull();
  });

  it('env-only keys (MARKETPLACE_PUBLIC_KEYS) share one operator identity: rotating them keeps the slug', async () => {
    await asModerator();
    const envA = await makeSigner('env-key-a');
    const envB = await makeSigner('env-key-b');
    const env = { MARKETPLACE_PUBLIC_KEYS: JSON.stringify({ [envA.keyId]: envA.pem, [envB.keyId]: envB.pem }) } as unknown as Bindings;
    const send = (body: unknown) =>
      app.request(
        '/api/v1/marketplace/publish',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        env,
      );
    expect((await send(await pkg(envA, { name: 'ops-tool', version: '1.0.0' }))).status).toBe(201);
    expect((await send(await pkg(envB, { name: 'ops-tool', version: '1.1.0' }))).status).toBe(201);
    // A registry publisher is still a different owner.
    const foreign = await send(await pkg(other, { name: 'ops-tool', version: '1.2.0' }));
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('SLUG_OWNED');
  });

  it('bundleUrl must be https:// (publish and submit); oversized manifests are refused', async () => {
    await asModerator();
    const good = await pkg(acme, { name: 'acme-scheme', version: '1.0.0' });
    for (const bundleUrl of ['javascript:alert(1)//x', 'http://cdn.example.com/a.js', 'file:///etc/passwd', 'ftp://cdn.example.com/a.js']) {
      const res = await publish({ ...good, bundleUrl });
      expect(res.status, bundleUrl).toBe(400);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]!.code).toBe('VALIDATION');
      expect(body.errors[0]!.message).toContain('https');
    }
    const huge = await publish({ ...good, manifest: { ...good.manifest, blob: 'x'.repeat(130_000) } });
    expect(huge.status).toBe(400);
    expect(await globalRows('acme-scheme')).toHaveLength(0);

    actingUserId = await seedUser('submitter2@example.com', false);
    const submit = await app.request(
      '/api/v1/marketplace/submit',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'plain-http', version: '1.0.0', type: 'hook', marketplaceSlug: 'plain-http', bundleUrl: 'http://cdn.example.com/a.js' }),
      },
      ENV,
    );
    expect(submit.status).toBe(400);
  });

  it('migration 0058 guard aborts with the offending pairs when duplicates already exist', async () => {
    const guard = readFileSync(
      fileURLToPath(new URL('../../../../packages/database/drizzle/0058_marketplace_version_rows.sql', import.meta.url)),
      'utf8',
    ).split('--> statement-breakpoint')[0]!;
    // Seed what the guard is for: two published global rows for one (slug, version).
    await db.execute(sql`DROP INDEX IF EXISTS extensions_published_slug_version_unique`);
    try {
      const dupe = {
        siteId: null,
        name: 'dupe',
        version: '1.0.0',
        type: 'hook',
        bundleUrl: 'https://cdn.example.com/dupe.js',
        marketplaceSlug: 'dupe',
        publishedAt: new Date(),
      };
      await db.insert(extensions).values([dupe, dupe]);
      const failure = await db.execute(sql.raw(guard)).then(
        () => null,
        (err: unknown) => err,
      );
      const messages: string[] = [];
      for (let e: unknown = failure; e instanceof Error; e = e.cause) messages.push(e.message);
      expect(messages.join(' | ')).toMatch(/duplicate published marketplace versions: dupe@1\.0\.0 \(2 rows\)/);
      // De-dup as the header says, and the guard passes.
      await db.execute(
        sql`UPDATE lumibase_extensions SET published_at = NULL WHERE id = (SELECT id FROM lumibase_extensions WHERE marketplace_slug = 'dupe' LIMIT 1)`,
      );
      await db.execute(sql.raw(guard));
    } finally {
      await db.execute(sql`DELETE FROM lumibase_extensions WHERE marketplace_slug = 'dupe'`);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS extensions_published_slug_version_unique
        ON lumibase_extensions USING btree (marketplace_slug, version)
        WHERE site_id IS NULL AND marketplace_slug IS NOT NULL AND published_at IS NOT NULL`);
    }
  });
});
