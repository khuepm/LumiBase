/**
 * Instance-plane provisioning against a real PostgreSQL (#1108): atomicity,
 * idempotent replay, the conflicting-replay refusal and the two races the
 * issue names. Concurrency here is real — two requests on two pooled
 * connections — so the outcome is decided by the database, not by a mock.
 */
import { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  auditLog, instanceProvisionings, organizationMembers, organizations, roles, siteDomains, sites, userSites, users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../test-utils/rls-roles';
import type { AppEnv } from '../../../env';
import { getHostMapping, hostKey } from '../../../services/domains/host-cache';
import { INSTANCE_PROVISION_AUDIT_EVENT } from '../provisioning';
import { instanceRouter } from '../routes';
import { instanceCredentialFingerprint } from '../token';

const TOKEN = 'instance-token-for-tests-0123456789abcdef';
const P = 'i1108';
const SUFFIX = 'i1108.example.test';
const EMAIL = (name: string) => `${P}-${name}@example.test`;

type Result = {
  organization: { id: string; slug: string; name: string };
  site: { id: string; name: string };
  owner: { userId: string; email: string; role: string; created: boolean };
  subdomain: { id: string; hostname: string } | null;
};

describe.skipIf(!hasDbIntegrationUrl)('instance-plane provisioning (real PostgreSQL)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  const cache = new MemoryCacheProvider();

  const body = (slug: string, extra: Record<string, unknown> = {}) => ({
    organization: { slug: `${P}-${slug}`, name: `Org ${slug}` },
    site: { id: `${P}-${slug}-site`, name: `Site ${slug}` },
    owner: { email: EMAIL(slug) },
    ...extra,
  });
  const post = (key: string | null, payload: unknown, token = TOKEN, configured = TOKEN) =>
    app.request('/api/v1/instance/organizations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        ...(key === null ? {} : { 'idempotency-key': key }),
      },
      body: JSON.stringify(payload),
    }, { LUMIBASE_INSTANCE_TOKEN: configured, LUMIBASE_FREE_DOMAIN_SUFFIX: SUFFIX, LUMIBASE_INSTANCE_RATE_LIMIT: '100000' } as AppEnv['Bindings']);
  const data = async (res: Response) => ((await res.json()) as { data: Result }).data;
  const errorCode = async (res: Response) => ((await res.json()) as { errors: { code: string }[] }).errors[0]!.code;

  async function counts() {
    const orgs = await db.select({ id: organizations.id }).from(organizations).where(like(organizations.slug, `${P}-%`));
    const orgIds = orgs.map((o) => o.id);
    const siteRows = await db.select({ id: sites.id }).from(sites).where(like(sites.id, `${P}-%`));
    const userRows = await db.select({ id: users.id }).from(users).where(like(users.email, `${P}-%`));
    const domains = await db.select({ id: siteDomains.id }).from(siteDomains).where(like(siteDomains.hostname, `%.${SUFFIX}`));
    const members = orgIds.length
      ? await db.select({ id: organizationMembers.userId }).from(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds))
      : [];
    const receipts = await db.select({ id: instanceProvisionings.id }).from(instanceProvisionings)
      .where(like(instanceProvisionings.idempotencyKey, `${P}-%`));
    const audits = await db.select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.event, INSTANCE_PROVISION_AUDIT_EVENT), like(sql`${auditLog.metadata}->>'organizationSlug'`, `${P}-%`)));
    return {
      organizations: orgs.length, sites: siteRows.length, users: userRows.length, domains: domains.length,
      members: members.length, receipts: receipts.length, audits: audits.length,
    };
  }
  async function cleanup() {
    await db.delete(auditLog).where(and(
      eq(auditLog.event, INSTANCE_PROVISION_AUDIT_EVENT), like(sql`${auditLog.metadata}->>'organizationSlug'`, `${P}-%`)));
    await db.delete(sites).where(like(sites.id, `${P}-%`));
    await db.delete(organizations).where(like(organizations.slug, `${P}-%`));
    await db.delete(instanceProvisionings).where(like(instanceProvisionings.idempotencyKey, `${P}-%`));
    await db.delete(users).where(like(users.email, `${P}-%`));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('instance-provisioning');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    app = new Hono<AppEnv>();
    const rateLimiter = new MemoryRateLimiter();
    app.use('*', async (c, next) => {
      c.set('ip', '203.0.113.9'); c.set('userAgent', 'instance-test'); c.set('requestId', 'req_i1108');
      c.set('db', db); c.set('runtime', { cache, rateLimiter } as never);
      await next();
    });
    app.route('/api/v1/instance', instanceRouter);
  });
  beforeEach(cleanup);
  afterAll(async () => { vi.restoreAllMocks(); if (db) await cleanup(); });

  it('creates owner, organization, membership, first site and subdomain in one go, and audits it', async () => {
    const cacheSet = vi.spyOn(cache, 'set');
    const res = await post(`${P}-key-create`, body('create', { subdomain: 'I1108-Create' }));
    expect(res.status).toBe(201);
    expect(res.headers.get('idempotency-replayed')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
    const out = await data(res);
    expect(out).toMatchObject({
      organization: { slug: `${P}-create`, name: 'Org create' },
      site: { id: `${P}-create-site`, name: 'Site create' },
      owner: { email: EMAIL('create'), role: 'owner', created: true },
      subdomain: { hostname: `i1108-create.${SUFFIX}` },
    });

    const [owner] = await db.select().from(users).where(eq(users.id, out.owner.userId));
    expect(owner).toMatchObject({ email: EMAIL('create'), status: 'invited', passwordHash: null });
    const [member] = await db.select().from(organizationMembers).where(eq(organizationMembers.organizationId, out.organization.id));
    expect(member).toMatchObject({ userId: out.owner.userId, role: 'owner' });
    const [site] = await db.select().from(sites).where(eq(sites.id, out.site.id));
    expect(site?.organizationId).toBe(out.organization.id);
    // Same provisioning as any other site: both system roles, owner bound as administrator.
    const siteRoles = await db.select().from(roles).where(eq(roles.siteId, out.site.id));
    expect(siteRoles.map((r) => r.systemKey).sort()).toEqual(['administrator', 'member']);
    const [membership] = await db.select().from(userSites).where(eq(userSites.siteId, out.site.id));
    expect(membership).toMatchObject({ userId: out.owner.userId, roleId: siteRoles.find((r) => r.systemKey === 'administrator')!.id });
    const [domain] = await db.select().from(siteDomains).where(eq(siteDomains.siteId, out.site.id));
    expect(domain).toMatchObject({ kind: 'subdomain', status: 'active', hostname: `i1108-create.${SUFFIX}` });
    // Host routing learns the subdomain after the commit, through the shared host cache.
    expect(cacheSet).toHaveBeenCalledWith(hostKey(`i1108-create.${SUFFIX}`), out.site.id);
    // …and the mapping reads back as the site id (B260).
    expect(await getHostMapping(cache, `i1108-create.${SUFFIX}`)).toBe(out.site.id);

    const audits = await db.select().from(auditLog).where(and(
      eq(auditLog.event, INSTANCE_PROVISION_AUDIT_EVENT), eq(sql`${auditLog.metadata}->>'organizationId'`, out.organization.id)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ siteId: null, targetEmail: EMAIL('create'), ip: '203.0.113.9', requestId: 'req_i1108' });
    expect(audits[0]!.metadata).toMatchObject({
      organizationId: out.organization.id, siteId: out.site.id, ownerUserId: out.owner.userId,
      via: 'instance', credential: 'instance_token', credentialFingerprint: await instanceCredentialFingerprint(TOKEN),
    });
    // Nothing secret is stored: not in the audit row, not in the receipt.
    const [receipt] = await db.select().from(instanceProvisionings).where(eq(instanceProvisionings.idempotencyKey, `${P}-key-create`));
    expect(JSON.stringify([audits[0], receipt])).not.toContain(TOKEN);
    expect(receipt).toMatchObject({ organizationId: out.organization.id, siteId: out.site.id, responseStatus: 201 });
  });

  it('replays the original result for the same key and creates nothing new', async () => {
    const payload = body('replay', { subdomain: 'i1108-replay' });
    const first = await post(`${P}-key-replay`, payload);
    expect(first.status).toBe(201);
    const original = await data(first);
    const before = await counts();
    expect(before).toEqual({ organizations: 1, sites: 1, users: 1, domains: 1, members: 1, receipts: 1, audits: 1 });

    for (let i = 0; i < 3; i += 1) {
      // Key order and whitespace of the JSON do not matter; the payload does.
      const again = await post(`${P}-key-replay`, { subdomain: 'i1108-replay', owner: payload.owner, site: payload.site, organization: payload.organization });
      expect(again.status).toBe(201);
      expect(again.headers.get('idempotency-replayed')).toBe('true');
      expect(await data(again)).toEqual(original);
    }
    expect(await counts()).toEqual(before);
  });

  it('replay repairs only what still holds: a deleted site or a reassigned hostname is never written back', async () => {
    const payload = body('stale', { subdomain: 'i1108-stale' });
    const hostname = `i1108-stale.${SUFFIX}`;
    const first = await data(await post(`${P}-key-stale`, payload));

    // Intact rows: a replay re-runs the idempotent cache repair.
    const intact = vi.spyOn(cache, 'set');
    expect((await post(`${P}-key-stale`, payload)).status).toBe(201);
    expect(intact).toHaveBeenCalledWith(hostKey(hostname), first.site.id);
    intact.mockRestore();

    // The site is deleted (its domain row cascades) and the hostname is
    // released to another site of another organization.
    await db.delete(sites).where(eq(sites.id, first.site.id));
    const [otherOrg] = await db.insert(organizations).values({ id: `${P}-other-org`, slug: `${P}-other`, name: 'Other' }).returning();
    await db.insert(sites).values({ id: `${P}-other-site`, organizationId: otherOrg!.id, name: 'Other' });
    await db.insert(siteDomains).values({
      siteId: `${P}-other-site`, hostname, kind: 'subdomain', status: 'active', verification: { records: [] },
    });

    const set = vi.spyOn(cache, 'set');
    const del = vi.spyOn(cache, 'delete');
    const late = await post(`${P}-key-stale`, payload);
    expect(late.status).toBe(201);
    expect(late.headers.get('idempotency-replayed')).toBe('true');
    expect(await data(late)).toEqual(first);
    // No host-cache write for the hostname, no cache effect naming the deleted site.
    expect(set.mock.calls.filter(([key]) => key === hostKey(hostname))).toEqual([]);
    expect(JSON.stringify([set.mock.calls, del.mock.calls])).not.toContain(first.site.id);
    set.mockRestore();
    del.mockRestore();
  });

  it('reports a failed post-commit effect (log line + meta.effects) and a same-key retry repairs it', async () => {
    const payload = body('effect', { subdomain: 'i1108-effect' });
    const hostname = `i1108-effect.${SUFFIX}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Fail the host-mapping write itself, once. A plain mockRejectedValueOnce
    // would be spent on the generation bump (`increment` writes through `set`
    // in the memory provider), which putHostMapping treats as best effort.
    const realSet = cache.set.bind(cache);
    let failed = false;
    const set = vi.spyOn(cache, 'set').mockImplementation(async (...args: Parameters<typeof cache.set>) => {
      if (!failed && args[0] === hostKey(hostname)) {
        failed = true;
        throw new TypeError('cache unavailable');
      }
      return realSet(...args);
    });
    const res = await post(`${P}-key-effect`, payload);
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: Result; meta?: { effects?: string } };
    expect(json.meta).toEqual({ effects: 'pending' });
    const lines = warn.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter((line) => line.event === 'instance_provisioning_effect_failed');
    expect(lines).toEqual([expect.objectContaining({
      level: 'warn', effect: 'host_mapping', requestId: 'req_i1108',
      organizationId: json.data.organization.id, siteId: json.data.site.id, error: 'TypeError',
    })]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);

    warn.mockClear();
    const retry = await post(`${P}-key-effect`, payload);
    expect(retry.status).toBe(201);
    expect(((await retry.json()) as { meta?: unknown }).meta).toBeUndefined();
    expect(set).toHaveBeenLastCalledWith(hostKey(hostname), json.data.site.id);
    expect(warn.mock.calls.filter((call) => String(call[0]).includes('instance_provisioning_effect_failed'))).toEqual([]);
    set.mockRestore();
    warn.mockRestore();
  });

  it('rejects the same key with a different payload and leaves the first result untouched', async () => {
    expect((await post(`${P}-key-reuse`, body('reuse'))).status).toBe(201);
    const before = await counts();
    const changed = await post(`${P}-key-reuse`, body('reuse-other'));
    expect(changed.status).toBe(422);
    expect(await errorCode(changed)).toBe('IDEMPOTENCY_KEY_REUSED');
    const renamed = await post(`${P}-key-reuse`, { ...body('reuse'), organization: { slug: `${P}-reuse`, name: 'Another name' } });
    expect(renamed.status).toBe(422);
    expect(await counts()).toEqual(before);
  });

  it('does not fingerprint inviteOrigin: replaying with another or no origin is a replay, not a 422', async () => {
    const payload = body('origin');
    const first = await post(`${P}-key-origin`, { ...payload, inviteOrigin: 'https://studio.example.test' });
    expect(first.status).toBe(201);
    const original = await data(first);
    const before = await counts();
    for (const variant of [payload, { ...payload, inviteOrigin: 'https://other.example.test' }]) {
      const again = await post(`${P}-key-origin`, variant);
      expect(again.status).toBe(201);
      expect(again.headers.get('idempotency-replayed')).toBe('true');
      expect(await data(again)).toEqual(original);
    }
    expect(await counts()).toEqual(before);
  });

  it('binds a replay to the key, not the credential: a rotated credential replays and creates nothing (ADR-013 §6)', async () => {
    const rotated = 'rotated-instance-token-0123456789abcdef';
    const payload = body('rotate');
    const first = await post(`${P}-key-rotate`, payload);
    expect(first.status).toBe(201);
    const original = await data(first);
    const before = await counts();
    const again = await post(`${P}-key-rotate`, payload, rotated, rotated);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotency-replayed')).toBe('true');
    expect(await data(again)).toEqual(original);
    expect(await counts()).toEqual(before);
    // The receipt still names the credential that created it.
    const [receipt] = await db.select().from(instanceProvisionings).where(eq(instanceProvisionings.idempotencyKey, `${P}-key-rotate`));
    expect(receipt?.credentialFingerprint).toBe(await instanceCredentialFingerprint(TOKEN));
  });

  it('requires an Idempotency-Key and a strict payload before doing anything', async () => {
    const missing = await post(null, body('nokey'));
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await post('short', body('nokey'))).status).toBe(400);
    expect((await post(`${P} has space`, body('nokey'))).status).toBe(400);
    for (const bad of [
      null, {}, { ...body('bad'), extra: true }, { ...body('bad'), organization: { slug: 'Bad Slug', name: 'x' } },
      { ...body('bad'), owner: { email: 'not-an-email' } }, { ...body('bad'), subdomain: 'two.labels' },
      { ...body('bad'), organization: { slug: `${P}-bad`, name: 'x', settings: { contentOs: {} } } },
      { ...body('bad'), owner: { email: EMAIL('bad'), role: 'admin' } },
    ]) {
      const res = await post(`${P}-key-bad`, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await counts()).toEqual({ organizations: 0, sites: 0, users: 0, domains: 0, members: 0, receipts: 0, audits: 0 });
  });

  it('race: two concurrent requests for one slug with different keys → exactly one success, loser fully rolled back', async () => {
    for (let round = 0; round < 5; round += 1) {
      await cleanup();
      const shared = { slug: `${P}-race`, name: 'Race' };
      const [a, b] = await Promise.all([
        post(`${P}-key-race-a-${round}`, { organization: shared, site: { id: `${P}-race-a`, name: 'A' }, owner: { email: EMAIL('race-a') }, subdomain: 'i1108-race-a' }),
        post(`${P}-key-race-b-${round}`, { organization: shared, site: { id: `${P}-race-b`, name: 'B' }, owner: { email: EMAIL('race-b') }, subdomain: 'i1108-race-b' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const loser = a.status === 409 ? a : b;
      expect(await errorCode(loser)).toBe('ORGANIZATION_SLUG_TAKEN');
      const winner = await data(a.status === 201 ? a : b);
      // The loser's own user, site, subdomain, audit row and receipt do not exist.
      expect(await counts()).toEqual({ organizations: 1, sites: 1, users: 1, domains: 1, members: 1, receipts: 1, audits: 1 });
      const [org] = await db.select().from(organizations).where(eq(organizations.slug, shared.slug));
      expect(org?.id).toBe(winner.organization.id);
      const [site] = await db.select({ id: sites.id }).from(sites).where(like(sites.id, `${P}-%`));
      expect(site?.id).toBe(winner.site.id);
    }
  });

  it('race: concurrent requests with one key → one creation, every caller gets the same result', async () => {
    for (let round = 0; round < 5; round += 1) {
      await cleanup();
      const payload = body('samekey', { subdomain: 'i1108-samekey' });
      const responses = await Promise.all(Array.from({ length: 4 }, () => post(`${P}-key-same-${round}`, payload)));
      expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      const results = await Promise.all(responses.map(data));
      for (const r of results) expect(r).toEqual(results[0]);
      expect(responses.filter((r) => r.headers.get('idempotency-replayed') === 'true')).toHaveLength(3);
      expect(await counts()).toEqual({ organizations: 1, sites: 1, users: 1, domains: 1, members: 1, receipts: 1, audits: 1 });
    }
  });

  it('race: two organizations for one new owner address → both succeed on one account', async () => {
    const owner = { email: EMAIL('shared-owner') };
    const [a, b] = await Promise.all([
      post(`${P}-key-owner-a`, { ...body('owner-a'), owner }),
      post(`${P}-key-owner-b`, { ...body('owner-b'), owner }),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const [ra, rb] = [await data(a), await data(b)];
    expect(ra.owner.userId).toBe(rb.owner.userId);
    expect([ra.owner.created, rb.owner.created].sort()).toEqual([false, true]);
    expect(await counts()).toMatchObject({ organizations: 2, sites: 2, users: 1, members: 2 });
  });

  it('derives the slug from the name when none is sent, and suffixes it when the base is taken', async () => {
    const first = await post(`${P}-key-derive-1`, {
      organization: { name: 'I1108 Dérivé Co' }, site: { id: `${P}-derive-1-site`, name: 'Main' }, owner: { email: EMAIL('derive-1') },
    });
    expect(first.status).toBe(201);
    expect((await data(first)).organization.slug).toBe(`${P}-derive-co`);

    const second = await post(`${P}-key-derive-2`, {
      organization: { name: 'I1108 Derive Co' }, site: { id: `${P}-derive-2-site`, name: 'Main' }, owner: { email: EMAIL('derive-2') },
    });
    expect(second.status).toBe(201);
    const secondSlug = (await data(second)).organization.slug;
    expect(secondSlug).toMatch(new RegExp(`^${P}-derive-co-[a-z0-9]{6}$`));

    // A replay returns the stored slug, never a newly derived one.
    const replay = await post(`${P}-key-derive-2`, {
      organization: { name: 'I1108 Derive Co' }, site: { id: `${P}-derive-2-site`, name: 'Main' }, owner: { email: EMAIL('derive-2') },
    });
    expect(replay.headers.get('idempotency-replayed')).toBe('true');
    expect((await data(replay)).organization.slug).toBe(secondSlug);
  });

  it('never suffixes a caller-chosen slug: taken → 409, nothing created', async () => {
    expect((await post(`${P}-key-chosen-1`, body('chosen'))).status).toBe(201);
    const before = await counts();
    const res = await post(`${P}-key-chosen-2`, { ...body('chosen'), site: { id: `${P}-chosen-2-site`, name: 'Other' }, owner: { email: EMAIL('chosen-2') } });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('ORGANIZATION_SLUG_TAKEN');
    expect(await counts()).toEqual(before);
  });

  it('refuses a reserved slug with 400 before any write', async () => {
    const before = await counts();
    for (const slug of ['api', 'default', 'studio']) {
      const res = await post(`${P}-key-reserved-${slug}`, { ...body('reserved'), organization: { slug, name: 'Reserved' } });
      expect(res.status, slug).toBe(400);
      expect(await errorCode(res)).toBe('VALIDATION');
    }
    expect(await counts()).toEqual(before);
  });

  it('refuses a subdomain that is a host of the instance itself, like POST /domains, before any write', async () => {
    // Self-hosted shape: the CMS is served at `cms.<free suffix>`; `cms` is not a reserved label.
    const env = {
      LUMIBASE_INSTANCE_TOKEN: TOKEN, LUMIBASE_FREE_DOMAIN_SUFFIX: SUFFIX, LUMIBASE_INSTANCE_RATE_LIMIT: '100000',
      LUMIBASE_PUBLIC_URL: `https://cms.${SUFFIX}`, LUMIBASE_STUDIO_URL: `https://edit.${SUFFIX}/app`,
    } as AppEnv['Bindings'];
    const cacheSet = vi.spyOn(cache, 'set');
    const before = await counts();
    for (const label of ['cms', 'EDIT']) {
      const res = await app.request('/api/v1/instance/organizations', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'idempotency-key': `${P}-key-platform-${label}` },
        body: JSON.stringify(body(`platform-${label.toLowerCase()}`, { subdomain: label })),
      }, env);
      expect(res.status, label).toBe(409);
      expect(await errorCode(res)).toBe('DOMAIN_RESERVED');
    }
    expect(await counts()).toEqual(before);
    expect(cacheSet).not.toHaveBeenCalledWith(hostKey(`cms.${SUFFIX}`), expect.anything());
  });

  it('race: concurrent requests without a slug for one name → all succeed with distinct slugs', async () => {
    const results = await Promise.all([0, 1, 2, 3].map((i) => post(`${P}-key-dr-${i}`, {
      organization: { name: 'I1108 Race Name' }, site: { id: `${P}-dr-${i}-site`, name: `Main ${i}` }, owner: { email: EMAIL(`dr-${i}`) },
    })));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const slugs = await Promise.all(results.map(async (r) => (await data(r)).organization.slug));
    expect(new Set(slugs).size).toBe(4);
    expect(slugs).toContain(`${P}-race-name`);
    expect((await counts()).organizations).toBe(4);
  });

  it('is atomic: a failure in the last step leaves no user, organization, site or audit row', async () => {
    expect((await post(`${P}-key-taken-1`, body('taken-1', { subdomain: 'i1108-taken' }))).status).toBe(201);
    const before = await counts();
    const res = await post(`${P}-key-taken-2`, body('taken-2', { subdomain: 'i1108-taken' }));
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('DOMAIN_TAKEN');
    expect(await counts()).toEqual(before);

    const siteTaken = await post(`${P}-key-taken-3`, { ...body('taken-3'), site: { id: `${P}-taken-1-site`, name: 'x' } });
    expect(siteTaken.status).toBe(409);
    expect(await errorCode(siteTaken)).toBe('SITE_ID_TAKEN');
    expect(await counts()).toEqual(before);
    // A refused request stores no receipt, so its key is not burned: the
    // corrected request succeeds under the same key.
    expect((await post(`${P}-key-taken-2`, body('taken-2', { subdomain: 'i1108-taken-2' }))).status).toBe(201);
  });

  it('links an existing verified account and refuses one whose mailbox is unproven or inactive', async () => {
    await db.insert(users).values([
      { id: `${P}-u-verified`, email: EMAIL('verified'), status: 'active', passwordHash: 'x' },
      { id: `${P}-u-jit`, email: EMAIL('jit'), status: 'active', externalId: `${P}-idp-subject` },
      { id: `${P}-u-suspended`, email: EMAIL('suspended'), status: 'suspended', passwordHash: 'x' },
    ]);
    const linked = await post(`${P}-key-link`, { ...body('link'), owner: { email: EMAIL('verified').toUpperCase() } });
    expect(linked.status).toBe(201);
    expect((await data(linked)).owner).toMatchObject({ userId: `${P}-u-verified`, created: false });

    const before = await counts();
    for (const name of ['jit', 'suspended']) {
      const res = await post(`${P}-key-${name}`, { ...body(name), owner: { email: EMAIL(name) } });
      expect(res.status, name).toBe(409);
      expect(await errorCode(res)).toBe('OWNER_NOT_ELIGIBLE');
    }
    expect(await counts()).toEqual(before);
  });
});

