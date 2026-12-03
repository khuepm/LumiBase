/**
 * Anonymous public marketplace catalog (#645, epic #643 M02).
 *
 *   GET /api/v1/public/marketplace/extensions?q&category&tags&page&perPage&sort
 *   GET /api/v1/public/marketplace/extensions/:slug
 *   GET /api/v1/public/marketplace/extensions/:slug/download[?version=&redirect=0]
 *
 * Read-only and tenant-agnostic: it reads the GLOBAL catalog (`site_id IS
 * NULL`) only, needs no `X-Lumi-Site` and no credentials, and never reads
 * `c.get('auth')`, so a response cannot depend on who asked. Mounted in
 * `index.ts` before the authenticated `api` chain behind
 * `withPublicMarketplaceCatalog()` (gate + CORS), `withDb()` and a per-IP
 * limiter (`withMarketplaceCatalogRateLimit`).
 *
 * Opt-in: answers only when `MARKETPLACE_PUBLIC_CATALOG` is `true`, so a
 * self-hosted instance without marketplace configuration exposes no new
 * anonymous surface (the route is an ordinary 404 there).
 *
 * Only listable rows are served — published, and either a direct publish or
 * an approved submission (`listableWhere`); pending/rejected/unpublished rows
 * never appear. The projection is the allowlisted catalog shape minus
 * `hasVoted` (no `submittedBy`, `installedBy`, `siteId`, moderation state).
 *
 * Caching: `Cache-Control: public, max-age=60, stale-while-revalidate=300` +
 * a content `ETag` (304 on `If-None-Match`), set by the handler so the
 * Workers and Docker runtimes answer with identical headers. CORS: no
 * credentials; `Access-Control-Allow-Origin: *` unless
 * `MARKETPLACE_PUBLIC_CORS_ORIGINS` narrows it to an allowlist.
 */

import { extensions } from '@lumibase/database';
import { eq, sql } from 'drizzle-orm';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv, Bindings } from '../env';
import {
  CATALOG_SORTS,
  SEMVER_RE,
  SLUG_RE,
  filterAndSortCatalog,
  groupListings,
  isListable,
  listableWhere,
  pickLatestVersion,
  toCatalogExtension,
  type ExtensionRow,
} from '../services/marketplace-catalog';
import { loadVotes, tallyVotes } from './marketplace';

export const marketplacePublicRouter = new Hono<AppEnv>();

export const PUBLIC_CATALOG_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
export const PUBLIC_CATALOG_MAX_PER_PAGE = 50;
const DEFAULT_PER_PAGE = 12;
/** One counted download per IP per slug per hour. */
const DOWNLOAD_DEDUPE_TTL_S = 3600;
/** Crawlers and link unfurlers never bump the counter. */
const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|headless|lighthouse/i;

export function publicCatalogEnabled(env: Pick<Bindings, 'MARKETPLACE_PUBLIC_CATALOG'> | undefined): boolean {
  const v = env?.MARKETPLACE_PUBLIC_CATALOG?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

function corsOrigin(env: Pick<Bindings, 'MARKETPLACE_PUBLIC_CORS_ORIGINS'> | undefined, origin: string | undefined) {
  const list = (env?.MARKETPLACE_PUBLIC_CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (list.length === 0 || list.includes('*')) return { value: '*', vary: false };
  return { value: origin && list.includes(origin) ? origin : null, vary: true };
}

function errorJson(c: Context<AppEnv>, status: 400 | 404, code: string, message: string) {
  c.header('Cache-Control', 'no-store');
  return c.json({ errors: [{ code, message }] }, status);
}

/**
 * Gate + CORS for the whole public catalog mount. Registered in `index.ts`
 * BEFORE `withDb()` and the rate limiter, so a disabled catalog never opens a
 * connection and a 429 from the limiter still carries the public CORS
 * headers (a browser would otherwise report it as a CORS failure).
 */
export function withPublicMarketplaceCatalog(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!publicCatalogEnabled(c.env)) {
      return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] }, 404);
    }
    await next();
    // The global CORS middleware answers credentialed, allowlisted CORS for
    // the authenticated API. This surface is anonymous: drop the credentials
    // grant and open it to the configured origins (default any).
    const headers = c.res.headers;
    headers.delete('Access-Control-Allow-Credentials');
    const cors = corsOrigin(c.env, c.req.header('origin'));
    if (cors.value) headers.set('Access-Control-Allow-Origin', cors.value);
    else headers.delete('Access-Control-Allow-Origin');
    if (cors.vary) headers.append('Vary', 'Origin');
    headers.set(
      'Access-Control-Expose-Headers',
      'ETag, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset',
    );
  };
}

async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `"${hex.slice(0, 32)}"`;
}

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

/** JSON with shared-cache headers and a content ETag (304 when unchanged). */
async function cacheableJson(c: Context<AppEnv>, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const etag = await etagOf(body);
  c.header('Cache-Control', PUBLIC_CATALOG_CACHE_CONTROL);
  c.header('ETag', etag);
  if (matchesEtag(c.req.header('if-none-match'), etag)) return c.body(null, 304);
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=UTF-8' });
}

const intParam = (name: string) =>
  z
    .string()
    .regex(/^\d+$/, `${name} must be a positive integer`)
    .transform(Number)
    .refine((n) => n >= 1, `${name} must be a positive integer`)
    .optional();

