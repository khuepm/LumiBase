---
version: 9
lastUpdated: 2026-12-03T23:08:49.110Z
sourceLang: vi
translatedFrom: vi
sourceHash: ceba4209ff61847c
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-03T23:08:49.110Z
codeVerifiedHash: ceba4209ff61847c
codeVerifiedClaims: 56
---

# Marketplace for Extensions

The LumiBase Marketplace lets you publish and install **digitally signed** extensions (signed bundles). A bundle is verified with SHA-256 + ed25519/RSA-PSS via WebCrypto before it is mounted.

## Tables

`extensions` (see `data-model.md` section 7) gained marketplace columns as of POST-GA5:

| Column | Purpose |
|--------|----------|
| `signature` | Detached signature (base64) over the bundle's SHA-256 |
| `signatureAlg` | Algorithm: `ed25519` or `rsa-pss-sha256` |
| `publisherKeyId` | The key ID used to sign — looked up in the registry |
| `publisher` | Organization/author name |
| `marketplaceSlug` | Slug used to build the public detail URL |
| `publishedAt` | Null when not yet published |
| `bundleSha256` | The bundle's SHA-256 hex, to verify integrity |
| `downloadCount` | Cumulative package downloads (bumped by `/download`) |
| `submissionStatus` | Community submission state: `pending` / `approved` / `rejected` (null = not a submission) |
| `submittedBy` | User who submitted the extension via the community flow |
| `isOfficial` | **Server-derived** official flag: true only when the name is in the `lumibase-` namespace **and** the bundle verifies against a key flagged `official`. Never taken from a client or manifest |
| `autoInstall` | Install automatically during setup bootstrap / site-create reconcile |
| `enabledByDefault` | Initial `enabled` value at install time (an admin can turn it off later) |
| `verifiedAt` | Timestamp of the last successful signature verification (drives the badge) |

`extension_votes` records marketplace upvotes — one row per `(userId, marketplaceSlug)`, enforced by a unique index so voting is idempotent. Votes are keyed by slug so they survive version bumps.

| Column | Purpose |
|--------|----------|
| `marketplaceSlug` | The listing being voted for |
| `userId` | The voter (FK → `users`, cascade delete) |
| `createdAt` | When the vote was cast |

## Public keys registry

Public keys are declared in the `MARKETPLACE_PUBLIC_KEYS` env var as a JSON map:

```json
{
  "lumibase-official-2025": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
  "vendor-acme-2025-01":     "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
}
```

The env map is re-parsed on every key resolution, not cached long-term (can be rotated via an env update + redeploy).

Besides the env var, keys are registered in the `lumibase_publisher_keys` table (unique `keyId`, `publicKeyPem`, `publisher`, `official`, `revoked`). When a `publisherKeyId` is resolved, the DB row takes precedence over env, so a tampered env var can neither mark a key official nor un-revoke it. An env-only key is always third-party (`official: false`, `revoked: false`); a revoked key always fails verification. The official LumiBase key is seeded into this table during setup.

Implementation: `apps/cms/src/services/extension-verifier.ts`.

## API endpoints

```
GET    /api/v1/marketplace/extensions              List published extensions
GET    /api/v1/marketplace/extensions/:slug        Detail (with signature)
GET    /api/v1/marketplace/extensions/:slug/download   Download package (302 → bundle; ?redirect=0 → JSON)
POST   /api/v1/marketplace/extensions/:slug/install    Install into the current site
GET    /api/v1/marketplace/updates                 Available updates for the extensions installed on the current site
POST   /api/v1/marketplace/extensions/:slug/vote       Upvote (auth; idempotent)
DELETE /api/v1/marketplace/extensions/:slug/vote       Remove upvote (auth)
POST   /api/v1/marketplace/publish                 Publish an uploaded (signed) extension
POST   /api/v1/marketplace/submit                  Community-submit an extension for review (auth)
GET    /api/v1/marketplace/submissions?status=     List submissions for moderation (extensions:configure)
POST   /api/v1/marketplace/submissions/:id/review  Approve / reject a submission (extensions:configure)
GET    /api/v1/public/marketplace/extensions[/:slug[/download]]  Anonymous public catalog (opt-in; see Public catalog API)
```

Implementation: `apps/cms/src/routes/marketplace.ts`.

