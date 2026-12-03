import { extensions, extensionVotes, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../../env';
import { NO_IP_MULTIPLIER, withMarketplaceCatalogRateLimit } from '../../middleware/marketplace-rate-limit';
import { marketplacePublicRouter, withPublicMarketplaceCatalog } from '../marketplace-public';

/**
 * #645 — anonymous public catalog. Mirrors the `index.ts` mount (gate + CORS,
 * then a db, then the IP limiter) over a table-aware, predicate-blind mock:
 * every `select … from(extensions)` returns ALL seeded rows, so the tests also
 * prove the in-memory `isListable` re-check keeps non-listable rows out.
 * The full-app bypass (no `X-Lumi-Site`, no auth through the real `index.ts`)
 * is `marketplace-public.db.integration.test.ts`.
 */

type Row = Record<string, unknown>;

interface State {
  rows: Row[];
  votes: Array<{ marketplaceSlug: string; userId: string }>;
  updates: Array<{ patch: Row }>;
  /** `select … from(extensions)` calls, i.e. catalog scans. */
  scans?: number;
}

function makeDb(state: State): Database {
  return {
    select: () => {
      let data: unknown[] = state.rows;
      const fluent = {
        from: (table: unknown) => {
          data = table === extensionVotes ? state.votes : table === extensions ? state.rows : [];
          if (table === extensions) state.scans = (state.scans ?? 0) + 1;
          return fluent;
        },
        where: () => Promise.resolve(data),
      };
      return fluent;
    },
    update: () => ({
      set: (patch: Row) => ({
        where: () => {
          state.updates.push({ patch });
          return Promise.resolve([]);
        },
      }),
    }),
  } as unknown as Database;
}

const ENABLED = { MARKETPLACE_PUBLIC_CATALOG: 'true' } as unknown as AppEnv['Bindings'];

interface Opts {
  ip?: string;
  /** No resolvable client IP (Docker without a proxy header). */
  noIp?: boolean;
  limiter?: MemoryRateLimiter;
  cache?: MemoryCacheProvider;
  auth?: Record<string, unknown>;
}

function buildApp(state: State, opts: Opts = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    if (!opts.noIp) c.set('ip', opts.ip ?? '203.0.113.7');
    c.set('runtime', { cache: opts.cache, rateLimiter: opts.limiter ?? new MemoryRateLimiter() } as never);
    if (opts.auth) c.set('auth', opts.auth as never);
    // What the global credentialed CORS middleware leaves on every response.
    c.res.headers.set('Access-Control-Allow-Credentials', 'true');
    await next();
  });
  app.use(
    '/api/v1/public/marketplace/*',
    withPublicMarketplaceCatalog(),
    async (c, next) => {
      c.set('db', makeDb(state));
      await next();
    },
    withMarketplaceCatalogRateLimit(),
  );
  app.route('/api/v1/public/marketplace', marketplacePublicRouter);
  return app;
}

const at = new Date('2026-06-01T00:00:00.000Z');

function row(overrides: Row): Row {
  return {
    id: 'ext_1',
    siteId: null,
    key: null,
    name: 'SEO Toolkit',
    version: '1.0.0',
    type: 'module',
    enabled: false,
    bundleUrl: 'https://cdn.example.com/seo-1.0.0.js',
    manifest: { marketplace: { description: 'SEO', category: 'seo', tags: ['seo'] } },
    capabilities: ['db:write'],
    installedBy: 'user_installer',
    installedAt: at,
    signature: 'sig',
    signatureAlg: 'ed25519',
    publisherKeyId: 'acme-1',
    publisher: 'Acme',
    marketplaceSlug: 'seo-toolkit',
    publishedAt: at,
    bundleSha256: 'a'.repeat(64),
    downloadCount: 4,
    submissionStatus: null,
    submittedBy: 'user_submitter_private',
    isOfficial: false,
    autoInstall: false,
    enabledByDefault: false,
    verifiedAt: at,
    ...overrides,
  };
}

