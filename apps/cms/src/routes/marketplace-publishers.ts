/**
 * Marketplace publisher self-service (#649, epic #643 M06).
 *
 *   POST /api/v1/marketplace/publishers                         create (caller becomes owner)
 *   GET  /api/v1/marketplace/publishers                         publishers the caller belongs to
 *   GET  /api/v1/marketplace/publishers/:id                     detail + members
 *   POST /api/v1/marketplace/publishers/:id/members             add a member (owner)
 *   DELETE /api/v1/marketplace/publishers/:id/members/:userId   remove a member (owner)
 *   GET  /api/v1/marketplace/publishers/:id/keys                signing PUBLIC keys
 *   POST /api/v1/marketplace/publishers/:id/keys                register a public key (+ proof of possession)
 *   POST /api/v1/marketplace/publishers/:id/keys/:keyId/revoke  revoke (irreversible)
 *   GET  /api/v1/marketplace/publishers/:id/namespaces
 *   POST /api/v1/marketplace/publishers/:id/namespaces          claim a namespace (pending)
 *   POST /api/v1/marketplace/publishers/:id/namespaces/:namespace/verify
 *                                                               moderator: verify / reject
 *   GET  /api/v1/marketplace/publishers/:id/slugs
 *   POST /api/v1/marketplace/publishers/:id/slugs               claim a slug in a verified namespace
 *   GET  /api/v1/marketplace/publishers/:id/listings            own listings incl. yanked / unpublished
 *
 * Authorization: every route needs a signed-in user; reads need membership,
 * writes need `owner`/`admin` (member management: `owner`). Namespace
 * verification is a moderator (`extensions:configure`) decision. Non-members
 * get 404, so publisher ids cannot be probed. Every change writes an audit
 * entry (uuidv7 id assigned by AuditLogger).
 *
 * Private keys are never accepted, stored or echoed: see
 * `services/marketplace-publishers.ts`.
 */

