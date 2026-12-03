/**
 * Marketplace catalog model — shared by the authenticated marketplace router,
 * the anonymous public catalog (#645) and the official-extension reconciler.
 *
 * The global catalog keeps ONE row per published `(marketplaceSlug, version)`
 * (`site_id IS NULL`, #644). A published version is immutable: a fix ships as
 * a new version. Everything that needs "the" version of a listing goes through
 * {@link pickLatestVersion} so prereleases never become latest while a stable
 * version exists.
 */

import { extensions } from '@lumibase/database';
import { and, eq, isNotNull, isNull, or, type SQL } from 'drizzle-orm';

export type ExtensionRow = typeof extensions.$inferSelect;

// ── SemVer ──────────────────────────────────────────────────────────────────

/** SemVer 2.0.0 (https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string). */
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** Marketplace listing slug. */
export const SLUG_RE = /^[a-z0-9-]+$/;

interface ParsedSemver {
  core: [number, number, number];
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/** Legacy lenient parse for rows written before versions were validated. */
function looseCore(version: string): [number, number, number] {
  const parts = version.split(/[.+-]/).map((p) => Number.parseInt(p, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

/** True when `version` carries a SemVer prerelease tag (`1.1.0-rc.1`). */
export function isPrerelease(version: string): boolean {
  const parsed = parseSemver(version);
  return parsed ? parsed.prerelease.length > 0 : false;
}

function compareIdentifiers(a: string, b: string): number {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return Math.sign(Number(a) - Number(b));
  if (an) return -1; // numeric identifiers have lower precedence
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * SemVer precedence: `1` when `a > b`, `-1` when `a < b`, `0` when equal.
 * Build metadata is ignored; a prerelease sorts below its release
 * (`1.1.0-rc.1 < 1.1.0`). Unparseable legacy values fall back to comparing the
 * numeric core only.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  const ca = pa?.core ?? looseCore(a);
  const cb = pb?.core ?? looseCore(b);
  for (let i = 0; i < 3; i++) {
    if (ca[i]! > cb[i]!) return 1;
    if (ca[i]! < cb[i]!) return -1;
  }
  const ra = pa?.prerelease ?? [];
  const rb = pb?.prerelease ?? [];
  if (ra.length === 0 && rb.length === 0) return 0;
  if (ra.length === 0) return 1;
  if (rb.length === 0) return -1;
  const len = Math.max(ra.length, rb.length);
  for (let i = 0; i < len; i++) {
    const x = ra[i];
    const y = rb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const cmp = compareIdentifiers(x, y);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/**
 * The version a listing advertises: the highest stable version, or — only
 * when the listing has nothing but prereleases — the highest prerelease.
 */
export function pickLatestVersion<T extends { version: string }>(rows: readonly T[]): T | undefined {
  let stable: T | undefined;
  let pre: T | undefined;
  for (const row of rows) {
    if (isPrerelease(row.version)) {
      if (!pre || compareSemver(row.version, pre.version) > 0) pre = row;
    } else if (!stable || compareSemver(row.version, stable.version) > 0) {
      stable = row;
    }
  }
  return stable ?? pre;
}

// ── bundle URL ──────────────────────────────────────────────────────────────

/**
 * A bundle URL the catalog may store or redirect to: an absolute `https:` URL.
 * `z.string().url()` alone accepts `javascript:`, `file:`, `data:` and plain
 * `http:`, and the public download `302`s to whatever is stored.
 */
export function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

// ── visibility ──────────────────────────────────────────────────────────────

/**
 * Rows the catalog may show: global, published, and either a direct publish
 * (`submission_status` null) or an approved submission. A `pending`/`rejected`
 * submission is never listed, even if it once carried a `published_at`. A row
 * whose bundle failed install-time integrity re-verification
 * (`integrity_failed_at`, #647) is hidden and not installable either.
 */
export function listableWhere(...extra: Array<SQL | undefined>): SQL | undefined {
  return and(
    isNull(extensions.siteId),
    isNotNull(extensions.publishedAt),
    or(isNull(extensions.submissionStatus), eq(extensions.submissionStatus, 'approved')),
    // Lifecycle (#646): a yanked version and an unpublished listing are gone
    // from every catalog read, install and /updates offer.
    isNull(extensions.yankedAt),
    isNull(extensions.unpublishedAt),
    isNull(extensions.integrityFailedAt),
    ...extra,
  );
}

/** In-memory mirror of {@link listableWhere} (defence in depth on read). */
export function isListable(
  row: Pick<ExtensionRow, 'siteId' | 'publishedAt' | 'submissionStatus'> &
    Partial<Pick<ExtensionRow, 'yankedAt' | 'unpublishedAt' | 'integrityFailedAt'>>,
): boolean {
  return (
    row.siteId === null &&
    row.publishedAt !== null &&
    !row.yankedAt &&
    !row.unpublishedAt &&
    (row.integrityFailedAt ?? null) === null &&
    (row.submissionStatus === null || row.submissionStatus === 'approved')
  );
}

// ── projection ──────────────────────────────────────────────────────────────

type MarketplaceManifest = Record<string, unknown> & {
  marketplace?: Record<string, unknown>;
  publisher?: string;
};

function asManifest(input: unknown): MarketplaceManifest {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as MarketplaceManifest;
  return {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function catalogValue(manifest: MarketplaceManifest, key: string): unknown {
  return manifest.marketplace?.[key] ?? manifest[key];
}

export function slugOf(row: Pick<ExtensionRow, 'marketplaceSlug' | 'key' | 'name'>): string {
  return row.marketplaceSlug ?? row.key ?? row.name;
}

/** One listing: the advertised row plus every published version of it. */
export interface CatalogListing {
  latest: ExtensionRow;
  versions: ExtensionRow[];
}

/** Group published rows by slug (versions newest first). */
export function groupListings(rows: readonly ExtensionRow[]): CatalogListing[] {
  const bySlug = new Map<string, ExtensionRow[]>();
  for (const row of rows) {
    const slug = slugOf(row);
    const list = bySlug.get(slug);
    if (list) list.push(row);
    else bySlug.set(slug, [row]);
  }
  const listings: CatalogListing[] = [];
  for (const versions of bySlug.values()) {
    const latest = pickLatestVersion(versions);
    if (!latest) continue;
    versions.sort((a, b) => compareSemver(b.version, a.version));
    listings.push({ latest, versions });
  }
  return listings;
}

export interface CatalogProjectionOpts {
  /** Total upvotes for the listing (across versions). */
  voteCount?: number;
  /**
   * `full` (default, authenticated catalog) returns the stored manifest, which
   * the Studio install dialog reads for `capabilities`/`permissions` consent.
   * `public` (anonymous catalog, #645) returns {@link publicManifest} only.
   */
  manifest?: 'full' | 'public';
}

/** Top-level manifest keys the anonymous catalog may echo (string values). */
const PUBLIC_MANIFEST_KEYS = ['name', 'version', 'type', 'description', 'publisher'] as const;
/** `manifest.marketplace` keys the anonymous catalog may echo. */
const PUBLIC_MARKETPLACE_KEYS = [
  'description',
  'category',
  'licenseType',
  'license',
  'repositoryUrl',
  'documentationUrl',
  'publisherName',
] as const;

/**
 * The manifest subset the anonymous catalog returns. The stored manifest is
 * publisher-controlled (`.passthrough()` at publish, anything at all on legacy
 * and community rows), so it is rebuilt from an allowlist of string fields —
 * never echoed — and arbitrary keys (`capabilities`, `submittedBy`, …) cannot
 * reach an anonymous caller. `readme` is already top-level and not repeated.
 */
export function publicManifest(input: unknown): Record<string, unknown> {
  const manifest = asManifest(input);
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_MANIFEST_KEYS) {
    const value = asString(manifest[key]);
    if (value !== undefined) out[key] = value;
  }
  const source = manifest.marketplace;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const marketplace: Record<string, unknown> = {};
    for (const key of PUBLIC_MARKETPLACE_KEYS) {
      const value = asString(source[key]);
      if (value !== undefined) marketplace[key] = value;
    }
    const tags = asTags(source.tags);
    if (tags.length > 0) marketplace.tags = tags;
    out.marketplace = marketplace;
  }
  return out;
}

/**
 * The catalog shape both catalogs return. Built field by field from an
 * allowlist — never a spread of the row — so internal columns (`submittedBy`,
 * `installedBy`, `siteId`, `submissionStatus`, `capabilities`) cannot leak.
 */
export function toCatalogExtension(listing: CatalogListing, opts: CatalogProjectionOpts = {}) {
  const row = listing.latest;
  const manifest = asManifest(row.manifest);
  const slug = slugOf(row);
  const category = asString(catalogValue(manifest, 'category')) ?? row.type;
  const tags = asTags(catalogValue(manifest, 'tags'));
  const publisherName =
    asString(catalogValue(manifest, 'publisherName')) ??
    asString(manifest.publisher) ??
    row.publisher ??
    'Unknown publisher';
  const description = asString(catalogValue(manifest, 'description')) ?? `${row.name} extension for LumiBase.`;
  const lastPublishedAt = listing.versions.reduce<Date | null>(
    (acc, v) => (v.publishedAt && (!acc || v.publishedAt > acc) ? v.publishedAt : acc),
    null,
  );
  const totalDownloads = listing.versions.reduce((sum, v) => sum + (v.downloadCount ?? 0), 0);

  return {
    id: row.id,
    slug,
    marketplaceSlug: slug,
    name: asString(catalogValue(manifest, 'name')) ?? row.name,
    description,
    readme: asString(catalogValue(manifest, 'readme')) ?? description,
    category,
    tags,
    publisherName,
    publisher: publisherName,
    latestVersion: row.version,
    version: row.version,
    type: row.type,
    totalDownloads,
    voteCount: opts.voteCount ?? 0,
    /**
     * Trusted source signal driving the "verified" badge: only the persisted
     * `verifiedAt` (set after a real crypto check passed) or the
     * server-derived `isOfficial` (itself only true on a passing check). The
     * mere presence of signature fields proves nothing — a row published under
     * `LUMIBASE_EXT_SIGNATURE_POLICY=warn` keeps them after a FAILED check —
     * so a legacy row without `verifiedAt` reads unverified until republished.
     */
    verified: Boolean(row.verifiedAt || row.isOfficial),
    isOfficial: row.isOfficial ?? false,
    rating: null,
    ratingCount: null,
    versions: listing.versions.map((v) => ({
      id: v.id,
      version: v.version,
      publishedAt: v.publishedAt?.toISOString() ?? null,
      sha256: v.bundleSha256,
    })),
    // Column (set by the deprecate endpoint) wins over the manifest declaration.
    deprecated: asDeprecation(row.deprecated) ?? asDeprecation(manifest.marketplace?.deprecated),
    publishedAt: row.publishedAt?.toISOString() ?? null,
    updatedAt: (lastPublishedAt ?? row.publishedAt)?.toISOString() ?? null,
    repositoryUrl: asString(catalogValue(manifest, 'repositoryUrl')),
    documentationUrl: asString(catalogValue(manifest, 'documentationUrl')),
    licenseType: asString(catalogValue(manifest, 'licenseType')) ?? asString(catalogValue(manifest, 'license')),
    manifest: opts.manifest === 'public' ? publicManifest(row.manifest) : row.manifest,
    bundleUrl: row.bundleUrl,
    bundleSha256: row.bundleSha256,
    signature: row.signature,
    signatureAlg: row.signatureAlg,
    publisherKeyId: row.publisherKeyId,
  };
}

/** Listing-level deprecation notice (`manifest.marketplace.deprecated` shape). */
export interface Deprecation {
  since: string;
  message: string;
  replacedBy?: string;
}

/** Validate a stored/declared deprecation; anything malformed reads as "not deprecated". */
export function asDeprecation(value: unknown): Deprecation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const message = asString(v.message);
  const since = asString(v.since);
  if (!message || !since) return null;
  const replacedBy = asString(v.replacedBy);
  return replacedBy ? { since, message, replacedBy } : { since, message };
}

export type CatalogExtension = ReturnType<typeof toCatalogExtension>;

// ── list query ──────────────────────────────────────────────────────────────

export const CATALOG_SORTS = ['latest', 'name', 'popular'] as const;
export type CatalogSort = (typeof CATALOG_SORTS)[number];

export interface CatalogQuery {
  q?: string;
  category?: string;
  tags?: string[];
  sort?: CatalogSort;
}

/** Filter + sort the projected listings (in memory, like the catalog always has). */
export function filterAndSortCatalog(catalog: CatalogExtension[], query: CatalogQuery): CatalogExtension[] {
  const q = query.q?.trim().toLowerCase() ?? '';
  const category = query.category?.trim().toLowerCase() ?? '';
  const tags = (query.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  let out = catalog;

  if (q) {
    out = out.filter((ext) =>
      [ext.name, ext.description, ext.publisherName, ext.slug, ext.category, ...ext.tags]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }
  if (category) out = out.filter((ext) => ext.category.toLowerCase() === category);
  if (tags.length > 0) {
    out = out.filter((ext) => tags.some((tag) => ext.tags.map((t) => t.toLowerCase()).includes(tag)));
  }

  const sorted = [...out];
  if (query.sort === 'name') {
    sorted.sort((a, b) => a.name.localeCompare(b.name));
  } else if (query.sort === 'popular') {
    sorted.sort((a, b) => b.totalDownloads - a.totalDownloads || b.voteCount - a.voteCount || a.slug.localeCompare(b.slug));
  } else {
    sorted.sort((a, b) => {
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      return bTime - aTime;
    });
  }
  return sorted;
}
