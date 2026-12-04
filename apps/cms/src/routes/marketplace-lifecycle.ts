/**
 * Marketplace version lifecycle routes (#646, epic #643 M03).
 *
 *   POST /api/v1/marketplace/extensions/:slug/versions/:version/yank
 *   POST /api/v1/marketplace/extensions/:slug/unpublish
 *   POST /api/v1/marketplace/extensions/:slug/deprecate
 *
 * Every call needs `extensions:configure` AND a signed owner proof (see
 * `services/marketplace-lifecycle.ts`): a moderator who is not the slug owner
 * cannot change a listing's state. Each state change writes an audit entry
 * (uuidv7 id, assigned by AuditLogger). Rules and rationale live in the
 * service module header.
 */

import { extensions, notifications, roles, userSites } from '@lumibase/database';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import type { ZodType } from 'zod';
import type { AppEnv } from '../env';
import { AuditLogger } from '../modules/audit/logger';
import { ExtensionVerifierService } from '../services/extension-verifier';
import {
  SEMVER_RE,
  SLUG_RE,
  isListable,
  pickLatestVersion,
  type ExtensionRow,
} from '../services/marketplace-catalog';
import {
  deprecateSchema,
  firstPublishedAt,
  unpublishSchema,
  unpublishWindowMs,
  verifyActionProof,
  withinUnpublishWindow,
  yankSchema,
  type LifecycleAction,
} from '../services/marketplace-lifecycle';
import {
  errorBody,
  isReservedListing,
  publishedRowsForSlug,
  publisherActorFor,
  requireConfigurePermission,
  slugOwnedByOther,
  validationError,
} from './marketplace';

export const marketplaceLifecycleRouter = new Hono<AppEnv>();

type Db = AppEnv['Variables']['db'];

interface Proof {
  publisherKeyId: string;
  signature: string;
  issuedAt: string;
}

/**
 * Shared gate: permission -> body -> slug exists -> proof signature -> slug
 * ownership. Returns the error response, or the parsed body + every
 * published global row of the slug (live, yanked and unpublished alike).
 */
