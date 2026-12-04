/**
 * Reader comments (epic #672 N09, #725).
 *
 * Readers — under the Portal, `/api/v1/portal/comments`:
 *   GET    /?collection=&item=   approved comments (+ the member's own held ones)
 *   POST   /                     post (member session; anyone with a name when `access = 'open'`)
 *   PATCH  /:id                  author edits within the edit window
 *   DELETE /:id                  author deletes
 *
 * Every reader call first asks the permission engine whether the caller may
 * read the item (`ItemService.detail` as that caller): a comment thread never
 * outlives, or leaks, content the reader cannot see — tier-gated posts stay
 * tier-gated. An anonymous reader is the site's `public` role, so a site
 * without public access has member-only threads.
 *
 * Staff — `/api/v1/comments` (site admin):
 *   GET  /?status=&collection=&before=   moderation queue + counts
 *   POST /moderate                       `{ ids, status }`
 *   DELETE /:id
 *   GET/PUT /settings
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { collections } from '@lumibase/database';
import type { AppEnv, AuthPrincipal } from '../../env';
import { requireSiteAdmin } from '../../middleware/site-admin';
import { resolvePublicRoleIdCached } from '../../services/auth/public-role';
import { itemServiceForRequest } from '../../services/item-service-factory';
import { AuditLogger } from '../audit/logger';
import { checkAuthFlowRate } from '../auth/registration-guard';
import { extractClientIp } from '../login-guard/ip-extract';
import { MemberError, cappedJson, memberErrorResponse } from '../members/errors';
import { memberForUser } from '../members/portal';
import {
  COMMENT_STATUSES,
  CommentService,
  commentCreateSchema,
  commentEditSchema,
  commentSettingsSchema,
  hashClientIp,
} from './service';

type C = Context<AppEnv>;

const POST_RATE = { maxPerWindow: 10, windowSeconds: 600 } as const;
/** A comment body is at most 5,000 characters; the JSON is capped while streaming. */
const COMMENT_BODY_BYTES = 64 * 1024;

function h(fn: (c: C) => Promise<Response>) {
  return async (c: C) => {
    try {
      return await fn(c);
    } catch (err) {
      return memberErrorResponse(c, err);
    }
  };
}

const service = (c: C) => new CommentService({ db: c.get('db'), siteId: c.get('siteId') });

async function collectionId(c: C, name: string): Promise<string> {
  const [row] = await c
    .get('db')
    .select({ id: collections.id })
    .from(collections)
    .where(and(eq(collections.siteId, c.get('siteId')), eq(collections.name, name)))
    .limit(1);
  if (!row) throw new MemberError('NOT_FOUND', 404, 'Item not found.');
  return row.id;
}

/**
 * The caller as a reader: a session, or — with no credential at all — the
 * site's `public` role. `null` when the site has no public access.
 */
async function readerPrincipal(c: C): Promise<AuthPrincipal | null> {
  const auth = c.get('auth');
  if (auth) return auth;
  const roleId = await resolvePublicRoleIdCached(c.get('db'), c.get('siteId'), c.get('runtime')?.cache);
  if (!roleId) return null;
  const principal: AuthPrincipal = { type: 'anonymous', roleId, roles: [roleId], raw: { anonymous: true } };
  c.set('auth', principal);
  return principal;
}

/** 404 unless the caller may read the item, exactly like `GET /items/:collection/:id`. */
async function assertReadable(c: C, collection: string, itemId: string): Promise<void> {
  if (!(await readerPrincipal(c))) throw new MemberError('UNAUTHENTICATED', 401, 'Sign in as a member to read comments.');
  const item = await itemServiceForRequest(c).detail(collection, itemId).catch(() => null);
  if (!item) throw new MemberError('NOT_FOUND', 404, 'Item not found.');
}

/** The member behind a session, or `null` for anonymous / staff-less callers. */
async function viewerMember(c: C) {
  const auth = c.get('auth');
  if (!auth?.userId || auth.type === 'api_key' || auth.type === 'anonymous') return null;
  try {
    const { row } = await memberForUser({ db: c.get('db'), siteId: c.get('siteId') }, auth.userId);
    return row;
  } catch {
    return null;
  }
}

function secret(c: C): string {
  return c.env?.JWT_SECRET || (typeof process !== 'undefined' ? process.env.JWT_SECRET ?? '' : '');
}

// ── Readers ───────────────────────────────────────────────────────────────

export const portalCommentsRouter = new Hono<AppEnv>();