import {
  extensions,
  marketplaceSlugs,
  publisherKeys,
  publisherMembers,
  publisherNamespaces,
  publishers,
  users,
} from '@lumibase/database';
import { and, asc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { AuditLogger } from '../modules/audit/logger';
import { ExtensionVerifierService } from '../services/extension-verifier';
import { SLUG_RE, compareSemver, type ExtensionRow } from '../services/marketplace-catalog';
import {
  KEY_ID_RE,
  NAMESPACE_RE,
  canManage,
  checkPublicKeyPem,
  findSimilar,
  isReservedName,
  keyRegistrationMessage,
  namespacesOverlap,
  pemBody,
  slugInNamespace,
  verifyEd25519,
  type PublisherRole,
} from '../services/marketplace-publishers';
import { publisherRoleOf } from '../services/publisher-ownership';
import { errorBody, requireConfigurePermission, validationError } from './marketplace';

export const marketplacePublishersRouter = new Hono<AppEnv>();

type Db = AppEnv['Variables']['db'];

// ── helpers ──────────────────────────────────────────────────────────────────

function userIdOf(c: Context<AppEnv>): string | null {
  return c.get('auth')?.userId ?? null;
}

const UNAUTHENTICATED = errorBody('UNAUTHENTICATED', 'Sign in to manage a publisher.');
const PUBLISHER_NOT_FOUND = errorBody('NOT_FOUND', 'Publisher not found');

async function readJson<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<{ body: T } | { error: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { error: c.json(errorBody('VALIDATION', 'Request body must be JSON.'), 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { error: validationError(c, parsed.error) };
  return { body: parsed.data };
}

/**
 * Resolve `:id` and the caller's role. Non-members see 404 (never 403) so the
 * existence of a publisher id is not revealed. `need` is the minimum role.
 */
async function access(
  c: Context<AppEnv>,
  need: 'member' | 'manage' | 'owner',
): Promise<{ error: Response } | { publisherId: string; role: PublisherRole; userId: string }> {
  const userId = userIdOf(c);
  if (!userId) return { error: c.json(UNAUTHENTICATED, 401) };
  const publisherId = c.req.param('id') ?? '';
  const role = await publisherRoleOf(c.get('db'), publisherId, userId);
  if (!role) return { error: c.json(PUBLISHER_NOT_FOUND, 404) };
  const allowed = need === 'member' || (need === 'manage' ? canManage(role) : role === 'owner');
  if (!allowed) {
    const msg = need === 'owner' ? 'Only a publisher owner may do this.' : 'Only a publisher owner or admin may do this.';
    return { error: c.json(errorBody('FORBIDDEN', msg), 403) };
  }
  return { publisherId, role, userId };
}

async function audit(c: Context<AppEnv>, event: string, metadata: Record<string, unknown>): Promise<void> {
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event,
    actorEmail: c.get('auth')?.email ?? null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata,
  });
}

/** Postgres `unique_violation`, possibly wrapped by the driver. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth++) {
    if ((e as { code?: unknown }).code === '23505') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Public projection of a key row — there is no secret on it, but keep the shape explicit. */
function keyView(k: typeof publisherKeys.$inferSelect) {
  return {
    keyId: k.keyId,
    publicKeyPem: k.publicKeyPem,
    algorithm: 'ed25519' as const,
    official: k.official,
    revoked: k.revoked,
    revokedAt: k.revokedAt,
    revokedReason: k.revokedReason,
    createdAt: k.createdAt,
  };
}

// ── publishers ───────────────────────────────────────────────────────────────

const createPublisherSchema = z.object({
  displayName: z.string().trim().min(2).max(120),
  website: z.string().url().max(2048).refine((u) => u.startsWith('https://'), 'website must be https://').optional(),
});

marketplacePublishersRouter.post('/publishers', async (c) => {
  const userId = userIdOf(c);
  if (!userId) return c.json(UNAUTHENTICATED, 401);
  const parsed = await readJson(c, createPublisherSchema);
  if ('error' in parsed) return parsed.error;
  const db = c.get('db');
  const id = nanoid();
  const [publisher] = await db
    .insert(publishers)
    .values({ id, displayName: parsed.body.displayName, website: parsed.body.website ?? null, createdBy: userId })
    .returning();
  await db.insert(publisherMembers).values({ id: nanoid(), publisherId: id, userId, role: 'owner' });
  await audit(c, 'marketplace_publisher_created', { publisherId: id, displayName: parsed.body.displayName });
  return c.json({ data: { ...publisher, role: 'owner' } }, 201);
});

marketplacePublishersRouter.get('/publishers', async (c) => {
  const userId = userIdOf(c);
  if (!userId) return c.json(UNAUTHENTICATED, 401);
  const rows = await c
    .get('db')
    .select({ publisher: publishers, role: publisherMembers.role })
    .from(publisherMembers)
    .innerJoin(publishers, eq(publishers.id, publisherMembers.publisherId))
    .where(eq(publisherMembers.userId, userId))
    .orderBy(asc(publishers.createdAt));
  return c.json({ data: rows.map((r) => ({ ...r.publisher, role: r.role })) });
});

marketplacePublishersRouter.get('/publishers/:id', async (c) => {
  const a = await access(c, 'member');
  if ('error' in a) return a.error;
  const db = c.get('db');
  const [publisher] = await db.select().from(publishers).where(eq(publishers.id, a.publisherId));
  const members = await db
    .select({ userId: publisherMembers.userId, role: publisherMembers.role, email: users.email, createdAt: publisherMembers.createdAt })
    .from(publisherMembers)
    .innerJoin(users, eq(users.id, publisherMembers.userId))
    .where(eq(publisherMembers.publisherId, a.publisherId));
  return c.json({ data: { ...publisher, role: a.role, members } });
});

// ── members ──────────────────────────────────────────────────────────────────

const addMemberSchema = z.object({
  userId: z.string().min(1).max(100),
  role: z.enum(['owner', 'admin', 'member']).default('member'),
});

marketplacePublishersRouter.post('/publishers/:id/members', async (c) => {
  const a = await access(c, 'owner');
  if ('error' in a) return a.error;
  const parsed = await readJson(c, addMemberSchema);
  if ('error' in parsed) return parsed.error;
  const db = c.get('db');
  const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, parsed.body.userId));
  if (!target) return c.json(errorBody('NOT_FOUND', 'User not found'), 404);
  const [existing] = await db
    .select()
    .from(publisherMembers)
    .where(and(eq(publisherMembers.publisherId, a.publisherId), eq(publisherMembers.userId, target.id)));
  if (existing) {
    if (existing.role === parsed.body.role) return c.json({ data: existing });
    if (existing.role === 'owner' && (await ownerCount(db, a.publisherId)) <= 1) {
      return c.json(errorBody('LAST_OWNER', 'A publisher must keep at least one owner.'), 409);
    }
    const [updated] = await db
      .update(publisherMembers)
      .set({ role: parsed.body.role })
      .where(eq(publisherMembers.id, existing.id))
      .returning();
    await audit(c, 'marketplace_publisher_member_role_changed', {
      publisherId: a.publisherId,
      userId: target.id,
      from: existing.role,
      to: parsed.body.role,
    });
    return c.json({ data: updated });
  }
  const [member] = await db
    .insert(publisherMembers)
    .values({ id: nanoid(), publisherId: a.publisherId, userId: target.id, role: parsed.body.role })
    .returning();
  await audit(c, 'marketplace_publisher_member_added', { publisherId: a.publisherId, userId: target.id, role: parsed.body.role });
  return c.json({ data: member }, 201);
});