The catalog projection adds three derived fields on top of the stable public
fields: `verified` (true only when the listing has `verifiedAt` — set only after a
real signature check passed at publish/install — or `isOfficial`; carrying a
signature + publisher key id + hash is **not** enough, because a publish under
`LUMIBASE_EXT_SIGNATURE_POLICY=warn` keeps those fields after a failed check, so a
legacy row without `verifiedAt` reads unverified until it is republished — drives
the "Verified" badge and the trusted install path), `voteCount`, and
`hasVoted` (for the authenticated caller). `totalDownloads` now reflects
`downloadCount`.

## Download

`GET /extensions/:slug/download` bumps `downloadCount` on the latest published
version and, by default, `302`-redirects to the signed `bundleUrl` so large
bundles never transit the Worker. Programmatic clients pass `?redirect=0` to get
the bundle metadata (URL, hash, signature, key id, new count) as JSON instead. It
only redirects to an `https:` URL; a legacy row with any other `bundleUrl` →
`409 BUNDLE_URL_NOT_HTTPS`.

## Voting

Any authenticated user can upvote a listing. `POST …/vote` inserts a row with
`ON CONFLICT DO NOTHING` against the unique `(userId, marketplaceSlug)` index, so
repeat votes are no-ops; `DELETE …/vote` retracts it. Both return the fresh
`{ voteCount, hasVoted }`.

## Community submissions

`POST /submit` lets any authenticated user propose an extension for the public
catalog. It validates the payload (name, SemVer `version`, `type`, slug, bundle
URL, optional description/publisher/repo/capabilities), rejects a slug that is
already live in the catalog (`409 SLUG_TAKEN`), and creates a **global,
unpublished** row (`siteId = null`, `publishedAt = null`) with
`submissionStatus = 'pending'` and `submittedBy = <user>`. Because it is
unpublished, it never appears in the public catalog until a moderator approves
it (`/submissions/:id/review`) **and** a signed bundle is published via
`/publish`. Moderation endpoints require the `extensions:configure` permission.

## Verification flow

On `POST /install`:

