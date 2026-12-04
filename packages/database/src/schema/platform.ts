import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { sites, users } from './core';

/**
 * Cross-cutting platform tables: files & folders (R2-backed), presets
 * (saved list views), translations (UI + content), settings, webhooks,
 * extensions registry.
 */

const id = () => text('id').$defaultFn(() => nanoid()).primaryKey();
const createdAt = () => timestamp('created_at').defaultNow().notNull();
const updatedAt = () => timestamp('updated_at').defaultNow().notNull();

export const folders = pgTable(
  'lumibase_folders',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    parent: text('parent'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteIdx: index('folders_site_idx').on(t.siteId, t.parent),
  }),
);

export const files = pgTable(
  'lumibase_files',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** `r2` | `s3` | external URL provider. */
    storage: text('storage').default('r2').notNull(),
    filenameDisk: text('filename_disk').notNull(),
    filenameDownload: text('filename_download').notNull(),
    mime: text('mime').notNull(),
    filesize: bigint('filesize', { mode: 'number' }).notNull(),
    width: integer('width'),
    height: integer('height'),
    duration: integer('duration'),
    folder: text('folder').references(() => folders.id),
    metadata: jsonb('metadata').default({}).notNull(),
    uploadedBy: text('uploaded_by').references(() => users.id),
    /**
     * Full SHA-256 (hex) of the current binary (#706). Null for rows created
     * before the column existed or whose object was too large to read back at
     * registration — those never match a duplicate check.
     */
    contentHash: text('content_hash'),
    /**
     * Binary revision, bumped by every in-place replace (#703). The id, folder
     * and every reference stay put; only the bytes behind them change. Part of
     * the delivery ETag and of the `?v=` pin, so a replace changes both.
     */
    version: integer('version').default(1).notNull(),
    /**
     * Malware scan state (#707): `skipped` (scanning disabled — the default),
     * `pending`, `clean`, `infected`, `error`. Only `skipped` and `clean` are
     * served by the delivery route.
     */
    scanStatus: text('scan_status').default('skipped').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteIdx: index('files_site_idx').on(t.siteId, t.folder),
    hashIdx: index('files_site_hash_idx').on(t.siteId, t.contentHash),
    /**
     * Stale-pending lookup for the malware-scan sweeper (#707): tiny, since
     * only files awaiting a verdict are in it.
     */
    pendingScanIdx: index('files_pending_scan_idx')
      .on(t.updatedAt)
      .where(sql`${t.scanStatus} = 'pending'`),
  }),
);

/**
 * Previous binaries of a file kept after an in-place replace (#703), so an
 * editor can undo within the retention window. A row is the state the file
 * had *before* the replace that created it; restoring it is itself a replace,
 * so history is never rewritten. Rows past `expires_at` are pruned together
 * with their storage object.
 */
export const fileVersions = pgTable(
  'lumibase_file_versions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    fileId: text('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    filenameDisk: text('filename_disk').notNull(),
    filenameDownload: text('filename_download').notNull(),
    mime: text('mime').notNull(),
    filesize: bigint('filesize', { mode: 'number' }).notNull(),
    width: integer('width'),
    height: integer('height'),
    contentHash: text('content_hash'),
    metadata: jsonb('metadata').default({}).notNull(),
    replacedBy: text('replaced_by'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (t) => ({
    fileIdx: index('file_versions_file_idx').on(t.siteId, t.fileId, t.version),
    expiryIdx: index('file_versions_expiry_idx').on(t.expiresAt),
  }),
);

/**
 * Studio home dashboard layouts (#691). One row per user per site, plus one
 * site default row (`user_id` NULL) that site admins set. `layout` is a
 * `DashboardLayout` (@lumibase/contracts): widgets on a 12-column grid.
 */
export const dashboardLayouts = pgTable(
  'lumibase_dashboard_layouts',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** NULL = the site default layout. */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    layout: jsonb('layout').notNull(),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    /** One layout per user per site. */
    userUnique: uniqueIndex('dashboard_layouts_site_user_unique')
      .on(t.siteId, t.userId)
      .where(sql`${t.userId} is not null`),
    /** One default per site (NULLs are distinct in a plain unique index). */
    siteDefaultUnique: uniqueIndex('dashboard_layouts_site_default_unique')
      .on(t.siteId)
      .where(sql`${t.userId} is null`),
  }),
);

