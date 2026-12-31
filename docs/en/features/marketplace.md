---
version: 12
lastUpdated: 2026-12-27T01:31:19.548Z
sourceLang: en
translatedFrom: vi
sourceHash: 61568f4c636b3be9
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-27T01:31:19.548Z
codeVerifiedHash: 724cd8b99cbeef52
codeVerifiedClaims: 36
contentHash: 724cd8b99cbeef52
---

# Marketplace for Extensions

The LumiBase Marketplace lets you publish and install **digitally signed** extensions (signed bundles). A bundle is verified with SHA-256 + ed25519/RSA-PSS via WebCrypto before it is mounted.

## Tables

`extensions` (see `data-model.md` section 7) gained marketplace columns as of POST-GA5:

| Column | Purpose |
|--------|----------|
| `signature` | Detached signature (base64) over the bundle's SHA-256 |
| `signatureAlg` | Algorithm: `ed25519`, `ed25519+ml-dsa-65` (hybrid, see [Hybrid signatures](#hybrid-signatures-post-quantum)) or `rsa-pss-sha256` (recognised, but verification always answers `unsupported-alg`) |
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

### Hybrid signatures (post-quantum)

A publisher key can be a **hybrid key** (ADR-017): `publicKeyPem` holds two `PUBLIC KEY` blocks in one string, one Ed25519 and one ML-DSA-65 (FIPS 204). A bundle signed with a hybrid key carries `signatureAlg` `ed25519+ml-dsa-65` and a `signature` of the form `<base64 Ed25519>.<base64 ML-DSA-65>`; both halves sign the raw bundle bytes and the bundle verifies only when **both** are valid.

```bash
lumibase-ext keygen --key-id vendor-acme-2027-01 --hybrid
lumibase-ext sign --bundle ./dist/index.mjs --key ./keys/vendor-acme-2027-01.key.pem --key-id vendor-acme-2027-01
```

`sign` picks the algorithm from the key file. The algorithm must match the key: a hybrid key only verifies `ed25519+ml-dsa-65` signatures, and an Ed25519-only key only verifies `ed25519` — a mismatch answers `unsupported-alg`. That is what stops someone from cutting off the ML-DSA-65 half and relabelling the rest `ed25519`. Moving a publisher to hybrid signatures means registering a new `keyId` and re-signing the bundles; the old Ed25519 key keeps working until it is revoked.

A hybrid signature is about 4.5 thousand base64 characters and a hybrid public key about 2.8 thousand; both still fit the existing text columns. Implementation: `packages/contracts/src/extensions/hybrid.ts`.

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
GET    /api/v1/marketplace/submissions?status=&published=&page=&perPage=   List submissions for moderation (extensions:configure)
POST   /api/v1/marketplace/submissions/:id/review  Approve / reject a submission (extensions:configure)
```

Implementation: `apps/cms/src/routes/marketplace.ts`.

The catalog projection adds three derived fields on top of the stable public
fields: `verified` (true when the listing has `verifiedAt` — set only after a real
signature check at publish/install — or `isOfficial`; rows published before that
step was recorded fall back to carrying a signature + publisher key id + integrity
hash — drives the "Verified" badge and the trusted install path), `voteCount`, and
`hasVoted` (for the authenticated caller). `totalDownloads` now reflects
`downloadCount`.

## Download

`GET /extensions/:slug/download` bumps `downloadCount` on the latest published
version and, by default, `302`-redirects to the signed `bundleUrl` so large
bundles never transit the Worker. Programmatic clients pass `?redirect=0` to get
the bundle metadata (URL, hash, signature, key id, new count) as JSON instead.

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

Limits of `/submit`: a slug of at most 100 characters, `bundleUrl` and `repositoryUrl` of at most
2048 characters, at most 50 capabilities of at most 100 characters each.

Rules of `/submit` for slugs and counts (checked and written in one transaction, under a lock per account and per slug):

- A published slug only takes a submission from the account that submitted a published version (their own next version); any other account gets `409 SLUG_TAKEN`.
- An unpublished slug for which another account has a `pending` or `approved` submission: `409 SLUG_TAKEN`. A rejected submission frees the slug.
- An account has one unpublished row per slug: submitting the slug again replaces the earlier row (an `approved` or `rejected` one included), sends it back to `pending`, and answers `200` instead of `201`.
- An account has at most 10 unpublished submissions in `pending` or `approved`; the next one answers `429 SUBMISSION_LIMIT` until one is published or rejected.
- An account keeps its 20 newest `rejected` submissions; older ones are deleted on the next submit.

`GET /submissions` answers a page at a time, newest first: `status` is `pending` (the
default), `approved` or `rejected` (any other value answers `400`); `published=false` keeps
only rows that are not published yet, `published=true` only published ones; `page` starts at 1 (at most 10000),
`perPage` defaults to 50 and is capped at 100. The response carries a `meta` with `page`, `perPage`, `total`
and `totalPages`.

## Verification flow

On `POST /install`:

1. Fetch the bundle from `bundleUrl` (R2/S3/external).
2. Recompute SHA-256 → compare against `bundleSha256`.
3. Look up `publisherKeyId` in `lumibase_publisher_keys`, then in `MARKETPLACE_PUBLIC_KEYS` (see [Public keys registry](#public-keys-registry)).
4. Verify `signature` via `crypto.subtle.verify(algorithm, key, signatureBytes, sha256Bytes)`.
5. On failure → reject the install, do not mount: `400 SIGNATURE_INVALID` with the reason, or `400 BUNDLE_UNAVAILABLE` when the bundle could not be downloaded, so the signature was never checked (try again later).
6. On success → write the extension to the DB for the current `siteId` with `enabled: false` by default; the admin enables it manually.

The version installed is the newest published one for the slug. A site holds one copy of an extension: a second install answers `409 ALREADY_INSTALLED`. The unique index `extensions_site_marketplace_slug_uq` on `(site_id, marketplace_slug)` (migration `0096`) guarantees it even when two installs run at the same time.

Migration `0096` adds the index first. With no duplicate installed copies it stops there. Otherwise it deletes the duplicates and then adds the index. Back up the database before running it. For each site and slug one copy stays, the first in this order:

1. An enabled copy before a disabled one.
2. Version, read as `[v]MAJOR.MINOR.PATCH[-prerelease][+build]`: a version of this form before one that is not (for example `latest`, `3.1` or an empty string); then the higher `MAJOR`, `MINOR`, `PATCH` (compared as numbers); then a release before a pre-release with the same three numbers. A leading `v` and the `+build` part are ignored.
3. The newest by `created_at`. This step also decides between two pre-releases with the same three numbers and between versions that are not of the form.
4. The highest `id`.

The copy that stays keeps its own granted capabilities; capabilities granted to the deleted copies are not carried over, grant them again if needed. No row is lost:

- Each deleted extension row is copied whole (column `row`, jsonb) into the table `lumibase_extensions_dedupe_0096` with `kept_id` (the copy that stayed) and `removed_at`.
- `lumibase_agent_tools` rows of a deleted copy: for each tool name the kept copy does not have yet, the newest row is moved to the kept copy. Every other row is moved into the table `lumibase_agent_tools_dedupe_0096` (column `row`), so the kept copy's tool definition stays the effective one.

The two tables are created only when there is a row to copy, only the database owner and `BYPASSRLS` roles can read them, and they can be dropped once reviewed.

The migration runs with a non-superuser owner while `lumibase_extensions` has `FORCE ROW LEVEL SECURITY`: only in that case, and only when there are duplicates, it lifts `FORCE` inside its transaction and puts it back, and holds an `ACCESS EXCLUSIVE` lock on the table until the migration run commits. The migration waits at most 30 seconds for a lock; when the table is busy it stops with an error that says so and changes nothing, run it again.

## Publish flow

`POST /publish` requires:

- An uploaded bundle (URL in R2/S3).
- The exact SHA-256 hex.
- A signature + `publisherKeyId`.
- A unique slug + `publisher` info.

The slug of `/publish` is the slug of the row being published: when the row already has a `marketplaceSlug` and the request sends another, `/publish` answers `409 SLUG_MISMATCH`. A slug that starts with `lumibase-` needs an official signature, the same as a name that starts with `lumibase-`.

A slug belongs to the publisher that published it. Once a slug has a published version, `/publish` answers `409 SLUG_TAKEN` unless the new version comes from the same publisher:

- Published versions with a verified signature: the new signature must verify too, and come from the same `publisherKeyId`, or from the account that submitted a published version (key rotation, including a key declared only in `MARKETPLACE_PUBLIC_KEYS`), or from a non-revoked key with the same `publisher` in `lumibase_publisher_keys`.
- Published versions that were never verified (only with `LUMIBASE_EXT_SIGNATURE_POLICY=warn`): the row being published must have the same `submittedBy`.
- A row without `submittedBy` (written straight into the DB) is published under a held slug only with the holder's key.

The check and the write run in one transaction under a lock per slug, so two rows cannot take a free slug at the same time.

Only a moderator with the `extensions:configure` permission is allowed — the same gate as `/submissions/:id/review`, since publishing writes the shared global catalog every tenant reads.

In Studio, the **Publish extension** dialog lists approved submissions that are not published yet (it reads at most 1000 rows), and fills in the slug, publisher and submitted SHA-256. When there is none, the select is locked with a "No item" entry and a hint below it. Studio has no screen for reviewing submissions yet; use `/submissions/:id/review`.

## Roadmap

- [x] Studio UI marketplace browser (browse + 1-click install).
- [x] Versioning + auto-update notifications.
- [x] Public marketplace site (apps/marketplace) backed by the real catalog API.
- [x] Revenue sharing for commercial extensions: launch is **Free-first**; checkout/payout work is tracked as a separate commercial backlog.

## Public marketplace launch

`apps/marketplace` is a Next.js static export deployed to Cloudflare Pages. It reads catalog data from CMS through:

```
GET /api/v1/marketplace/extensions?q=&category=&tags=&page=&perPage=&sort=
GET /api/v1/marketplace/extensions/:slug
```

The public catalog response is projected from `extensions.manifest.marketplace` first, then falls back to the existing `extensions` row. Stable public fields include `slug`, `name`, `description`, `readme`, `category`, `tags`, `publisherName`, `latestVersion`, `publishedAt`, `updatedAt`, `licenseType`, `repositoryUrl`, and `documentationUrl`. Existing fields (`marketplaceSlug`, `publisher`, `version`, `type`) remain for Studio compatibility.

Launch checklist:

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
* **Global Extensions (Marketplace Registry):** Rows with `siteId IS NULL` store the versions published to the Marketplace. One extension can have multiple global rows representing different versions. The latest version is the one with the highest SemVer that has `publishedAt IS NOT NULL`.
* **Installed Extensions (Tenant):** On install, the specific version is copied into the tenant's site (`siteId = activeSiteId`). At any given time a site has at most one active version of that extension.

### 2. Update Check Flow
The system provides an API to check for available updates for the extensions installed on a site:

```
GET /api/v1/marketplace/updates
```

**Algorithm:**
1. Get the list of extensions installed on the current site from the `extensions` table (rows with `siteId = activeSiteId`).
2. For each installed extension, query the `extensions` table for global rows (`siteId IS NULL`) with the same `marketplaceSlug`.
3. Filter the published global versions (`publishedAt IS NOT NULL`) whose version number is greater than the current version.
4. Return the list of extensions that have a newer update, including the new `version`, `bundleUrl`, and `manifest`.

### 3. Auto-update Notifications
* **Trigger:** When `POST /api/v1/marketplace/publish` successfully publishes a new extension version.
* **Dispatcher:** The system scans all sites that have that extension installed at an older version.
* **Notification channel:** Sends a security notification of type `marketplace.extension.update_available` to the inbox of the site's administrators (inbox notification) and triggers a notification webhook.