function seed(): State {
  return {
    rows: [
      row({}),
      row({ id: 'ext_2', version: '1.1.0', bundleUrl: 'https://cdn.example.com/seo-1.1.0.js' }),
      row({ id: 'ext_rc', version: '2.0.0-rc.1', bundleUrl: 'https://cdn.example.com/seo-2.0.0-rc.1.js' }),
      row({ id: 'forms', name: 'Forms', marketplaceSlug: 'forms', manifest: { marketplace: { category: 'forms' } } }),
      // Never public:
      row({ id: 'pending', name: 'Pending', marketplaceSlug: 'pending-ext', submissionStatus: 'pending' }),
      row({ id: 'rejected', name: 'Rejected', marketplaceSlug: 'rejected-ext', submissionStatus: 'rejected' }),
      row({ id: 'draft', name: 'Draft', marketplaceSlug: 'draft-ext', publishedAt: null }),
      row({ id: 'site', name: 'Site copy', marketplaceSlug: 'site-ext', siteId: 'site_a' }),
    ],
    votes: [
      { marketplaceSlug: 'seo-toolkit', userId: 'u1' },
      { marketplaceSlug: 'seo-toolkit', userId: 'u2' },
    ],
    updates: [],
  };
}

const list = '/api/v1/public/marketplace/extensions';