/**
 * One row per presigned upload key (#993). It binds the key to the site and
 * the principal that asked for it, and walks a one-way state machine:
 * `issued` → `uploading` → `uploaded` → `registered`. Only the principal that
 * received the key may register it (no aliasing of a key another file already
 * uses), and once registered the raw signed PUT is refused, so the bytes
 * behind a scanned file record cannot be replaced by replaying the token.
 */
export const uploadClaims = pgTable(
  'lumibase_upload_claims',
  {
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    storageKey: text('storage_key').notNull(),
    /** `user:<id>` or `api_key:<id>`: who may register the key. */
    principal: text('principal').notNull(),
    state: text('state').notNull().default('issued'),
    createdAt: createdAt(),
    /** After this, the key can no longer be registered. */
    expiresAt: timestamp('expires_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.siteId, t.storageKey] }),
    createdIdx: index('upload_claims_created_idx').on(t.siteId, t.createdAt),
  }),
);

/**
 * Video processing state for a file (#871). One row per video file: the
 * deployment's video provider (Cloudflare Stream, Mux, …) transcodes the
 * original into renditions + an HLS manifest and a poster; the row tracks
 * `uploaded → processing → ready | failed` for the file `version` it was
 * submitted for, so a replace re-processes and a stale result is dropped.
 */
export const videoAssets = pgTable(
  'lumibase_video_assets',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    fileId: text('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    /** File version this row processes; a replace resets the row. */
    fileVersion: integer('file_version').notNull(),
    provider: text('provider').notNull(),
    providerAssetId: text('provider_asset_id'),
    /** Provider playback id (Mux) — the asset id doubles as one elsewhere. */
    playbackId: text('playback_id'),
    /** `uploaded` | `processing` | `ready` | `failed` */
    status: text('status').default('uploaded').notNull(),
    error: text('error'),
    attempts: integer('attempts').default(0).notNull(),
    durationMs: integer('duration_ms'),
    width: integer('width'),
    height: integer('height'),
    /** `[{ width, height, bitrate? }]` reported by the provider. */
    renditions: jsonb('renditions').default([]).notNull(),
    signedPlayback: boolean('signed_playback').default(true).notNull(),
    submittedAt: timestamp('submitted_at'),
    readyAt: timestamp('ready_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    fileIdx: uniqueIndex('video_assets_file_idx').on(t.siteId, t.fileId),
    providerIdx: index('video_assets_provider_idx').on(t.provider, t.providerAssetId),
    statusIdx: index('video_assets_status_idx').on(t.status, t.updatedAt).where(sql`${t.status} in ('uploaded', 'processing')`),
  }),
);

/**
 * Resumable (TUS 1.0) upload sessions (#704). One row per in-flight upload:
 * the declared length, how many bytes are durably stored (`offset`), and the
 * storage multipart upload behind it. Bytes land in fixed-size parts; the
 * sub-part remainder of the last PATCH is kept in a tail object until the
 * next PATCH (or completion) so every non-final part has the same size, as
 * R2 requires. On completion the parts are stitched into `storage_key`, a
 * `lumibase_files` row is created and `file_id` points at it.
 */
