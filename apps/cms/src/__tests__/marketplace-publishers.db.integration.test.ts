import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, like, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  auditLog,
  extensions,
  publisherKeys,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { marketplaceRouter } from '../routes/marketplace';
import { marketplaceLifecycleRouter } from '../routes/marketplace-lifecycle';
import { marketplacePublishersRouter } from '../routes/marketplace-publishers';
import { actionMessage } from '../services/marketplace-lifecycle';
import { keyRegistrationMessage } from '../services/marketplace-publishers';
import type { AppEnv, Bindings } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * #649 (epic #643 M06) — publisher self-service against a real Postgres
 * (skipped without DATABASE_URL): accounts and members, public-key registry
 * with proof of possession, namespace claim + moderator verification, slug
 * claims (case-insensitive, reserved, typosquat), own listings, and the
 * publish / lifecycle gates honouring publisher membership and slug claims.
 */

const SITE = 'site_pub649';
const ENV = {} as unknown as Bindings;

interface Signer {
  keyId: string;
  pem: string;
  privatePem: string;
  sign(bytes: Uint8Array<ArrayBuffer>): Promise<string>;
}

async function makeSigner(keyId: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))).toString('base64');
  const pkcs8 = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))).toString('base64');
  return {
    keyId,
    pem: `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----`,
    privatePem: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`,
    async sign(bytes) {
      return Buffer.from(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes))).toString('base64');
    },
  };
}

const text = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).toString('hex');
}

const bundles = new Map<string, Uint8Array<ArrayBuffer>>();
const realFetch = globalThis.fetch;

async function pkg(signer: Signer, slug: string, version: string) {
  const bytes = text(`export default "${slug}@${version}";`);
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
  };
}

type Json = { data?: Record<string, unknown> & { id?: string }; errors?: Array<{ code: string }>; meta?: Record<string, unknown> };

describe.skipIf(!hasDbIntegrationUrl)('marketplace publisher self-service (#649)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let actingUserId: string | null = null;
  let acmeKey: Signer;
  let otherKey: Signer;
  let operatorKey: Signer;

  beforeAll(async () => {
    db = await connectDbIntegration('marketplace-publishers');
    acmeKey = await makeSigner('acme-2026');
    otherKey = await makeSigner('globex-2026');
    operatorKey = await makeSigner('operator-1');
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bytes = bundles.get(url);
      if (!bytes) return new Response('not found', { status: 404 });
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/javascript' } });
    });
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('requestId', 'req_649');
      c.set('runtime', { cache: undefined } as never);
      if (actingUserId) c.set('auth', { userId: actingUserId, email: `${actingUserId}@example.com`, roles: [] } as never);
      await next();
    });
    app.route('/api/v1/marketplace', marketplaceRouter);
    app.route('/api/v1/marketplace', marketplaceLifecycleRouter);
    app.route('/api/v1/marketplace', marketplacePublishersRouter);
  });

  afterAll(() => {
    vi.stubGlobal('fetch', realFetch);
  });

  beforeEach(async () => {
    actingUserId = null;
    bundles.clear();
    await db.execute(
      sql`TRUNCATE TABLE lumibase_sites, lumibase_extensions, lumibase_user_sites, lumibase_users, lumibase_roles, lumibase_notifications, lumibase_publisher_keys, lumibase_audit_log, lumibase_publishers, lumibase_publisher_members, lumibase_publisher_namespaces, lumibase_marketplace_slugs RESTART IDENTITY CASCADE`,
    );
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Publisher site',
    });
    // Operator-seeded key (setup / SQL): no publisher account.
    await db.insert(publisherKeys).values({ keyId: operatorKey.keyId, publicKeyPem: operatorKey.pem, publisher: 'Operator' });
  });

  async function seedUser(label: string, siteAdmin = false): Promise<string> {
    const [usr] = await db.insert(users).values({ email: `${label}-${Math.random().toString(36).slice(2)}@example.com`, status: 'active' }).returning();
    const [role] = await db.insert(roles).values({ siteId: SITE, name: `Role ${usr!.id}`, adminAccess: siteAdmin }).returning();
    await db.insert(userSites).values({ userId: usr!.id, siteId: SITE, roleId: role!.id });
    return usr!.id;
  }

  const as = (userId: string | null) => {
    actingUserId = userId;
  };
  const req = (method: string, path: string, body?: unknown) =>
    app.request(
      `/api/v1/marketplace${path}`,
      body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ENV,
    );
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await req(method, path, body);
    return { status: res.status, body: (await res.json()) as Json };
  };

  async function createPublisher(name: string): Promise<string> {
    const res = await call('POST', '/publishers', { displayName: name });
    expect(res.status).toBe(201);
    return res.body.data!.id!;
  }

  async function registerKey(publisherId: string, signer: Signer) {
    return call('POST', `/publishers/${publisherId}/keys`, {
      keyId: signer.keyId,
      publicKeyPem: signer.pem,
      proof: await signer.sign(text(keyRegistrationMessage(publisherId, signer.keyId))),
    });
  }

  async function verifyNamespace(publisherId: string, ns: string, moderator: string) {
    const prev = actingUserId;
    as(moderator);
    const res = await call('POST', `/publishers/${publisherId}/namespaces/${ns}/verify`, { decision: 'verify' });
    expect(res.status).toBe(200);
    as(prev);
  }

  /** Owner `acme` with a registered key, a verified `acme` namespace and the `acme-seo` slug. */
  async function seedAcme() {
    const moderator = await seedUser('mod', true);
    const owner = await seedUser('acme-owner');
    as(owner);
    const publisherId = await createPublisher('Acme Inc');
    expect((await registerKey(publisherId, acmeKey)).status).toBe(201);
    expect((await call('POST', `/publishers/${publisherId}/namespaces`, { namespace: 'acme' })).status).toBe(201);
    await verifyNamespace(publisherId, 'acme', moderator);
    expect((await call('POST', `/publishers/${publisherId}/slugs`, { slug: 'acme-seo' })).status).toBe(201);
    return { moderator, owner, publisherId };
  }

  async function auditEvents(): Promise<Array<{ event: string; metadata: Record<string, unknown> }>> {
    return (await db.select().from(auditLog).where(like(auditLog.event, 'marketplace_publisher_%'))) as never;
  }

  // ── accounts & membership ──────────────────────────────────────────────────

  it('requires a signed-in user and hides publishers from non-members', async () => {
    expect((await call('GET', '/publishers')).status).toBe(401);
    const owner = await seedUser('owner');
    as(owner);
    const publisherId = await createPublisher('Acme Inc');
    const mine = await call('GET', '/publishers');
    expect(mine.body.data).toEqual([expect.objectContaining({ id: publisherId, role: 'owner' })]);

    as(await seedUser('stranger'));
    expect((await call('GET', `/publishers/${publisherId}`)).status).toBe(404);
    expect((await call('GET', `/publishers/${publisherId}/keys`)).status).toBe(404);
    expect((await registerKey(publisherId, acmeKey)).status).toBe(404);
  });

  it('members read but cannot manage; the last owner cannot be removed', async () => {
    const owner = await seedUser('owner');
    const member = await seedUser('member');
    as(owner);
    const publisherId = await createPublisher('Acme Inc');
    expect((await call('POST', `/publishers/${publisherId}/members`, { userId: member, role: 'member' })).status).toBe(201);
    expect((await call('DELETE', `/publishers/${publisherId}/members/${owner}`)).status).toBe(409);

    as(member);
    expect((await call('GET', `/publishers/${publisherId}/keys`)).status).toBe(200);
    expect((await registerKey(publisherId, acmeKey)).status).toBe(403);
    expect((await call('POST', `/publishers/${publisherId}/namespaces`, { namespace: 'acme' })).status).toBe(403);
    expect((await call('POST', `/publishers/${publisherId}/members`, { userId: member, role: 'owner' })).status).toBe(403);

    const events = (await auditEvents()).map((e) => e.event);
    expect(events).toEqual(expect.arrayContaining(['marketplace_publisher_created', 'marketplace_publisher_member_added']));
  });

  // ── keys ───────────────────────────────────────────────────────────────────

  it('registers a public key with proof of possession, never official, and audits a fingerprint only', async () => {
    as(await seedUser('owner'));
    const publisherId = await createPublisher('Acme Inc');
    const res = await registerKey(publisherId, acmeKey);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ keyId: 'acme-2026', official: false, revoked: false, algorithm: 'ed25519' });

    const [row] = await db.select().from(publisherKeys).where(eq(publisherKeys.keyId, 'acme-2026'));
    expect(row).toMatchObject({ publisherId, official: false });

    const [ev] = (await auditEvents()).filter((e) => e.event === 'marketplace_publisher_key_registered');
    expect(ev!.metadata).toMatchObject({ publisherId, keyId: 'acme-2026' });
    expect(JSON.stringify(ev!.metadata)).not.toContain('BEGIN');
  });

  it('refuses private keys, bad proofs, reused key ids and reused key material', async () => {
    as(await seedUser('owner'));
    const publisherId = await createPublisher('Acme Inc');
    const priv = await call('POST', `/publishers/${publisherId}/keys`, {
      keyId: 'acme-2026',
      publicKeyPem: acmeKey.privatePem,
      proof: 'x',
    });
    expect(priv.status).toBe(400);
    expect(priv.body.errors![0]!.code).toBe('PRIVATE_KEY');
    expect(JSON.stringify(priv.body)).not.toContain(acmeKey.privatePem.split('\n')[1]!);

    // Proof made for another publisher id does not transfer.
    const wrongProof = await call('POST', `/publishers/${publisherId}/keys`, {
      keyId: acmeKey.keyId,
      publicKeyPem: acmeKey.pem,
      proof: await acmeKey.sign(text(keyRegistrationMessage('pub_other', acmeKey.keyId))),
    });
    expect(wrongProof.body.errors![0]!.code).toBe('PROOF_INVALID');

    // Somebody else's public key cannot be registered: no private half, no proof.
    const stolen = await call('POST', `/publishers/${publisherId}/keys`, {
      keyId: 'acme-stolen',
      publicKeyPem: operatorKey.pem,
      proof: await acmeKey.sign(text(keyRegistrationMessage(publisherId, 'acme-stolen'))),
    });
    expect(stolen.body.errors![0]!.code).toBe('PROOF_INVALID');

    // Operator key id is taken; the operator key's material is taken under any id.
    const takenId = await call('POST', `/publishers/${publisherId}/keys`, {
      keyId: operatorKey.keyId,
      publicKeyPem: acmeKey.pem,
      proof: await acmeKey.sign(text(keyRegistrationMessage(publisherId, operatorKey.keyId))),
    });
    expect(takenId.status).toBe(409);
    expect(takenId.body.errors![0]!.code).toBe('KEY_ID_TAKEN');
    const sameMaterial = await call('POST', `/publishers/${publisherId}/keys`, {
      keyId: 'operator-copy',
      publicKeyPem: operatorKey.pem,
      proof: await operatorKey.sign(text(keyRegistrationMessage(publisherId, 'operator-copy'))),
    });
    expect(sameMaterial.body.errors![0]!.code).toBe('KEY_ALREADY_REGISTERED');

    const reserved = await call('POST', `/publishers/${publisherId}/keys`, {
      keyId: 'lumibase-official-v2',
      publicKeyPem: acmeKey.pem,
      proof: await acmeKey.sign(text(keyRegistrationMessage(publisherId, 'lumibase-official-v2'))),
    });
    expect(reserved.body.errors![0]!.code).toBe('RESERVED_KEY_ID');
    expect(await db.select().from(publisherKeys).where(eq(publisherKeys.publisherId, publisherId))).toHaveLength(0);
  });

  it('a revoked key no longer publishes', async () => {
    const { publisherId } = await seedAcme();
    expect((await call('POST', '/publish', await pkg(acmeKey, 'acme-seo', '1.0.0'))).status).toBe(201);
    const revoked = await call('POST', `/publishers/${publisherId}/keys/${acmeKey.keyId}/revoke`, { reason: 'laptop lost' });
    expect(revoked.status).toBe(200);
    expect(revoked.body.data).toMatchObject({ revoked: true, revokedReason: 'laptop lost' });
    const res = await call('POST', '/publish', await pkg(acmeKey, 'acme-seo', '1.1.0'));
    expect(res.status).toBe(400);
    expect(res.body.errors![0]!.code).toBe('SIGNATURE_INVALID');
    expect(await db.select().from(extensions).where(eq(extensions.version, '1.1.0'))).toHaveLength(0);
    expect((await auditEvents()).map((e) => e.event)).toContain('marketplace_publisher_key_revoked');
  });

  // ── namespaces ─────────────────────────────────────────────────────────────

  it('namespaces: reserved, taken, overlapping and confusable claims are refused; verification is a moderator decision', async () => {
    const { owner, publisherId } = await seedAcme();
    as(owner);
    expect((await call('POST', `/publishers/${publisherId}/namespaces`, { namespace: 'lumibase-tools' })).body.errors![0]!.code).toBe(
      'RESERVED_NAME',
    );
    expect((await call('POST', `/publishers/${publisherId}/namespaces`, { namespace: '1umibase' })).body.errors![0]!.code).toBe(
      'RESERVED_NAME',
    );

    as(await seedUser('globex-owner'));
    const globex = await createPublisher('Globex');
    expect((await call('POST', `/publishers/${globex}/namespaces`, { namespace: 'ACME' })).body.errors![0]!.code).toBe('NAMESPACE_TAKEN');
    expect((await call('POST', `/publishers/${globex}/namespaces`, { namespace: 'acme-labs' })).body.errors![0]!.code).toBe(
      'NAMESPACE_OVERLAP',
    );
    expect((await call('POST', `/publishers/${globex}/namespaces`, { namespace: 'acrne' })).body.errors![0]!.code).toBe(
      'NAMESPACE_CONFUSABLE',
    );
    const near = await call('POST', `/publishers/${globex}/namespaces`, { namespace: 'acmes' });
    expect(near.status).toBe(201);
    expect(near.body.data).toMatchObject({ status: 'pending', similarTo: ['acme'] });

    // A publisher cannot verify its own namespace.
    expect((await call('POST', `/publishers/${globex}/namespaces/acmes/verify`, { decision: 'verify' })).status).toBe(403);
    // Unverified namespace: no slug claims yet.
    expect((await call('POST', `/publishers/${globex}/slugs`, { slug: 'acmes-crm' })).body.errors![0]!.code).toBe('NAMESPACE_NOT_VERIFIED');
    expect((await auditEvents()).map((e) => e.event)).toEqual(
      expect.arrayContaining(['marketplace_publisher_namespace_claimed', 'marketplace_publisher_namespace_verified']),
    );
  });

  // ── slugs ──────────────────────────────────────────────────────────────────

  it('slugs: case-insensitive, inside a verified namespace only, reserved and typosquat-checked', async () => {
    const { moderator, owner, publisherId } = await seedAcme();
    as(owner);
    const again = await call('POST', `/publishers/${publisherId}/slugs`, { slug: 'ACME-SEO' });
    expect(again.status).toBe(200);
    expect((await call('POST', `/publishers/${publisherId}/slugs`, { slug: 'other-seo' })).body.errors![0]!.code).toBe(
      'NAMESPACE_NOT_VERIFIED',
    );

    const globexOwner = await seedUser('globex-owner');
    as(globexOwner);
    const globex = await createPublisher('Globex');
    expect((await call('POST', `/publishers/${globex}/slugs`, { slug: 'Acme-Seo' })).body.errors![0]!.code).toBe('NAMESPACE_NOT_VERIFIED');
    expect((await call('POST', `/publishers/${globex}/namespaces`, { namespace: 'acmes' })).status).toBe(201);
    await verifyNamespace(globex, 'acmes', moderator);

    // A skeleton twin (`acmes-eo` reads as `acme-seo`) is refused, acknowledged or not.
    const twin = await call('POST', `/publishers/${globex}/slugs`, { slug: 'acmes-eo', acknowledgeSimilar: true });
    expect(twin.status).toBe(409);
    expect(twin.body.errors![0]!.code).toBe('SLUG_CONFUSABLE');

    // `acmes-crm` is one edit away from Acme's `acme-crm`: needs an explicit acknowledgement.
    as(owner);
    expect((await call('POST', `/publishers/${publisherId}/slugs`, { slug: 'acme-crm' })).status).toBe(201);
    as(globexOwner);
    const similar = await call('POST', `/publishers/${globex}/slugs`, { slug: 'acmes-crm' });
    expect(similar.status).toBe(409);
    expect(similar.body.errors![0]!.code).toBe('SLUG_TOO_SIMILAR');
    expect(similar.body.meta).toEqual({ similarTo: ['acme-crm'] });
    const acked = await call('POST', `/publishers/${globex}/slugs`, { slug: 'acmes-crm', acknowledgeSimilar: true });
    expect(acked.status).toBe(201);
    const ev = (await auditEvents()).find((e) => e.event === 'marketplace_publisher_slug_claimed' && e.metadata.slug === 'acmes-crm');
    expect(ev!.metadata.acknowledgedSimilar).toEqual(['acme-crm']);

    // Reserved names never pass, even inside a verified namespace.
    as(owner);
    expect((await call('POST', `/publishers/${publisherId}/namespaces`, { namespace: 'lumibase' })).status).toBe(400);
  });

  it('a legacy slug published with an operator key cannot be claimed by a publisher', async () => {
    const moderator = await seedUser('mod', true);
    as(moderator);
    expect((await call('POST', '/publish', await pkg(operatorKey, 'acme-legacy', '1.0.0'))).status).toBe(201);
    const owner = await seedUser('owner');
    as(owner);
    const publisherId = await createPublisher('Acme Inc');
    await call('POST', `/publishers/${publisherId}/namespaces`, { namespace: 'acme' });
    await verifyNamespace(publisherId, 'acme', moderator);
    const res = await call('POST', `/publishers/${publisherId}/slugs`, { slug: 'acme-legacy' });
    expect(res.status).toBe(409);
    expect(res.body.errors![0]!.code).toBe('SLUG_TAKEN');
  });

  // ── publish / lifecycle gates ─────────────────────────────────────────────

  it('an owner publishes to a claimed slug with its own key, without moderator permission; audited', async () => {
    const { publisherId } = await seedAcme();
    const res = await call('POST', '/publish', await pkg(acmeKey, 'acme-seo', '1.0.0'));
    expect(res.status).toBe(201);
    const ev = (await auditEvents()).find((e) => e.event === 'marketplace_publisher_version_published');
    expect(ev!.metadata).toMatchObject({ publisherId, slug: 'acme-seo', version: '1.0.0', keyId: 'acme-2026' });

    // Not claimed → moderator-only, as before.
    expect((await call('POST', '/publish', await pkg(acmeKey, 'acme-forms', '1.0.0'))).status).toBe(403);
  });

  it('a plain member, a non-member, or another publisher key cannot publish a claimed slug', async () => {
    const { owner, publisherId, moderator } = await seedAcme();
    const member = await seedUser('member');
    as(owner);
    await call('POST', `/publishers/${publisherId}/members`, { userId: member, role: 'member' });
    as(member);
    expect((await call('POST', '/publish', await pkg(acmeKey, 'acme-seo', '1.0.0'))).status).toBe(403);

    as(await seedUser('globex-owner'));
    const globex = await createPublisher('Globex');
    expect((await registerKey(globex, otherKey)).status).toBe(201);
    expect((await call('POST', '/publish', await pkg(otherKey, 'acme-seo', '1.0.0'))).status).toBe(403);

    // Even a moderator cannot put a foreign key on a claimed slug.
    as(moderator);
    const mod = await call('POST', '/publish', await pkg(operatorKey, 'acme-seo', '1.0.0'));
    expect(mod.status).toBe(403);
    expect(mod.body.errors![0]!.code).toBe('SLUG_OWNED');
    // …nor on an unpublished, unclaimed slug inside Acme's verified namespace.
    const ns = await call('POST', '/publish', await pkg(operatorKey, 'acme-crm', '1.0.0'));
    expect(ns.status).toBe(403);
    expect(ns.body.errors![0]!.code).toBe('SLUG_OWNED');
  });

  it('an owner yanks its own version with a signed proof; listings show every state', async () => {
    const { publisherId } = await seedAcme();
    expect((await call('POST', '/publish', await pkg(acmeKey, 'acme-seo', '1.0.0'))).status).toBe(201);
    expect((await call('POST', '/publish', await pkg(acmeKey, 'acme-seo', '1.1.0'))).status).toBe(201);

    const issuedAt = new Date().toISOString();
    const yank = await call('POST', '/extensions/acme-seo/versions/1.1.0/yank', {
      reason: 'broken build',
      publisherKeyId: acmeKey.keyId,
      signatureAlg: 'ed25519',
      issuedAt,
      signature: await acmeKey.sign(text(actionMessage('yank', 'acme-seo', '1.1.0', issuedAt))),
    });
    expect(yank.status).toBe(200);

    const listings = await call('GET', `/publishers/${publisherId}/listings`);
    expect(listings.status).toBe(200);
    expect(listings.body.data).toEqual([
      expect.objectContaining({
        slug: 'acme-seo',
        claimed: true,
        versions: [
          expect.objectContaining({ version: '1.1.0', state: 'yanked', yankedReason: 'broken build' }),
          expect.objectContaining({ version: '1.0.0', state: 'live' }),
        ],
      }),
    ]);

    // A non-member cannot read them.
    as(await seedUser('stranger'));
    expect((await call('GET', `/publishers/${publisherId}/listings`)).status).toBe(404);
  });
});
