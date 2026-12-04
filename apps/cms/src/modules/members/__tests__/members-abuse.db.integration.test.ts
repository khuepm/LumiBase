import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, like, sql } from 'drizzle-orm';
import { MemoryCacheProvider, MemoryRateLimiter, type KeyProvider } from '@lumibase/runtime';
import {
  auditLog,
  memberLoginTokens,
  memberNewsletters,
  members,
  sequenceEnrollments,
  sites,
  users,
  type Database,
} from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { EmailService } from '../../../services/email/email-service';
import type { EmailMessage, EmailTransport } from '../../../services/email/transport';
import { memberEmailPublicRouter } from '../email-public-routes';
import { signUnsubscribeToken } from '../mailer';
import { MemberService } from '../member-service';
import { createNewsletter, createSend, runNewsletterTick } from '../newsletters';
import { requestMagicLink, updateMemberSettings } from '../portal';
import { createSequenceFromTemplate, runSequenceTick, updateSequence } from '../sequences';
import { ensureFreeTier } from '../tiers';
import { mailerFactory, runMembersTick } from '../tick';

/**
 * Resource-abuse regressions for members (PR #1103 security hardening), on
 * real PostgreSQL. No mail leaves the process.
 *
 *  - newsletter and sequence ticks share their budget fairly across sites;
 *  - magic links: atomic per-address counters, a daily per-address cap, an
 *    hourly per-site cap, and expired tokens purged by the tick;
 *  - a sequence step that keeps failing stops after a bounded number of
 *    attempts, and a misconfigured runtime does not re-claim every tick;
 *  - a replayed unsubscribe writes nothing new, and the mail-link POST is
 *    rate limited per IP.
 */

const A = 'site_members_abuse_a';
const B = 'site_members_abuse_b';
const DOMAIN = 'members-abuse.test';
const SECRET = 'members-abuse-secret-0123456789abcdef';
const LINK_BASE = 'https://cms.example.test';
const keys: KeyProvider = {
  getActiveKey: async () => ({ keyId: 'v1', key: Buffer.alloc(32, 3).toString('base64') }),
  getKey: async () => Buffer.alloc(32, 3).toString('base64'),
  listKeys: async () => [],
};

class SlowTransport implements EmailTransport {
  readonly kind = 'smtp' as const;
  sent: EmailMessage[] = [];
  constructor(private readonly delayMs = 0, private readonly fail = false) {}
  async send(message: EmailMessage) {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.fail) return { ok: false, error: 'mailbox unavailable', retryable: true } as const;
    this.sent.push(message);
    return { ok: true } as const;
  }
}