export const uploadSessions = pgTable(
  'lumibase_upload_sessions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    createdBy: text('created_by'),
    filename: text('filename').notNull(),
    mime: text('mime').notNull(),
    length: bigint('length', { mode: 'number' }).notNull(),
    offset: bigint('offset', { mode: 'number' }).default(0).notNull(),
    storageKey: text('storage_key').notNull(),
    multipartId: text('multipart_id'),
    parts: jsonb('parts').default([]).notNull(),
    tailSize: integer('tail_size').default(0).notNull(),
    folder: text('folder'),
    metadata: jsonb('metadata').default({}).notNull(),
    /** `active` | `completed` | `aborted` */
    status: text('status').default('active').notNull(),
    /** Single-writer lease for a PATCH in progress (parts must not interleave). */
    lockToken: text('lock_token'),
    lockedUntil: timestamp('locked_until'),
    fileId: text('file_id'),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteIdx: index('upload_sessions_site_idx').on(t.siteId, t.status),
    expiryIdx: index('upload_sessions_expiry_idx').on(t.expiresAt).where(sql`${t.status} = 'active'`),
  }),
);

/**
 * Caption and subtitle tracks of a video (#871). A track is itself a file (a
 * WebVTT asset in the library), linked to the video for one locale and kind.
 * Deleting either file removes the link; the caption file is otherwise an
 * ordinary asset (permissions, versions, replace in place).
 */
export const fileCaptions = pgTable(
  'lumibase_file_captions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** The video. */
    fileId: text('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    /** The WebVTT file. */
    captionFileId: text('caption_file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    /** HTML `<track kind>`: `subtitles` | `captions` | `descriptions` | `chapters`. */
    kind: text('kind').default('subtitles').notNull(),
    label: text('label'),
    isDefault: boolean('is_default').default(false).notNull(),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    trackIdx: uniqueIndex('file_captions_track_idx').on(t.siteId, t.fileId, t.locale, t.kind),
    captionFileIdx: index('file_captions_caption_file_idx').on(t.siteId, t.captionFileId),
  }),
);

export const presets = pgTable(
  'lumibase_presets',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Null => default view for the scope; otherwise the bookmark label. */
    bookmark: text('bookmark'),
    collection: text('collection').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    roleId: text('role_id'),
    /** `tabular` | `cards` | `kanban` | `calendar` | `map` */
    layout: text('layout').default('tabular').notNull(),
    layoutQuery: jsonb('layout_query').default({}).notNull(),
    layoutOptions: jsonb('layout_options').default({}).notNull(),
    search: text('search'),
    filter: jsonb('filter').default({}).notNull(),
    icon: text('icon'),
    color: text('color'),
    /** Seconds; 0 disables auto-refresh. */
    refreshInterval: integer('refresh_interval').default(0).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    siteCollectionIdx: index('presets_site_collection_idx').on(t.siteId, t.collection),
    scopeIdx: index('presets_scope_idx').on(t.userId, t.roleId),
  }),
);

export const translations = pgTable(
  'lumibase_translations',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    language: text('language').notNull(),
    /** `ui` | `field` | `content` */
    namespace: text('namespace').notNull(),
    key: text('key').notNull(),
    value: text('value').notNull(),
    /** `missing` | `machine` | `draft` | `review` | `approved` */
    status: text('status').default('approved').notNull(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    unique: uniqueIndex('translations_unique').on(
      t.siteId,
      t.language,
      t.namespace,
      t.key,
    ),
  }),
);

export const settings = pgTable(
  'lumibase_settings',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: jsonb('value').default({}).notNull(),
    /** `site` | `module` */
    scope: text('scope').default('site').notNull(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteKeyUnique: uniqueIndex('settings_site_key_unique').on(t.siteId, t.key),
  }),
);

export const webhooks = pgTable(
  'lumibase_webhooks',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    actions: jsonb('actions').default([]).notNull(),
    collections: jsonb('collections').default([]).notNull(),
    headers: jsonb('headers').default({}).notNull(),
    /** `active` | `inactive` */
    status: text('status').default('active').notNull(),
    secret: text('secret'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteIdx: index('webhooks_site_idx').on(t.siteId, t.status),
  }),
);

