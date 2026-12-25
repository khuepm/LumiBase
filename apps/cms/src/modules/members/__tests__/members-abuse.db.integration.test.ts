import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { portalRouter } from '../portal-routes';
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

/** A 10 MB chunked body and how much of it was read. */
function endless(): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const chunk = new Uint8Array(64 * 1024).fill(32);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= 10 * 1024 * 1024) return controller.close();
      pulled += chunk.length;
      controller.enqueue(chunk);
    },
  });
  return { stream, pulled: () => pulled };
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
    await bulkMembers(A, 1500, 'a', nlA.id);
    await bulkMembers(B, 1, 'b', nlB.id);
    await createSend(db, A, { newsletterId: nlA.id, collection: 'posts', itemId: 'p1', composed: { subject: 'A', html: '<p>a</p>', text: null }, linkBase: LINK_BASE }, null);
    await new Promise((r) => setTimeout(r, 20));
    await createSend(db, B, { newsletterId: nlB.id, collection: 'posts', itemId: 'p1', composed: { subject: 'B', html: '<p>b</p>', text: null }, linkBase: LINK_BASE }, null);
    // A's issue needs ~6 s of mail; the budget is 3 s, so B is served inside A's send or not at all.
    await runNewsletterTick({ db, mailerFor, chunkSize: 100 }, { budgetMs: 3_000 });
    expect(transport.sent.some((m) => m.to[0] === addr('b0'))).toBe(true);
    // Site A's issue is still under way: B was served inside A's send, not after it.
    expect(transport.sent.filter((m) => m.to[0]!.startsWith('a')).length).toBeLessThan(1500);
  }, 60_000);

  it('newsletter tick: a site with 100+ active sends does not hide another site\'s send; one failing site does not stop the tick (D8)', async () => {
    const transport = new SlowTransport();
    const emailService = new EmailService(transport, { from: 'news@example.test' });
    const good = mailerFactory({ db, emailService, secret: SECRET, keys });
    const nlA = await createNewsletter(db, A, { key: 'a', name: 'A', status: 'active', audience: 'members', subscribeOnSignup: true, trackOpens: false, trackClicks: false, sortOrder: 0 });
    const nlB = await createNewsletter(db, B, { key: 'b', name: 'B', status: 'active', audience: 'members', subscribeOnSignup: true, trackOpens: false, trackClicks: false, sortOrder: 0 });
    await bulkMembers(A, 1, 'a', nlA.id);
    await bulkMembers(B, 1, 'b', nlB.id);
    for (let i = 0; i < 101; i += 1) {
      await createSend(db, A, { newsletterId: nlA.id, collection: 'posts', itemId: `p${i}`, composed: { subject: `A${i}`, html: '<p>a</p>', text: null }, linkBase: LINK_BASE }, null);
    }
    await createSend(db, B, { newsletterId: nlB.id, collection: 'posts', itemId: 'p1', composed: { subject: 'B', html: '<p>b</p>', text: null }, linkBase: LINK_BASE }, null);
    // Site A's mailer blows up on every send.
    const mailerFor = (siteId: string) => {
      if (siteId === A) throw new Error('site A mailer is broken');
      return good(siteId);
    };
    await runNewsletterTick({ db, mailerFor, chunkSize: 100 }, { budgetMs: 20_000 });
    expect(transport.sent.map((m) => m.to[0])).toContain(addr('b0'));
  }, 120_000);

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
      expect(outcomes.filter((o) => o === 'sent')).toHaveLength(5);
      expect(transport.sent).toHaveLength(5);
    });

    it('stays atomic when the cache counter fails and the database counts instead', async () => {
      const broken = new MemoryCacheProvider();
      broken.increment = async () => { throw new Error('counter down'); };
      const outcomes = await Promise.all(Array.from({ length: 12 }, () => requestMagicLink(deps({ cache: broken }), { email: addr('race-db'), intent: 'signup' })));
      expect(outcomes.filter((o) => o === 'sent')).toHaveLength(5);
      expect(transport.sent).toHaveLength(5);
    });

    it('keeps sign-in mail for existing members when sign-ups flood the site cap', async () => {
      await new MemberService({ db, siteId: A }).create({ email: addr('known'), status: 'free', labels: [] });
      const lim = { limits: { perSiteHourly: 3 } };
      for (let i = 0; i < 3; i += 1) expect(await requestMagicLink(deps(lim), { email: addr(`flood${i}`), intent: 'signup' })).toBe('sent');
      expect(await requestMagicLink(deps(lim), { email: addr('flood9'), intent: 'signup' })).toBe('throttled');
      expect(await requestMagicLink(deps(lim), { email: addr('known'), intent: 'signin' })).toBe('sent');
    });

    for (const counter of ['cache', 'database'] as const) {
      it(`an attacker holding many member addresses cannot stop real members signing in (${counter} counter)`, async () => {
        const broken = new MemoryCacheProvider();
        broken.increment = async () => { throw new Error('counter down'); };
        const extra = { limits: { perSiteHourly: 3 }, ...(counter === 'database' ? { cache: broken } : {}) };
        const svc = new MemberService({ db, siteId: A });
        for (const who of ['real0', 'real1', ...Array.from({ length: 6 }, (_, i) => `bot${i}`)]) {
          await svc.create({ email: addr(who), status: 'free', labels: [] });
        }
        // The attacker signs in with each of its member addresses again and
        // again: the shared sign-in budget (3 an hour) runs out.
        const bots: string[] = [];
        for (let round = 0; round < 3; round += 1) {
          for (let i = 0; i < 6; i += 1) bots.push(await requestMagicLink(deps(extra), { email: addr(`bot${i}`), intent: 'signin' }));
        }
        expect(bots.filter((o) => o === 'sent')).toHaveLength(6 + 3); // each address's daily link + the shared 3
        expect(await requestMagicLink(deps(extra), { email: addr('bot0'), intent: 'signin' })).toBe('throttled');
        // A real member's sign-in of the day still goes out.
        expect(await requestMagicLink(deps(extra), { email: addr('real0'), intent: 'signin' })).toBe('sent');
        expect(await requestMagicLink(deps(extra), { email: addr('real1'), intent: 'signin' })).toBe('sent');
        // A second link the same hour draws on the shared budget, spent by the flood.
        expect(await requestMagicLink(deps(extra), { email: addr('real0'), intent: 'signin' })).toBe('throttled');
      });
    }

    it('a request refused by the site cap does not spend the address\'s own budget', async () => {
      expect(await requestMagicLink(deps({ limits: { perSiteHourly: 1 } }), { email: addr('first'), intent: 'signup' })).toBe('sent');
      for (let i = 0; i < 5; i += 1) expect(await requestMagicLink(deps({ limits: { perSiteHourly: 1 } }), { email: addr('waiting'), intent: 'signup' })).toBe('throttled');
      // With site room again, the address still has its full 15-minute allowance.
      expect(await requestMagicLink(deps({ limits: { perSiteHourly: 0 } }), { email: addr('waiting'), intent: 'signup' })).toBe('sent');
    });

    it('a third party filling an address\'s daily cap locks it out for at most an hour', async () => {
      const t0 = Date.parse('2026-12-04T00:05:00Z');
      const at = (min: number) => new Date(t0 + min * 60_000);
      // Ten links in the first 32 minutes reach the daily cap.
      for (const slot of [0, 16]) for (let k = 0; k < 5; k += 1) await requestMagicLink(deps(), { email: addr('target'), intent: 'signup' }, at(slot));
      expect(transport.sent).toHaveLength(10);
      const later = [];
      for (const min of [40, 50, 70, 75, 130]) later.push(await requestMagicLink(deps(), { email: addr('target'), intent: 'signup' }, at(min)));
      // At most one more per clock hour once the daily cap is reached.
      expect(later).toEqual(['sent', 'throttled', 'sent', 'throttled', 'sent']);
    });

    it('caps links per address per day (then one per hour)', async () => {
      const t0 = Date.parse('2026-12-04T00:05:00Z');
      let sent = 0;
      // Three requests in each 16-minute slot through one day.
      for (let slot = 0; slot < 80; slot += 1) {
        for (let k = 0; k < 3; k += 1) {
          if ((await requestMagicLink(deps(), { email: addr('victim'), intent: 'signup' }, new Date(t0 + slot * 16 * 60_000 + k))) === 'sent') sent += 1;
        }
      }
      // 80 slots × 16 min ≈ 21.3 h: 10 under the daily cap, then one per clock hour (22 hours touched).
      expect(sent).toBeLessThanOrEqual(10 + 22);
      expect(sent).toBeGreaterThanOrEqual(10);
    }, 120_000);

    it('caps links per site per hour', async () => {
      const outcomes = [];
      for (let i = 0; i < 6; i += 1) outcomes.push(await requestMagicLink(deps({ limits: { perSiteHourly: 4 } }), { email: addr(`many${i}`), intent: 'signup' }));
      expect(outcomes).toEqual(['sent', 'sent', 'sent', 'sent', 'throttled', 'throttled']);
      // Site B has its own budget.
      await updateMemberSettings(db, B, { portalEnabled: true, allowSelfSignup: true, redirectUris: ['https://b.example.test/welcome'] });
      expect(await requestMagicLink({ ...deps({ limits: { perSiteHourly: 4 } }), siteId: B }, { email: addr('b'), intent: 'signup' })).toBe('sent');
    });

    it('caps a chunked magic-link request body while reading it (item 8)', async () => {
      const root = new Hono<AppEnv>();
      root.use('*', async (c, next) => {
        c.set('db', db);
        c.set('siteId', A);
        c.set('runtime', { cache } as never);
        await next();
      });
      root.route('/api/v1/portal', portalRouter);
      const { stream, pulled } = endless();
      const res = await root.request(new Request('http://x/api/v1/portal/magic-link', { method: 'POST', body: stream, headers: { 'content-type': 'application/json' }, duplex: 'half' } as RequestInit), undefined, { JWT_SECRET: SECRET });
      expect(res.status).toBe(413);
      expect(pulled()).toBeLessThanOrEqual(256 * 1024);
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
    let mailCache: MemoryCacheProvider;
    function app(ip = '198.51.100.9', env: Record<string, string> = {}) {
      const root = new Hono<AppEnv>();
      root.use('*', async (c, next) => {
        c.set('db', db);
        c.set('siteId', A);
        c.set('runtime', { cache: mailCache, rateLimiter: limiter } as never);
        c.set('ip', ip);
        await next();
      });
      root.route('/api/v1/portal/email', memberEmailPublicRouter);
      return { request: (path: string | Request, init?: RequestInit) => root.request(path, init, { JWT_SECRET: SECRET, ...env }) };
    }
    const unsubscribeAudits = () =>
      db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'member_unsubscribed')));
    beforeEach(() => {
      limiter = new MemoryRateLimiter();
      mailCache = new MemoryCacheProvider();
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
      // One for the newsletter. The all-unsubscribe then changes nothing (no
      // newsletter or sequence left), and no replay writes anything.
      expect(await unsubscribeAudits()).toHaveLength(1);
      expect(await db.select().from(memberNewsletters).where(eq(memberNewsletters.memberId, m.id))).toEqual([]);
    });

    it('never rate limits one-click unsubscribes per IP; a single token is bounded instead (D6)', async () => {
      // A mailbox provider posts many one-click unsubscribes from one IP after a big send.
      const many = await bulkMembers(A, 70, 'oc');
      for (const m of many.slice(1)) {
        const token = await signUnsubscribeToken({ siteId: A, memberId: m.id }, SECRET);
        const res = await app('198.51.100.10').request(`/api/v1/portal/email/unsubscribe?token=${encodeURIComponent(token)}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' });
        expect(res.status).toBe(200);
      }
      const token = await signUnsubscribeToken({ siteId: A, memberId: many[0]!.id }, SECRET);
      const statuses = [];
      // The per-token bucket is a wall-clock minute: pin the clock inside one
      // minute so the 12 requests cannot straddle a boundary and reset it.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Math.floor(Date.now() / 60_000) * 60_000 + 60_000 + 1_000);
        for (let i = 0; i < 12; i += 1) {
          statuses.push((await app(`198.51.100.${20 + i}`).request(`/api/v1/portal/email/unsubscribe?token=${encodeURIComponent(token)}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status);
        }
      } finally {
        vi.useRealTimers();
      }
      expect(statuses).toEqual([...Array(10).fill(200), 429, 429]);
    }, 60_000);

    it('caps a chunked unsubscribe body while reading it (item 8)', async () => {
      const m = await new MemberService({ db, siteId: A }).create({ email: addr('big'), status: 'free', labels: [] });
      const token = await signUnsubscribeToken({ siteId: A, memberId: m.id }, SECRET);
      const { stream, pulled } = endless();
      const res = await app().request(new Request(`http://x/api/v1/portal/email/unsubscribe?token=${encodeURIComponent(token)}`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit));
      expect(res.status).toBe(413);
      expect(pulled()).toBeLessThanOrEqual(256 * 1024);
    });
  });
});