describe.skipIf(!hasDbIntegrationUrl)('members — abuse bounds', () => {
  let db: Database;
  const addr = (local: string) => `${local}@${DOMAIN}`;

  beforeAll(async () => {
    db = await connectDbIntegration('members-abuse');
  });
  const cleanup = async () => {
    await db.delete(sites).where(sql`${sites.id} IN (${A}, ${B})`);
    await db.delete(users).where(like(users.email, `%@${DOMAIN}`));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: A, name: 'Abuse A' },
      { organizationId: org, id: B, name: 'Abuse B' },
    ]);
  });

  async function bulkMembers(siteId: string, n: number, prefix: string, newsletterId?: string) {
    const free = await ensureFreeTier(db, siteId);
    const rows = Array.from({ length: n }, (_, i) => ({
      id: `${prefix}${String(i).padStart(5, '0')}`, siteId, email: addr(`${prefix}${i}`), emailLower: addr(`${prefix}${i}`), status: 'free', tierId: free.id, source: 'import',
    }));
    for (let i = 0; i < rows.length; i += 500) await db.insert(members).values(rows.slice(i, i + 500));
    if (newsletterId) {
      for (let i = 0; i < rows.length; i += 500) {
        await db.insert(memberNewsletters).values(rows.slice(i, i + 500).map((m) => ({ siteId, memberId: m.id, newsletterId })));
      }
    }
    return rows;
  }

  // ── Finding 3: tick fairness ───────────────────────────────────────────────

  it('newsletter tick: a large send on one site does not starve another site', async () => {
    const transport = new SlowTransport(4);
    const emailService = new EmailService(transport, { from: 'news@example.test' });
    const mailerFor = mailerFactory({ db, emailService, secret: SECRET, keys });
    const nlA = await createNewsletter(db, A, { key: 'a', name: 'A', status: 'active', audience: 'members', subscribeOnSignup: true, trackOpens: false, trackClicks: false, sortOrder: 0 });
    const nlB = await createNewsletter(db, B, { key: 'b', name: 'B', status: 'active', audience: 'members', subscribeOnSignup: true, trackOpens: false, trackClicks: false, sortOrder: 0 });
    await bulkMembers(A, 600, 'a', nlA.id);
    await bulkMembers(B, 1, 'b', nlB.id);
    await createSend(db, A, { newsletterId: nlA.id, collection: 'posts', itemId: 'p1', composed: { subject: 'A', html: '<p>a</p>', text: null }, linkBase: LINK_BASE }, null);
    await new Promise((r) => setTimeout(r, 20));
    await createSend(db, B, { newsletterId: nlB.id, collection: 'posts', itemId: 'p1', composed: { subject: 'B', html: '<p>b</p>', text: null }, linkBase: LINK_BASE }, null);
    await runNewsletterTick({ db, mailerFor, chunkSize: 100 }, { budgetMs: 1_000 });
    expect(transport.sent.some((m) => m.to[0] === addr('b0'))).toBe(true);
    // Site A's issue is still under way: B was served inside A's send, not after it.
    expect(transport.sent.filter((m) => m.to[0]!.startsWith('a')).length).toBeLessThan(600);
  }, 60_000);

  it('sequence tick: one site with many due steps does not starve another site', async () => {
    const transport = new SlowTransport();
    const emailService = new EmailService(transport, { from: 'news@example.test' });
    const mailerFor = mailerFactory({ db, emailService, secret: SECRET, keys });
    const t0 = new Date();
    const seqA = await createSequenceFromTemplate(db, A, 'welcome', {});
    await updateSequence(db, A, seqA.id, { status: 'active' });
    const seqB = await createSequenceFromTemplate(db, B, 'welcome', {});
    await updateSequence(db, B, seqB.id, { status: 'active' });
    const many = await bulkMembers(A, 260, 's');
    const one = await bulkMembers(B, 1, 't');
    const old = new Date(t0.getTime() - 3_600_000);
    await db.insert(sequenceEnrollments).values(many.map((m) => ({ siteId: A, sequenceId: seqA.id, memberId: m.id, nextRunAt: old })));
    await db.insert(sequenceEnrollments).values({ siteId: B, sequenceId: seqB.id, memberId: one[0]!.id, nextRunAt: new Date(t0.getTime() - 1000) });
    await runSequenceTick({ db, mailerFor, linkBase: LINK_BASE }, { now: t0, limit: 200 });
    expect(transport.sent.some((m) => m.to[0] === addr('t0'))).toBe(true);
  }, 60_000);

  // ── Finding 4: magic links ─────────────────────────────────────────────────

  describe('magic links', () => {
    let transport: SlowTransport;
    let cache: MemoryCacheProvider;
    const deps = (extra: Record<string, unknown> = {}) => ({ db, siteId: A, emailService: new EmailService(transport, { from: 'n@example.test' }), cache, ...extra });
    beforeEach(async () => {
      transport = new SlowTransport();
      cache = new MemoryCacheProvider();
      await updateMemberSettings(db, A, { portalEnabled: true, allowSelfSignup: true, redirectUris: ['https://blog.example.test/welcome'] });
    });

    it('counts per address atomically: concurrent requests cannot exceed the window cap', async () => {
      const outcomes = await Promise.all(Array.from({ length: 12 }, () => requestMagicLink(deps(), { email: addr('race'), intent: 'signup' })));
      expect(outcomes.filter((o) => o === 'sent').length).toBeLessThanOrEqual(5);
      expect(transport.sent.length).toBeLessThanOrEqual(5);
    });

    it('caps links per address per day', async () => {
      const t0 = Date.parse('2026-12-04T00:05:00Z');
      let sent = 0;
      // Three requests in each 16-minute slot through one day.
      for (let slot = 0; slot < 80; slot += 1) {
        for (let k = 0; k < 3; k += 1) {
          if ((await requestMagicLink(deps(), { email: addr('victim'), intent: 'signup' }, new Date(t0 + slot * 16 * 60_000 + k))) === 'sent') sent += 1;
        }
      }
      expect(sent).toBeLessThanOrEqual(10);
      expect(sent).toBeGreaterThanOrEqual(3); // a legitimate user still gets links
    }, 120_000);

    it('caps links per site per hour', async () => {
      const outcomes = [];
      for (let i = 0; i < 6; i += 1) outcomes.push(await requestMagicLink(deps({ limits: { perSiteHourly: 4 } }), { email: addr(`many${i}`), intent: 'signup' }));
      expect(outcomes).toEqual(['sent', 'sent', 'sent', 'sent', 'throttled', 'throttled']);
      // Site B has its own budget.
      await updateMemberSettings(db, B, { portalEnabled: true, allowSelfSignup: true, redirectUris: ['https://b.example.test/welcome'] });
      expect(await requestMagicLink({ ...deps({ limits: { perSiteHourly: 4 } }), siteId: B }, { email: addr('b'), intent: 'signup' })).toBe('sent');
    });

    it('purges expired login tokens in the members tick', async () => {
      const long = new Date(Date.now() - 3 * 86_400_000);
      await db.insert(memberLoginTokens).values([
        { siteId: A, tokenHash: 'expired-1', emailLower: addr('old'), purpose: 'signup', expiresAt: long, createdAt: long },
        { siteId: B, tokenHash: 'expired-2', emailLower: addr('old'), purpose: 'signin', expiresAt: long, createdAt: long },
        { siteId: A, tokenHash: 'live-1', emailLower: addr('new'), purpose: 'signup', expiresAt: new Date(Date.now() + 3_600_000) },
      ]);
      await runMembersTick({ db, emailService: null, secret: SECRET, keys, linkBase: LINK_BASE, resolver: { resolveTxt: async () => [] } }, { budgetMs: 10_000 });
      const left = await db.select({ h: memberLoginTokens.tokenHash }).from(memberLoginTokens).where(like(memberLoginTokens.emailLower, `%@${DOMAIN}`));
      expect(left.map((r) => r.h)).toEqual(['live-1']);
    });
  });

  // ── Finding 6: sequence retries ────────────────────────────────────────────

  it('stops a sequence step that keeps failing after a bounded number of attempts', async () => {
    const transport = new SlowTransport(0, true);
    const emailService = new EmailService(transport, { from: 'news@example.test' });
    const mailerFor = mailerFactory({ db, emailService, secret: SECRET, keys });
    const seq = await createSequenceFromTemplate(db, A, 'welcome', {});
    await updateSequence(db, A, seq.id, { status: 'active' });
    const t0 = new Date();
    const m = await new MemberService({ db, siteId: A, now: () => t0 }).create({ email: addr('bounce'), status: 'free', labels: [] });
    for (let i = 0; i < 12; i += 1) {
      await runSequenceTick({ db, mailerFor, linkBase: LINK_BASE }, { now: new Date(t0.getTime() + i * 7 * 3_600_000) });
    }
    const [row] = await db.select().from(sequenceEnrollments).where(and(eq(sequenceEnrollments.siteId, A), eq(sequenceEnrollments.memberId, m.id)));
    expect(row).toMatchObject({ status: 'stopped', stoppedReason: 'send_failed' });
  });

  it('pushes a step back instead of re-claiming it every tick while the public URL is unset', async () => {
    const transport = new SlowTransport();
    const emailService = new EmailService(transport, { from: 'news@example.test' });
    const mailerFor = mailerFactory({ db, emailService, secret: SECRET, keys });
    const seq = await createSequenceFromTemplate(db, A, 'welcome', {});
    await updateSequence(db, A, seq.id, { status: 'active' });
    const t0 = new Date();
    const m = await new MemberService({ db, siteId: A, now: () => t0 }).create({ email: addr('nourl'), status: 'free', labels: [] });
    const r1 = await runSequenceTick({ db, mailerFor, linkBase: null }, { now: t0 });
    expect(r1.failed).toBe(1);
    const [row] = await db.select().from(sequenceEnrollments).where(and(eq(sequenceEnrollments.siteId, A), eq(sequenceEnrollments.memberId, m.id)));
    expect(row!.nextRunAt!.getTime()).toBeGreaterThan(t0.getTime());
    expect(row!.status).toBe('active');
    // The next minute's tick does not pick it up again.
    expect((await runSequenceTick({ db, mailerFor, linkBase: null }, { now: new Date(t0.getTime() + 60_000) })).failed).toBe(0);
    // Once configured, it is sent.
    expect((await runSequenceTick({ db, mailerFor, linkBase: LINK_BASE }, { now: new Date(t0.getTime() + 2 * 3_600_000) })).sent).toBe(1);
  });

  // ── Finding 7: mail-link routes ────────────────────────────────────────────

  describe('unsubscribe link', () => {
    let limiter: MemoryRateLimiter;
    function app(ip = '198.51.100.9', env: Record<string, string> = {}) {
      const root = new Hono<AppEnv>();
      root.use('*', async (c, next) => {
        c.set('db', db);
        c.set('siteId', A);
        c.set('runtime', { cache: new MemoryCacheProvider(), rateLimiter: limiter } as never);
        c.set('ip', ip);
        await next();
      });
      root.route('/api/v1/portal/email', memberEmailPublicRouter);
      return { request: (path: string, init?: RequestInit) => root.request(path, init, { JWT_SECRET: SECRET, ...env }) };
    }
    const unsubscribeAudits = () =>
      db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'member_unsubscribed')));
    beforeEach(() => {
      limiter = new MemoryRateLimiter();
    });

    it('a replayed one-click unsubscribe writes nothing new', async () => {
      const nl = await createNewsletter(db, A, { key: 'u', name: 'U', status: 'active', audience: 'members', subscribeOnSignup: true, trackOpens: false, trackClicks: false, sortOrder: 0 });
      const m = await new MemberService({ db, siteId: A }).create({ email: addr('unsub'), status: 'free', labels: [], newsletterIds: [nl.id] } as never);
      for (const newsletterId of [nl.id, undefined]) {
        const token = await signUnsubscribeToken({ siteId: A, memberId: m.id, ...(newsletterId ? { newsletterId } : {}) }, SECRET);
        for (let i = 0; i < 3; i += 1) {
          const res = await app().request(`/api/v1/portal/email/unsubscribe?token=${encodeURIComponent(token)}`, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
          });
          expect(res.status).toBe(200);
        }
      }
      // One for the newsletter, one for "everything" (the member had nothing left, but
      // the first all-unsubscribe still records the opt-out); replays add none.
      expect((await unsubscribeAudits()).length).toBeLessThanOrEqual(2);
      expect(await db.select().from(memberNewsletters).where(eq(memberNewsletters.memberId, m.id))).toEqual([]);
    });

    it('rate limits the unsubscribe POST per IP, skipping an unknown IP', async () => {
      const m = await new MemberService({ db, siteId: A }).create({ email: addr('rl'), status: 'free', labels: [] });
      const token = await signUnsubscribeToken({ siteId: A, memberId: m.id }, SECRET);
      const env = { LUMIBASE_MEMBER_MAIL_RATE_LIMIT: '2' };
      const statuses = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push((await app('198.51.100.10', env).request(`/api/v1/portal/email/unsubscribe?token=${encodeURIComponent(token)}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status);
      }
      expect(statuses).toEqual([200, 200, 429, 429]);
      expect((await app('unknown', env).request(`/api/v1/portal/email/unsubscribe?token=${encodeURIComponent(token)}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status).toBe(200);
    });
  });
});
