import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { MemoryCacheProvider, MemoryRateLimiter, type KeyProvider } from '@lumibase/runtime';
import { apActivities, apDeliveries, apFollowers, sites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { generateActorKeyPair, signRequest } from '../http-signature';
import { fetchActor, handleInbox, runActivityPubTick, runDeliveryTick, type Fetcher } from '../federation';
import { activityPubPublicRouter, setActivityPubFetcherForTests } from '../routes';
import { ActivityPubService, FOLLOWER_DOMAIN_RULE } from '../service';

/**
 * Resource-abuse regressions for the public ActivityPub surface (PR #1103
 * security hardening), on real PostgreSQL with every outbound request
 * answered by an in-process stub — nothing here reaches a real host.
 *
 *  - the inbox does every cheap check (Date, Digest, signed headers, keyId
 *    shape, actor/keyId origin, activity relevance) before it fetches the
 *    signer's key, caches failed fetches, and spends a per-remote-host budget;
 *  - request and actor bodies are capped while streaming, not after buffering;
 *  - a follower's inboxes must be on the actor's own origin, Follow is
 *    idempotent and replay-proof, followers are capped per site and per host,
 *    and the stored Accept does not embed the sender's body;
 *  - the delivery tick is fair across sites and bounded per remote host.
 */

const MIGRATIONS = join(__dirname, '../../../../../../packages/database/drizzle');
const A = 'site_ap_abuse_a';
const B = 'site_ap_abuse_b';
const BASE = 'https://blog.example.com';
const SELF = `${BASE}/api/ap/actor`;
const keys: KeyProvider = {
  getActiveKey: async () => ({ keyId: 'v1', key: Buffer.alloc(32, 5).toString('base64') }),
  getKey: async () => Buffer.alloc(32, 5).toString('base64'),
  listKeys: async () => [],
};

describe.skipIf(!hasDbIntegrationUrl)('ActivityPub — inbox and delivery abuse bounds', () => {
  let db: Database;
  let cache: MemoryCacheProvider;
  let limiter: MemoryRateLimiter;
  let pair: { publicKeyPem: string; privateKeyPem: string };
  /** Outbound GETs (actor/key fetches) the stub saw, by URL. */
  let gets: string[] = [];
  /** Actor documents the stub serves, by URL. */
  let actors: Map<string, Record<string, unknown>>;
  let env: Record<string, string>;

  /** Actor URLs whose fetch times out. */
  const unreachable = new Set<string>();
  const stub: Fetcher = async (url, init) => {
    if ((init.method ?? 'GET') === 'GET') {
      gets.push(url);
      if (unreachable.has(url)) throw new Error('The operation was aborted due to timeout');
      const doc = actors.get(url);
      return doc ? Response.json(doc) : new Response('gone', { status: 410 });
    }
    return new Response(null, { status: 202 });
  };

  function actorDoc(id: string, extra: Record<string, unknown> = {}) {
    return {
      id, type: 'Person', preferredUsername: id.split('/').pop(), inbox: `${id}/inbox`,
      endpoints: { sharedInbox: `${new URL(id).origin}/inbox` },
      publicKey: { id: `${id}#main-key`, owner: id, publicKeyPem: pair.publicKeyPem },
      ...extra,
    };
  }
  function serve(id: string, extra: Record<string, unknown> = {}) {
    actors.set(id, actorDoc(id, extra));
    return id;
  }

  function app(siteId: string, ip: string | undefined = '203.0.113.7', withLimiter = true) {
    const root = new Hono<AppEnv>();
    root.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('runtime', { cache, keys, ...(withLimiter ? { rateLimiter: limiter } : {}) } as never);
      if (ip) c.set('ip', ip);
      await next();
    });
    root.route('/api/ap', activityPubPublicRouter);
    return root;
  }

  async function signed(activity: Record<string, unknown>, opts: { keyId: string; date?: Date; digest?: string }): Promise<{ body: string; headers: Record<string, string> }> {
    const body = JSON.stringify(activity);
    const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: opts.keyId, privateKeyPem: pair.privateKeyPem, date: opts.date });
    if (opts.digest) headers.digest = opts.digest;
    return { body, headers: { ...headers, 'content-type': 'application/activity+json' } };
  }
  async function post(siteId: string, req: { body: string; headers: Record<string, string> }, ip?: string, withLimiter = true) {
    const res = await app(siteId, ip, withLimiter).request(`${BASE}/api/ap/inbox`, { method: 'POST', headers: req.headers, body: req.body }, env);
    return res.status;
  }
  const follows = async (siteId: string, actor: string, ip?: string, n = 1) => post(siteId, await signed(follow(actor, n), { keyId: `${actor}#main-key` }), ip);
  const follow = (actor: string, n = 1) => ({ '@context': 'https://www.w3.org/ns/activitystreams', id: `${actor}#follow-${n}`, type: 'Follow', actor, object: SELF });

  async function enable(siteId = A) {
    await new ActivityPubService({ db, siteId, keys }).updateSettings({ enabled: true, baseUrl: BASE, handle: 'news', collections: [] });
  }
  const followerRows = (siteId = A) => db.select().from(apFollowers).where(eq(apFollowers.siteId, siteId));
  const accepts = (siteId = A) =>
    db.select().from(apActivities).where(and(eq(apActivities.siteId, siteId), eq(apActivities.type, 'Accept')));

  beforeAll(async () => {
    db = await connectDbIntegration('activitypub-abuse');
    pair = await generateActorKeyPair();
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(sql`${sites.id} in (${A}, ${B})`).catch(() => undefined);
    setActivityPubFetcherForTests(undefined);
  });
  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    limiter = new MemoryRateLimiter();
    gets = [];
    actors = new Map();
    unreachable.clear();
    env = {};
    setActivityPubFetcherForTests(stub);
    await db.delete(sites).where(sql`${sites.id} in (${A}, ${B})`);
    for (const siteId of [A, B]) {
      await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: siteId, name: siteId });
    }
    await enable(A);
  });
  afterEach(() => setActivityPubFetcherForTests(undefined));

  // ── Finding 1: nothing is fetched before the cheap checks ──────────────────

  it('fetches nothing for a request that fails a check needing no network', async () => {
    const alice = serve('https://social.example/users/alice');
    const keyId = `${alice}#main-key`;
    const cases: Array<[string, Promise<{ body: string; headers: Record<string, string> }>, number]> = [
      ['stale Date', signed(follow(alice), { keyId, date: new Date(Date.now() - 60 * 60_000) }), 401],
      ['wrong Digest', signed(follow(alice), { keyId, digest: 'SHA-256=AAAA' }), 401],
      ['http keyId', signed(follow('http://social.example/users/alice'), { keyId: 'http://social.example/users/alice#main-key' }), 401],
      ['keyId on another host than the actor', signed(follow(alice), { keyId: 'https://attacker.example/users/x#main-key' }), 401],
      ['malformed keyId', signed(follow(alice), { keyId: 'https://' }), 401],
      ['an activity this inbox ignores', signed({ id: `${alice}#like`, type: 'Like', actor: alice, object: `${BASE}/x` }, { keyId }), 202],
      ['a Follow of somebody else', signed({ ...follow(alice), object: 'https://elsewhere.example/users/z' }, { keyId }), 202],
      ['Delete of an actor that does not follow', signed({ id: `${alice}#delete`, type: 'Delete', actor: alice, object: alice }, { keyId }), 202],
      ['Undo of a follow that does not exist', signed({ id: `${alice}#undo`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId }), 202],
    ];
    for (const [label, req, status] of cases) {
      expect({ label, status: await post(A, await req) }).toEqual({ label, status });
    }
    // Headers that do not cover digest are refused before the fetch too.
    const partial = await signed(follow(alice), { keyId });
    partial.headers.signature = partial.headers.signature!.replace('headers="(request-target) host date digest"', 'headers="(request-target) host date"');
    expect(await post(A, partial)).toBe(401);
    expect(gets).toEqual([]);
    expect(await followerRows()).toEqual([]);
  });

  it('caches a failed actor fetch instead of re-fetching on every request', async () => {
    const ghost = 'https://gone.example/users/ghost';
    for (let i = 0; i < 4; i += 1) {
      expect(await post(A, await signed(follow(ghost, i), { keyId: `${ghost}#main-key` }))).toBe(401);
    }
    expect(gets).toEqual([ghost]);
  });

  it('spends a bounded fetch budget per remote host', async () => {
    env.LUMIBASE_AP_FETCH_PER_HOST = '3';
    for (let i = 0; i < 8; i += 1) {
      const actor = `https://many.example/users/u${i}`;
      await post(A, await signed(follow(actor), { keyId: `${actor}#main-key` }));
    }
    expect(gets.length).toBe(3);
    // Another host has its own budget.
    const alice = serve('https://social.example/users/alice');
    expect(await post(A, await signed(follow(alice), { keyId: `${alice}#main-key` }))).toBe(202);
  });

  it('caps the inbox body while reading it, not after buffering a chunked upload', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 10 * 1024 * 1024) return controller.close();
        pulled += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const req = new Request(`${BASE}/api/ap/inbox`, { method: 'POST', body: stream, headers: { 'content-type': 'application/activity+json' }, duplex: 'half' } as RequestInit);
    const res = await app(A).request(req, undefined, env);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(512 * 1024);
  });

  it('caps a remote actor document while streaming it', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const huge: Fetcher = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled >= 20 * 1024 * 1024) return controller.close();
            pulled += chunk.length;
            controller.enqueue(chunk);
          },
        }),
        { status: 200 },
      );
    expect(await fetchActor('https://huge.example/users/a', { fetcher: huge, cache })).toBeNull();
    expect(pulled).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('applies a per-IP limit to the inbox, and skips it when the IP is unknown', async () => {
    env.LUMIBASE_AP_INBOX_RATE_LIMIT = '3';
    const alice = serve('https://social.example/users/alice');
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const req = await signed({ id: `${alice}#like-${i}`, type: 'Like', actor: alice, object: `${BASE}/x` }, { keyId: `${alice}#main-key` });
      statuses.push((await app(A).request(`${BASE}/api/ap/inbox`, { method: 'POST', headers: req.headers, body: req.body }, env)).status);
    }
    expect(statuses).toEqual([202, 202, 202, 429, 429]);
    // Unknown client IP: one shared bucket would let anyone lock the inbox for every site.
    for (let i = 0; i < 5; i += 1) {
      const req = await signed({ id: `${alice}#like-u${i}`, type: 'Like', actor: alice, object: `${BASE}/x` }, { keyId: `${alice}#main-key` });
      expect((await app(A, 'unknown').request(`${BASE}/api/ap/inbox`, { method: 'POST', headers: req.headers, body: req.body }, env)).status).toBe(202);
    }
  });

  // ── Finding 2: follower-driven amplification ─────────────────────────────

  it('refuses a follower whose inbox is on another origin than the actor', async () => {
    const attacker = serve('https://attacker.example/users/a', { inbox: 'https://victim.example/inbox', endpoints: { sharedInbox: 'https://victim.example/shared' } });
    expect(await post(A, await signed(follow(attacker), { keyId: `${attacker}#main-key` }))).toBe(401);
    expect(await followerRows()).toEqual([]);
    expect(await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, A))).toEqual([]);
    // A cross-origin sharedInbox alone is dropped; the actor's own inbox is used.
    const mixed = serve('https://mixed.example/users/m', { endpoints: { sharedInbox: 'https://victim.example/shared' } });
    expect(await post(A, await signed(follow(mixed), { keyId: `${mixed}#main-key` }))).toBe(202);
    expect(await followerRows()).toMatchObject([{ actorUri: mixed, inboxUrl: `${mixed}/inbox`, sharedInboxUrl: null }]);
  });

  it('accepts a replayed or repeated Follow once', async () => {
    const alice = serve('https://social.example/users/alice');
    const req = await signed(follow(alice), { keyId: `${alice}#main-key` });
    expect(await post(A, req)).toBe(202);
    expect(await post(A, req)).toBe(202); // byte-identical replay inside the Date window
    expect(await post(A, await signed(follow(alice), { keyId: `${alice}#main-key` }))).toBe(202); // same Follow id, re-signed
    expect(await accepts()).toHaveLength(1);
    expect(await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, A))).toHaveLength(1);
    expect(await followerRows()).toHaveLength(1);
  });

  it('caps followers per remote host and per site', async () => {
    env.LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST = '2';
    env.LUMIBASE_AP_MAX_FOLLOWERS = '3';
    const sameHost = [0, 1, 2].map((i) => serve(`https://farm.example/users/u${i}`));
    const statuses = [];
    for (const a of sameHost) statuses.push(await post(A, await signed(follow(a), { keyId: `${a}#main-key` })));
    expect(statuses).toEqual([202, 202, 429]);
    const other = [serve('https://one.example/users/o'), serve('https://two.example/users/t')];
    expect(await post(A, await signed(follow(other[0]!), { keyId: `${other[0]}#main-key` }))).toBe(202);
    expect(await post(A, await signed(follow(other[1]!), { keyId: `${other[1]}#main-key` }))).toBe(429);
    expect(await followerRows()).toHaveLength(3);
    // An existing follower re-following is not counted against the cap.
    expect(await post(A, await signed(follow(sameHost[0]!, 9), { keyId: `${sameHost[0]}#main-key` }))).toBe(202);
    // The cap is per site.
    await enable(B);
    expect(await post(B, await signed(follow(sameHost[2]!), { keyId: `${sameHost[2]}#main-key` }))).toBe(202);
  });

  it('does not store the sender\'s Follow body inside the Accept', async () => {
    const alice = serve('https://social.example/users/alice');
    const padded = { ...follow(alice), padding: 'x'.repeat(200 * 1024) };
    expect(await post(A, await signed(padded, { keyId: `${alice}#main-key` }))).toBe(202);
    const [accept] = await accepts();
    expect(JSON.stringify(accept!.activity).length).toBeLessThan(2048);
    expect(accept!.activity).toMatchObject({ type: 'Accept', object: { id: padded.id, type: 'Follow', actor: alice, object: SELF } });
  });

  // ── Findings 2 + 3: delivery bounded per host, fair across sites ──────────

  async function queue(siteId: string, inboxes: string[], at = new Date(Date.now() - 60_000)) {
    const svc = new ActivityPubService({ db, siteId, keys, now: () => at });
    return svc.emit('Create', { id: `${BASE}/x#${siteId}-${at.getTime()}`, type: 'Create' }, inboxes);
  }

  it('queues an activity for more inboxes than one INSERT can carry, all or nothing', async () => {
    // 14k rows × 5 parameters is past Postgres' 65535-parameter statement limit.
    const inboxes = Array.from({ length: 14_000 }, (_, i) => `https://h${i % 500}.example/u${i}/inbox`);
    const id = await queue(A, inboxes);
    const [n] = await db.select({ n: sql<number>`count(*)::int` }).from(apDeliveries).where(and(eq(apDeliveries.siteId, A), eq(apDeliveries.activityId, id)));
    expect(n!.n).toBe(14_000);
    expect(await db.select().from(apActivities).where(eq(apActivities.siteId, A))).toHaveLength(1);
  }, 60_000);

  it('stops delivering to a host that times out instead of burning the tick on it', async () => {
    await queue(A, Array.from({ length: 40 }, (_, i) => `https://slow.example/u${i}/inbox`));
    let posts = 0;
    const timeouts: Fetcher = async () => {
      posts += 1;
      throw new Error('The operation was aborted due to timeout');
    };
    const out = await runDeliveryTick({ db, keys, fetcher: timeouts, budgetMs: 30_000 });
    expect(posts).toBeLessThanOrEqual(5);
    expect(out.retried).toBe(posts);
    // Rows not attempted keep their attempt count.
    const rows = await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, A));
    expect(rows.filter((r) => r.attempts === 0).length).toBe(40 - posts);
  });

  it('serves every site in a tick even when one site has a large backlog', async () => {
    await enable(B);
    await queue(A, Array.from({ length: 150 }, (_, i) => `https://big${i % 30}.example/u${i}/inbox`), new Date(Date.now() - 3_600_000));
    await queue(B, ['https://small.example/inbox'], new Date(Date.now() - 1000));
    const seen: string[] = [];
    const ok: Fetcher = async (url) => {
      seen.push(url);
      return new Response(null, { status: 202 });
    };
    await runDeliveryTick({ db, keys, fetcher: ok, budgetMs: 30_000, batch: 100 });
    expect(seen).toContain('https://small.example/inbox');
    const [b] = await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, B));
    expect(b!.status).toBe('delivered');
  });

  // ── Review round 2 ──────────────────────────────────────────────────────

  describe('fetch budgets (D1, D3)', () => {
    it('a third party cannot exhaust a host\'s fetch capacity for its known followers or for other sites', async () => {
      const alice = serve('https://social.example/users/alice');
      expect(await follows(A, alice, '198.51.100.1')).toBe(202);
      cache = new MemoryCacheProvider(); // alice's key has to be fetched again
      gets = [];
      // 80 Follows for random, nonexistent actors on the same host, from one IP.
      for (let i = 0; i < 80; i += 1) await follows(A, `https://social.example/users/rnd${i}`, '203.0.113.66');
      const spent = gets.length;
      expect(spent).toBeLessThanOrEqual(30); // charged to the requester first
      // The real follower's Undo still verifies.
      const undo = await signed({ id: `${alice}#undo-1`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `${alice}#main-key` });
      expect(await post(A, undo, '198.51.100.2')).toBe(202);
      expect(await followerRows()).toEqual([]);
      // A new follower from that host on another site is not locked out.
      await enable(B);
      const bob = serve('https://social.example/users/bob');
      expect(await follows(B, bob, '198.51.100.3')).toBe(202);
    });

    it('without a client IP, unverified fetches are bounded per site', async () => {
      for (let i = 0; i < 140; i += 1) await follows(A, `https://h${i}.example/users/x`, 'unknown');
      expect(gets.length).toBeLessThanOrEqual(120);
    });

    it('honours LUMIBASE_RATE_LIMIT_FAIL_CLOSED when the limiter is unavailable', async () => {
      env.LUMIBASE_RATE_LIMIT_FAIL_CLOSED = 'true';
      env.LUMIBASE_AP_INBOX_RATE_LIMIT = '0';
      const carol = serve('https://social.example/users/carol');
      expect(await post(A, await signed(follow(carol), { keyId: `${carol}#main-key` }), '198.51.100.4', false)).toBe(503);
      expect(gets).toEqual([]);
    });
  });

  describe('follower caps (D2)', () => {
    it('refuses actor ids that are not in canonical form', async () => {
      for (const id of ['https://EVIL.example/users/n', 'https://evil.example:443/users/m']) {
        actors.set(id, actorDoc(id));
        expect({ id, status: await follows(A, id) }).toEqual({ id, status: 401 });
      }
      expect(await followerRows()).toEqual([]);
    });

    it('counts subdomains of one domain together, and a full cap answers a retryable 429', async () => {
      env.LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST = '2';
      const statuses = [];
      for (const sub of ['a', 'b', 'c']) statuses.push(await follows(A, serve(`https://${sub}.farm.example/users/u`)));
      expect(statuses).toEqual([202, 202, 429]);
    });

    it('counts by registrable domain from the Public Suffix List: shared-hosting customers apart, co.uk subdomains together', async () => {
      env.LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST = '1';
      const statuses = [];
      for (const host of ['alice.github.io', 'bob.github.io', 'a.example.co.uk', 'b.example.co.uk']) {
        statuses.push(await follows(A, serve(`https://${host}/users/u`)));
      }
      expect(statuses).toEqual([202, 202, 202, 429]);
      expect((await followerRows()).map((r) => r.actorDomain).sort()).toEqual(['alice.github.io', 'bob.github.io', 'example.co.uk']);
    });

    it('a site sets its own per-domain cap and exempt domains, and admins see refusals', async () => {
      env.LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST = '2';
      const svc = new ActivityPubService({ db, siteId: A, keys });
      const big = (n: number) => serve(`https://big.example/users/u${n}`);
      expect([await follows(A, big(1)), await follows(A, big(2)), await follows(A, big(3))]).toEqual([202, 202, 429]);
      let view = await svc.settings();
      expect(view.followerLimit).toMatchObject({ refusals: 1, lastDomain: 'big.example', lastScope: 'domain' });
      expect(view.followerLimit.lastAt).toEqual(expect.any(String));

      // The site raises its own cap: refusals reset, the retried Follow passes.
      view = await svc.updateSettings({ maxFollowersPerDomain: 3 });
      expect(view).toMatchObject({ maxFollowersPerDomain: 3, followerLimit: { refusals: 0, lastAt: null } });
      expect(await follows(A, big(3), undefined, 2)).toBe(202); // the remote retries later (new signature)
      expect(await follows(A, big(4))).toBe(429);

      // An exempt domain (entered as any host of it) is not capped per domain; others still are.
      view = await svc.updateSettings({ maxFollowersPerDomain: 1, uncappedFollowerDomains: ['Social.BIG.example'] });
      expect(view.uncappedFollowerDomains).toEqual(['big.example']);
      expect(await follows(A, big(4), undefined, 2)).toBe(202);
      expect([await follows(A, serve('https://small.example/users/a')), await follows(A, serve('https://small.example/users/b'))]).toEqual([202, 429]);

      // The per-site cap still applies to exempt domains, and is reported as such.
      env.LUMIBASE_AP_MAX_FOLLOWERS = '6';
      expect(await follows(A, big(5))).toBe(202);
      expect(await follows(A, big(6))).toBe(429);
      expect((await svc.settings()).followerLimit).toMatchObject({ refusals: 2, lastDomain: 'big.example', lastScope: 'site' });
      // Another site's settings are untouched.
      expect((await new ActivityPubService({ db, siteId: B, keys }).settings()).followerLimit.refusals).toBe(0);
    });

    it('admits exactly the cap under concurrent Follows', async () => {
      env.LUMIBASE_AP_MAX_FOLLOWERS = '3';
      const reqs = await Promise.all(Array.from({ length: 8 }, (_, i) => {
        const a = serve(`https://c${i}.example/users/u`);
        return signed(follow(a), { keyId: `${a}#main-key` });
      }));
      await Promise.all(reqs.map((r) => post(A, r)));
      expect(await followerRows()).toHaveLength(3);
    });

    it('accepts and delivers to a Mastodon-style follower with a same-origin shared inbox', async () => {
      const m = serve('https://mastodon.example/users/maria');
      expect(await follows(A, m)).toBe(202);
      expect(await followerRows()).toMatchObject([{ actorUri: m, inboxUrl: `${m}/inbox`, sharedInboxUrl: 'https://mastodon.example/inbox' }]);
      const svc = new ActivityPubService({ db, siteId: A, keys });
      await svc.emit('Create', { id: `${BASE}/x#c`, type: 'Create' }, await svc.followerInboxes());
      const posted: string[] = [];
      const ok: Fetcher = async (url) => { posted.push(url); return new Response(null, { status: 202 }); };
      await runDeliveryTick({ db, keys, fetcher: ok, budgetMs: 10_000 });
      expect(posted.sort()).toEqual(['https://mastodon.example/inbox', `${m}/inbox`]);
    });
  });

  it('a re-Follow with a fresh id from a current follower is accepted at most once per interval (D7)', async () => {
    const alice = serve('https://social.example/users/alice');
    for (let n = 1; n <= 4; n += 1) expect(await follows(A, alice, undefined, n)).toBe(202);
    expect(await accepts()).toHaveLength(1);
    // Unfollow then follow again is a new follow and is accepted.
    const undo = await signed({ id: `${alice}#undo`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `${alice}#main-key` });
    expect(await post(A, undo)).toBe(202);
    expect(await follows(A, alice, undefined, 9)).toBe(202);
    expect(await accepts()).toHaveLength(2);
  });

  it('answers an unverifiable Undo the same whether or not the named actor follows (D10)', async () => {
    const alice = serve('https://social.example/users/alice');
    await follows(A, alice);
    const mallory = await generateActorKeyPair();
    const forge = async (actor: string) => {
      const body = JSON.stringify({ id: `${actor}#undo-x`, type: 'Undo', actor, object: follow(actor) });
      const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: `${actor}#main-key`, privateKeyPem: mallory.privateKeyPem });
      return post(A, { body, headers: { ...headers, 'content-type': 'application/activity+json' } });
    };
    expect(await forge(alice)).toBe(await forge(serve('https://social.example/users/stranger')));
    expect(await followerRows()).toHaveLength(1);
  });

  it('remembers a transient fetch failure briefly and a definite one longer (D11)', async () => {
    const ttls: Record<string, number | undefined> = {};
    const spy = new MemoryCacheProvider();
    const set = spy.set.bind(spy);
    spy.set = async (k, v, o) => { ttls[k] = o?.ttl; return set(k, v, o); };
    const status = (code: number): Fetcher => async () => new Response('x', { status: code });
    await fetchActor('https://flaky.example/users/a', { fetcher: status(503), cache: spy });
    await fetchActor('https://gone.example/users/a', { fetcher: status(410), cache: spy });
    expect(ttls['ap-actor-miss:https://flaky.example/users/a']).toBeLessThanOrEqual(60);
    expect(ttls['ap-actor-miss:https://gone.example/users/a']).toBeGreaterThanOrEqual(300);
  });

  it('applies the host quota before the site quota, so other hosts of the site are served (D4)', async () => {
    await queue(A, Array.from({ length: 60 }, (_, i) => `https://big.example/u${i}/inbox`), new Date(Date.now() - 3_600_000));
    await queue(A, Array.from({ length: 5 }, (_, i) => `https://small${i}.example/inbox`), new Date(Date.now() - 1000));
    const seen: string[] = [];
    const ok: Fetcher = async (url) => { seen.push(url); return new Response(null, { status: 202 }); };
    await runDeliveryTick({ db, keys, fetcher: ok, budgetMs: 30_000, perSite: 50, perHost: 10 });
    for (let i = 0; i < 5; i += 1) expect(seen).toContain(`https://small${i}.example/inbox`);
    expect(seen.filter((u) => u.startsWith('https://big.example/')).length).toBe(10);
  });

  // ── Review round 3 ──────────────────────────────────────────────────────

  const gone: Fetcher = async () => new Response(null, { status: 410 });
  const okFetch: Fetcher = async () => new Response(null, { status: 202 });
  async function backdateFollower(actor: string, days: number) {
    await db.update(apFollowers).set({ createdAt: new Date(Date.now() - days * 86_400_000) }).where(and(eq(apFollowers.siteId, A), eq(apFollowers.actorUri, actor)));
  }

  describe('prune (B4, review round 4)', () => {
    const DAY = 86_400_000;
    const throwing: Fetcher = async () => { throw new Error('getaddrinfo EAI_AGAIN'); };
    const http500: Fetcher = async () => new Response(null, { status: 500 });
    /** Queue `n` activities for `inboxes` as last attempts, then run one tick at `at` with `fetcher`. */
    async function failAt(at: Date, inboxes: string[], n: number, fetcher: Fetcher) {
      for (let i = 0; i < n; i += 1) await queue(A, inboxes, new Date(at.getTime() - 60_000 + i));
      await db.update(apDeliveries).set({ attempts: 7 }).where(and(eq(apDeliveries.siteId, A), eq(apDeliveries.status, 'pending')));
      await runDeliveryTick({ db, keys, fetcher, budgetMs: 30_000, now: () => at });
    }
    const pruneAt = (at: Date) => new ActivityPubService({ db, siteId: A, keys, now: () => at }).prune();
    async function squatter(actor: string, keyId: string | null = `${actor}#main-key`) {
      await db.insert(apFollowers).values({ siteId: A, actorUri: actor, inboxUrl: `${actor}/inbox`, keyId, actorDomain: new URL(actor).host, createdAt: new Date(Date.now() - 30 * DAY) });
      return `${actor}/inbox`;
    }

    it('keeps a follower that was delivered to before, even after its delivered rows aged out and a short outage', async () => {
      const alice = serve('https://social.example/users/alice');
      await follows(A, alice);
      await runDeliveryTick({ db, keys, fetcher: okFetch, budgetMs: 10_000 }); // the Accept is delivered
      await backdateFollower(alice, 2);
      await db.update(apDeliveries).set({ createdAt: new Date(Date.now() - 40 * DAY) }).where(eq(apDeliveries.siteId, A));
      const svc = new ActivityPubService({ db, siteId: A, keys });
      for (let i = 0; i < 3; i += 1) await queue(A, await svc.followerInboxes(), new Date(Date.now() - 60_000 + i));
      await runDeliveryTick({ db, keys, fetcher: gone, budgetMs: 10_000 }); // three final failures in an outage
      await svc.prune();
      await svc.prune();
      expect((await followerRows()).map((f) => f.actorUri)).toEqual([alice]);
    });

    it('keeps a delivered-to follower whose ten failures all fell in one outage, a week later (stale path)', async () => {
      const alice = serve('https://social.example/users/alice');
      await follows(A, alice);
      await runDeliveryTick({ db, keys, fetcher: okFetch, budgetMs: 10_000 });
      await backdateFollower(alice, 30);
      const t0 = new Date();
      await failAt(t0, ['https://social.example/inbox'], 10, gone);
      await pruneAt(new Date(t0.getTime() + 8 * DAY));
      expect((await followerRows()).map((f) => f.actorUri)).toEqual([alice]);
    });

    it('drops a delivered-to follower whose failures span over a week and are still happening (stale path)', async () => {
      const alice = serve('https://social.example/users/alice');
      await follows(A, alice);
      await runDeliveryTick({ db, keys, fetcher: okFetch, budgetMs: 10_000 });
      await backdateFollower(alice, 30);
      const t0 = new Date();
      await failAt(t0, ['https://social.example/inbox'], 5, gone);
      await failAt(new Date(t0.getTime() + 8 * DAY), ['https://social.example/inbox'], 5, gone);
      await pruneAt(new Date(t0.getTime() + 8 * DAY + 60_000));
      expect(await followerRows()).toEqual([]);
    });

    it('never counts transport errors (DNS, egress, SSRF guard) against a follower', async () => {
      const inbox = await squatter('https://quiet.example/users/q');
      const t0 = new Date();
      for (let d = 0; d < 4; d += 1) await failAt(new Date(t0.getTime() + d * DAY), [inbox], 3, throwing);
      await pruneAt(new Date(t0.getTime() + 4 * DAY));
      expect(await followerRows()).toHaveLength(1);
    });

    it('does not count a tick in which every host failed', async () => {
      const a = await squatter('https://one.example/users/a');
      const b = await squatter('https://two.example/users/b');
      const t0 = new Date();
      for (let d = 0; d < 4; d += 1) await failAt(new Date(t0.getTime() + d * DAY), [a, b], 3, http500);
      await pruneAt(new Date(t0.getTime() + 4 * DAY));
      expect(await followerRows()).toHaveLength(2);
    });

    it('needs five remote refusals over three days before dropping a never-delivered follower, and spares legacy rows', async () => {
      const dead = await squatter('https://dead.example/users/d');
      const legacy = await squatter('https://legacy.example/users/l', null);
      // A live follower on another host answers in the same ticks, so the ticks count.
      const live = 'https://live.example/inbox';
      const mixed: Fetcher = async (url) => new Response(null, { status: url === live ? 202 : 410 });
      const t0 = new Date();
      await failAt(t0, [dead, legacy, live], 5, mixed);
      await pruneAt(new Date(t0.getTime() + 60_000));
      expect(await followerRows()).toHaveLength(2); // five failures, but all in one day
      await failAt(new Date(t0.getTime() + 3 * DAY), [dead, legacy, live], 1, mixed);
      await pruneAt(new Date(t0.getTime() + 3 * DAY + 60_000));
      // The legacy row (no stored key id, from before the follower bookkeeping) is never fast-pruned.
      expect((await followerRows()).map((f) => f.actorUri)).toEqual(['https://legacy.example/users/l']);
    });

    it('judges "every host failed" per site: another site\'s success does not make a site-local fault count', async () => {
      const a = await squatter('https://one.example/users/a');
      const b = await squatter('https://two.example/users/b');
      await enable(B);
      await queue(B, ['https://fine.example/inbox']);
      const t0 = new Date();
      const fetcher: Fetcher = async (url) => new Response(null, { status: url.startsWith('https://fine.example/') ? 202 : 500 });
      await failAt(t0, [a, b], 3, fetcher);
      expect((await followerRows()).map((f) => f.failureStreak)).toEqual([0, 0]);
    });

    it('does not count 429, 408, 3xx or a 403 at the last attempt as the remote refusing for good', async () => {
      const inbox = await squatter('https://busy.example/users/b');
      const live = 'https://live.example/inbox';
      for (const code of [429, 408, 301, 403]) {
        const fetcher: Fetcher = async (url) => new Response(null, { status: url === live ? 202 : code });
        await failAt(new Date(), [inbox, live], 2, fetcher);
      }
      const [row] = await db.select().from(apFollowers).where(and(eq(apFollowers.siteId, A), eq(apFollowers.inboxUrl, inbox)));
      expect(row!.failureStreak).toBe(0);
      // A 404 or 410, and an exhausted 5xx, do count.
      for (const code of [404, 410, 503]) {
        const fetcher: Fetcher = async (url) => new Response(null, { status: url === live ? 202 : code });
        await failAt(new Date(), [inbox, live], 1, fetcher);
      }
      const [after] = await db.select().from(apFollowers).where(and(eq(apFollowers.siteId, A), eq(apFollowers.inboxUrl, inbox)));
      expect(after!.failureStreak).toBe(3);
    });

    it('deletes finished deliveries and Accepts older than 30 days, and keeps newer ones (restored)', async () => {
      const old = await queue(A, ['https://r.example/a', 'https://r.example/b']);
      const fresh = await queue(A, ['https://r.example/c'], new Date(Date.now() - 1000));
      await db.update(apDeliveries).set({ status: 'delivered' }).where(eq(apDeliveries.siteId, A));
      await db.update(apDeliveries).set({ createdAt: new Date(Date.now() - 40 * DAY) }).where(eq(apDeliveries.activityId, old));
      const out = await new ActivityPubService({ db, siteId: A, keys }).prune();
      expect(out.deliveries).toBe(2);
      expect(await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, A))).toMatchObject([{ activityId: fresh }]);
    });

    it('does not count deliveries that failed because ActivityPub was disabled', async () => {
      const inbox = await squatter('https://quiet.example/users/q');
      for (let i = 0; i < 6; i += 1) await queue(A, [inbox], new Date(Date.now() - 60_000 + i));
      const svc = new ActivityPubService({ db, siteId: A, keys });
      await svc.updateSettings({ enabled: false });
      await runDeliveryTick({ db, keys, fetcher: gone, budgetMs: 10_000 });
      await svc.prune();
      expect(await followerRows()).toHaveLength(1);
    });

    it('re-derives the domain of followers stored under an older rule, so they count against the cap again (item 5)', async () => {
      // Legacy rows: 0063 backfilled the full host; the two-label rule put
      // every github.io customer under one domain. Neither carries a rule version.
      await db.insert(apFollowers).values([
        { siteId: A, actorUri: 'https://a.b.old.example/users/o', inboxUrl: 'https://a.b.old.example/users/o/inbox', actorDomain: 'a.b.old.example' },
        { siteId: A, actorUri: 'https://alice.gith' + 'ub.io/users/a', inboxUrl: 'https://alice.gith' + 'ub.io/users/a/inbox', actorDomain: 'gith' + 'ub.io' },
        { siteId: B, actorUri: 'https://x.y.other.example/users/b', inboxUrl: 'https://x.y.other.example/users/b/inbox', actorDomain: 'x.y.other.example' },
      ]);
      env.LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST = '1';
      expect((await followerRows()).filter((r) => r.actorDomainRule === null)).toHaveLength(2);

      await runActivityPubTick({ db, keys, fetcher: stub, budgetMs: 10_000 });
      const rows = await followerRows();
      expect(rows.map((r) => [r.actorDomain, r.actorDomainRule]).sort()).toEqual([
        ['alice.gith' + 'ub.io', FOLLOWER_DOMAIN_RULE],
        ['old.example', FOLLOWER_DOMAIN_RULE],
      ]);
      expect(await follows(A, serve('https://c.old.example/users/c'))).toBe(429);
      // Site B is not enabled: its rows wait until it is (the tick walks enabled sites only).
      expect((await followerRows(B))[0]!.actorDomainRule).toBeNull();
      // New followers are written under the current rule; nothing is left to refresh.
      expect(await follows(A, serve('https://new.example/users/n'))).toBe(202);
      expect((await followerRows()).every((r) => r.actorDomainRule === FOLLOWER_DOMAIN_RULE)).toBe(true);
      expect(await new ActivityPubService({ db, siteId: A, keys }).refreshFollowerDomains()).toBe(0);
    });

    it('migrations 0064 and 0065 backfill delivery history and domains of pre-existing followers, and drop the deferred-inbox table', async () => {
      await db.insert(apFollowers).values({ siteId: A, actorUri: 'https://a.b.old.example/users/o', inboxUrl: 'https://a.b.old.example/users/o/inbox', actorDomain: 'a.b.old.example' });
      const act = await queue(A, ['https://a.b.old.example/users/o/inbox']);
      const deliveredAt = new Date(Date.now() - 10 * DAY);
      await db.update(apDeliveries).set({ status: 'delivered', deliveredAt }).where(eq(apDeliveries.activityId, act));
      // A row that re-followed between 0063 and 0064 has a key id but the full host as its domain.
      await db.insert(apFollowers).values({ siteId: A, actorUri: 'https://x.y.new.example/users/n', inboxUrl: 'https://x.y.new.example/users/n/inbox', actorDomain: 'x.y.new.example', keyId: 'https://x.y.new.example/users/n#main-key' });
      for (const prefix of ['0064_', '0065_']) {
        const file = readdirSync(MIGRATIONS).find((f) => f.startsWith(prefix));
        expect({ prefix, file: !!file }).toEqual({ prefix, file: true });
        for (const stmt of readFileSync(join(MIGRATIONS, file!), 'utf8').split('--> statement-breakpoint')) {
          if (stmt.replace(/--[^\n]*/g, '').trim()) await db.execute(sql.raw(stmt));
        }
      }
      const rows = await followerRows();
      const old = rows.find((r) => r.actorUri.includes('old.example'))!;
      expect(old.actorDomain).toBe('old.example');
      expect(old.lastDeliveredAt?.getTime()).toBe(deliveredAt.getTime());
      expect(rows.find((r) => r.actorUri.includes('new.example'))!.actorDomain).toBe('new.example');
      // The deferred-inbox table of 0064 is gone again.
      const [t] = await db.execute(sql`SELECT to_regclass('lumibase_ap_inbox_pending') AS t`) as unknown as Array<{ t: string | null }>;
      expect(t!.t).toBeNull();
    });
  });

  /** POST and keep what an observer can compare: status, body and Retry-After. */
  async function postFull(siteId: string, req: { body: string; headers: Record<string, string> }, ip?: string) {
    const res = await app(siteId, ip).request(`${BASE}/api/ap/inbox`, { method: 'POST', headers: req.headers, body: req.body }, env);
    return `${res.status} ${res.headers.get('retry-after') ?? '-'} ${await res.text()}`;
  }

  it('a burst of Deletes for actors who do not follow costs nothing and is never refused (round 6, a)', async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 200; i += 1) {
      const actor = `https://big.example/users/gone${i}`;
      statuses.add(await post(A, await signed({ id: `${actor}#delete`, type: 'Delete', actor, object: actor }, { keyId: `${actor}#main-key` }), '203.0.113.50'));
    }
    expect([...statuses]).toEqual([202]);
    expect(gets).toEqual([]);
  }, 120_000);

  it('forged Undos naming a follower are bounded per source; the real Undo lands during the flood (round 6, b)', async () => {
    const alice = serve('https://social.example/users/alice');
    expect(await follows(A, alice, '198.51.100.1')).toBe(202);
    cache = new MemoryCacheProvider();
    gets = [];
    const statuses: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      statuses.push(await post(A, await signed({ id: `${alice}#undo-${i}`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `https://social.example/forged${i}#k` }), '203.0.113.99'));
      if (i === 35) {
        const undo = await signed({ id: `${alice}#undo-real`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `${alice}#main-key` });
        expect(await post(A, undo, '198.51.100.2')).toBe(202);
        expect(await followerRows()).toEqual([]);
      }
    }
    // Charged to the per-IP unverified budget (30) first; past it, a retryable 503.
    expect(gets.filter((u) => u.includes('/forged'))).toHaveLength(30);
    expect(statuses.slice(0, 30).every((st) => st === 202)).toBe(true);
    expect(statuses.slice(30, 36).every((st) => st === 503)).toBe(true);
  });

  it('a follower\'s Undo verifies against the key pinned at Follow time: forgeries naming known followers cannot spend its budget (item 6)', async () => {
    const host = 'https://crowd.example/users';
    const crowd = ['alice', 'bob', 'carol', 'dave'].map((n) => serve(`${host}/${n}`));
    for (const a of crowd) expect(await follows(A, a, '198.51.100.1')).toBe(202);
    expect((await followerRows()).every((r) => r.publicKeyPem === pair.publicKeyPem)).toBe(true);
    // An hour later: nothing cached. Someone who knows the host's follower
    // list sends forged Undos signed with its own key under the followers' key ids.
    cache = new MemoryCacheProvider();
    gets = [];
    const mallory = await generateActorKeyPair();
    const budgets = { perHostKnown: 2, perKnownActor: 1 };
    const inbox = (req: { body: string; headers: Record<string, string> }, ip: string) =>
      handleInbox({
        service: new ActivityPubService({ db, siteId: A, keys }),
        baseUrl: BASE, method: 'POST', path: '/api/ap/inbox', body: req.body,
        getHeader: (n) => req.headers[n.toLowerCase()] ?? null,
        fetcher: stub, cache, rateLimiter: limiter, budgets, clientIp: ip,
      });
    for (const [i, victim] of crowd.slice(1).entries()) {
      const body = JSON.stringify({ id: `${victim}#undo-forged`, type: 'Undo', actor: victim, object: follow(victim) });
      const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: `${victim}#main-key`, privateKeyPem: mallory.privateKeyPem });
      expect((await inbox({ body, headers }, `203.0.113.${i + 10}`)).status).toBeGreaterThanOrEqual(202);
    }
    expect(await followerRows()).toHaveLength(4); // no forgery acted
    // The real Undo needs no fetch and no budget: it verifies with the pinned key.
    const gotBefore = gets.length;
    const real = await signed({ id: `${crowd[0]}#undo-real`, type: 'Undo', actor: crowd[0], object: follow(crowd[0]!) }, { keyId: `${crowd[0]}#main-key` });
    expect(await inbox(real, '198.51.100.2')).toEqual({ status: 202, handled: 'unfollow' });
    expect(gets.slice(gotBefore)).toEqual([]);
    expect((await followerRows()).map((r) => r.actorUri)).not.toContain(crowd[0]);
  });

  it('a follower that rotated its key is verified by fetching the new key (unverified budgets)', async () => {
    const alice = serve('https://social.example/users/alice');
    expect(await follows(A, alice, '198.51.100.1')).toBe(202);
    const rotated = await generateActorKeyPair();
    actors.set(alice, { ...actorDoc(alice), publicKey: { id: `${alice}#main-key`, owner: alice, publicKeyPem: rotated.publicKeyPem } });
    cache = new MemoryCacheProvider();
    gets = [];
    const body = JSON.stringify({ id: `${alice}#undo-rotated`, type: 'Undo', actor: alice, object: follow(alice) });
    const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: `${alice}#main-key`, privateKeyPem: rotated.privateKeyPem });
    expect(await post(A, { body, headers: { ...headers, 'content-type': 'application/activity+json' } }, '198.51.100.2')).toBe(202);
    expect(gets).toEqual([alice]);
    expect(await followerRows()).toEqual([]);
  });

  it('a real Undo whose key fetch times out gets 503 and lands on the retry (round 6, c; follower without a pinned key)', async () => {
    const alice = serve('https://social.example/users/alice');
    expect(await follows(A, alice, '198.51.100.1')).toBe(202);
    await db.update(apFollowers).set({ publicKeyPem: null }).where(eq(apFollowers.siteId, A)); // stored before keys were pinned
    cache = new MemoryCacheProvider(); // the key has to be fetched again
    unreachable.add(alice);
    const undo = async () => post(A, await signed({ id: `${alice}#undo-real`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `${alice}#main-key` }), '198.51.100.2');
    expect(await undo()).toBe(503);
    expect(await followerRows()).toHaveLength(1);
    unreachable.delete(alice);
    cache = new MemoryCacheProvider(); // past the short transient-failure cache
    expect(await undo()).toBe(202);
    expect(await followerRows()).toEqual([]);
  });

  it('a real Undo refused for fetch budget answers a retryable 503, and lands on the retry (round 5, A; follower without a pinned key)', async () => {
    const alice = serve('https://social.example/users/alice');
    expect(await follows(A, alice, '198.51.100.1')).toBe(202);
    await db.update(apFollowers).set({ publicKeyPem: null }).where(eq(apFollowers.siteId, A)); // stored before keys were pinned
    cache = new MemoryCacheProvider();
    const hash = createHash('sha256').update(alice).digest('hex').slice(0, 32);
    for (let i = 0; i < 10; i += 1) await limiter.consume(`rl:${A}:ap-fetch-actor:${hash}`, 10, 60);
    const undo = await signed({ id: `${alice}#undo-real`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `${alice}#main-key` });
    expect(await postFull(A, undo, '198.51.100.2')).toMatch(/^503 60 /);
    expect(await followerRows()).toHaveLength(1);
    limiter = new MemoryRateLimiter(); // the next minute
    const retry = await signed({ id: `${alice}#undo-real`, type: 'Undo', actor: alice, object: follow(alice) }, { keyId: `${alice}#main-key` });
    expect(await post(A, retry, '198.51.100.2')).toBe(202);
    expect(await followerRows()).toEqual([]);
  });

  it('refuses trailing-dot hosts and IP literals as actor ids (B1, restored)', async () => {
    for (const id of ['https://a.evil.example./users/x', 'https://[2001:db8::1]/users/x', 'https://192.0.2.1/users/x', 'https://EVIL.example/users/y']) {
      actors.set(id, actorDoc(id));
      expect({ id, status: await follows(A, id) }).toEqual({ id, status: 401 });
    }
    expect(await followerRows()).toEqual([]);
  });

  describe('shared unverified budgets (B3)', () => {
    it('one site cannot drain the global budget for the others', async () => {
      env.LUMIBASE_AP_FETCH_GLOBAL = '30';
      for (let i = 0; i < 60; i += 1) await follows(A, `https://g${i}.example/users/x`, `198.18.0.${i + 1}`);
      expect(gets).toHaveLength(30);
      await enable(B);
      expect(await follows(B, serve('https://social.example/users/bob'), '198.51.100.7')).toBe(202);
    });

    it('counts IPv6 clients per /64', async () => {
      for (let i = 0; i < 20; i += 1) await follows(A, `https://v${i}.example/users/x`, '2001:db8:1:2::a');
      for (let i = 0; i < 20; i += 1) await follows(A, `https://w${i}.example/users/x`, '2001:db8:1:2:ffff::b');
      expect(gets).toHaveLength(30);
    });

    it('scopes the per-host unverified budget by site', async () => {
      env.LUMIBASE_AP_FETCH_PER_HOST = '3';
      for (let i = 0; i < 6; i += 1) await follows(A, `https://farm.example/users/r${i}`, `198.18.1.${i + 1}`);
      expect(gets.length).toBe(3);
      await enable(B);
      expect(await follows(B, serve('https://farm.example/users/bob'), '198.51.100.8')).toBe(202);
    });
  });

  it('ignores an irrelevant activity before judging the shape of its ids (follow-up)', async () => {
    const odd = 'https://Social.example/users/x';
    const req = await signed({ id: `${odd}#like`, type: 'Like', actor: odd, object: `${BASE}/x` }, { keyId: `${odd}#main-key` });
    expect(await post(A, req)).toBe(202);
  });

  it('sends the Accept on the retry when the first attempt failed after recording the follower (follow-up)', async () => {
    const alice = serve('https://social.example/users/alice');
    const svc = new ActivityPubService({ db, siteId: A, keys });
    const emit = svc.emit.bind(svc);
    let fail = true;
    svc.emit = async (...args: Parameters<typeof emit>) => {
      if (fail) { fail = false; throw new Error('database hiccup'); }
      return emit(...args);
    };
    const attempt = async (date: Date) => {
      const body = JSON.stringify(follow(alice));
      const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: `${alice}#main-key`, privateKeyPem: pair.privateKeyPem, date });
      return handleInbox({ service: svc, baseUrl: BASE, method: 'POST', path: '/api/ap/inbox', getHeader: (n) => (headers as Record<string, string>)[n.toLowerCase()] ?? null, body, fetcher: stub, cache });
    };
    await expect(attempt(new Date())).rejects.toThrow('database hiccup');
    expect(await attempt(new Date(Date.now() + 2000))).toMatchObject({ status: 202 });
    expect(await accepts()).toHaveLength(1);
  });
});