portalCommentsRouter.get(
  '/',
  h(async (c) => {
    const collection = c.req.query('collection') ?? '';
    const itemId = c.req.query('item') ?? '';
    const svc = service(c);
    await svc.openOn(collection);
    await assertReadable(c, collection, itemId);
    const member = await viewerMember(c);
    const data = await svc.list(await collectionId(c, collection), itemId, member?.id ?? null, {
      after: c.req.query('after') || undefined,
    });
    return c.json({ data });
  }),
);

portalCommentsRouter.post(
  '/',
  h(async (c) => {
    const verdict = await checkAuthFlowRate(c.get('runtime'), 'comment-post', c.get('siteId'), extractClientIp(c), POST_RATE);
    if (!verdict.allowed) {
      return c.json(
        { errors: [{ code: 'RATE_LIMITED', message: 'Too many comments. Please try again later.', retryAfterSeconds: verdict.retryAfterSeconds }] },
        429,
        { 'retry-after': String(verdict.retryAfterSeconds) },
      );
    }
    const input = commentCreateSchema.parse(await cappedJson(c.req.raw, COMMENT_BODY_BYTES));
    const svc = service(c);
    const settings = await svc.openOn(input.collection);
    const auth = c.get('auth');
    if (auth && (auth.type === 'api_key' || auth.apiKeyId)) {
      throw new MemberError('FORBIDDEN', 403, 'Comments are posted by people, not API keys.');
    }
    await assertReadable(c, input.collection, input.itemId);
    const member = await viewerMember(c);
    const comment = await svc.create(
      await collectionId(c, input.collection),
      input,
      {
        member: member ? { id: member.id, name: member.name, email: member.email, status: member.status } : null,
        ipHash: await hashClientIp(extractClientIp(c), c.get('siteId'), secret(c)),
      },
      settings,
    );
    return c.json({ data: comment }, 201);
  }),
);

async function requireMember(c: C) {
  const member = await viewerMember(c);
  if (!member) throw new MemberError('UNAUTHENTICATED', 401, 'Sign in as the member who wrote this comment.');
  return member;
}

portalCommentsRouter.patch(
  '/:id',
  h(async (c) => {
    const member = await requireMember(c);
    const { body } = commentEditSchema.parse(await cappedJson(c.req.raw, COMMENT_BODY_BYTES));
    const svc = service(c);
    return c.json({ data: await svc.edit(c.req.param('id')!, member.id, body, await svc.settings()) });
  }),
);

portalCommentsRouter.delete(
  '/:id',
  h(async (c) => {
    const member = await requireMember(c);
    await service(c).removeOwn(c.req.param('id')!, member.id);
    return c.json({ data: null });
  }),
);

// ── Staff ─────────────────────────────────────────────────────────────────

export const commentsAdminRouter = new Hono<AppEnv>();
commentsAdminRouter.use('*', requireSiteAdmin());

commentsAdminRouter.get(
  '/settings',
  h(async (c) => c.json({ data: await service(c).settings() })),
);

commentsAdminRouter.put(
  '/settings',
  h(async (c) => {
    const patch = commentSettingsSchema.parse(await c.req.json().catch(() => ({})));
    return c.json({ data: await service(c).updateSettings(patch) });
  }),
);

const statusSchema = z.enum(COMMENT_STATUSES);

commentsAdminRouter.get(
  '/',
  h(async (c) => {
    const status = statusSchema.parse(c.req.query('status') ?? 'pending');
    const collection = c.req.query('collection');
    const svc = service(c);
    const [data, counts] = await Promise.all([
      svc.queue({
        status,
        collectionId: collection ? await collectionId(c, collection) : undefined,
        before: c.req.query('before') || undefined,
        limit: Number(c.req.query('limit') ?? 50) || 50,
      }),
      svc.counts(),
    ]);
    return c.json({ data, meta: { counts } });
  }),
);

const moderateSchema = z.object({ ids: z.array(z.string().min(1)).min(1).max(200), status: statusSchema }).strict();

commentsAdminRouter.post(
  '/moderate',
  h(async (c) => {
    const { ids, status } = moderateSchema.parse(await c.req.json().catch(() => ({})));
    const updated = await service(c).moderate(ids, status, c.get('auth')?.userId ?? null);
    await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
      event: 'comments_moderated',
      actorEmail: c.get('auth')?.email ?? null,
      requestId: c.get('requestId') ?? null,
      metadata: { ids, status, updated },
    });
    return c.json({ data: { updated } });
  }),
);

commentsAdminRouter.delete(
  '/:id',
  h(async (c) => {
    if (!(await service(c).remove(c.req.param('id')!))) throw new MemberError('NOT_FOUND', 404, 'Comment not found.');
    return c.json({ data: null });
  }),
);