/**
 * The receipt table under production roles (`rls-policies.sql` applied): a
 * NOBYPASSRLS application role sees and writes nothing, while the BYPASSRLS
 * system role, which the provisioning route runs on, provisions end to end.
 */
describe.skipIf(!hasDbIntegrationUrl)('instance-plane provisioning under production RLS roles', () => {
  let fx: RlsTestDatabase | undefined;
  let appSql: Sql | undefined;
  let sysSql: Sql | undefined;
  let harness: Database | undefined;

  beforeAll(async () => {
    // Fails loudly (instead of skipping) when DATABASE_URL is set but unreachable (#427).
    harness = await connectDbIntegration('instance-provisioning-rls');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    appSql = postgres(fx.appUrl, { max: 2, prepare: false, onnotice: () => {} });
    sysSql = postgres(fx.sysUrl, { max: 5, prepare: false, onnotice: () => {} });
  }, 180_000);
  afterAll(async () => {
    await appSql?.end({ timeout: 5 });
    await sysSql?.end({ timeout: 5 });
    await fx?.drop();
    await (harness as unknown as { $client?: Sql } | undefined)?.$client?.end({ timeout: 5 });
  });

  it('is written by the system role and invisible to the application role (RLS forced, no policy)', async () => {
    const sysDb = drizzle(sysSql!) as unknown as Database;
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('ip', '203.0.113.10'); c.set('requestId', 'req_i1108_rls');
      c.set('db', sysDb);
      c.set('runtime', { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() } as never);
      await next();
    });
    app.route('/api/v1/instance', instanceRouter);
    const res = await app.request('/api/v1/instance/organizations', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'idempotency-key': `${P}-rls-key` },
      body: JSON.stringify({
        organization: { slug: `${P}-rls`, name: 'Org rls' },
        site: { id: `${P}-rls-site`, name: 'Site rls' },
        owner: { email: EMAIL('rls') },
      }),
    }, { LUMIBASE_INSTANCE_TOKEN: TOKEN, LUMIBASE_FREE_DOMAIN_SUFFIX: SUFFIX } as AppEnv['Bindings']);
    expect(res.status).toBe(201);

    const [flags] = await sysSql!`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policies WHERE tablename = 'lumibase_instance_provisionings') AS policies
        FROM pg_class WHERE relname = 'lumibase_instance_provisionings'`;
    expect(flags).toEqual({ enabled: true, forced: true, policies: 0 });
    const sysRows = await sysSql!`SELECT id FROM lumibase_instance_provisionings WHERE idempotency_key = ${`${P}-rls-key`}`;
    expect(sysRows).toHaveLength(1);
    const appRows = await appSql!`SELECT id FROM lumibase_instance_provisionings`;
    expect(appRows).toHaveLength(0);
    await expect(appSql!`
      INSERT INTO lumibase_instance_provisionings
        (id, idempotency_key, fingerprint, organization_id, site_id, owner_user_id, credential_fingerprint, response_status, response)
      SELECT 'forged', 'forged-key', 'f', organization_id, site_id, owner_user_id, 'x', 201, '{}'::jsonb
        FROM (SELECT 'none' AS organization_id, 'none' AS site_id, 'none' AS owner_user_id) v`).rejects.toThrow(/row-level security/);
  });
});
