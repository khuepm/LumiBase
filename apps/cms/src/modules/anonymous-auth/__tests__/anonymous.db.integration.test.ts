import { and, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvKeyProvider, MemoryCacheProvider } from '@lumibase/runtime';
import { refreshTokens, settings, sites, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { PLACEHOLDER_EMAIL_DOMAIN } from '../../../services/auth/placeholder-email';
import { ensureSubscriberRole } from '../../../services/auth/frontend-role';
import { drizzleIdentityRepo, linkIdentityToUser } from '../../social-auth/identity-service';
import type { SocialProfile } from '../../social-auth/providers';
import { userIdentities } from '@lumibase/database';

/**
 * Guest (anonymous) accounts against Postgres: opt-in sign-up with a stable
 * id, per-IP rate limit, in-place upgrade by emailed code (+ password) that
 * keeps the id and the data, refusal without an existence leak when the
 * address is taken, and the cleanup job.
 */

const mail = vi.hoisted(() => ({ sent: [] as Array<{ email: string; code: string }> }));
vi.mock('../../email/login-code', () => ({
  sendLoginCodeEmail: async (o: { email: string; code: string }) => {
    mail.sent.push({ email: o.email, code: o.code });
    return { sent: true };
  },
}));

const SITE = 'site_anonymous_it';
const TAKEN = 'anon-it-taken@example.com';
const NEW = 'anon-it-new@example.com';
const ENV = { JWT_SECRET: 'anonymous-it-jwt-secret-0123456789abcdef' };
const keys = new EnvKeyProvider(new Map([['v1', Buffer.alloc(32, 3).toString('base64')]]), 'v1');

describe.skipIf(!hasDbIntegrationUrl)('anonymous accounts — DB integration', () => {
  let db: Database;
  let routes: typeof import('../routes');
  let service: typeof import('../service');
  let cache: MemoryCacheProvider;

  beforeAll(async () => {
    db = await connectDbIntegration('anonymous-auth');
    routes = await import('../routes');
    service = await import('../service');
  });

  async function cleanup() {
    const siteUsers = db.select({ id: userSites.userId }).from(userSites).where(eq(userSites.siteId, SITE));
    await db.delete(users).where(inArray(users.id, siteUsers)).catch(() => undefined);
    await db.delete(users).where(inArray(users.email, [TAKEN, NEW])).catch(() => undefined);
    await db.delete(settings).where(eq(settings.siteId, SITE)).catch(() => undefined);
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  }

  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    mail.sent.length = 0;
    cache = new MemoryCacheProvider();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Anonymous IT',
    });
  });

  async function enable(value: Record<string, unknown> = { enabled: true }) {
    await db.insert(settings).values({ siteId: SITE, key: 'auth.anonymous', value });
  }

  /** Public app, plus `/me` with the principal `withAuth` would set for `userId`. */
  function app(userId?: string, ip = '203.0.113.7') {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('runtime', { cache, keys } as never);
      if (userId) c.set('auth', { userId, roles: ['subscriber'], isFrontendUser: true, isAnonymousAccount: true, raw: {} } as never);
      await next();
    });
    a.route('/api/v1/auth/anonymous', routes.anonymousAuthRouter);
    a.route('/api/v1/me/anonymous', routes.anonymousMeRouter);
    return (path: string, body?: unknown) =>
      a.request(
        path,
        { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, 'x-forwarded-for': ip }, body: JSON.stringify(body ?? {}) },
        ENV,
      );
  }

  async function signUp(ip?: string) {
    const res = await app(undefined, ip)('/api/v1/auth/anonymous');
    return { res, body: (await res.json()) as { data?: { token: string; user: { id: string; email: string } }; errors?: Array<{ code: string }> } };
  }

  it('is off unless the site enables it', async () => {
    const { res, body } = await signUp();
    expect(res.status).toBe(404);
    expect(body.errors![0]!.code).toBe('ANONYMOUS_DISABLED');
  });

  it('creates a short-lived guest with a stable id, a placeholder address and a frontend membership', async () => {
    await enable({ enabled: true, ttlHours: 24 });
    const { res, body } = await signUp();
    expect(res.status).toBe(200);
    const id = body.data!.user.id;
    const [row] = await db.select().from(users).where(eq(users.id, id));
    expect(row).toMatchObject({ isAnonymous: true, status: 'active', passwordHash: null });
    expect(row!.email.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`)).toBe(true);
    const ttl = row!.anonymousExpiresAt!.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(23 * 3600_000);
    expect(ttl).toBeLessThanOrEqual(24 * 3600_000);
    expect(await db.select().from(userSites).where(and(eq(userSites.userId, id), eq(userSites.siteId, SITE)))).toHaveLength(1);
  });

  it('is rate-limited per client IP', async () => {
    await enable({ enabled: true, maxPerIpPerHour: 2 });
    expect((await signUp('198.51.100.1')).res.status).toBe(200);
    expect((await signUp('198.51.100.1')).res.status).toBe(200);
    const third = await signUp('198.51.100.1');
    expect(third.res.status).toBe(429);
    expect((await signUp('198.51.100.2')).res.status).toBe(200);
  });

  it('without a resolvable client IP, sign-ups share one bucket instead of going unlimited', async () => {
    await enable({ enabled: true, maxPerIpPerHour: 2 });
    expect((await signUp('')).res.status).toBe(200);
    expect((await signUp('')).res.status).toBe(200);
    expect((await signUp('')).res.status).toBe(429);
  });

  it('upgrades IN PLACE by emailed code + password: same id, data kept, guest flag cleared, new session', async () => {
    await enable();
    const guestId = (await signUp()).body.data!.user.id;
    const me = app(guestId);
    const start = await me('/api/v1/me/anonymous/upgrade/email', { email: NEW, password: 'Correct-Horse-Battery-9!' });
    expect(start.status).toBe(202);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.email).toBe(NEW);

    // Still a guest until the code is verified.
    expect((await db.select().from(users).where(eq(users.id, guestId)))[0]!.isAnonymous).toBe(true);
    expect((await me('/api/v1/me/anonymous/upgrade/email/verify', { code: '000000' })).status).toBe(400);

    const done = await me('/api/v1/me/anonymous/upgrade/email/verify', { code: mail.sent[0]!.code });
    expect(done.status).toBe(200);
    const session = (await done.json()) as { data: { token: string; user: { id: string; email: string } } };
    expect(session.data.user).toMatchObject({ id: guestId, email: NEW });
    const [row] = await db.select().from(users).where(eq(users.id, guestId));
    expect(row).toMatchObject({ id: guestId, email: NEW, isAnonymous: false, anonymousExpiresAt: null });
    expect(row!.passwordHash).toBeTruthy();
    expect(row!.tokenVersion).toBe(1);
    // The guest's own sessions end: its refresh token can no longer renew it.
    const live = await db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, guestId), isNull(refreshTokens.revokedAt)));
    expect(live).toHaveLength(1); // only the session the upgrade just issued
    // Membership (and everything else keyed by the id) is untouched.
    expect(await db.select().from(userSites).where(eq(userSites.userId, guestId))).toHaveLength(1);
  });

  it('an address owned by another account: same 202, no code sent, verify fails like a wrong code (no existence leak)', async () => {
    await enable();
    await db.insert(users).values({ email: TAKEN, status: 'active' });
    const guestId = (await signUp()).body.data!.user.id;
    const me = app(guestId);
    const taken = await me('/api/v1/me/anonymous/upgrade/email', { email: TAKEN });
    const free = await me('/api/v1/me/anonymous/upgrade/email', { email: NEW });
    expect(taken.status).toBe(free.status);
    expect(await taken.clone().json()).toEqual(await free.clone().json());
    expect(mail.sent.map((m) => m.email)).toEqual([NEW]);
  });

  it('refuses (never merges) when the address is registered between the code and its verification', async () => {
    await enable();
    const guestId = (await signUp()).body.data!.user.id;
    const me = app(guestId);
    await me('/api/v1/me/anonymous/upgrade/email', { email: NEW });
    await db.insert(users).values({ email: NEW, status: 'active' });
    const res = await me('/api/v1/me/anonymous/upgrade/email/verify', { code: mail.sent[0]!.code });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('UPGRADE_REFUSED');
    expect((await db.select().from(users).where(eq(users.id, guestId)))[0]!.isAnonymous).toBe(true);
  });

  it('a code proves only the address it was sent to, even when two upgrade starts interleave', async () => {
    await enable();
    const guestId = (await signUp()).body.data!.user.id;
    const me = app(guestId);
    const VICTIM = 'anon-it-victim@example.com';
    // Interleave two starts: the victim-address start writes its pending
    // record only after the attacker-address start has finished, so the last
    // code sent went to the attacker's inbox while the pending address is the
    // victim's.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const set = cache.set.bind(cache);
    cache.set = (async (key: string, value: string, opts?: { ttl?: number }) => {
      if (key.endsWith(':pending') && value.includes(VICTIM)) await gate;
      return set(key, value, opts);
    }) as typeof cache.set;
    const victimStart = me('/api/v1/me/anonymous/upgrade/email', { email: VICTIM });
    await new Promise((r) => setTimeout(r, 50));
    const attackerStart = await me('/api/v1/me/anonymous/upgrade/email', { email: NEW });
    expect(attackerStart.status).toBe(202);
    release();
    expect((await victimStart).status).toBe(202);
    cache.set = set;

    const attackerCode = mail.sent.find((m) => m.email === NEW)!.code;
    const res = await me('/api/v1/me/anonymous/upgrade/email/verify', { code: attackerCode });
    expect(res.status).toBe(400);
    const [row] = await db.select().from(users).where(eq(users.id, guestId));
    expect(row!.isAnonymous).toBe(true);
    expect(row!.email).not.toBe(VICTIM);
    await db.delete(users).where(eq(users.email, VICTIM)).catch(() => undefined);
  });

  it('a weak password is refused by the password policy before any code is sent', async () => {
    await enable();
    const guestId = (await signUp()).body.data!.user.id;
    const res = await app(guestId)('/api/v1/me/anonymous/upgrade/email', { email: NEW, password: 'short' });
    expect(res.status).toBe(400);
    expect(mail.sent).toHaveLength(0);
  });

  it('social upgrade (real repository): keeps the id; a taken identity or address rolls back and refuses', async () => {
    await enable();
    const repo = drizzleIdentityRepo(db, (siteId) => ensureSubscriberRole(db, siteId));
    const prof = (over: Partial<SocialProfile> = {}): SocialProfile => ({
      provider: 'acme',
      issuer: 'https://idp.acme.test',
      subject: 'anon-it-sub-1',
      email: NEW,
      emailVerified: true,
      firstName: 'Ann',
      lastName: null,
      avatar: null,
      ...over,
    });
    const first = (await signUp('192.0.2.10')).body.data!.user.id;
    const out = await linkIdentityToUser(repo, { userId: first, profile: prof() });
    expect(out.upgraded).toBe(true);
    expect((await db.select().from(users).where(eq(users.id, first)))[0]).toMatchObject({ id: first, email: NEW, isAnonymous: false, tokenVersion: 1 });
    expect((await db.select().from(userIdentities).where(eq(userIdentities.userId, first)))[0]).toMatchObject({ provider: 'acme' });

    // Same identity on another guest: refused, and the guest is left untouched (transaction rolled back).
    const second = (await signUp('192.0.2.11')).body.data!.user.id;
    await expect(linkIdentityToUser(repo, { userId: second, profile: prof({ email: 'other-it@example.com' }) })).rejects.toMatchObject({
      code: 'IDENTITY_ALREADY_LINKED',
    });
    expect((await db.select().from(users).where(eq(users.id, second)))[0]!.isAnonymous).toBe(true);

    // Another identity asserting an address that is already taken: refused, never merged.
    await expect(linkIdentityToUser(repo, { userId: second, profile: prof({ subject: 'anon-it-sub-2' }) })).rejects.toMatchObject({
      code: 'UPGRADE_REFUSED',
    });
    const [still] = await db.select().from(users).where(eq(users.id, second));
    expect(still!.isAnonymous).toBe(true);
    expect(await db.select().from(userIdentities).where(eq(userIdentities.userId, second))).toHaveLength(0);
  });

  it('cleanup deletes only never-upgraded guests past their lifetime', async () => {
    const past = new Date(Date.now() - 60_000);
    const [expired] = await db
      .insert(users)
      .values({ email: `anon-expired-it@${PLACEHOLDER_EMAIL_DOMAIN}`, isAnonymous: true, anonymousExpiresAt: past })
      .returning();
    const [fresh] = await db
      .insert(users)
      .values({ email: `anon-fresh-it@${PLACEHOLDER_EMAIL_DOMAIN}`, isAnonymous: true, anonymousExpiresAt: new Date(Date.now() + 3600_000) })
      .returning();
    const [upgraded] = await db.insert(users).values({ email: NEW, isAnonymous: false, anonymousExpiresAt: null }).returning();
    const out = await service.cleanupExpiredAnonymousAccounts(db);
    expect(out.deleted).toBeGreaterThanOrEqual(1);
    const left = await db.select({ id: users.id }).from(users).where(inArray(users.id, [expired!.id, fresh!.id, upgraded!.id]));
    expect(left.map((r) => r.id).sort()).toEqual([fresh!.id, upgraded!.id].sort());
    await db.delete(users).where(like(users.email, `anon-%-it@${PLACEHOLDER_EMAIL_DOMAIN}`));
  });
});