const listQuerySchema = z.object({
  q: z.string().max(200).optional(),
  category: z.string().max(60).optional(),
  tags: z.string().max(500).optional(),
  page: intParam('page'),
  perPage: intParam('perPage'),
  sort: z.enum(CATALOG_SORTS).optional(),
});

function slugError(c: Context<AppEnv>, slug: string): Response | null {
  if (slug.length <= 100 && SLUG_RE.test(slug)) return null;
  return errorJson(c, 400, 'INVALID_SLUG', 'Slug must match ^[a-z0-9-]+$.');
}

async function listableRows(c: Context<AppEnv>, slug?: string): Promise<ExtensionRow[]> {
  const rows = await c
    .get('db')
    .select()
    .from(extensions)
    .where(listableWhere(slug ? eq(extensions.marketplaceSlug, slug) : undefined));
  // Defence in depth: the SQL filter is the gate, this re-check keeps a future
  // query edit from ever widening what the anonymous surface returns.
  return rows.filter(isListable);
}

/** The public projection: catalog shape, no per-viewer state. */
function publicProjection(rows: ExtensionRow[], voteCounts: Map<string, number>) {
  return groupListings(rows).map((listing) => {
    const ext = toCatalogExtension(listing);
    return { ...ext, voteCount: voteCounts.get(ext.slug) ?? 0 };
  });
}

marketplacePublicRouter.get('/extensions', async (c) => {
  const parsed = listQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        errors: parsed.error.issues.map((i) => ({
          code: 'VALIDATION',
          message: `${i.path.join('.') || '(query)'}: ${i.message}`,
        })),
      },
      400,
    );
  }
  const query = parsed.data;
  const page = query.page ?? 1;
  const perPage = Math.min(query.perPage ?? DEFAULT_PER_PAGE, PUBLIC_CATALOG_MAX_PER_PAGE);

  const catalog = filterAndSortCatalog(publicProjection(await listableRows(c), new Map()), {
    q: query.q,
    category: query.category,
    tags: query.tags?.split(','),
    sort: query.sort ?? 'latest',
  });

  const total = catalog.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const pageItems = catalog.slice((page - 1) * perPage, page * perPage);
  const { counts } = tallyVotes(await loadVotes(c.get('db'), pageItems.map((e) => e.slug)), null);
  const data = pageItems.map((ext) => ({ ...ext, voteCount: counts.get(ext.slug) ?? 0 }));

  // `meta` is the standard envelope; the top-level copies keep the shape the
  // authenticated catalog (and the marketplace FE) already read.
  return cacheableJson(c, { data, meta: { total, page, perPage, totalPages }, total, page, perPage, totalPages });
});

marketplacePublicRouter.get('/extensions/:slug', async (c) => {
  const slug = c.req.param('slug');
  const invalid = slugError(c, slug);
  if (invalid) return invalid;

  const rows = await listableRows(c, slug);
  if (rows.length === 0) return errorJson(c, 404, 'NOT_FOUND', 'Extension not found');
  const { counts } = tallyVotes(await loadVotes(c.get('db'), [slug]), null);
  const [ext] = publicProjection(rows, counts);
  return cacheableJson(c, { data: ext });
});

marketplacePublicRouter.get('/extensions/:slug/download', async (c) => {
  const slug = c.req.param('slug');
  const invalid = slugError(c, slug);
  if (invalid) return invalid;
  const version = c.req.query('version');
  if (version !== undefined && !SEMVER_RE.test(version)) {
    return errorJson(c, 400, 'VALIDATION', 'version must be a SemVer version.');
  }

  const rows = await listableRows(c, slug);
  const row = version ? rows.find((r) => r.version === version) : pickLatestVersion(rows);
  if (!row) return errorJson(c, 404, 'NOT_FOUND', 'Extension not found');

  const counted = await shouldCountDownload(c, slug);
  if (counted) {
    // Atomic increment: concurrent downloads never lose a count.
    await c
      .get('db')
      .update(extensions)
      .set({ downloadCount: sql`${extensions.downloadCount} + 1` })
      .where(eq(extensions.id, row.id));
  }

  // Each download is counted by origin; never let a shared cache answer it.
  c.header('Cache-Control', 'no-store');
  if (c.req.query('redirect') === '0') {
    return c.json({
      data: {
        slug,
        version: row.version,
        bundleUrl: row.bundleUrl,
        bundleSha256: row.bundleSha256,
        signature: row.signature,
        signatureAlg: row.signatureAlg,
        publisherKeyId: row.publisherKeyId,
        counted,
      },
    });
  }
  return c.redirect(row.bundleUrl, 302);
});

/**
 * Download-count abuse guard: crawlers never count, and each IP counts once
 * per slug per hour through the runtime cache (Workers KV / Redis — never a
 * CF binding). Without a cache the IP dedupe is unavailable and only the bot
 * filter applies.
 */
async function shouldCountDownload(c: Context<AppEnv>, slug: string): Promise<boolean> {
  if (BOT_UA.test(c.req.header('user-agent') ?? '')) return false;
  const cache = c.get('runtime')?.cache;
  if (!cache) return true;
  const ip = c.get('ip') ?? 'unknown';
  const key = `mkt:dl:${slug}:${ip}`;
  try {
    if (await cache.get(key)) return false;
    await cache.set(key, '1', { ttl: DOWNLOAD_DEDUPE_TTL_S });
  } catch {
    // A cache outage must not turn every download into a count storm: skip.
    return false;
  }
  return true;
}
