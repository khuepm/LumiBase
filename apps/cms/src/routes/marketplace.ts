/**
 * Marketplace routes — POST-GA5.
 *
 * Discovery + install path for signed extensions (authenticated, tenant
 * scoped). The anonymous read-only catalog lives in `marketplace-public.ts`.
 *
 *   GET  /api/v1/marketplace/extensions             list published extensions
 *   GET  /api/v1/marketplace/extensions/:slug       detail (signature included)
 *   POST /api/v1/marketplace/extensions/:slug/install
 *                                                   install into the active site
 *   POST /api/v1/marketplace/publish                publish one (slug, version)
 *
 * Catalog model (#644): the global catalog holds ONE row per published
 * `(marketplaceSlug, version)` with `site_id IS NULL`. A published version is
 * immutable — re-publishing the same bytes is an idempotent 200, different
 * bytes under the same version are `409 VERSION_IMMUTABLE`. The advertised
 * version of a listing is the highest stable SemVer (prereleases only when the
 * listing has nothing else) — see `services/marketplace-catalog.ts`.
 *
 * Signature verification:
 *   - Extensions ship with a detached signature (`signature`) over the
 *     bundle bytes; `bundleSha256` is checked first. Keys resolve from the
 *     `lumibase_publisher_keys` registry, then `MARKETPLACE_PUBLIC_KEYS`.
 *   - Publish verifies BEFORE any write and derives `isOfficial` server-side;
 *     install re-verifies.
 */

import { extensions, extensionVotes, publisherKeys, userSites, notifications, roles } from "@lumibase/database";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { PermissionService } from "../services/permission-service";
import { ExtensionVerifierService, isIntegrityFailure } from "../services/extension-verifier";
import { flagIntegrityFailure } from "../services/extension-integrity";
import { keyPublisherId, publisherRoleOf, slugClaim, slugControllingPublisher } from "../services/publisher-ownership";
import { canManage } from "../services/marketplace-publishers";
import { AuditLogger } from "../modules/audit/logger";
import {
  CATALOG_SORTS,
  SEMVER_RE,
  SLUG_RE,
  compareSemver,
  filterAndSortCatalog,
  groupListings,
  isHttpsUrl,
  isPrerelease,
  listableWhere,
  pickLatestVersion,
  toCatalogExtension,
  type CatalogSort,
  type ExtensionRow,
} from "../services/marketplace-catalog";

export { compareSemver } from "../services/marketplace-catalog";

export const marketplaceRouter = new Hono<AppEnv>();

// ── helpers ────────────────────────────────────────────────────────────────

export function permissionCtx(c: Context<AppEnv>) {
  const auth = c.get("auth");
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return {
    userId: auth?.userId ?? null,
    siteId: c.get("siteId"),
    roleId: auth?.roleId ?? null,
    user: auth ? { id: auth.userId ?? null, email: auth.email ?? null, roles: auth.roles ?? [], ...(auth.raw ?? {}) } : null,
    ip: c.get("ip") ?? c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? null,
    headers,
    apiKey: auth?.apiKey ?? null,
  };
}

async function requireInstallPermission(c: Context<AppEnv>): Promise<Response | null> {
  const perm = await new PermissionService({
    db: c.get("db"),
    cache: c.get("runtime").cache,
    ctx: permissionCtx(c),
  }).canAccess("extensions", "install");

  if (perm) return null;
  return c.json(
    { errors: [{ code: "FORBIDDEN", message: 'Action "extensions:install" is not allowed.' }] },
    403,
  );
}