export const extensions = pgTable(
  'lumibase_extensions',
  {
    id: id(),
    /** Null = globally available; otherwise scoped to a single site. */
    siteId: text('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    /** Stable extension key used by access targets, import/export, and URLs. */
    key: text('key'),
    name: text('name').notNull(),
    version: text('version').notNull(),
    /** hook | endpoint | operation | interface | display | layout | panel | module */
    type: text('type').notNull(),
    enabled: boolean('enabled').default(false).notNull(),
    /** R2 path of the uploaded bundle. */
    bundleUrl: text('bundle_url').notNull(),
    manifest: jsonb('manifest').default({}).notNull(),
    /** Granted capabilities (subset of those declared in manifest). */
    capabilities: jsonb('capabilities').default([]).notNull(),
    installedBy: text('installed_by').references(() => users.id),
    installedAt: createdAt(),
    // PGA5 — Marketplace fields.
    /** Detached signature over the bundle SHA-256, base64-encoded. */
    signature: text('signature'),
    /** Algorithm used (e.g. `ed25519`, `rsa-pss-sha256`). */
    signatureAlg: text('signature_alg'),
    /** Public key id used to sign — looked up against the marketplace registry. */
    publisherKeyId: text('publisher_key_id'),
    /** Marketplace publisher (organization). */
    publisher: text('publisher'),
    /** Marketplace listing slug, used to build the public detail page URL. */
    marketplaceSlug: text('marketplace_slug'),
    /** When the extension was published to the marketplace (null = unpublished). */
    publishedAt: timestamp('published_at'),
    /** SHA-256 of the bundle for integrity verification at install time. */
    bundleSha256: text('bundle_sha256'),
    /** Cumulative package downloads (increments on the /download endpoint). */
    downloadCount: integer('download_count').default(0).notNull(),
    /**
     * User-submission review state for community-contributed extensions:
     * null = not a submission, `pending` = awaiting review, `approved`,
     * `rejected`. Publishing to the catalog still goes through /publish.
     */
    submissionStatus: text('submission_status'),
    /** User who submitted this extension via the community submit flow. */
    submittedBy: text('submitted_by').references(() => users.id),
    // Signing / auto-install (lumibase-pageview-counter track B).
    /**
     * Server-DERIVED official flag: true only when the name is in the
     * `lumibase-` namespace AND the bundle verified against a key flagged
     * `official`. Never set from a client/manifest claim.
     */
    isOfficial: boolean('is_official').default(false).notNull(),
    /** Install automatically during setup bootstrap / site-create reconcile. */
    autoInstall: boolean('auto_install').default(false).notNull(),
    /** Initial `enabled` value at install time (admin can toggle off after). */
    enabledByDefault: boolean('enabled_by_default').default(false).notNull(),
    /** Timestamp of the last successful signature verification (drives badge). */
    verifiedAt: timestamp('verified_at'),
    // Version lifecycle (#646). Published rows keep `published_at` for good so
    // the (slug, version) unique index, slug ownership and the "never reuse a
    // version number" rule keep holding after a yank or unpublish.
    /** Yanked: hidden from new installs/catalog; existing installs keep running. */
    yankedAt: timestamp('yanked_at'),
    yankedReason: text('yanked_reason'),
    /** Whole listing hidden (soft unpublish). Rows and history are kept. */
    unpublishedAt: timestamp('unpublished_at'),
    /** Listing-level `{ since, message, replacedBy? }`, mirrored on every row of the slug. */
    deprecated: jsonb('deprecated'),
    /**
     * Set when an install-time re-verification (#647) downloaded bytes whose
     * SHA-256 differs from this published row's `bundle_sha256`: the bundle at
     * `bundle_url` was swapped after publish. A flagged row is hidden from the
     * catalog and refused at install until a moderator clears it; a fixed
     * bundle ships as a new version.
     */
    integrityFailedAt: timestamp('integrity_failed_at'),
  },
  (t) => ({
    siteNameIdx: index('extensions_site_name_idx').on(t.siteId, t.name),
    siteKeyIdx: index('extensions_site_key_idx').on(t.siteId, t.key),
    publisherIdx: index('extensions_publisher_idx').on(t.publisher, t.publishedAt),
    marketplaceSlugIdx: index('extensions_marketplace_slug_idx').on(t.marketplaceSlug),
    submissionStatusIdx: index('extensions_submission_status_idx').on(
      t.submissionStatus,
    ),
    /**
     * One published global row per `(marketplace_slug, version)` (#644): a
     * published version is immutable, a fix ships as a new version. Partial so
     * site installs, drafts and pending submissions are unaffected.
     */
    publishedSlugVersionUnique: uniqueIndex('extensions_published_slug_version_unique')
      .on(t.marketplaceSlug, t.version)
      .where(
        sql`${t.siteId} is null and ${t.marketplaceSlug} is not null and ${t.publishedAt} is not null`,
      ),
  }),
);

/**
 * Publisher signing keys registry. Merged with the `MARKETPLACE_PUBLIC_KEYS`
 * env map at verification time, with DB rows overriding env for the `official`
 * and `revoked` flags (a tampered env var cannot mark a key official or
 * un-revoke it). The official LumiBase key is seeded here during setup.
 */
export const publisherKeys = pgTable(
  'lumibase_publisher_keys',
  {
    id: id(),
    /** Stable key id referenced by `extensions.publisher_key_id`. */
    keyId: text('key_id').notNull(),
    /** SPKI PEM public key. */
    publicKeyPem: text('public_key_pem').notNull(),
    /** Human-readable publisher / organization name. */
    publisher: text('publisher').notNull(),
    /** Trusted to sign official `lumibase-*` extensions. */
    official: boolean('official').default(false).notNull(),
    /** Revoked keys always fail verification. */
    revoked: boolean('revoked').default(false).notNull(),
    createdAt: createdAt(),
    // Publisher self-service (#649). Null for operator-seeded keys (setup,
    // SQL), which keep the pre-#649 text-identity ownership rules.
    /** Owning publisher account; set when a member registered the key. */
    publisherId: text('publisher_id').references(() => publishers.id, { onDelete: 'restrict' }),
    /** User who registered the key through the self-service API. */
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at'),
    revokedReason: text('revoked_reason'),
  },
  (t) => ({
    keyIdUnique: uniqueIndex('publisher_keys_key_id_unique').on(t.keyId),
    publisherIdx: index('publisher_keys_publisher_idx').on(t.publisherId),
  }),
);

// ---------------------------------------------------------------------------
// Marketplace publisher accounts (#649, epic #643 M06).
//
// The marketplace catalog is instance-global (catalog rows have
// `site_id IS NULL`), so the publisher tables are global too: a publisher is
// not a tenant of any one site and has no `site_id`. Access is decided by
// `lumibase_publisher_members`, never by the calling site.
// ---------------------------------------------------------------------------

/** A marketplace publisher (person or organization) that owns keys and slugs. */
export const publishers = pgTable('lumibase_publishers', {
  id: id(),
  /** Display name only; ownership never keys on it (renames keep slugs). */
  displayName: text('display_name').notNull(),
  website: text('website'),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Users allowed to act for a publisher. `owner` | `admin` manage; `member` reads. */
export const publisherMembers = pgTable(
  'lumibase_publisher_members',
  {
    id: id(),
    publisherId: text('publisher_id')
      .notNull()
      .references(() => publishers.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').default('member').notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    publisherUserUnique: uniqueIndex('publisher_members_publisher_user_unique').on(t.publisherId, t.userId),
    userIdx: index('publisher_members_user_idx').on(t.userId),
  }),
);

/**
 * A namespace a publisher claims. Slugs `ns` and `ns-*` belong to the
 * publisher once the namespace is `verified` (a moderator decision, audited).
 * Stored lower-case; unique across publishers.
 */
export const publisherNamespaces = pgTable(
  'lumibase_publisher_namespaces',
  {
    id: id(),
    publisherId: text('publisher_id')
      .notNull()
      .references(() => publishers.id, { onDelete: 'cascade' }),
    namespace: text('namespace').notNull(),
    /** `pending` | `verified` | `rejected` */
    status: text('status').default('pending').notNull(),
    /** Existing namespaces this one is confusable with, recorded at claim time for review. */
    similarTo: jsonb('similar_to').default([]).notNull(),
    claimedBy: text('claimed_by').references(() => users.id, { onDelete: 'set null' }),
    verifiedAt: timestamp('verified_at'),
    verifiedBy: text('verified_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => ({
    namespaceUnique: uniqueIndex('publisher_namespaces_namespace_unique').on(t.namespace),
    publisherIdx: index('publisher_namespaces_publisher_idx').on(t.publisherId),
  }),
);

/**
 * Explicit slug ownership. Replaces "first publish wins" for claimed slugs:
 * a claimed slug only accepts versions signed by a key of its publisher.
 * `slug` is stored lower-case and unique, so claims are case-insensitive.
 */
export const marketplaceSlugs = pgTable(
  'lumibase_marketplace_slugs',
  {
    id: id(),
    slug: text('slug').notNull(),
    publisherId: text('publisher_id')
      .notNull()
      .references(() => publishers.id, { onDelete: 'restrict' }),
    namespaceId: text('namespace_id').references(() => publisherNamespaces.id, { onDelete: 'set null' }),
    claimedBy: text('claimed_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => ({
    slugUnique: uniqueIndex('marketplace_slugs_slug_unique').on(t.slug),
    publisherIdx: index('marketplace_slugs_publisher_idx').on(t.publisherId),
  }),
);

/**
 * Marketplace upvotes. One row per (user, marketplace listing); the unique
 * index makes voting idempotent and prevents ballot-stuffing. Votes are keyed
 * by `marketplaceSlug` (not extension row id) so they persist across version
 * bumps of the same listing.
 */
export const extensionVotes = pgTable(
  'lumibase_extension_votes',
  {
    id: id(),
    /** Marketplace listing slug the vote is cast for. */
    marketplaceSlug: text('marketplace_slug').notNull(),
    /** Voter. */
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => ({
    userSlugIdx: uniqueIndex('extension_votes_user_slug_idx').on(
      t.userId,
      t.marketplaceSlug,
    ),
    slugIdx: index('extension_votes_slug_idx').on(t.marketplaceSlug),
  }),
);


// ---------------------------------------------------------------------------
// Email templates + layouts (email-service feature).
// ---------------------------------------------------------------------------

/**
 * Reusable HTML shells for email. A layout's `html` carries a `{{content}}`
 * slot that the render engine (`apps/cms/src/services/email/render.ts`) fills
 * with a template's rendered body, so branding (header/footer/styles) lives in
 * one place and templates stay focused on their message.
 */
export const emailLayouts = pgTable(
  'lumibase_email_layouts',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Stable per-site key (e.g. `default`). */
    key: text('key').notNull(),
    name: text('name').notNull(),
    /** HTML shell containing a `{{content}}` slot. */
    html: text('html').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteKeyUnique: uniqueIndex('email_layouts_site_key_unique').on(t.siteId, t.key),
  }),
);

/**
 * Email templates. Each row is an addressable message (`key`, e.g.
 * `teammate_invite`) with a subject + HTML body, optionally wrapped in an
 * {@link emailLayouts} shell. `variables` declares the placeholder names the
 * body/subject reference, used by the Studio UI for hints and by the render
 * engine for missing-variable warnings.
 */
export const emailTemplates = pgTable(
  'lumibase_email_templates',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Stable per-site key callers send by (e.g. `teammate_invite`). */
    key: text('key').notNull(),
    name: text('name').notNull(),
    /** Optional layout wrapper. */
    layoutId: text('layout_id').references(() => emailLayouts.id, {
      onDelete: 'set null',
    }),
    subject: text('subject').notNull(),
    bodyHtml: text('body_html').notNull(),
    /** Optional explicit text body; derived from HTML when null. */
    bodyText: text('body_text'),
    /** Declared placeholder names (string[]), for UI hints + validation. */
    variables: jsonb('variables').default([]).notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteKeyUnique: uniqueIndex('email_templates_site_key_unique').on(t.siteId, t.key),
  }),
);