async function gate<T extends Proof>(
  c: Context<AppEnv>,
  action: LifecycleAction,
  version: string | null,
  schema: ZodType<T>,
): Promise<{ error: Response } | { body: T; rows: ExtensionRow[]; slug: string }> {
  // Moderators (`extensions:configure`) or, since #649, an owner/admin of the
  // publisher that claimed the slug, acting with one of its keys. Either way
  // the signed owner proof below is still required.
  const denied = await requireConfigurePermission(c);

  const slug = c.req.param('slug') ?? '';
  if (!SLUG_RE.test(slug)) return { error: denied ?? c.json(errorBody('INVALID_SLUG', 'Invalid slug.'), 400) };
  if (version !== null && !SEMVER_RE.test(version)) {
    return { error: denied ?? c.json(errorBody('VALIDATION', 'Expected SemVer version.'), 400) };
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { error: denied ?? c.json(errorBody('VALIDATION', 'Request body must be JSON.'), 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { error: denied ?? validationError(c, parsed.error) };
  const body = parsed.data;
  if (denied && !(await publisherActorFor(c, body.publisherKeyId, slug))) return { error: denied };

  const db = c.get('db');
  const rows = await publishedRowsForSlug(db, slug);
  if (rows.length === 0) return { error: c.json(errorBody('NOT_FOUND', 'Extension not found'), 404) };

  const verifier = new ExtensionVerifierService(db, c.env);
  const failure = await verifyActionProof(verifier, action, slug, version, body);
  if (failure === 'expired') {
    return { error: c.json(errorBody('PROOF_EXPIRED', 'The signed action proof is outside its validity window.'), 400) };
  }
  if (failure) {
    return { error: c.json(errorBody('PROOF_INVALID', 'The signed action proof did not verify.'), 403) };
  }

  const key = await verifier.resolveKey(body.publisherKeyId);
  const reserved = isReservedListing(rows[0]!.name, slug);
  const notOwner = reserved
    ? !key?.official
    : await slugOwnedByOther(db, verifier, rows, {
        publisherKeyId: body.publisherKeyId,
        publisher: key?.publisher ?? body.publisherKeyId,
      }, slug);
  if (notOwner) {
    return { error: c.json(errorBody('NOT_SLUG_OWNER', `Only the owner of "${slug}" may change its state.`), 403) };
  }
  return { body, rows, slug };
}

async function audit(
  c: Context<AppEnv>,
  event: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event,
    actorEmail: c.get('auth')?.email ?? null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata,
  });
}

/** Notify the admins of each affected site (one admin lookup + one batched insert). */
async function notifySiteAdmins(
  db: Db,
  installs: readonly ExtensionRow[],
  subject: string,
  message: (install: ExtensionRow) => string,
): Promise<void> {
  const siteIds = Array.from(new Set(installs.map((i) => i.siteId!)));
  if (siteIds.length === 0) return;
  const admins = await db
    .select({ userId: userSites.userId, siteId: userSites.siteId })
    .from(userSites)
    .innerJoin(roles, and(eq(roles.id, userSites.roleId), eq(roles.adminAccess, true)))
    .where(inArray(userSites.siteId, siteIds));
  const bySite = new Map<string, string[]>();
  for (const a of admins) bySite.set(a.siteId!, [...(bySite.get(a.siteId!) ?? []), a.userId]);

  const pending = installs.flatMap((install) =>
    (bySite.get(install.siteId!) ?? []).map((recipient) => ({
      siteId: install.siteId!,
      recipient,
      subject,
      message: message(install),
      status: 'unread',
      pushed: false,
    })),
  );
  if (pending.length > 0) await db.insert(notifications).values(pending);
}

// ── yank ─────────────────────────────────────────────────────────────────────
marketplaceLifecycleRouter.post('/extensions/:slug/versions/:version/yank', async (c) => {
  const version = c.req.param('version');
  const g = await gate(c, 'yank', version, yankSchema);
  if ('error' in g) return g.error;
  const { body, rows, slug } = g;
  const db = c.get('db');

  const target = rows.find((r) => r.version === version);
  if (!target) return c.json(errorBody('NOT_FOUND', 'Version not found'), 404);

  const alreadyYanked = Boolean(target.yankedAt);
  let yanked = target;
  if (!alreadyYanked) {
    const updated = await db
      .update(extensions)
      .set({ yankedAt: new Date(), yankedReason: body.reason })
      .where(and(eq(extensions.id, target.id), isNull(extensions.yankedAt)))
      .returning();
    yanked = updated[0] ?? target;
  }

  // Latest is recomputed from what is still listable; none left = the listing
  // is effectively unpublished (it vanishes from every catalog read).
  const remaining = rows.filter((r) => r.id !== target.id && isListable(r));
  const replacement = pickLatestVersion(remaining);

  const installs = await db
    .select()
    .from(extensions)
    .where(and(eq(extensions.marketplaceSlug, slug), eq(extensions.version, version), isNotNull(extensions.siteId)));

  let disabled = 0;
  if (!alreadyYanked && installs.length > 0) {
    if (body.disableInstalled) {
      const ids = installs.filter((i) => i.enabled).map((i) => i.id);
      if (ids.length > 0) await db.update(extensions).set({ enabled: false }).where(inArray(extensions.id, ids));
      disabled = ids.length;
    }
    const upgrade = replacement ? `Upgrade to ${replacement.version}.` : 'No published version remains.';
    await notifySiteAdmins(db, installs, 'Extension Version Removed', (i) =>
      `Version ${version} of extension '${i.name}' was removed by its publisher (${body.reason}). It keeps running on your site${
        body.disableInstalled ? ' but was disabled' : ''
      }. ${upgrade}`,
    );
  }

  if (!alreadyYanked) {
    await audit(c, 'marketplace_version_yanked', {
      slug,
      version,
      reason: body.reason,
      publisherKeyId: body.publisherKeyId,
      disableInstalled: Boolean(body.disableInstalled),
      affectedSites: new Set(installs.map((i) => i.siteId)).size,
      disabledInstalls: disabled,
      latestVersion: replacement?.version ?? null,
    });
  }

  return c.json({
    data: {
      slug,
      version,
      yankedAt: yanked.yankedAt?.toISOString() ?? null,
      reason: yanked.yankedReason ?? body.reason,
      latestVersion: replacement?.version ?? null,
      listingState: replacement ? 'listed' : 'unlisted',
      installs: installs.length,
      disabledInstalls: disabled,
    },
  });
});

// ── unpublish ────────────────────────────────────────────────────────────────
marketplaceLifecycleRouter.post('/extensions/:slug/unpublish', async (c) => {
  const g = await gate(c, 'unpublish', null, unpublishSchema);
  if ('error' in g) return g.error;
  const { body, rows, slug } = g;
  const db = c.get('db');

  if (rows.every((r) => r.unpublishedAt)) {
    return c.json({ data: { slug, listingState: 'unpublished', versions: rows.length } });
  }
  const windowMs = unpublishWindowMs(c.env.MARKETPLACE_UNPUBLISH_WINDOW_HOURS);
  if (!withinUnpublishWindow(firstPublishedAt(rows), windowMs)) {
    return c.json(
      errorBody(
        'UNPUBLISH_WINDOW_EXPIRED',
        `A listing can only be unpublished within ${Math.round(windowMs / 3_600_000)}h of its first publish. Yank the affected versions instead.`,
      ),
      409,
    );
  }

  await db
    .update(extensions)
    .set({ unpublishedAt: new Date() })
    .where(and(eq(extensions.marketplaceSlug, slug), isNull(extensions.siteId), isNotNull(extensions.publishedAt), isNull(extensions.unpublishedAt)));

  await audit(c, 'marketplace_listing_unpublished', {
    slug,
    versions: rows.map((r) => r.version),
    publisherKeyId: body.publisherKeyId,
  });
  return c.json({ data: { slug, listingState: 'unpublished', versions: rows.length } });
});

// ── deprecate ────────────────────────────────────────────────────────────────
marketplaceLifecycleRouter.post('/extensions/:slug/deprecate', async (c) => {
  const g = await gate(c, 'deprecate', null, deprecateSchema);
  if ('error' in g) return g.error;
  const { body, slug } = g;
  const db = c.get('db');

  if (!body.clear && !body.message) {
    return c.json(errorBody('VALIDATION', 'message: a deprecation message is required (or pass clear: true).'), 400);
  }
  const deprecated = body.clear
    ? null
    : {
        since: new Date().toISOString(),
        message: body.message!,
        ...(body.replacedBy ? { replacedBy: body.replacedBy } : {}),
      };

  await db
    .update(extensions)
    .set({ deprecated })
    .where(and(eq(extensions.marketplaceSlug, slug), isNull(extensions.siteId), isNotNull(extensions.publishedAt)));

  await audit(c, body.clear ? 'marketplace_listing_undeprecated' : 'marketplace_listing_deprecated', {
    slug,
    publisherKeyId: body.publisherKeyId,
    ...(deprecated ?? {}),
  });
  return c.json({ data: { slug, deprecated } });
});