async function ownerCount(db: Db, publisherId: string): Promise<number> {
  const rows = await db
    .select({ id: publisherMembers.id })
    .from(publisherMembers)
    .where(and(eq(publisherMembers.publisherId, publisherId), eq(publisherMembers.role, 'owner')));
  return rows.length;
}

marketplacePublishersRouter.delete('/publishers/:id/members/:userId', async (c) => {
  const a = await access(c, 'owner');
  if ('error' in a) return a.error;
  const db = c.get('db');
  const targetId = c.req.param('userId');
  const [existing] = await db
    .select()
    .from(publisherMembers)
    .where(and(eq(publisherMembers.publisherId, a.publisherId), eq(publisherMembers.userId, targetId)));
  if (!existing) return c.json(errorBody('NOT_FOUND', 'Member not found'), 404);
  if (existing.role === 'owner' && (await ownerCount(db, a.publisherId)) <= 1) {
    return c.json(errorBody('LAST_OWNER', 'A publisher must keep at least one owner.'), 409);
  }
  await db.delete(publisherMembers).where(eq(publisherMembers.id, existing.id));
  await audit(c, 'marketplace_publisher_member_removed', { publisherId: a.publisherId, userId: targetId, role: existing.role });
  return c.json({ data: { userId: targetId, removed: true } });
});

// ── signing keys ─────────────────────────────────────────────────────────────

const registerKeySchema = z.object({
  keyId: z.string().regex(KEY_ID_RE, 'keyId must be 3-100 chars of [A-Za-z0-9._-]'),
  publicKeyPem: z.string().min(1).max(4096),
  /** base64 Ed25519 signature over `keyRegistrationMessage(publisherId, keyId)` made with the key's private half. */
  proof: z.string().min(1).max(2048),
});

marketplacePublishersRouter.get('/publishers/:id/keys', async (c) => {
  const a = await access(c, 'member');
  if ('error' in a) return a.error;
  const rows = await c
    .get('db')
    .select()
    .from(publisherKeys)
    .where(eq(publisherKeys.publisherId, a.publisherId))
    .orderBy(asc(publisherKeys.createdAt));
  return c.json({ data: rows.map(keyView) });
});