// ---------------------------------------------------------------------------
// PGA1 — Translation Memory + MT provider config tables.
// ---------------------------------------------------------------------------

/**
 * Translation Memory entries. Each row is a `(source, target)` pair with
 * a quality score and optional context. Used for fuzzy-match suggestions
 * during translation work and as a corpus to fine-tune MT output.
 */
export const translationMemory = pgTable(
  'lumibase_translation_memory',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    sourceLang: text('source_lang').notNull(),
    targetLang: text('target_lang').notNull(),
    sourceText: text('source_text').notNull(),
    targetText: text('target_text').notNull(),
    /** Optional context tag, e.g. `posts.title` or `glossary`. */
    context: text('context'),
    /** 0–100 quality score (TM matches above ~85 are usually safe to apply). */
    quality: integer('quality').default(100).notNull(),
    /** `human` | `mt` | `imported` */
    source: text('source').default('human').notNull(),
    /** Provider when `source = 'mt'` (e.g. `deepl`, `openai`, `workers-ai`). */
    provider: text('provider'),
    /** Hits — counter increments every time this entry is reused. */
    hits: integer('hits').default(0).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    sitePairIdx: index('tm_site_pair_idx').on(t.siteId, t.sourceLang, t.targetLang),
    contextIdx: index('tm_context_idx').on(t.siteId, t.context),
  }),
);