1. Fetch the bundle from `bundleUrl` (R2/S3/external).
2. Recompute SHA-256 → compare against `bundleSha256`.
3. Look up `publisherKeyId` in `lumibase_publisher_keys`, then in `MARKETPLACE_PUBLIC_KEYS` (see [Public keys registry](#public-keys-registry)).
4. Verify `signature` via `crypto.subtle.verify(algorithm, key, signatureBytes, sha256Bytes)`.
5. On failure → reject the install, do not mount.
6. On success → write the extension to the DB for the current `siteId` with `enabled: false` by default; the admin enables it manually.

## Publish flow

`POST /publish` writes the global catalog as **one row per `(marketplaceSlug, version)`** (`siteId IS NULL`) — publishing a new version never overwrites an old one. The endpoint accepts two body shapes:

- **Package** (CLI/CI, including official `lumibase-*` extensions): `name`, `version` (SemVer), `type`, `marketplaceSlug`, `publisher`, `bundleUrl` (`https://` only), `bundleSha256`, `signature`, `signatureAlg`, `publisherKeyId`, and optional `capabilities`, `manifest.marketplace{description, category, tags, licenseType, repositoryUrl, documentationUrl, readme, pricing}`. The whole `manifest` serializes to at most 128,000 characters. Creates a new row → `201`.
- **Approved submission**: `extensionId` + the signature fields; publishes the existing submission row → `200`.

Rules:

- The signature is verified with `ExtensionVerifierService.verifyByMetadata` **before** any write; `isOfficial` and `verifiedAt` are derived server-side, never taken from the client.
- A published version is **immutable**: same `(slug, version)` + same `bundleSha256` → `200` idempotent (nothing written); a different hash → `409 VERSION_IMMUTABLE` (a fix is a version bump). The partial unique index `extensions_published_slug_version_unique` (migration `0058`) holds the rule when two publish requests race; when that race lands on the submission publish path, the unique violation is also answered `409 VERSION_IMMUTABLE` (not `500`).
- A version number is never reused: a global row that was ever signed for publication (`signature` set) keeps its `(slug, version)` and the slug's ownership even if `published_at` is cleared to `NULL` (tombstone), so the same version cannot be republished with other bytes to repoint a `bundleSha256` pin. `/submit` refuses such a slug too (`409 SLUG_TAKEN`).
- `bundleUrl` must be `https://` (publish and `/submit`); `javascript:`, `file:`, `data:` and `http:` → `400 VALIDATION`. A legacy submission holding a non-HTTPS URL cannot be published.
- Publishing a version lower than latest (a patch for an old major) is allowed and does not change `latestVersion`.
- `lumibase-*` (name or slug) must be signed by an `official` key → otherwise `400 RESERVED_NAMESPACE`. A `revoked` key or a bad signature → `400 SIGNATURE_INVALID`.
- A `pending`/`rejected` submission → `409 NOT_APPROVED`.
- A slug with versions published by another publisher → `403 SLUG_OWNED`. The publisher identity is the registry `publisher` of the signing key (`lumibase_publisher_keys`), so a key rotation within one publisher keeps the slug. Env-only keys (`MARKETPLACE_PUBLIC_KEYS`) carry no publisher of their own and are installed by the instance operator, so all env keys share **one** identity, `operator`: rotating an env key keeps the slug, but two publishers both given env keys cannot fence each other off — give third-party publishers registry keys. Legacy rows without a key compare the `publisher` text (trimmed, case-insensitive). The check runs before signature verification; the `403` only reveals that a slug exists, which the catalog itself lists. Explicit slug ownership replaces this rule in #649.
- `latestVersion` = the highest stable SemVer; a prerelease (`1.1.0-rc.1`) is latest only when the listing has nothing but prereleases. `versions[]` lists `{ id, version, publishedAt, sha256 }` for every version, newest first.
- A prerelease never sends update notifications and never appears in `/updates`.

Only a moderator with the `extensions:configure` permission is allowed (missing → `403 FORBIDDEN`) — the same gate as `/submissions/:id/review`, since publishing writes the shared global catalog every tenant reads.

## Version lifecycle (yank, unpublish, deprecate)

Three publisher actions (#646) change a listing's state **without** breaking sites that already installed it:

```
POST /api/v1/marketplace/extensions/:slug/versions/:version/yank   { reason, disableInstalled? }
POST /api/v1/marketplace/extensions/:slug/unpublish
POST /api/v1/marketplace/extensions/:slug/deprecate                { message, replacedBy? } | { clear: true }
```

Implementation: `apps/cms/src/routes/marketplace-lifecycle.ts`, `apps/cms/src/services/marketplace-lifecycle.ts`. Migration `0059` adds `yanked_at`, `yanked_reason`, `unpublished_at`, `deprecated`.

- **Immutable, version numbers never reused:** yank and unpublish only set a flag; the row keeps its `published_at`, so a used `(slug, version)` can never be published again (`409 VERSION_YANKED`, even with the same hash) and the slug stays with its owner. An unpublished listing accepts no new versions (`409 LISTING_UNPUBLISHED`).
- **Yank** hides *one* version from the catalogs (authenticated and public), `/updates`, new installs and the official reconciler. `latestVersion` is recomputed from the remaining versions; with none left the listing disappears from the catalog (`listingState: "unlisted"`). Repeating a yank is idempotent and never overwrites the first reason. Download counts and votes stay with the slug.
- **Installed sites keep running:** each site's admins are notified "version removed, upgrade to X"; `GET /marketplace/updates` additionally returns `yanked: { reason, yankedAt }` with `latestVersion` = the highest version still published (`null` when none). `disableInstalled: true` (a security yank) forces `enabled=false` on every site running that version and is audited.
- **Unpublish** hides the whole listing, only within `MARKETPLACE_UNPUBLISH_WINDOW_HOURS` (default 72h) of its first publish; later → `409 UNPUBLISH_WINDOW_EXPIRED`, and versions are yanked one by one.
- **Deprecate** attaches `deprecated: { since, message, replacedBy? }` to every row of the slug; the catalog returns a `deprecated` field so Studio/FE can warn (a manifest `marketplace.deprecated` is also read; the column wins). `clear: true` removes the notice.
- **Only the slug owner may change state:** `extensions:configure` **and** an *owner proof* — an Ed25519 signature by a key of the publisher that owns the slug (the same identity rule as `SLUG_OWNED`; `lumibase-*` needs an official key) over the UTF-8 message `lumibase-marketplace-action/v1\n<yank|unpublish|deprecate>\n<slug>\n<version or *>\n<issuedAt ISO>`. The body carries `publisherKeyId`, `signature`, `issuedAt` (at most 5 minutes of skew). Errors: `400 PROOF_EXPIRED`, `403 PROOF_INVALID`, `403 NOT_SLUG_OWNER`, `404 NOT_FOUND`.
- **Audit:** `marketplace_version_yanked`, `marketplace_listing_unpublished`, `marketplace_listing_deprecated`, `marketplace_listing_undeprecated` (uuidv7 id, with slug/version/reason/key).

## Roadmap

- [x] Studio UI marketplace browser (browse + 1-click install).
- [x] Versioning + auto-update notifications.
- [x] Public marketplace site (apps/marketplace) backed by the real catalog API.
- [x] Revenue sharing for commercial extensions: launch is **Free-first**; checkout/payout work is tracked as a separate commercial backlog.

## Public catalog API

An anonymous read-only catalog (#645) for the static FE and the CLI — no `X-Lumi-Site`, no authentication:

```
GET /api/v1/public/marketplace/extensions?q=&category=&tags=&page=&perPage=&sort=
GET /api/v1/public/marketplace/extensions/:slug
GET /api/v1/public/marketplace/extensions/:slug/download?version=&redirect=0
```

Implementation: `apps/cms/src/routes/marketplace-public.ts`, mounted in `apps/cms/src/index.ts` before the tenant/auth chain of `api`.

- **Opt-in:** answers only when `MARKETPLACE_PUBLIC_CATALOG=true`; unset, the route is an ordinary `404`, so a self-hosted instance without marketplace configuration behaves as before.
- **Global data only:** reads rows with `siteId IS NULL` that are published and either a direct publish or an `approved` submission. `pending`/`rejected` submissions and unpublished rows are never exposed. The handler never reads `c.get('auth')`, so a response does not depend on the caller.
- **Projection:** the same shape as the authenticated catalog (including `versions[]`, `voteCount`) without `hasVoted`; no `submittedBy`, `installedBy`, `siteId` or moderation state. `manifest` is **not** the stored (publisher-controlled) manifest but an allowlisted, string-only subset: `name`, `version`, `type`, `description`, `publisher` and `marketplace{description, category, tags, licenseType, license, repositoryUrl, documentationUrl, publisherName}` — unknown keys, `capabilities`, `permissions`, `pricing` and `readme` (already top-level) never appear. The list returns `{ data, meta: { total, page, perPage, totalPages } }` (with top-level copies of `total`/`page`/`perPage`/`totalPages` for clients reading the older shape).
- **Validation:** a slug must match `^[a-z0-9-]+$` (otherwise `400 INVALID_SLUG`); an unknown slug → `404 NOT_FOUND`. `perPage` is capped at 50; a `sort` outside `latest|name|popular`, or a `page`/`perPage` that is not a positive integer → `400 VALIDATION`.
- **Caching:** `Cache-Control: public, max-age=60, stale-while-revalidate=300` and a content `ETag` (a matching `If-None-Match` → `304`). The handler sets the headers, so the Workers and Docker runtimes answer identically. Errors and downloads use `no-store`. Server-side, the projected catalog is kept in `runtime.cache` (key `mkt:public:catalog:v1`, 60-second TTL): the list filters, sorts and pages in memory from it, so however many distinct queries arrive, the listable rows are scanned at most once a minute. Without a cache (or on a cache error) it reads the database.
- **CORS:** no credentials; `Access-Control-Allow-Origin: *` unless `MARKETPLACE_PUBLIC_CORS_ORIGINS` narrows it to an allowlist.
- **Rate limit:** `withMarketplaceCatalogRateLimit` per IP (`LUMIBASE_MARKETPLACE_RATE_LIMIT`, default 300 req/min) → `429 RATE_LIMITED` with `Retry-After`. When the client IP is unknown (Docker without a proxy setting `CF-Connecting-IP`), all such clients share one coarse bucket, `rl:marketplace:no-ip`, with 10× the budget, and a warning is logged once.
- **Download:** `302` to the `bundleUrl` of the latest stable version (or `?version=`), with an `X-Bundle-Sha256` header; `?redirect=0` returns the metadata as JSON. It only redirects to an `https:` URL (otherwise `409 BUNDLE_URL_NOT_HTTPS`). `downloadCount` is incremented atomically, at most once per IP per slug per hour (through `runtime.cache`), never for crawlers/bots, and not at all when the client IP is unknown.
- **`totalDownloads` is a soft metric:** the bot filter is a User-Agent regex any client can dodge, and the counter is a write on GET. Use it as a popularity hint (the `popular` sort), not for trust or ranking-sensitive decisions.

## Public marketplace launch

`apps/marketplace` is a Next.js static export deployed to Cloudflare Pages. It reads catalog data from CMS through:

```
GET /api/v1/public/marketplace/extensions?q=&category=&tags=&page=&perPage=&sort=
GET /api/v1/public/marketplace/extensions/:slug
```

The public catalog response is projected from `extensions.manifest.marketplace` first, then falls back to the existing `extensions` row. Stable public fields include `slug`, `name`, `description`, `readme`, `category`, `tags`, `publisherName`, `latestVersion`, `publishedAt`, `updatedAt`, `licenseType`, `repositoryUrl`, and `documentationUrl`. Existing fields (`marketplaceSlug`, `publisher`, `version`, `type`) remain for Studio compatibility.

Launch checklist:

- Set `MARKETPLACE_PUBLIC_CATALOG=true` on the CMS (and `MARKETPLACE_PUBLIC_CORS_ORIGINS` to restrict origins).
- Set `NEXT_PUBLIC_USE_REAL_API=true`.
- Set `NEXT_PUBLIC_CMS_API_URL` to the production CMS URL.
- Build with `pnpm marketplace:build`.
- Deploy with `pnpm marketplace:deploy` or Cloudflare Pages using `apps/marketplace/out`.
- Smoke test `/`, `/extensions/`, `/categories/seo/`, and `/extensions/<slug>/`.
- Seed listing metadata in `manifest.marketplace` if production rows are missing description/category/tags/license/link data.

## Revenue sharing status

The launch marketplace is free-first. LumiBase does not process paid extension checkout, license entitlement, payout, refund, or tax handling in this phase.

Commercial extensions backlog:

- Pricing fields for extension listings.
- Publisher accounts and payout profile.
- Default percentage-based platform commission.
- License entitlement for paid extension installs.
- Checkout provider integration.
- Revenue ledger, payout lifecycle, and refund lifecycle.

## Versioning & Auto-update

### 1. Versioning Model
To support multiple versions of an extension in the system:
* **Identity:** `marketplaceSlug` represents the unique identity of an extension on the Marketplace (e.g. `custom-analytics`).
* **Version (SemVer):** The `version` column follows Semantic Versioning (e.g. `1.0.0`, `1.1.0`).
* **Global Extensions (Marketplace Registry):** Rows with `siteId IS NULL` store the versions published to the Marketplace. One extension can have multiple global rows representing different versions. The latest version is the stable one with the highest SemVer that has `publishedAt IS NOT NULL` (a prerelease is chosen only when the listing has no stable version). Manual install and the auto-install reconciler always install this version.
* **Installed Extensions (Tenant):** On install, the specific version is copied into the tenant's site (`siteId = activeSiteId`). At any given time a site has at most one active version of that extension.

### 2. Update Check Flow
The system provides an API to check for available updates for the extensions installed on a site:

```
GET /api/v1/marketplace/updates
```

**Algorithm:**
1. Get the list of extensions installed on the current site from the `extensions` table (rows with `siteId = activeSiteId`).
2. For each installed extension, query the `extensions` table for global rows (`siteId IS NULL`) with the same `marketplaceSlug`.
3. Filter the published global versions (`publishedAt IS NOT NULL`), excluding prereleases, whose version number is greater than the current version.
4. Return the list of extensions that have a newer update, including the new `version`, `bundleUrl`, and `manifest`.

### 3. Auto-update Notifications
* **Trigger:** When `POST /api/v1/marketplace/publish` successfully publishes a new extension version (not for a prerelease, nor for an idempotent re-publish).
* **Dispatcher:** The system scans all sites that have that extension installed at an older version.
* **Notification channel:** Sends a security notification of type `marketplace.extension.update_available` to the inbox of the site's administrators (inbox notification) and triggers a notification webhook.