marketplacePublishersRouter.post('/publishers/:id/keys', async (c) => {
  const a = await access(c, 'manage');
  if ('error' in a) return a.error;
  const parsed = await readJson(c, registerKeySchema);
  if ('error' in parsed) return parsed.error;
  const { keyId, proof } = parsed.body;

  // The private-key refusal runs before anything else touches the text, and
  // the submitted text is never logged, audited or echoed back.
  const pem = await checkPublicKeyPem(parsed.body.publicKeyPem);
  if (!pem.ok) return c.json(errorBody(pem.code, pem.message), 400);
  if (isReservedName(keyId)) {
    return c.json(errorBody('RESERVED_KEY_ID', 'Key ids in the lumibase- namespace or imitating a reserved name are reserved.'), 400);
  }
  if (!(await verifyEd25519(pem.pem, keyRegistrationMessage(a.publisherId, keyId), proof))) {
    return c.json(
      errorBody('PROOF_INVALID', 'proof must be an Ed25519 signature, by this key, over "lumibase-publisher-key/v1\\n<publisherId>\\n<keyId>".'),
      400,
    );
  }

  const db = c.get('db');
  const verifier = new ExtensionVerifierService(db, c.env);
  if (await verifier.resolveKey(keyId)) {
    return c.json(errorBody('KEY_ID_TAKEN', `Key id "${keyId}" is already registered.`), 409);
  }
  // The same key material under another id (any publisher, or the operator's
  // env map) is refused: one public key identifies one signer.
  const body = pemBody(pem.pem);
  const all = await db.select({ pem: publisherKeys.publicKeyPem }).from(publisherKeys);
  const envPems = Object.values(envKeyMap(c));
  if ([...all.map((k) => k.pem), ...envPems].some((p) => pemBody(p) === body)) {
    return c.json(errorBody('KEY_ALREADY_REGISTERED', 'This public key is already registered.'), 409);
  }

  const [publisher] = await db.select({ displayName: publishers.displayName }).from(publishers).where(eq(publishers.id, a.publisherId));
  let row: typeof publisherKeys.$inferSelect | undefined;
  try {
    [row] = await db
      .insert(publisherKeys)
      .values({
        id: nanoid(),
        keyId,
        publicKeyPem: pem.pem,
        publisher: publisher?.displayName ?? a.publisherId,
        // Never self-service: `official` is granted by the operator only.
        official: false,
        revoked: false,
        publisherId: a.publisherId,
        createdBy: a.userId,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) return c.json(errorBody('KEY_ID_TAKEN', `Key id "${keyId}" is already registered.`), 409);
    throw err;
  }
  await audit(c, 'marketplace_publisher_key_registered', { publisherId: a.publisherId, keyId, fingerprint: await fingerprint(body) });
  return c.json({ data: keyView(row!) }, 201);
});

function envKeyMap(c: Context<AppEnv>): Record<string, string> {
  const raw = (c.env as unknown as Record<string, string | undefined> | undefined)?.MARKETPLACE_PUBLIC_KEYS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** SHA-256 of the key's DER, hex, first 16 chars — a stable id for audit entries. */
async function fingerprint(b64: string): Promise<string> {
  const der = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  const digest = await crypto.subtle.digest('SHA-256', der as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

const revokeKeySchema = z.object({ reason: z.string().trim().min(1).max(500) });

marketplacePublishersRouter.post('/publishers/:id/keys/:keyId/revoke', async (c) => {
  const a = await access(c, 'manage');
  if ('error' in a) return a.error;
  const parsed = await readJson(c, revokeKeySchema);
  if ('error' in parsed) return parsed.error;
  const db = c.get('db');
  const keyId = c.req.param('keyId');
  const [key] = await db
    .select()
    .from(publisherKeys)
    .where(and(eq(publisherKeys.keyId, keyId), eq(publisherKeys.publisherId, a.publisherId)));
  if (!key) return c.json(errorBody('NOT_FOUND', 'Key not found'), 404);
  if (key.revoked) return c.json({ data: keyView(key) });
  // Revocation is permanent: a revoked key fails every verification (publish,
  // install, lifecycle proofs). Sites that already installed a version keep
  // running it; new installs need a version re-signed with another key.
  const [updated] = await db
    .update(publisherKeys)
    .set({ revoked: true, revokedAt: new Date(), revokedReason: parsed.body.reason })
    .where(eq(publisherKeys.id, key.id))
    .returning();
  await audit(c, 'marketplace_publisher_key_revoked', { publisherId: a.publisherId, keyId, reason: parsed.body.reason });
  return c.json({ data: keyView(updated!) });
});

// ── namespaces ───────────────────────────────────────────────────────────────

const claimNamespaceSchema = z.object({
  namespace: z
    .string()
    .trim()
    .transform((s) => s.toLowerCase())
    .pipe(z.string().regex(NAMESPACE_RE, 'namespace must be 2-32 chars of [a-z0-9] with single inner hyphens')),
});

marketplacePublishersRouter.get('/publishers/:id/namespaces', async (c) => {
  const a = await access(c, 'member');
  if ('error' in a) return a.error;
  const rows = await c
    .get('db')
    .select()
    .from(publisherNamespaces)
    .where(eq(publisherNamespaces.publisherId, a.publisherId))
    .orderBy(asc(publisherNamespaces.createdAt));
  return c.json({ data: rows });
});

marketplacePublishersRouter.post('/publishers/:id/namespaces', async (c) => {
  const a = await access(c, 'manage');
  if ('error' in a) return a.error;
  const parsed = await readJson(c, claimNamespaceSchema);
  if ('error' in parsed) return parsed.error;
  const ns = parsed.body.namespace;
  if (isReservedName(ns)) return c.json(errorBody('RESERVED_NAME', `"${ns}" is reserved.`), 400);

  const db = c.get('db');
  const claims = await db.select().from(publisherNamespaces);
  const same = claims.find((r) => r.namespace === ns);
  if (same) {
    // A rejected claim stays on record (moderator decision); it is not re-openable here.
    if (same.status === 'rejected') return c.json(errorBody('NAMESPACE_REJECTED', `Namespace "${ns}" was rejected.`), 409);
    if (same.publisherId === a.publisherId) return c.json({ data: same });
    return c.json(errorBody('NAMESPACE_TAKEN', `Namespace "${ns}" is already claimed.`), 409);
  }
  const all = claims.filter((r) => r.status !== 'rejected');
  const overlap = all.find((r) => r.publisherId !== a.publisherId && namespacesOverlap(ns, r.namespace));
  if (overlap) {
    return c.json(errorBody('NAMESPACE_OVERLAP', `"${ns}" overlaps the namespace "${overlap.namespace}" of another publisher.`), 409);
  }
  const others = all.filter((r) => r.publisherId !== a.publisherId).map((r) => r.namespace);
  const matches = findSimilar(ns, others);
  const confusable = matches.find((m) => m.similarity === 'confusable');
  if (confusable) {
    return c.json(errorBody('NAMESPACE_CONFUSABLE', `"${ns}" imitates the namespace "${confusable.name}".`), 409);
  }

  let row: typeof publisherNamespaces.$inferSelect | undefined;
  try {
    [row] = await db
      .insert(publisherNamespaces)
      .values({
        id: nanoid(),
        publisherId: a.publisherId,
        namespace: ns,
        status: 'pending',
        // Near-misses do not block a claim, but are recorded for the moderator.
        similarTo: matches.map((m) => m.name),
        claimedBy: a.userId,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) return c.json(errorBody('NAMESPACE_TAKEN', `Namespace "${ns}" is already claimed.`), 409);
    throw err;
  }
  await audit(c, 'marketplace_publisher_namespace_claimed', { publisherId: a.publisherId, namespace: ns, similarTo: row!.similarTo });
  return c.json({ data: row }, 201);
});

const verifyNamespaceSchema = z.object({ decision: z.enum(['verify', 'reject']) });

/**
 * Moderator decision on a claimed namespace. Verification is not
 * self-service: a namespace fences off every `ns-*` slug, so a human checks
 * the publisher is entitled to the name (and reviews `similarTo`).
 */
marketplacePublishersRouter.post('/publishers/:id/namespaces/:namespace/verify', async (c) => {
  const denied = await requireConfigurePermission(c);
  if (denied) return denied;
  const parsed = await readJson(c, verifyNamespaceSchema);
  if ('error' in parsed) return parsed.error;
  const db = c.get('db');
  const publisherId = c.req.param('id');
  const ns = c.req.param('namespace').toLowerCase();
  const [row] = await db
    .select()
    .from(publisherNamespaces)
    .where(and(eq(publisherNamespaces.publisherId, publisherId), eq(publisherNamespaces.namespace, ns)));
  if (!row) return c.json(errorBody('NOT_FOUND', 'Namespace claim not found'), 404);
  const verify = parsed.body.decision === 'verify';
  const [updated] = await db
    .update(publisherNamespaces)
    .set(
      verify
        ? { status: 'verified', verifiedAt: new Date(), verifiedBy: userIdOf(c) }
        : { status: 'rejected', verifiedAt: null, verifiedBy: userIdOf(c) },
    )
    .where(eq(publisherNamespaces.id, row.id))
    .returning();
  await audit(c, verify ? 'marketplace_publisher_namespace_verified' : 'marketplace_publisher_namespace_rejected', {
    publisherId,
    namespace: ns,
    previousStatus: row.status,
  });
  return c.json({ data: updated });
});

// ── slugs ────────────────────────────────────────────────────────────────────

const claimSlugSchema = z.object({
  slug: z
    .string()
    .trim()
    .max(100)
    .transform((s) => s.toLowerCase())
    .pipe(z.string().regex(SLUG_RE, 'Slug must match ^[a-z0-9-]+$')),
  /** Proceed although the slug is one edit away from another publisher's slug. */
  acknowledgeSimilar: z.boolean().optional(),
});

marketplacePublishersRouter.get('/publishers/:id/slugs', async (c) => {
  const a = await access(c, 'member');
  if ('error' in a) return a.error;
  const rows = await c
    .get('db')
    .select()
    .from(marketplaceSlugs)
    .where(eq(marketplaceSlugs.publisherId, a.publisherId))
    .orderBy(asc(marketplaceSlugs.slug));
  return c.json({ data: rows });
});

marketplacePublishersRouter.post('/publishers/:id/slugs', async (c) => {
  const a = await access(c, 'manage');
  if ('error' in a) return a.error;
  const parsed = await readJson(c, claimSlugSchema);
  if ('error' in parsed) return parsed.error;
  const { slug, acknowledgeSimilar } = parsed.body;
  const db = c.get('db');

  if (isReservedName(slug)) return c.json(errorBody('RESERVED_NAME', `"${slug}" is reserved.`), 400);

  const namespaces = await db
    .select()
    .from(publisherNamespaces)
    .where(and(eq(publisherNamespaces.publisherId, a.publisherId), eq(publisherNamespaces.status, 'verified')));
  const ns = namespaces.find((n) => slugInNamespace(slug, n.namespace));
  if (!ns) {
    return c.json(
      errorBody('NAMESPACE_NOT_VERIFIED', `"${slug}" is not inside a verified namespace of this publisher (ns or ns-*).`),
      403,
    );
  }

  const [claimed] = await db.select().from(marketplaceSlugs).where(eq(marketplaceSlugs.slug, slug));
  if (claimed) {
    if (claimed.publisherId === a.publisherId) return c.json({ data: claimed });
    return c.json(errorBody('SLUG_TAKEN', `Slug "${slug}" is already claimed.`), 409);
  }

  // A slug published before the claim system (first publish wins) can only be
  // claimed by the publisher whose registered key signed its first version.
  const published = await db
    .select({ publisherKeyId: extensions.publisherKeyId, publishedAt: extensions.publishedAt, installedAt: extensions.installedAt })
    .from(extensions)
    .where(and(eq(extensions.marketplaceSlug, slug), isNull(extensions.siteId), isNotNull(extensions.signature)));
  if (published.length > 0) {
    const first = [...published].sort(
      (x, y) => ((x.publishedAt ?? x.installedAt)?.getTime() ?? 0) - ((y.publishedAt ?? y.installedAt)?.getTime() ?? 0),
    )[0]!;
    const own = first.publisherKeyId
      ? await db
          .select({ id: publisherKeys.id })
          .from(publisherKeys)
          .where(and(eq(publisherKeys.keyId, first.publisherKeyId), eq(publisherKeys.publisherId, a.publisherId)))
      : [];
    if (own.length === 0) {
      return c.json(errorBody('SLUG_TAKEN', `Slug "${slug}" is already published by another publisher.`), 409);
    }
  }

  // Typosquat: compare with every slug that is not this publisher's — other
  // publishers' claims and every slug in the global catalog.
  const otherClaims = await db
    .select({ slug: marketplaceSlugs.slug })
    .from(marketplaceSlugs)
    .where(ne(marketplaceSlugs.publisherId, a.publisherId));
  const ownClaims = new Set(
    (await db.select({ slug: marketplaceSlugs.slug }).from(marketplaceSlugs).where(eq(marketplaceSlugs.publisherId, a.publisherId))).map(
      (r) => r.slug,
    ),
  );
  const catalog = await db
    .selectDistinct({ slug: extensions.marketplaceSlug })
    .from(extensions)
    .where(and(isNull(extensions.siteId), isNotNull(extensions.marketplaceSlug), isNotNull(extensions.publishedAt)));
  const others = new Set<string>(otherClaims.map((r) => r.slug));
  for (const r of catalog) if (r.slug && !ownClaims.has(r.slug.toLowerCase())) others.add(r.slug.toLowerCase());
  others.delete(slug);
  const matches = findSimilar(slug, others);
  const confusable = matches.find((m) => m.similarity === 'confusable');
  if (confusable) {
    return c.json(errorBody('SLUG_CONFUSABLE', `"${slug}" imitates the existing slug "${confusable.name}".`), 409);
  }
  if (matches.length > 0 && !acknowledgeSimilar) {
    return c.json(
      {
        errors: [
          {
            code: 'SLUG_TOO_SIMILAR',
            message: `"${slug}" is one edit away from ${matches.map((m) => `"${m.name}"`).join(', ')}. Resend with acknowledgeSimilar: true to claim it anyway.`,
          },
        ],
        meta: { similarTo: matches.map((m) => m.name) },
      },
      409,
    );
  }

  let row: typeof marketplaceSlugs.$inferSelect | undefined;
  try {
    [row] = await db
      .insert(marketplaceSlugs)
      .values({ id: nanoid(), slug, publisherId: a.publisherId, namespaceId: ns.id, claimedBy: a.userId })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) return c.json(errorBody('SLUG_TAKEN', `Slug "${slug}" is already claimed.`), 409);
    throw err;
  }
  await audit(c, 'marketplace_publisher_slug_claimed', {
    publisherId: a.publisherId,
    slug,
    namespace: ns.namespace,
    acknowledgedSimilar: matches.map((m) => m.name),
  });
  return c.json({ data: row }, 201);
});

// ── own listings ─────────────────────────────────────────────────────────────

function versionState(r: ExtensionRow): 'live' | 'yanked' | 'unpublished' | 'integrity_failed' | 'pending' | 'rejected' {
  if (r.unpublishedAt) return 'unpublished';
  if (r.integrityFailedAt) return 'integrity_failed';
  if (r.yankedAt) return 'yanked';
  if (r.submissionStatus === 'rejected') return 'rejected';
  if (!r.publishedAt) return 'pending';
  return 'live';
}

/**
 * Every listing the publisher owns — claimed slugs plus legacy slugs whose
 * versions were signed with its keys — with ALL versions, including yanked,
 * unpublished and integrity-flagged ones the public catalog hides.
 */
marketplacePublishersRouter.get('/publishers/:id/listings', async (c) => {
  const a = await access(c, 'member');
  if ('error' in a) return a.error;
  const db = c.get('db');
  const claims = await db.select({ slug: marketplaceSlugs.slug }).from(marketplaceSlugs).where(eq(marketplaceSlugs.publisherId, a.publisherId));
  const keys = await db.select({ keyId: publisherKeys.keyId }).from(publisherKeys).where(eq(publisherKeys.publisherId, a.publisherId));
  const slugs = new Set(claims.map((r) => r.slug));
  if (keys.length > 0) {
    const signed = await db
      .selectDistinct({ slug: extensions.marketplaceSlug })
      .from(extensions)
      .where(
        and(
          isNull(extensions.siteId),
          isNotNull(extensions.marketplaceSlug),
          inArray(extensions.publisherKeyId, keys.map((k) => k.keyId)),
        ),
      );
    for (const r of signed) if (r.slug) slugs.add(r.slug);
  }
  if (slugs.size === 0) return c.json({ data: [] });

  const rows = await db
    .select()
    .from(extensions)
    .where(and(isNull(extensions.siteId), inArray(extensions.marketplaceSlug, [...slugs])));
  const bySlug = new Map<string, ExtensionRow[]>();
  for (const r of rows) bySlug.set(r.marketplaceSlug!, [...(bySlug.get(r.marketplaceSlug!) ?? []), r]);

  const data = [...slugs].sort().map((slug) => {
    const versions = (bySlug.get(slug) ?? []).sort((x, y) => compareSemver(y.version, x.version));
    const head = versions[0];
    return {
      slug,
      claimed: claims.some((cl) => cl.slug === slug),
      name: head?.name ?? null,
      unpublished: versions.some((v) => v.unpublishedAt),
      deprecated: head?.deprecated ?? null,
      downloadCount: versions.reduce((n, v) => n + v.downloadCount, 0),
      versions: versions.map((v) => ({
        id: v.id,
        version: v.version,
        state: versionState(v),
        publishedAt: v.publishedAt,
        yankedAt: v.yankedAt,
        yankedReason: v.yankedReason,
        publisherKeyId: v.publisherKeyId,
        bundleSha256: v.bundleSha256,
        isOfficial: v.isOfficial,
        verifiedAt: v.verifiedAt,
        downloadCount: v.downloadCount,
      })),
    };
  });
  return c.json({ data });
});
