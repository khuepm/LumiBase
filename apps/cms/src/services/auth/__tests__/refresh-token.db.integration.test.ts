import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { refreshTokens, sites, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import {
  issueRefreshToken,
  rotateRefreshToken,
  listUserSessions,
  revokeSessionById,
  pruneRefreshTokens,
  stepUpSessionFamily,
  isSessionLive,
} from '../refresh-token';

/**
 * DB-backed integration test for the rotating refresh-token flow. Drives the
 * REAL SQL (insert, rotation transaction, reuse-detection family revoke,
 * expiry prune) against a live Postgres so the in-memory unit mocks are
 * backed by something true.
 *
 * Uses the repo's shared `DATABASE_URL` pattern: skips with a warning when
 * unset/unreachable so local + CI runs without a database stay green.
 */

const SITE = 'site_refresh_it';
const USER = 'user_refresh_it';

describe.skipIf(!hasDbIntegrationUrl)('Refresh-token flow — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('refresh-token');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(sql`${sites.id} = ${SITE}`).catch(() => undefined);
  });

  beforeEach(async () => {
    // Cascade from sites clears refresh_tokens + user_sites.
    await db.delete(sites).where(sql`${sites.id} = ${SITE}`);
    await db.delete(users).where(sql`${users.id} = ${USER}`);
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Refresh IT' });
    await db.insert(users).values({ id: USER, email: 'refresh-it@example.com', status: 'active' });
  });

  it('rotates a live token and detects reuse of the retired one', async () => {

    const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'studio' }, undefined);

    // Rotate with the live token → success, same family.
    const r1 = await rotateRefreshToken(db, { rawToken: first.token, siteId: SITE }, undefined);
    expect(r1.ok).toBe(true);

    // Rotating the NEW token works.
    const r2 = await rotateRefreshToken(db, { rawToken: (r1 as any).token, siteId: SITE }, undefined);
    expect(r2.ok).toBe(true);

    // Re-presenting the FIRST (now revoked) token = reuse → family revoked.
    const reuse = await rotateRefreshToken(db, { rawToken: first.token, siteId: SITE }, undefined);
    // Reuse reports the token owner so the audit row can name them (#739).
    expect(reuse).toEqual({ ok: false, reason: 'reuse', userId: USER });

    // After the family is revoked, even the latest token no longer works.
    const after = await rotateRefreshToken(db, { rawToken: (r2 as any).token, siteId: SITE }, undefined);
    expect(after.ok).toBe(false);
  });

  it('lists and revokes sessions; prune sweeps expired rows', async () => {

    await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'studio' }, undefined);
    await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);

    let sessions = await listUserSessions(db, SITE, USER);
    expect(sessions).toHaveLength(2);

    expect(await revokeSessionById(db, SITE, USER, sessions[0]!.id)).toBe(sessions[0]!.sessionId);
    sessions = await listUserSessions(db, SITE, USER);
    expect(sessions).toHaveLength(1);

    // Nothing expired yet.
    expect(await pruneRefreshTokens(db, new Date(0))).toBe(0);
    // Everything is "expired" relative to a far-future cutoff.
    expect(await pruneRefreshTokens(db, new Date(9e12))).toBeGreaterThanOrEqual(1);
  });

  it('steps up a live family in place: same session, second factor recorded (#1048)', async () => {
    const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'studio' }, undefined);

    const stepped = await stepUpSessionFamily(
      db,
      { siteId: SITE, userId: USER, familyId: first.familyId, priorAmr: ['pwd'], method: 'totp' },
      undefined,
    );
    expect(stepped).toMatchObject({ familyId: first.familyId, audience: 'studio', amr: ['pwd', 'totp'] });
    expect(await isSessionLive(db, first.familyId)).toBe(true);

    // The successor renews TFA-verified; the password-only predecessor is retired.
    const renewed = await rotateRefreshToken(db, { rawToken: stepped!.token, siteId: SITE }, undefined);
    expect(renewed).toMatchObject({ ok: true, familyId: first.familyId, amr: ['pwd', 'totp'] });

    // A dead family is left alone.
    expect(
      await stepUpSessionFamily(db, { siteId: SITE, userId: USER, familyId: 'no-such-family', priorAmr: ['pwd'], method: 'totp' }, undefined),
    ).toBeNull();
  });

  describe('refresh grace window', () => {
    const KEY = 'db-it-grace-key';
    const UA = 'Mozilla/5.0 (grace-it)';
    const grace = (rawToken: string, extra: Record<string, unknown> = {}) =>
      rotateRefreshToken(db, { rawToken, siteId: SITE, userAgent: UA, graceSeconds: 10, graceKey: KEY, ...extra }, undefined);

    it('concurrent double refresh within the window: both succeed with the same tokens', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend', userAgent: UA }, undefined);

      const [a, b] = await Promise.all([grace(first.token), grace(first.token)]);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      const [okA, okB] = [a, b] as Array<Extract<typeof a, { ok: true }>>;
      expect(okA!.token).toBe(okB!.token);
      expect(okA!.familyId).toBe(okB!.familyId);
      expect(okA!.expiresAt.getTime()).toBe(okB!.expiresAt.getTime());
      // Exactly one of them is the grace answer; one successor row exists.
      expect([okA!.grace, okB!.grace].filter(Boolean)).toHaveLength(1);
      const rows = await db.select().from(refreshTokens).where(eq(refreshTokens.familyId, first.familyId));
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1);

      // The shared successor keeps working.
      const next = await grace(okA!.token);
      expect(next.ok).toBe(true);
    });

    it('grants the grace once per rotation; the next re-presentation is reuse', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);
      const r1 = await grace(first.token);
      const again = await grace(first.token);
      expect(again).toMatchObject({ ok: true, grace: true, token: (r1 as { token: string }).token });
      // The age of the rotation (database clock), for the audit trail.
      const ageMs = (again as { graceAgeMs?: number }).graceAgeMs;
      expect(Number.isInteger(ageMs)).toBe(true);
      expect(ageMs).toBeGreaterThanOrEqual(0);
      expect(ageMs).toBeLessThan(10_000);

      const third = await grace(first.token);
      expect(third).toEqual({ ok: false, reason: 'reuse', userId: USER });
      expect(await isSessionLive(db, first.familyId)).toBe(false);
    });

    it('after the window, re-presenting the rotated token revokes the family as before', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);
      const r1 = await grace(first.token);
      expect(r1.ok).toBe(true);
      // Age the rotation past the window.
      await db
        .update(refreshTokens)
        .set({ revokedAt: new Date(Date.now() - 11_000) })
        .where(eq(refreshTokens.tokenHash, sql`encode(sha256(${first.token}::bytea), 'hex')`));

      const late = await grace(first.token);
      expect(late).toEqual({ ok: false, reason: 'reuse', userId: USER });
      // The successor died with the family.
      const after = await grace((r1 as { token: string }).token);
      expect(after.ok).toBe(false);
    });

    it('another client gets no grace, and the family is revoked', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);
      const r1 = await grace(first.token);
      expect(r1.ok).toBe(true);

      const other = await grace(first.token, { userAgent: 'curl/8.0' });
      expect(other).toEqual({ ok: false, reason: 'reuse', userId: USER });
      expect(await isSessionLive(db, first.familyId)).toBe(false);
    });

    it('a grace answer never crosses families', async () => {
      const famA = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);
      const famB = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);
      const a1 = await grace(famA.token);
      const b1 = await grace(famB.token);
      expect(a1.ok && b1.ok).toBe(true);
      const aAgain = await grace(famA.token);
      // A's re-presentation answers with A's successor, never B's.
      expect(aAgain).toMatchObject({ ok: true, grace: true, familyId: famA.familyId, token: (a1 as { token: string }).token });
      expect((aAgain as { token: string }).token).not.toBe((b1 as { token: string }).token);

      // Reuse in family A leaves family B untouched.
      expect((await grace(famA.token)).ok).toBe(false);
      expect(await isSessionLive(db, famA.familyId)).toBe(false);
      expect(await isSessionLive(db, famB.familyId)).toBe(true);
    });

    it('without the window (0) a concurrent double refresh is reuse, exactly as before', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend' }, undefined);
      const results = await Promise.all([grace(first.token, { graceSeconds: 0 }), grace(first.token, { graceSeconds: 0 })]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: 'reuse', userId: USER });
      expect(await isSessionLive(db, first.familyId)).toBe(false);
    });

    it('a realm whose window is 0 (studio by default) keeps strict reuse detection', async () => {
      const perRealm = { graceSeconds: { frontend: 10, studio: 0 } };
      const staff = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'studio', userAgent: UA }, undefined);
      const results = await Promise.all([grace(staff.token, perRealm), grace(staff.token, perRealm)]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: 'reuse', userId: USER });
      expect(await isSessionLive(db, staff.familyId)).toBe(false);

      // The frontend realm, same settings, still gets its grace answer.
      const sub = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend', userAgent: UA }, undefined);
      const r1 = await grace(sub.token, perRealm);
      expect(await grace(sub.token, perRealm)).toMatchObject({ ok: true, grace: true, token: (r1 as { token: string }).token });
    });

    it('measures the window with the database clock, not the app instance clock', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend', userAgent: UA }, undefined);
      const r1 = await grace(first.token);
      expect(r1.ok).toBe(true);

      // The instance answering the second request runs 30 s ahead (skew
      // between serverless instances). By the database the rotation is fresh.
      const realNow = Date.now.bind(Date);
      const skew = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 30_000);
      try {
        expect(await grace(first.token)).toMatchObject({ ok: true, grace: true, token: (r1 as { token: string }).token });
      } finally {
        skew.mockRestore();
      }

      // And an instance running behind cannot stretch an expired window.
      const second = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend', userAgent: UA }, undefined);
      expect((await grace(second.token)).ok).toBe(true);
      await db.execute(
        sql`UPDATE lumibase_refresh_tokens SET revoked_at = revoked_at - interval '11 seconds' WHERE family_id = ${second.familyId} AND replaced_by IS NOT NULL`,
      );
      const behind = vi.spyOn(Date, 'now').mockImplementation(() => realNow() - 30_000);
      try {
        expect(await grace(second.token)).toEqual({ ok: false, reason: 'reuse', userId: USER });
      } finally {
        behind.mockRestore();
      }
    });

    it('never hands out a successor that a concurrent sign-out is revoking', async () => {
      const first = await issueRefreshToken(db, { siteId: SITE, userId: USER, audience: 'frontend', userAgent: UA }, undefined);
      const r1 = await grace(first.token);
      expect(r1.ok).toBe(true);

      // A sign-out revokes the family and has not committed yet.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let revoked!: () => void;
      const revokedNow = new Promise<void>((resolve) => (revoked = resolve));
      const signOut = db.transaction(async (tx) => {
        await tx
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.familyId, first.familyId), isNull(refreshTokens.revokedAt)));
        revoked();
        await gate;
      });
      await revokedNow;

      // The second tab re-presents the rotated token meanwhile.
      const pending = grace(first.token);
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await signOut;

      // It must not come back with the successor the sign-out just revoked.
      const out = await pending;
      expect(out.ok).toBe(false);
      expect(await isSessionLive(db, first.familyId)).toBe(false);
    });
  });

  it('rejects an unknown token as invalid', async () => {
    const out = await rotateRefreshToken(db, { rawToken: 'nope', siteId: SITE }, undefined);
    expect(out).toEqual({ ok: false, reason: 'invalid' });
  });
});