describe('public marketplace catalog (#645)', () => {
  it('is off unless MARKETPLACE_PUBLIC_CATALOG is set (self-hosted unchanged)', async () => {
    const res = await buildApp(seed()).request(list, {}, {} as AppEnv['Bindings']);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] });
  });

  it('lists only listable rows, without X-Lumi-Site or auth, with the catalog projection', async () => {
    const res = await buildApp(seed()).request(list, {}, ENABLED);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, number>;
      total: number;
    };
    expect(body.data.map((e) => e.slug).sort()).toEqual(['forms', 'seo-toolkit']);
    expect(body.meta).toEqual({ total: 2, page: 1, perPage: 12, totalPages: 1 });
    expect(body.total).toBe(2);
    const seo = body.data.find((e) => e.slug === 'seo-toolkit')!;
    expect(seo).toMatchObject({ latestVersion: '1.1.0', voteCount: 2, verified: true });
    expect((seo.versions as Array<{ version: string }>).map((v) => v.version)).toEqual(['2.0.0-rc.1', '1.1.0', '1.0.0']);
  });

  it('never exposes per-viewer or site-private fields', async () => {
    const res = await buildApp(seed(), { auth: { userId: 'u1' } }).request(list, {}, ENABLED);
    const text = await res.text();
    for (const leak of ['hasVoted', 'submittedBy', 'user_submitter_private', 'installedBy', 'user_installer', 'submissionStatus', 'siteId', 'capabilities', 'pending-ext', 'rejected-ext', 'draft-ext', 'site-ext']) {
      expect(text, leak).not.toContain(leak);
    }
  });

  it('answers identically whoever asks (no auth is read)', async () => {
    const anon = await (await buildApp(seed()).request(list, {}, ENABLED)).text();
    const authed = await (await buildApp(seed(), { auth: { userId: 'u1', roles: ['admin'] } }).request(list, {}, ENABLED)).text();
    expect(authed).toBe(anon);
  });

  it('sends shared-cache headers and an ETag, and answers 304 on If-None-Match', async () => {
    const app = buildApp(seed());
    const res = await app.request(list, {}, ENABLED);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60, stale-while-revalidate=300');
    const etag = res.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const again = await app.request(list, { headers: { 'If-None-Match': etag! } }, ENABLED);
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(again.headers.get('etag')).toBe(etag);

    const other = await app.request(list, { headers: { 'If-None-Match': '"deadbeef"' } }, ENABLED);
    expect(other.status).toBe(200);
  });

  it('CORS: open to any origin without credentials by default; an allowlist narrows it', async () => {
    const res = await buildApp(seed()).request(list, { headers: { Origin: 'https://marketplace.example.dev' } }, ENABLED);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('access-control-expose-headers')).toContain('ETag');

    const env = { ...ENABLED, MARKETPLACE_PUBLIC_CORS_ORIGINS: 'https://marketplace.example.dev' } as AppEnv['Bindings'];
    const allowed = await buildApp(seed()).request(list, { headers: { Origin: 'https://marketplace.example.dev' } }, env);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://marketplace.example.dev');
    expect(allowed.headers.get('vary')).toContain('Origin');
    const denied = await buildApp(seed()).request(list, { headers: { Origin: 'https://evil.example' } }, env);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('caps perPage at 50 and rejects bad query values with 400', async () => {
    const many: Row[] = Array.from({ length: 60 }, (_, i) => row({ id: `e${i}`, marketplaceSlug: `ext-${i}`, name: `Ext ${i}` }));
    const res = await buildApp({ rows: many, votes: [], updates: [] }).request(`${list}?perPage=500`, {}, ENABLED);
    const body = (await res.json()) as { data: unknown[]; meta: { perPage: number; totalPages: number } };
    expect(body.data).toHaveLength(50);
    expect(body.meta).toMatchObject({ perPage: 50, totalPages: 2 });

    for (const q of ['sort=random', 'sort=DROP', 'page=0', 'page=abc', 'perPage=-1', `q=${'x'.repeat(201)}`]) {
      const bad = await buildApp(seed()).request(`${list}?${q}`, {}, ENABLED);
      expect(bad.status, q).toBe(400);
      expect(bad.headers.get('cache-control'), q).toBe('no-store');
      expect(((await bad.json()) as { errors: Array<{ code: string }> }).errors[0]!.code, q).toBe('VALIDATION');
    }
    for (const sort of ['latest', 'name', 'popular']) {
      expect((await buildApp(seed()).request(`${list}?sort=${sort}`, {}, ENABLED)).status, sort).toBe(200);
    }
  });

  it('filters by q, category and tags', async () => {
    const app = buildApp(seed());
    const byCategory = (await (await app.request(`${list}?category=forms`, {}, ENABLED)).json()) as { data: Array<{ slug: string }> };
    expect(byCategory.data.map((e) => e.slug)).toEqual(['forms']);
    const byTag = (await (await app.request(`${list}?tags=seo`, {}, ENABLED)).json()) as { data: Array<{ slug: string }> };
    expect(byTag.data.map((e) => e.slug)).toEqual(['seo-toolkit']);
    const byQ = (await (await app.request(`${list}?q=toolkit`, {}, ENABLED)).json()) as { data: Array<{ slug: string }> };
    expect(byQ.data.map((e) => e.slug)).toEqual(['seo-toolkit']);
  });

  it('detail: 200 for a listable slug, 404 for missing or non-listable, 400 for an invalid slug', async () => {
    const app = buildApp(seed());
    const ok = await app.request(`${list}/seo-toolkit`, {}, ENABLED);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('etag')).toBeTruthy();
    const body = (await ok.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ slug: 'seo-toolkit', latestVersion: '1.1.0', voteCount: 2 });
    expect(body.data).not.toHaveProperty('hasVoted');

    for (const slug of ['missing', 'pending-ext', 'rejected-ext', 'draft-ext', 'site-ext']) {
      // A predicate-blind mock returns every row for any slug: only rows of the
      // requested slug that are listable may count.
      const state: State = { rows: seed().rows.filter((r) => r.marketplaceSlug === slug), votes: [], updates: [] };
      const res = await buildApp(state).request(`${list}/${slug}`, {}, ENABLED);
      expect(res.status, slug).toBe(404);
      expect(await res.json()).toEqual({ errors: [{ code: 'NOT_FOUND', message: 'Extension not found' }] });
    }
    for (const slug of ['Bad_Slug', 'UPPER', 'a.b', '%20x']) {
      const res = await app.request(`${list}/${slug}`, {}, ENABLED);
      expect(res.status, slug).toBe(400);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('INVALID_SLUG');
    }
  });

  it('download: 302 to the latest stable bundle (or ?version=), no-store, counted once per IP per slug per hour', async () => {
    const state = seed();
    state.rows = state.rows.filter((r) => r.marketplaceSlug === 'seo-toolkit');
    const cache = new MemoryCacheProvider();
    const app = buildApp(state, { cache });

    const first = await app.request(`${list}/seo-toolkit/download`, { redirect: 'manual' }, ENABLED);
    expect(first.status).toBe(302);
    expect(first.headers.get('location')).toBe('https://cdn.example.com/seo-1.1.0.js');
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(state.updates).toHaveLength(1);

    // Same IP again within the hour: served, not counted.
    expect((await app.request(`${list}/seo-toolkit/download`, { redirect: 'manual' }, ENABLED)).status).toBe(302);
    expect(state.updates).toHaveLength(1);

    // Another IP counts.
    await buildApp(state, { cache, ip: '198.51.100.2' }).request(`${list}/seo-toolkit/download`, { redirect: 'manual' }, ENABLED);
    expect(state.updates).toHaveLength(2);

    // A crawler never counts.
    await buildApp(state, { cache, ip: '198.51.100.3' }).request(
      `${list}/seo-toolkit/download`,
      { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' } },
      ENABLED,
    );
    expect(state.updates).toHaveLength(2);

    const pinned = await app.request(`${list}/seo-toolkit/download?version=1.0.0&redirect=0`, {}, ENABLED);
    expect(pinned.status).toBe(200);
    expect(((await pinned.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      version: '1.0.0',
      bundleUrl: 'https://cdn.example.com/seo-1.0.0.js',
      bundleSha256: 'a'.repeat(64),
    });

    expect((await app.request(`${list}/seo-toolkit/download?version=9.9.9`, {}, ENABLED)).status).toBe(404);
    expect((await app.request(`${list}/seo-toolkit/download?version=latest`, {}, ENABLED)).status).toBe(400);
    expect((await app.request(`${list}/Bad_Slug/download`, {}, ENABLED)).status).toBe(400);
  });

  it('rate-limits per IP (429 + Retry-After) and keeps the public CORS headers on the 429', async () => {
    const limiter = new MemoryRateLimiter();
    const env = { ...ENABLED, LUMIBASE_MARKETPLACE_RATE_LIMIT: '2' } as AppEnv['Bindings'];
    const app = buildApp(seed(), { limiter });
    expect((await app.request(list, {}, env)).status).toBe(200);
    expect((await app.request(list, {}, env)).status).toBe(200);
    const blocked = await app.request(list, { headers: { Origin: 'https://marketplace.example.dev' } }, env);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(blocked.headers.get('cache-control')).toBe('no-store');
    expect(blocked.headers.get('access-control-allow-origin')).toBe('*');
    expect(((await blocked.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('RATE_LIMITED');

    // Another IP has its own budget.
    expect((await buildApp(seed(), { limiter, ip: '198.51.100.9' }).request(list, {}, env)).status).toBe(200);
  });
  // ── review fixes (#645 review) ────────────────────────────────────────────

  it('returns an allowlisted manifest, never the stored one (no capabilities / submittedBy / unknown keys)', async () => {
    const state = seed();
    state.rows = [
      row({
        manifest: {
          name: 'SEO Toolkit',
          description: 'Top-level description',
          capabilities: ['db:write', 'secrets:read'],
          submittedBy: 'user_manifest_leak',
          internalNote: 'do-not-publish',
          permissions: ['admin'],
          marketplace: {
            description: 'SEO',
            category: 'seo',
            tags: ['seo', 42],
            readme: 'long readme',
            pricing: { plan: 'secret-plan' },
            moderatorNote: 'internal-moderation',
          },
        },
      }),
    ];
    const app = buildApp(state);
    for (const path of [list, `${list}/seo-toolkit`]) {
      const res = await app.request(path, {}, ENABLED);
      const text = await res.text();
      for (const leak of ['capabilities', 'user_manifest_leak', 'internalNote', 'do-not-publish', 'permissions', 'secret-plan', 'internal-moderation', 'moderatorNote']) {
        expect(text, `${path} ${leak}`).not.toContain(leak);
      }
      const body = JSON.parse(text) as { data: unknown };
      const ext = (Array.isArray(body.data) ? body.data[0] : body.data) as { manifest: Record<string, unknown> };
      expect(ext.manifest).toEqual({
        name: 'SEO Toolkit',
        description: 'Top-level description',
        marketplace: { description: 'SEO', category: 'seo', tags: ['seo'] },
      });
    }
  });

  it('verified is false for a row that only carries signature fields (failed check under the warn policy)', async () => {
    const state = seed();
    state.rows = [row({ verifiedAt: null, isOfficial: false })];
    const body = (await (await buildApp(state).request(`${list}/seo-toolkit`, {}, ENABLED)).json()) as {
      data: { verified: boolean; signature: string };
    };
    expect(body.data.signature).toBe('sig');
    expect(body.data.verified).toBe(false);
  });

  it('builds the projected catalog at most once per TTL however many distinct queries arrive', async () => {
    const state = seed();
    const app = buildApp(state, { cache: new MemoryCacheProvider() });
    for (const q of ['', '?q=seo', '?q=forms', '?page=2', '?sort=name', '?category=seo&perPage=3']) {
      expect((await app.request(`${list}${q}`, {}, ENABLED)).status, q).toBe(200);
    }
    expect(state.scans).toBe(1);
    // Results still reflect the query: the cache holds the catalog, not a page.
    const byQ = (await (await app.request(`${list}?q=forms`, {}, ENABLED)).json()) as { data: Array<{ slug: string }> };
    expect(byQ.data.map((e) => e.slug)).toEqual(['forms']);
    // Without a cache every request reads the database (unchanged behaviour).
    const uncached = seed();
    const plain = buildApp(uncached);
    await plain.request(list, {}, ENABLED);
    await plain.request(`${list}?q=seo`, {}, ENABLED);
    expect(uncached.scans).toBe(2);
  });

  it('download: never redirects to a non-HTTPS bundle URL; the redirect carries X-Bundle-Sha256', async () => {
    for (const bundleUrl of ['javascript:alert(1)', 'http://cdn.example.com/seo.js', 'file:///etc/passwd', 'data:text/javascript,1']) {
      const state = seed();
      state.rows = [row({ bundleUrl })];
      const res = await buildApp(state).request(`${list}/seo-toolkit/download`, { redirect: 'manual' }, ENABLED);
      expect(res.status, bundleUrl).toBe(409);
      expect(res.headers.get('location'), bundleUrl).toBeNull();
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('BUNDLE_URL_NOT_HTTPS');
    }
    const state = seed();
    state.rows = [row({})];
    const ok = await buildApp(state).request(`${list}/seo-toolkit/download`, { redirect: 'manual' }, ENABLED);
    expect(ok.status).toBe(302);
    expect(ok.headers.get('x-bundle-sha256')).toBe('a'.repeat(64));
  });

  it('without a client IP: downloads are served but not counted, and requests share a coarse bucket', async () => {
    const state = seed();
    state.rows = state.rows.filter((r) => r.marketplaceSlug === 'seo-toolkit');
    const app = buildApp(state, { cache: new MemoryCacheProvider(), noIp: true });
    for (let i = 0; i < 3; i++) {
      expect((await app.request(`${list}/seo-toolkit/download`, { redirect: 'manual' }, ENABLED)).status).toBe(302);
    }
    expect(state.updates).toHaveLength(0);

    const limiter = new MemoryRateLimiter();
    const env = { ...ENABLED, LUMIBASE_MARKETPLACE_RATE_LIMIT: '2' } as AppEnv['Bindings'];
    const ipless = buildApp(seed(), { limiter, noIp: true });
    for (let i = 0; i < 2 * NO_IP_MULTIPLIER; i++) {
      expect((await ipless.request(list, {}, env)).status, `request ${i}`).toBe(200);
    }
    expect((await ipless.request(list, {}, env)).status).toBe(429);
    // A client with a real IP keeps its own budget.
    expect((await buildApp(seed(), { limiter }).request(list, {}, env)).status).toBe(200);
  });

  it('CORS allowlist: a 304 still carries Vary: Origin and the allowed origin', async () => {
    const env = { ...ENABLED, MARKETPLACE_PUBLIC_CORS_ORIGINS: 'https://marketplace.example.dev' } as AppEnv['Bindings'];
    const headers = { Origin: 'https://marketplace.example.dev' };
    const app = buildApp(seed());
    const first = await app.request(list, { headers }, env);
    const etag = first.headers.get('etag')!;
    const notModified = await app.request(list, { headers: { ...headers, 'If-None-Match': etag } }, env);
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('vary')).toContain('Origin');
    expect(notModified.headers.get('access-control-allow-origin')).toBe('https://marketplace.example.dev');
  });
});