function extensionKey(input: { key?: string | null; marketplaceSlug?: string | null; name: string }): string {
  return (input.key ?? input.marketplaceSlug ?? input.name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

type MarketplaceManifest = Record<string, unknown> & {
  name?: string;
  description?: string;
  readme?: string;
  category?: string;
  tags?: unknown;
  publisher?: string;
  marketplace?: Record<string, unknown>;
  repositoryUrl?: string;
  documentationUrl?: string;
  license?: string;
  licenseType?: string;
};

const DEFAULT_PAGE = 1;
const DEFAULT_PER_PAGE = 12;
const MAX_PER_PAGE = 50;

function parsePositiveInt(value: string | undefined, fallback: number, max?: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  const integer = Math.floor(parsed);
  return max ? Math.min(integer, max) : integer;
}

/**
 * Load raw vote rows for the given slugs. Aggregated in JS (consistent with the
 * catalog which already materialises rows in memory) so callers can derive both
 * per-slug counts and the caller's own vote state from a single query.
 */
export async function loadVotes(
  db: AppEnv["Variables"]["db"],
  slugs: string[],
): Promise<Array<{ marketplaceSlug: string; userId: string }>> {
  if (slugs.length === 0) return [];
  const rows = await db
    .select()
    .from(extensionVotes)
    .where(inArray(extensionVotes.marketplaceSlug, slugs));
  return rows.map((r) => ({ marketplaceSlug: r.marketplaceSlug, userId: r.userId }));
}

export function tallyVotes(
  votes: Array<{ marketplaceSlug: string; userId: string }>,
  userId: string | null,
): { counts: Map<string, number>; voted: Set<string> } {
  const counts = new Map<string, number>();
  const voted = new Set<string>();
  for (const v of votes) {
    counts.set(v.marketplaceSlug, (counts.get(v.marketplaceSlug) ?? 0) + 1);
    if (userId && v.userId === userId) voted.add(v.marketplaceSlug);
  }
  return { counts, voted };
}

function currentUserId(c: Context<AppEnv>): string | null {
  return c.get("auth")?.userId ?? null;
}

/** Every listable (published, non-rejected, global) row of one slug. */
async function listableRowsForSlug(db: AppEnv["Variables"]["db"], slug: string): Promise<ExtensionRow[]> {
  return db.select().from(extensions).where(listableWhere(eq(extensions.marketplaceSlug, slug)));
}

function notFound(c: Context<AppEnv>, message = "Extension not found") {
  return c.json({ errors: [{ code: "NOT_FOUND", message }] }, 404);
}

// ── routes ─────────────────────────────────────────────────────────────────

marketplaceRouter.get("/extensions", async (c) => {
  const db = c.get("db");
  const tagQuery = c.req.query("tags") ?? "";
  const sortParam = c.req.query("sort") ?? "latest";
  // The authenticated catalog keeps its historical leniency: an unknown sort
  // falls back to `latest` (the public catalog rejects it with 400).
  const sort: CatalogSort = (CATALOG_SORTS as readonly string[]).includes(sortParam)
    ? (sortParam as CatalogSort)
    : "latest";
  const page = parsePositiveInt(c.req.query("page"), DEFAULT_PAGE);
  const perPage = parsePositiveInt(c.req.query("perPage"), DEFAULT_PER_PAGE, MAX_PER_PAGE);

  const rows = await db.select().from(extensions).where(listableWhere());

  const catalog = filterAndSortCatalog(
    groupListings(rows).map((listing) => toCatalogExtension(listing)),
    {
      q: c.req.query("q"),
      category: c.req.query("category"),
      tags: tagQuery.split(","),
      sort,
    },
  );

  const total = catalog.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const start = (page - 1) * perPage;
  const pageItems = catalog.slice(start, start + perPage);

  // Attach vote metrics only for the current page's listings.
  const votes = await loadVotes(db, pageItems.map((ext) => ext.slug));
  const { counts, voted } = tallyVotes(votes, currentUserId(c));
  const data = pageItems.map((ext) => ({
    ...ext,
    voteCount: counts.get(ext.slug) ?? 0,
    hasVoted: voted.has(ext.slug),
  }));

  return c.json({
    data,
    total,
    page,
    perPage,
    totalPages,
  });
});

marketplaceRouter.get("/extensions/:slug", async (c) => {
  const db = c.get("db");
  const slug = c.req.param("slug");
  const [listing] = groupListings(await listableRowsForSlug(db, slug));
  if (!listing) return notFound(c);

  const votes = await loadVotes(db, [slug]);
  const { counts, voted } = tallyVotes(votes, currentUserId(c));

  return c.json({
    data: {
      ...toCatalogExtension(listing, { voteCount: counts.get(slug) ?? 0 }),
      hasVoted: voted.has(slug),
    },
  });
});

// ── package download ─────────────────────────────────────────────────────────
// "Download package" action. Bumps the download counter and hands back the
// signed bundle location so the client can save it without installing.
marketplaceRouter.get("/extensions/:slug/download", async (c) => {
  const db = c.get("db");
  const slug = c.req.param("slug");

  const row = pickLatestVersion(await listableRowsForSlug(db, slug));
  if (!row) return notFound(c);

  await db
    .update(extensions)
    .set({ downloadCount: (row.downloadCount ?? 0) + 1 })
    .where(eq(extensions.id, row.id));

  // A redirect keeps large bundles off the Worker; `?redirect=0` returns JSON
  // for programmatic clients that want the metadata (hash/signature) too.
  if (c.req.query("redirect") === "0") {
    return c.json({
      data: {
        slug,
        version: row.version,
        bundleUrl: row.bundleUrl,
        bundleSha256: row.bundleSha256,
        signature: row.signature,
        signatureAlg: row.signatureAlg,
        publisherKeyId: row.publisherKeyId,
        downloadCount: (row.downloadCount ?? 0) + 1,
      },
    });
  }
  // Publish refuses non-HTTPS bundle URLs; never redirect to one a legacy row holds.
  if (!isHttpsUrl(row.bundleUrl)) {
    return c.json(errorBody("BUNDLE_URL_NOT_HTTPS", "This version has no HTTPS bundle URL to redirect to."), 409);
  }
  return c.redirect(row.bundleUrl, 302);
});

// ── voting ────────────────────────────────────────────────────────────────────
async function slugIsPublished(
  db: AppEnv["Variables"]["db"],
  slug: string,
): Promise<boolean> {
  const rows = await listableRowsForSlug(db, slug);
  return rows.length > 0;
}

marketplaceRouter.post("/extensions/:slug/vote", async (c) => {
  const userId = currentUserId(c);
  if (!userId)
    return c.json(
      { errors: [{ code: "UNAUTHORIZED", message: "Sign in to vote." }] },
      401,
    );

  const db = c.get("db");
  const slug = c.req.param("slug");

  if (!(await slugIsPublished(db, slug)))
    return c.json(
      { errors: [{ code: "NOT_FOUND", message: "Extension not found" }] },
      404,
    );

  // Idempotent: the unique (user, slug) index absorbs repeat votes.
  await db
    .insert(extensionVotes)
    .values({ id: nanoid(), marketplaceSlug: slug, userId })
    .onConflictDoNothing();

  const votes = await loadVotes(db, [slug]);
  const { counts } = tallyVotes(votes, userId);
  return c.json({ data: { slug, voteCount: counts.get(slug) ?? 0, hasVoted: true } });
});

marketplaceRouter.delete("/extensions/:slug/vote", async (c) => {
  const userId = currentUserId(c);
  if (!userId)
    return c.json(
      { errors: [{ code: "UNAUTHORIZED", message: "Sign in to vote." }] },
      401,
    );

  const db = c.get("db");
  const slug = c.req.param("slug");

  await db
    .delete(extensionVotes)
    .where(
      and(
        eq(extensionVotes.marketplaceSlug, slug),
        eq(extensionVotes.userId, userId),
      ),
    );

  const votes = await loadVotes(db, [slug]);
  const { counts } = tallyVotes(votes, userId);
  return c.json({ data: { slug, voteCount: counts.get(slug) ?? 0, hasVoted: false } });
});

marketplaceRouter.get("/updates", async (c) => {
  const siteId = c.get("siteId");
  const db = c.get("db");

  const installedList = await db
    .select()
    .from(extensions)
    .where(and(eq(extensions.siteId, siteId)));

  const updates: Array<{
    installedId: string;
    name: string;
    currentVersion: string;
    latestVersion: string | null;
    bundleUrl: string | null;
    bundleSha256: string | null;
    /** Set when the installed version was yanked: it keeps running, upgrade advised. */
    yanked?: { reason: string | null; yankedAt: string | null };
  }> = [];

  for (const installed of installedList) {
    const query = installed.marketplaceSlug
      ? eq(extensions.marketplaceSlug, installed.marketplaceSlug)
      : eq(extensions.name, installed.name);

    const globals = await db.select().from(extensions).where(listableWhere(query));

    // A prerelease is never offered as an update (#644): it is installable on
    // purpose only, never pushed at a site running a stable version.
    let latestGlobal = null;
    for (const g of globals) {
      if (isPrerelease(g.version)) continue;
      if (compareSemver(g.version, installed.version) > 0) {
        if (!latestGlobal || compareSemver(g.version, latestGlobal.version) > 0) {
          latestGlobal = g;
        }
      }
    }

    // #646: an installed version the publisher yanked keeps running; surface
    // the notice and suggest the highest version that is still published.
    const [yankedRow] = installed.marketplaceSlug
      ? await db
          .select()
          .from(extensions)
          .where(
            and(
              eq(extensions.marketplaceSlug, installed.marketplaceSlug),
              isNull(extensions.siteId),
              eq(extensions.version, installed.version),
              isNotNull(extensions.yankedAt),
            ),
          )
          .limit(1)
      : [];

    if (yankedRow) {
      const suggested = pickLatestVersion(globals);
      updates.push({
        installedId: installed.id,
        name: installed.name,
        currentVersion: installed.version,
        latestVersion: suggested?.version ?? null,
        bundleUrl: suggested?.bundleUrl ?? null,
        bundleSha256: suggested?.bundleSha256 ?? null,
        yanked: { reason: yankedRow.yankedReason, yankedAt: yankedRow.yankedAt?.toISOString() ?? null },
      });
    } else if (latestGlobal) {
      updates.push({
        installedId: installed.id,
        name: installed.name,
        currentVersion: installed.version,
        latestVersion: latestGlobal.version,
        bundleUrl: latestGlobal.bundleUrl,
        bundleSha256: latestGlobal.bundleSha256,
      });
    }
  }

  return c.json({ data: updates });
});

marketplaceRouter.post("/extensions/:slug/install", async (c) => {
  const denied = await requireInstallPermission(c);
  if (denied) return denied;

  const siteId = c.get("siteId");
  const db = c.get("db");
  const slug = c.req.param("slug");

  // One row per version: install the advertised (latest stable) version, not
  // whichever row the database happens to return first.
  const source = pickLatestVersion(await listableRowsForSlug(db, slug));
  if (!source)
    return c.json(
      { errors: [{ code: "NOT_FOUND", message: "Not found" }] },
      404,
    );

  // Verify the bundle signature (mandatory + fail-closed for official
  // `lumibase-*`; policy-driven for third-party). The verifier fetches the
  // bundle (SSRF-guarded), re-hashes it, resolves the publisher key (DB over
  // env), and derives the official flag server-side.
  const verifier = new ExtensionVerifierService(db, c.env);
  const verdict = await verifier.verifyByMetadata(source.name, {
    bundleUrl: source.bundleUrl,
    bundleSha256: source.bundleSha256,
    signature: source.signature,
    publisherKeyId: source.publisherKeyId,
    signatureAlg: source.signatureAlg,
  });

  // The bundle itself is unusable (#647): a download refused by the fetch
  // policy, or bytes that are not the published bundle. Refused under every
  // signature policy, and nothing is written for the site.
  if (verdict.code) {
    if (isIntegrityFailure(verdict)) await flagIntegrityFailure(db, source.id, source.name, source.version);
    return c.json(
      { errors: [{ code: verdict.code, message: verdict.detail ?? "Bundle could not be verified." }] },
      verdict.status ?? 502,
    );
  }

  const requireSignature =
    ExtensionVerifierService.isReservedName(source.name) ||
    (c.env.LUMIBASE_EXT_SIGNATURE_POLICY ?? "require") !== "warn";

  if (requireSignature && !verdict.ok) {
    return c.json(
      { errors: [{ code: "SIGNATURE_INVALID", message: `Signature check failed: ${verdict.reason}` }] },
      400,
    );
  }
  // A reserved `lumibase-*` name that verifies but is NOT signed by an official
  // key must never be installed as official (namespace squat protection).
  if (ExtensionVerifierService.isReservedName(source.name) && !verdict.isOfficial) {
    return c.json(
      { errors: [{ code: "RESERVED_NAMESPACE", message: "lumibase-* requires an official signature" }] },
      400,
    );
  }

  // Clone the marketplace row into the site's installation row.
  const installed = await db
    .insert(extensions)
    .values({
      siteId,
      key: extensionKey(source),
      name: source.name,
      version: source.version,
      type: source.type,
      enabled: source.enabledByDefault,
      enabledByDefault: source.enabledByDefault,
      autoInstall: source.autoInstall,
      isOfficial: verdict.isOfficial,
      verifiedAt: verdict.ok ? new Date() : null,
      bundleUrl: source.bundleUrl,
      manifest: source.manifest,
      capabilities: [],
      bundleSha256: source.bundleSha256,
      signature: source.signature,
      signatureAlg: source.signatureAlg,
      publisherKeyId: source.publisherKeyId,
      publisher: source.publisher,
      marketplaceSlug: source.marketplaceSlug,
    })
    .returning();

  return c.json({ data: installed[0] }, 201);
});

// ── publish ──────────────────────────────────────────────────────────────────

const slugSchema = z.string().max(100).regex(SLUG_RE, "Slug must match ^[a-z0-9-]+$");
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "Expected a lowercase hex SHA-256");

const signatureFields = {
  marketplaceSlug: slugSchema,
  publisher: z.string().min(1).max(120),
  signature: z.string().min(1),
  signatureAlg: z.enum(["ed25519", "rsa-pss-sha256"]).default("ed25519"),
  publisherKeyId: z.string().min(1),
  bundleSha256: sha256Schema,
};

/**
 * Publish an approved community submission (the row already exists). Field
 * rules are unchanged from before #644: this is the body the stdio MCP
 * `publish_extension` tool posts (pinned by `mcp-rest-body-golden.test.ts`).
 */
export const publishSubmissionSchema = z.object({
  extensionId: z.string(),
  marketplaceSlug: z.string().regex(SLUG_RE),
  publisher: z.string().min(1),
  signature: z.string().min(1),
  signatureAlg: z.enum(["ed25519", "rsa-pss-sha256"]).default("ed25519"),
  publisherKeyId: z.string().min(1),
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const optionalUrl = z.string().url().max(2048).optional();

/**
 * Publish a package straight from its signed bundle (#644). Creates the global
 * `(marketplaceSlug, version)` row — the path a CI job or `lumibase-ext
 * publish` uses, including official `lumibase-*` extensions.
 */
/** Serialized size cap of a published manifest (readme ≤ 100k + headroom). */
export const MANIFEST_MAX_BYTES = 128_000;

/**
 * Bundle URLs are HTTPS only: the public download `302`s to this value and
 * every install fetches it, so `javascript:`, `file:`, `data:` and plain
 * `http:` are refused at write time.
 */
const httpsBundleUrl = z
  .string()
  .url()
  .max(2048)
  .refine(isHttpsUrl, { message: "bundleUrl must be an https:// URL" });

export const publishPackageSchema = z.object({
  name: z.string().min(1).max(120),
  version: z.string().max(64).regex(SEMVER_RE, "Expected SemVer version"),
  type: z.enum(["hook", "endpoint", "operation", "interface", "display", "layout", "panel", "module"]),
  bundleUrl: httpsBundleUrl,
  ...signatureFields,
  capabilities: z.array(z.string().max(120)).max(100).optional(),
  manifest: z
    .object({
      marketplace: z
        .object({
          description: z.string().max(2000).optional(),
          category: z.string().max(60).optional(),
          tags: z.array(z.string().max(40)).max(20).optional(),
          licenseType: z.string().max(60).optional(),
          repositoryUrl: optionalUrl,
          documentationUrl: optionalUrl,
          readme: z.string().max(100_000).optional(),
          /**
           * Listing pricing metadata. Stored verbatim for the pricing model
           * (#659); not interpreted or projected by the catalog yet.
           */
          pricing: z.record(z.string(), z.unknown()).optional(),
        })
        .optional(),
    })
    .passthrough()
    // Unknown keys are kept for the publisher's tooling, but bounded: the
    // readme cap alone would let the rest of the object grow without limit.
    .refine((m) => JSON.stringify(m).length <= MANIFEST_MAX_BYTES, {
      message: `manifest must serialize to at most ${MANIFEST_MAX_BYTES} characters`,
    })
    .optional(),
});

/** Either body shape `POST /marketplace/publish` accepts. */
export const publishSchema = z.union([publishSubmissionSchema, publishPackageSchema]);

type PublishPackage = z.infer<typeof publishPackageSchema>;
type PublishSubmission = z.infer<typeof publishSubmissionSchema>;

export function validationError(c: Context<AppEnv>, error: z.ZodError) {
  return c.json(
    {
      errors: error.issues.map((i) => ({
        code: "VALIDATION",
        message: `${i.path.join(".") || "(root)"}: ${i.message}`,
      })),
    },
    400,
  );
}

export function errorBody(code: string, message: string) {
  return { errors: [{ code, message }] };
}

const VERSION_IMMUTABLE = (slug: string, version: string) =>
  errorBody(
    "VERSION_IMMUTABLE",
    `${slug}@${version} is already published with a different bundle. A published version is immutable — publish a new version.`,
  );

const VERSION_YANKED = (slug: string, version: string) =>
  errorBody(
    "VERSION_YANKED",
    `${slug}@${version} was yanked and its version number cannot be reused — publish a new version.`,
  );

const LISTING_UNPUBLISHED = (slug: string) =>
  errorBody("LISTING_UNPUBLISHED", `Listing "${slug}" was unpublished and accepts no new versions.`);

export function isReservedListing(name: string, slug: string): boolean {
  return ExtensionVerifierService.isReservedName(name) || ExtensionVerifierService.isReservedName(slug);
}

/**
 * Who owns a slug (#644, pending an explicit owner column in #649): the
 * publisher identity of the signing key of its first published version.
 *
 * - Registry key (`lumibase_publisher_keys`): its `publisher`, so a key
 *   rotation within one registry publisher keeps ownership.
 * - Env-only key (`MARKETPLACE_PUBLIC_KEYS`): such keys carry no publisher of
 *   their own and are installed by the instance operator, so they all share
 *   ONE identity, `operator`. Rotating an env key therefore keeps ownership;
 *   the flip side is that two publishers given env keys cannot fence each
 *   other off — give third-party publishers registry keys.
 * - Legacy rows without a key fall back to the stored `publisher` text,
 *   compared trimmed and case-insensitively (best effort until #649).
 *
 * `lumibase-*` is owned by whoever holds an official key and is decided by the
 * namespace check instead. The check runs before signature verification; the
 * 403 only reveals that a slug exists, which the catalog itself lists.
 *
 * Publisher accounts (#649) take precedence: a slug explicitly claimed by a
 * publisher — or an unpublished slug inside a publisher's verified namespace —
 * only accepts keys registered to that publisher, whoever the caller is.
 */
export async function slugOwnedByOther(
  db: AppEnv["Variables"]["db"],
  verifier: ExtensionVerifierService,
  existing: ExtensionRow[],
  incoming: { publisherKeyId: string; publisher: string },
  slug: string,
): Promise<boolean> {
  const controller = await slugControllingPublisher(db, slug, existing.length > 0);
  if (controller) return (await keyPublisherId(db, incoming.publisherKeyId)) !== controller;
  if (existing.length === 0) return false;
  const claimedAt = (r: ExtensionRow) => (r.publishedAt ?? r.installedAt)?.getTime() ?? 0;
  const first = [...existing].sort((a, b) => claimedAt(a) - claimedAt(b))[0]!;
  const incomingId = await keyOwner(db, verifier, incoming.publisherKeyId);
  if (first.publisherKeyId) return (await keyOwner(db, verifier, first.publisherKeyId)) !== incomingId;
  return (first.publisher ?? "").trim().toLowerCase() !== incoming.publisher.trim().toLowerCase();
}

/**
 * Global rows of a slug that are live (`published_at` set) — regardless of
 * moderation. Lifecycle state changes (#646) act on these; publish-time
 * immutability and ownership use {@link claimedRowsForSlug}, which also counts
 * tombstoned rows.
 */
export async function publishedRowsForSlug(db: AppEnv["Variables"]["db"], slug: string): Promise<ExtensionRow[]> {
  return db
    .select()
    .from(extensions)
    .where(and(eq(extensions.marketplaceSlug, slug), isNull(extensions.siteId), isNotNull(extensions.publishedAt)));
}

/** Ownership identity of a signing key — see {@link slugOwnedByOther}. */
async function keyOwner(
  db: AppEnv["Variables"]["db"],
  verifier: ExtensionVerifierService,
  keyId: string,
): Promise<string> {
  const [registered] = await db
    .select({ publisher: publisherKeys.publisher, publisherId: publisherKeys.publisherId })
    .from(publisherKeys)
    .where(eq(publisherKeys.keyId, keyId))
    .limit(1);
  if (registered?.publisherId) return `publisher:${registered.publisherId}`;
  if (registered) return `registry:${registered.publisher.trim().toLowerCase()}`;
  if (await verifier.resolveKey(keyId)) return "operator";
  return `unknown-key:${keyId}`;
}

/**
 * Every global row that has ever claimed a `(slug, version)`: live rows
 * (`published_at` set) AND rows that were signed for publication but are no
 * longer live (`signature` set, `published_at` cleared). The second group is
 * the tombstone: once a version was published its number is never reusable
 * with other bytes, so a pin on `bundleSha256` can never be silently
 * repointed — even if a row is later unpublished by clearing `published_at`.
 * Pending/rejected submissions carry no signature and are not claims.
 */
export async function claimedRowsForSlug(db: AppEnv["Variables"]["db"], slug: string): Promise<ExtensionRow[]> {
  return db
    .select()
    .from(extensions)
    .where(
      and(
        eq(extensions.marketplaceSlug, slug),
        isNull(extensions.siteId),
        or(isNotNull(extensions.publishedAt), isNotNull(extensions.signature)),
      ),
    );
}

/** Postgres `unique_violation` (e.g. the published (slug, version) index under a race). */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    if ((e as { code?: unknown }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Notify the admins of every site running an older install of the listing.
 * Prereleases never notify (#644). One batched admin lookup + one batched
 * insert, however many sites are affected.
 */
async function notifyOutdatedInstalls(db: AppEnv["Variables"]["db"], source: ExtensionRow): Promise<void> {
  if (isPrerelease(source.version)) return;

  const query = source.marketplaceSlug
    ? eq(extensions.marketplaceSlug, source.marketplaceSlug)
    : eq(extensions.name, source.name);

  const installedOutdated = await db
    .select()
    .from(extensions)
    .where(and(query, isNotNull(extensions.siteId)));

  const outdatedExtensions = installedOutdated.filter(
    (installed) => compareSemver(source.version, installed.version) > 0,
  );
  if (outdatedExtensions.length === 0) return;

  const siteIds = Array.from(new Set(outdatedExtensions.map((e) => e.siteId!)));

  // Fetch all admins for all affected sites in a single query
  const admins = await db
    .select({ userId: userSites.userId, siteId: userSites.siteId })
    .from(userSites)
    .innerJoin(roles, and(eq(roles.id, userSites.roleId), eq(roles.adminAccess, true)))
    .where(inArray(userSites.siteId, siteIds));

  // Group admins by siteId for fast lookup
  const adminsBySite = new Map<string, string[]>();
  for (const admin of admins) {
    const list = adminsBySite.get(admin.siteId!) || [];
    list.push(admin.userId);
    adminsBySite.set(admin.siteId!, list);
  }

  // Prepare notifications for all admins
  const pendingNotifications = [];
  for (const installed of outdatedExtensions) {
    const siteAdmins = adminsBySite.get(installed.siteId!) || [];
    for (const adminUserId of siteAdmins) {
      pendingNotifications.push({
        siteId: installed.siteId!,
        recipient: adminUserId,
        subject: "Extension Update Available",
        message: `A new version ${source.version} of extension '${installed.name}' is available. You are currently running ${installed.version}.`,
        status: "unread",
        pushed: false,
      });
    }
  }

  // Insert all notifications in a single batch query
  if (pendingNotifications.length > 0) {
    await db.insert(notifications).values(pendingNotifications);
  }
}

type Verdict = Awaited<ReturnType<ExtensionVerifierService["verifyByMetadata"]>>;

/**
 * The publish-time trust gate, shared by both publish shapes: verify the
 * signature BEFORE anything is written and refuse a reserved `lumibase-*`
 * listing that is not signed by an official key. Returns the error response,
 * or `null` with the verdict to persist.
 */
async function verifyForPublish(
  c: Context<AppEnv>,
  verifier: ExtensionVerifierService,
  input: { name: string; slug: string; bundleUrl: string } & Pick<
    PublishPackage,
    "bundleSha256" | "signature" | "publisherKeyId" | "signatureAlg"
  >,
): Promise<{ error: Response } | { verdict: Verdict }> {
  const verdict = await verifier.verifyByMetadata(input.name, {
    bundleUrl: input.bundleUrl,
    bundleSha256: input.bundleSha256,
    signature: input.signature,
    publisherKeyId: input.publisherKeyId,
    signatureAlg: input.signatureAlg,
  });
  // A bundle the hardened fetch refused, or one whose bytes do not match the
  // submitted SHA-256, is never published, whatever the signature policy.
  if (verdict.code) {
    return {
      error: c.json(errorBody(verdict.code, verdict.detail ?? "Bundle could not be verified."), verdict.status ?? 502),
    };
  }
  const reserved = isReservedListing(input.name, input.slug);
  const requireSignature = reserved || (c.env.LUMIBASE_EXT_SIGNATURE_POLICY ?? "require") !== "warn";

  if (requireSignature && !verdict.ok) {
    return { error: c.json(errorBody("SIGNATURE_INVALID", `Signature check failed: ${verdict.reason}`), 400) };
  }
  // `isOfficial` needs the NAME in the namespace and an official key, so a
  // `lumibase-*` slug under a foreign name is refused here as well.
  if (reserved && !verdict.isOfficial) {
    return { error: c.json(errorBody("RESERVED_NAMESPACE", "lumibase-* requires an official signature"), 400) };
  }
  return { verdict };
}

function buildManifest(input: PublishPackage): MarketplaceManifest {
  const { marketplace, ...rest } = input.manifest ?? {};
  return {
    ...rest,
    name: input.name,
    publisher: input.publisher,
    marketplace: {
      ...(marketplace ?? {}),
      publisherName: input.publisher,
    },
  };
}

/**
 * Publisher self-service authority (#649): the publisher on whose behalf the
 * caller may act for `slug` with signing key `keyId`, or null. Holds only when
 * the key is registered to a publisher, the caller is an owner/admin of it,
 * and that publisher explicitly claimed the slug. Reserved `lumibase-*`
 * listings are never self-service. The signature/proof checks still run.
 */
export async function publisherActorFor(
  c: Context<AppEnv>,
  keyId: string,
  slug: string,
  name: string = slug,
): Promise<string | null> {
  if (isReservedListing(name, slug)) return null;
  const db = c.get("db");
  const publisherId = await keyPublisherId(db, keyId);
  if (!publisherId) return null;
  if (!canManage(await publisherRoleOf(db, publisherId, c.get("auth")?.userId))) return null;
  const claim = await slugClaim(db, slug);
  return claim?.publisherId === publisherId ? publisherId : null;
}

marketplaceRouter.post("/publish", async (c) => {
  // Publishing writes the SHARED global catalog (siteId null) that every tenant
  // reads, so it is a moderator action — gate it like /submissions/review.
  // Without this, any authenticated user with a site membership could publish
  // or overwrite arbitrary global listings and spoof the "verified" badge.
  // The one exception (#649): an owner/admin of a publisher account publishing
  // a package to a slug that publisher claimed, with a key registered to it.
  const denied = await requireConfigurePermission(c);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    if (denied) return denied;
    return c.json(errorBody("VALIDATION", "Request body must be JSON."), 400);
  }

  // The body shape selects the path: `extensionId` publishes an approved
  // submission; anything else is a package publish.
  if (body && typeof body === "object" && "extensionId" in body) {
    if (denied) return denied;
    const parsed = publishSubmissionSchema.safeParse(body);
    if (!parsed.success) return validationError(c, parsed.error);
    return publishSubmission(c, parsed.data);
  }
  const parsed = publishPackageSchema.safeParse(body);
  if (!parsed.success) return denied ?? validationError(c, parsed.error);
  if (!denied) return publishPackage(c, parsed.data);

  const publisherId = await publisherActorFor(c, parsed.data.publisherKeyId, parsed.data.marketplaceSlug, parsed.data.name);
  if (!publisherId) return denied;
  return publishPackage(c, parsed.data, publisherId);
});

async function publishPackage(
  c: Context<AppEnv>,
  input: PublishPackage,
  /** Set when a publisher member (not a moderator) publishes (#649); audited. */
  viaPublisherId?: string,
): Promise<Response> {
  const db = c.get("db");
  const slug = input.marketplaceSlug;
  const verifier = new ExtensionVerifierService(db, c.env);

  const existing = await claimedRowsForSlug(db, slug);

  if (!isReservedListing(input.name, slug) && (await slugOwnedByOther(db, verifier, existing, input, slug))) {
    return c.json(errorBody("SLUG_OWNED", `Slug "${slug}" belongs to another publisher.`), 403);
  }

  // Immutability first: a known version never reaches the signature fetch.
  const sameVersion = existing.find((r) => r.version === input.version);
  if (sameVersion?.yankedAt) return c.json(VERSION_YANKED(slug, input.version), 409);
  if (!sameVersion && existing.some((r) => r.unpublishedAt)) return c.json(LISTING_UNPUBLISHED(slug), 409);
  if (sameVersion) {
    if (sameVersion.bundleSha256 === input.bundleSha256) return c.json({ data: sameVersion }, 200);
    return c.json(VERSION_IMMUTABLE(slug, input.version), 409);
  }

  const gate = await verifyForPublish(c, verifier, { ...input, slug });
  if ("error" in gate) return gate.error;
  const { verdict } = gate;

  const inserted = await db
    .insert(extensions)
    .values({
      id: nanoid(),
      siteId: null,
      key: slug,
      name: input.name,
      version: input.version,
      type: input.type,
      enabled: false,
      bundleUrl: input.bundleUrl,
      manifest: buildManifest(input),
      capabilities: input.capabilities ?? [],
      bundleSha256: input.bundleSha256,
      signature: input.signature,
      signatureAlg: input.signatureAlg,
      publisherKeyId: input.publisherKeyId,
      publisher: input.publisher,
      marketplaceSlug: slug,
      publishedAt: new Date(),
      submissionStatus: null,
      // Server-derived trust signals — never the client's word.
      isOfficial: verdict.isOfficial,
      verifiedAt: verdict.ok ? new Date() : null,
    })
    // The partial unique index on (marketplace_slug, version) for published
    // global rows absorbs a concurrent publish of the same version.
    .onConflictDoNothing()
    .returning();

  const created = inserted[0];
  if (!created) {
    const [winner] = (await claimedRowsForSlug(db, slug)).filter((r) => r.version === input.version);
    if (winner && winner.bundleSha256 === input.bundleSha256) return c.json({ data: winner }, 200);
    return c.json(VERSION_IMMUTABLE(slug, input.version), 409);
  }

  await notifyOutdatedInstalls(db, created);
  if (viaPublisherId) {
    await new AuditLogger({ db, siteId: c.get("siteId") }).write({
      event: "marketplace_publisher_version_published",
      actorEmail: c.get("auth")?.email ?? null,
      ip: c.get("ip") ?? null,
      userAgent: c.get("userAgent") ?? null,
      requestId: c.get("requestId") ?? null,
      metadata: { publisherId: viaPublisherId, slug, version: input.version, keyId: input.publisherKeyId, extensionId: created.id },
    });
  }
  return c.json({ data: created }, 201);
}

async function publishSubmission(c: Context<AppEnv>, input: PublishSubmission): Promise<Response> {
  const db = c.get("db");

  // Load the target global row first: we need its stored bundle + submission
  // state to verify against before trusting any client-supplied signature.
  const [target] = await db
    .select()
    .from(extensions)
    .where(and(eq(extensions.id, input.extensionId), isNull(extensions.siteId)));

  if (!target) return notFound(c);

  // A community submission must clear moderation before it can go live — a
  // moderator cannot publish a `pending`/`rejected` row and skip review.
  // Direct-publish official rows have `submissionStatus` null and are exempt.
  if (target.submissionStatus && target.submissionStatus !== "approved") {
    return c.json(errorBody("NOT_APPROVED", "Submission must be approved before it can be published."), 409);
  }

  const slug = input.marketplaceSlug;
  const verifier = new ExtensionVerifierService(db, c.env);
  const existing = (await claimedRowsForSlug(db, slug)).filter((r) => r.id !== target.id);

  if (!isReservedListing(target.name, slug) && (await slugOwnedByOther(db, verifier, existing, input, slug))) {
    return c.json(errorBody("SLUG_OWNED", `Slug "${slug}" belongs to another publisher.`), 403);
  }

  // Immutability: an already-live row (this one, or another row holding the
  // same slug + version) is never re-signed or re-pointed.
  // A row that carries a signature was published before (tombstone) and is
  // just as immutable as a live one.
  const live = target.publishedAt || target.signature ? target : existing.find((r) => r.version === target.version);
  if (live) {
    if (live.bundleSha256 === input.bundleSha256 && live.marketplaceSlug === slug) {
      return c.json({ data: live });
    }
    return c.json(VERSION_IMMUTABLE(slug, target.version), 409);
  }

  // Rows submitted before bundle URLs were restricted may hold a non-HTTPS URL.
  if (!isHttpsUrl(target.bundleUrl)) {
    return c.json(errorBody("VALIDATION", "bundleUrl: bundleUrl must be an https:// URL"), 400);
  }

  // Verify the supplied signature against the STORED bundle before persisting
  // it (server-derives `isOfficial`; never trusts a client claim). Mirrors the
  // install-time gate: reserved `lumibase-*` must be signed by an official key.
  const gate = await verifyForPublish(c, verifier, {
    name: target.name,
    slug,
    bundleUrl: target.bundleUrl,
    bundleSha256: input.bundleSha256,
    signature: input.signature,
    publisherKeyId: input.publisherKeyId,
    signatureAlg: input.signatureAlg,
  });
  if ("error" in gate) return gate.error;
  const { verdict } = gate;

  let updated: ExtensionRow[];
  try {
    updated = await db
      .update(extensions)
      .set({
        key: slug,
        marketplaceSlug: slug,
        publisher: input.publisher,
        signature: input.signature,
        signatureAlg: input.signatureAlg,
        publisherKeyId: input.publisherKeyId,
        bundleSha256: input.bundleSha256,
        // Server-derived trust signals — drive the "verified" badge, never the
        // client's word.
        isOfficial: verdict.isOfficial,
        verifiedAt: verdict.ok ? new Date() : null,
        publishedAt: new Date(),
      })
      // `published_at IS NULL` keeps the write from re-signing a row another
      // request published in the meantime.
      .where(and(eq(extensions.id, input.extensionId), isNull(extensions.siteId), isNull(extensions.publishedAt)))
      .returning();
  } catch (err) {
    // Another row published the same (slug, version) between the immutability
    // check and this write: the partial unique index refuses it.
    if (isUniqueViolation(err)) return c.json(VERSION_IMMUTABLE(slug, target.version), 409);
    throw err;
  }

  const source = updated[0];
  if (!source) return c.json(VERSION_IMMUTABLE(slug, target.version), 409);

  await notifyOutdatedInstalls(db, source);
  return c.json({ data: source });
}

// ── community submissions ─────────────────────────────────────────────────────
// Any authenticated user can propose an extension for the catalog. The listing
// lands in `submission_status = 'pending'` and unpublished (`publishedAt` null),
// so it never appears in the public catalog until a moderator approves and a
// signed bundle is published via /publish.

export async function requireConfigurePermission(
  c: Context<AppEnv>,
): Promise<Response | null> {
  const perm = await new PermissionService({
    db: c.get("db"),
    cache: c.get("runtime").cache,
    ctx: permissionCtx(c),
  }).canAccess("extensions", "configure");

  if (perm) return null;
  return c.json(
    {
      errors: [
        {
          code: "FORBIDDEN",
          message: 'Action "extensions:configure" is not allowed.',
        },
      ],
    },
    403,
  );
}

const submitSchema = z.object({
  name: z.string().min(1).max(120),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+([-.+][0-9A-Za-z-.]+)?$/, "Expected SemVer version"),
  type: z.enum([
    "hook",
    "endpoint",
    "operation",
    "interface",
    "display",
    "layout",
    "panel",
    "module",
  ]),
  marketplaceSlug: z.string().regex(/^[a-z0-9-]+$/),
  bundleUrl: httpsBundleUrl,
  bundleSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  description: z.string().max(2000).optional(),
  publisher: z.string().min(1).max(120).optional(),
  repositoryUrl: z.string().url().optional(),
  capabilities: z.array(z.string()).max(100).optional(),
});

marketplaceRouter.post("/submit", async (c) => {
  const userId = currentUserId(c);
  if (!userId)
    return c.json(
      { errors: [{ code: "UNAUTHORIZED", message: "Sign in to submit." }] },
      401,
    );

  const db = c.get("db");
  const parsed = submitSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      {
        errors: parsed.error.issues.map((i) => ({
          code: "VALIDATION",
          message: `${i.path.join(".") || "(root)"}: ${i.message}`,
        })),
      },
      400,
    );
  }
  const input = parsed.data;

  // Reserved namespace: community `/submit` is unsigned, so it must never claim
  // a `lumibase-*` name/slug. Official extensions ship via signed `/publish`.
  if (
    ExtensionVerifierService.isReservedName(input.name) ||
    ExtensionVerifierService.isReservedName(input.marketplaceSlug)
  ) {
    return c.json(
      {
        errors: [
          {
            code: "RESERVED_NAMESPACE",
            message: 'The "lumibase-" namespace is reserved for official extensions.',
          },
        ],
      },
      400,
    );
  }

  // Guard the namespace: a slug already live in the public catalog can only be
  // updated by its publisher through /publish, not re-claimed via /submit.
  const existingPublished = await claimedRowsForSlug(db, input.marketplaceSlug);
  if (existingPublished.length > 0)
    return c.json(
      {
        errors: [
          {
            code: "SLUG_TAKEN",
            message: `Slug "${input.marketplaceSlug}" is already published.`,
          },
        ],
      },
      409,
    );

  const manifest: MarketplaceManifest = {
    name: input.name,
    marketplace: {
      description: input.description,
      publisherName: input.publisher,
      repositoryUrl: input.repositoryUrl,
    },
  };

  const submitted = await db
    .insert(extensions)
    .values({
      siteId: null,
      key: input.marketplaceSlug,
      name: input.name,
      version: input.version,
      type: input.type,
      enabled: false,
      bundleUrl: input.bundleUrl,
      manifest,
      capabilities: input.capabilities ?? [],
      bundleSha256: input.bundleSha256 ?? null,
      publisher: input.publisher ?? null,
      marketplaceSlug: input.marketplaceSlug,
      publishedAt: null,
      submissionStatus: "pending",
      submittedBy: userId,
    })
    .returning();

  return c.json({ data: submitted[0] }, 201);
});

// List submissions for moderation (defaults to pending).
marketplaceRouter.get("/submissions", async (c) => {
  const denied = await requireConfigurePermission(c);
  if (denied) return denied;

  const db = c.get("db");
  const status = c.req.query("status") ?? "pending";

  const rows = await db
    .select()
    .from(extensions)
    .where(
      and(isNull(extensions.siteId), eq(extensions.submissionStatus, status)),
    );

  return c.json({ data: rows });
});

const reviewSchema = z.object({
  action: z.enum(["approve", "reject"]),
});

// Moderate a submission. Approving marks it reviewed; publishing to the public
// catalog still requires a signed bundle via /publish.
marketplaceRouter.post("/submissions/:id/review", async (c) => {
  const denied = await requireConfigurePermission(c);
  if (denied) return denied;

  const db = c.get("db");
  const id = c.req.param("id");
  const parsed = reviewSchema.safeParse(await c.req.json());
  if (!parsed.success)
    return c.json(
      {
        errors: parsed.error.issues.map((i) => ({
          code: "VALIDATION",
          message: i.message,
        })),
      },
      400,
    );

  const nextStatus = parsed.data.action === "approve" ? "approved" : "rejected";

  const updated = await db
    .update(extensions)
    .set({ submissionStatus: nextStatus })
    .where(
      and(
        eq(extensions.id, id),
        isNull(extensions.siteId),
        isNotNull(extensions.submissionStatus),
      ),
    )
    .returning();

  if (updated.length === 0)
    return c.json(
      { errors: [{ code: "NOT_FOUND", message: "Submission not found" }] },
      404,
    );

  return c.json({ data: updated[0] });
});