/**
 * Glossary entries — terminology that must be translated consistently
 * (or kept verbatim). Higher priority than fuzzy TM matches.
 */
export const glossary = pgTable(
  'lumibase_glossary',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    sourceLang: text('source_lang').notNull(),
    targetLang: text('target_lang').notNull(),
    term: text('term').notNull(),
    translation: text('translation').notNull(),
    /** `do-not-translate` | `prefer` | `forbidden` */
    rule: text('rule').default('prefer').notNull(),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => ({
    sitePairIdx: index('glossary_site_pair_idx').on(t.siteId, t.sourceLang, t.targetLang),
    termIdx: index('glossary_term_idx').on(t.siteId, t.term),
  }),
);

/**
 * Web Push subscriptions (push-noti feature). One row per browser/device
 * `PushSubscription` an authenticated Studio user has granted. Stores the
 * W3C Push API endpoint plus the two RFC 8291 keys (`p256dh`, `auth`)
 * needed to encrypt payloads for that endpoint.
 *
 * Multi-tenant: every row carries `site_id` (Strict Rule #2). A single
 * physical browser may hold one subscription per site the user works in,
 * so uniqueness is scoped to `(site_id, endpoint)`. `user_id` is nullable
 * (set-null on user delete) so a stale subscription is cleaned up by the
 * push dispatcher on a 404/410 from the push service rather than by FK.
 */
export const pushSubscriptions = pgTable(
  'lumibase_push_subscriptions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** W3C Push API endpoint URL the push service assigned to this client. */
    endpoint: text('endpoint').notNull(),
    /** Client ECDH P-256 public key, base64url (RFC 8291 `p256dh`). */
    p256dh: text('p256dh').notNull(),
    /** Client auth secret, base64url (RFC 8291 `auth`). */
    auth: text('auth').notNull(),
    /** User-Agent at subscribe time — purely informational for the UI. */
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteEndpointIdx: uniqueIndex('push_subscriptions_site_endpoint_idx').on(t.siteId, t.endpoint),
    siteUserIdx: index('push_subscriptions_site_user_idx').on(t.siteId, t.userId),
  }),
);
