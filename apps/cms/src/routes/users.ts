import { users, userSites, scopeSite } from '@lumibase/database';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { noteRequestMembers } from '../modules/account-filter/service';
import { inviteRefusalMessage, inviteUserToSite } from '../modules/email-identity/invite';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { emitAuthEvent } from '../services/auth/auth-events';
import { readUserMetadata, userMetadataPatchSchema, writeUserMetadata } from '../services/auth/user-metadata';
import { requireSiteAdmin } from '../middleware/site-admin';
import { sendTeammateInvite } from '../modules/email/invite';
import { inviteAcceptUrl, siteJoinUrl } from '../modules/email-identity/invite-link';
import {
  grantSubscriberRead,
  revokeSubscriberRead,
  listSubscriberRead,
} from '../services/auth/subscriber-access';
import {
  GRANT_ACTIONS,
  RealmAccessError,
  type GrantAction,
} from '../services/auth/realm-access';
import { bumpPermissionVersion } from '../services/permission-invalidation';
import { removeSiteMembership } from '../services/site-membership-removal';
import {
  checkMemberChange,
  delegationTier,
  memberRanks,
  roleBelongsToSite,
  DELEGATION_MESSAGES,
  DELEGATION_STATUS,
  type DelegationRefusal,
} from '../services/site-member-delegation';
import { systemDbFor } from '../middleware/db';
import { pooledStudioRoleConflict, pooledStudioRoleResponse } from '../services/auth/identity-pool';
import { SUSPENSION_SOURCE_MISMATCH, effectiveSuspensionSource } from '../services/auth/suspension-source';

export const usersRouter = new Hono<AppEnv>();
usersRouter.use('*', requireSiteAdmin());

function refuse(c: Context<AppEnv>, code: DelegationRefusal) {
  return c.json({ errors: [{ code, message: DELEGATION_MESSAGES[code] }] }, DELEGATION_STATUS[code]);
}

// List users belonging to the active site
usersRouter.get('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  
  const data = await db
    .select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      avatar: users.avatar,
      status: users.status,
      lastSeenAt: users.lastSeenAt,
      roleId: userSites.roleId,
      joinedAt: userSites.joinedAt,
    })
    .from(users)
    .innerJoin(userSites, eq(users.id, userSites.userId))
    .where(eq(userSites.siteId, siteId));

  // #1067: tell the Studio who outranks a site-scoped admin, so it can show
  // the organization role and not offer changes the API would refuse.
  const ranks = await memberRanks(systemDbFor(c), siteId, data.map((u) => u.id));
  const siteScoped = (await delegationTier(c)) === 'site';
  return c.json({
    data: data.map((u) => {
      const rank = ranks.get(u.id);
      return {
        ...u,
        organizationRole: rank?.organizationRole ?? null,
        manageable: !(siteScoped && rank?.outranksSite),
      };
    }),
  });
});

// ── Subscriber content access ───────────────────────────────────────────
// Grant/revoke what self-service frontend subscribers can READ. The
// `subscriber` role is empty by default (ADR-010); these endpoints attach
// `read` permissions to it via the shared subscriber policy. Registered
// before `/:id` so the static path isn't captured by the param route.

// List collections subscribers can currently read.
usersRouter.get('/subscriber-access', async (c) => {
  const data = await listSubscriberRead(c.get('db'), c.get('siteId'));
  return c.json({ data });
});

const subscriberAccessSchema = z.object({
  collection: z.string().min(1),
  // Optional so the original published-only-read contract still holds when
  // omitted. `/access/grants/subscriber` is the fuller surface.
  action: z.enum(GRANT_ACTIONS).optional(),
  publishedOnly: z.boolean().optional(),
  ownOnly: z.boolean().optional(),
  fields: z.array(z.string()).optional(),
});

// Grant (or update) a subscriber permission on a collection.
usersRouter.post('/subscriber-access', async (c) => {
  const body = await c.req.json();
  const input = subscriberAccessSchema.parse(body);
  const siteId = c.get('siteId');
  try {
    const grant = await grantSubscriberRead(c.get('db'), siteId, input);
    // Policy mutation → drop compiled permission bundles at once instead of
    // waiting out the cache TTL.
    await bumpPermissionVersion(c, siteId);
    return c.json({ data: grant });
  } catch (error) {
    if (error instanceof RealmAccessError) {
      return c.json({ errors: [{ code: error.code, message: error.message }] }, 400);
    }
    throw error;
  }
});

// Revoke a subscriber grant on a collection. `action` defaults to `read` so
// the original single-action URL keeps working.
usersRouter.delete('/subscriber-access/:collection', async (c) => {
  const collection = c.req.param('collection');
  const siteId = c.get('siteId');
  const actionParam = c.req.query('action') ?? 'read';
  if (!(GRANT_ACTIONS as readonly string[]).includes(actionParam)) {
    return c.json(
      {
        errors: [
          {
            code: 'VALIDATION',
            message: `Unknown action '${actionParam}'. Expected one of: ${GRANT_ACTIONS.join(', ')}.`,
          },
        ],
      },
      400,
    );
  }
  const removed = await revokeSubscriberRead(
    c.get('db'),
    siteId,
    collection,
    actionParam as GrantAction,
  );
  if (!removed) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }
  // Revoked grant must stop applying immediately, not after the cache TTL.
  await bumpPermissionVersion(c, siteId);
  return c.json({ data: { collection, action: actionParam, removed: true } });
});

// Get a specific user in the active site
usersRouter.get('/:id', async (c) => {
  const id = c.req.param('id');
  const siteId = c.get('siteId');
  const db = c.get('db');

  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      avatar: users.avatar,
      status: users.status,
      lastSeenAt: users.lastSeenAt,
      roleId: userSites.roleId,
      joinedAt: userSites.joinedAt,
    })
    .from(users)
    .innerJoin(userSites, eq(users.id, userSites.userId))
    .where(and(eq(userSites.siteId, siteId), eq(users.id, id)))
    .limit(1);

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  return c.json({ data: row });
});

async function isMember(c: Context<AppEnv>, userId: string): Promise<boolean> {
  const [row] = await c.get('db')
    .select({ userId: userSites.userId })
    .from(userSites)
    .where(and(eq(userSites.siteId, c.get('siteId')), eq(userSites.userId, userId)))
    .limit(1);
  return Boolean(row);
}

// Public and private metadata of a member of the active site
usersRouter.get('/:id/metadata', async (c) => {
  const id = c.req.param('id');
  if (!(await isMember(c, id))) return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  const stored = await readUserMetadata(c.get('db'), c.get('siteId'), id);
  return c.json({ data: { publicMetadata: stored.public, privateMetadata: stored.private } });
});

// Each half given replaces the stored one; an omitted half is left alone
usersRouter.patch('/:id/metadata', async (c) => {
  const id = c.req.param('id');
  const parsed = userMetadataPatchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message, path: i.path })) }, 400);
  }
  if (!(await isMember(c, id))) return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  // Metadata can decide what a token says about its owner, so it follows the
  // same rule as any other change to a member (#1067).
  const refusal = await checkMemberChange(c, { targetUserId: id });
  if (refusal) return refuse(c, refusal);
  const stored = await writeUserMetadata(c.get('db'), c.get('siteId'), id, parsed.data);
  return c.json({ data: { publicMetadata: stored.public, privateMetadata: stored.private } });
});

// Invite user
const inviteSchema = z.object({
  email: z.string().email(),
  // An empty string is not "no role": it was stored verbatim as the site
  // membership's role id, leaving a member whose role resolves to nothing.
  // Omit the field to invite without a role.
  roleId: z.string().min(1).optional(),
});

usersRouter.post('/invite', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const parsed = inviteSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message, path: i.path })) }, 400);
  }
  const input = parsed.data;

  // #1067: only one of this site's roles — never another site's.
  if (input.roleId !== undefined && !(await roleBelongsToSite(systemDbFor(c), siteId, input.roleId))) {
    return refuse(c, 'ROLE_NOT_IN_SITE');
  }

  // #794: identity-aware, case-insensitive lookup + atomic membership bind.
  const invited = await inviteUserToSite(db, {
    siteId,
    email: input.email,
    roleId: input.roleId,
    systemDb: systemDbFor(c),
  });
  if (!invited.ok) {
    return c.json({
      errors: [{
        code: invited.code,
        message: inviteRefusalMessage(invited.code),
      }],
    }, 409);
  }
  if (invited.bound) {
    await noteRequestMembers(c, [invited.user.id]);
    await bumpPermissionVersion(c, siteId);
  }
  if (invited.created) emitAuthEvent(c, { type: 'user.created', userId: invited.user.id, method: 'invite' });

  // Best-effort invite email — sent AFTER the binding so a mail failure can't
  // affect the invite itself. Detached via waitUntil on Workers; the helper
  // never throws, so a fire-and-forget on Node is safe too.
  // A pending invitee gets an accept link that sets their first password;
  // re-inviting them mints a fresh one (the old link expires on its own).
  // An existing account that is not in the site yet was not bound: its owner
  // gets a join link instead, and joins only by accepting it.
  const link = {
    env: c.env,
    requestUrl: c.req.url,
    origin: c.req.header('origin'),
    siteId,
    userId: invited.user.id,
  };
  // Mail goes to the account's stored address, never the one typed: under the
  // `root` identity mode the typed alias may be a different mailbox.
  const accept = invited.bound ? await inviteAcceptUrl({ ...link, db, systemDb: systemDbFor(c) }) : null;
  const inviteEmail = invited.bound
    ? sendTeammateInvite({
        db,
        siteId,
        env: c.env,
        email: invited.mailTo,
        invitedBy: c.get('auth')?.email ?? undefined,
        acceptUrl: accept?.url ?? null,
        builtInOnly: accept?.builtInOnly ?? false,
      })
    : sendTeammateInvite({
        db,
        siteId,
        env: c.env,
        email: invited.mailTo,
        invitedBy: c.get('auth')?.email ?? undefined,
        joinUrl: await siteJoinUrl({ ...link, roleId: input.roleId ?? null }),
      });
  runDetached(c, inviteEmail);

  return c.json({ data: invited.user });
});

// Update user inside site (mainly role mapping)
const updateUserSchema = z.object({
  roleId: z.string().nullable().optional(),
  status: z.string().optional(), // active, suspended, etc.
});

usersRouter.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const siteId = c.get('siteId');
  const db = c.get('db');
  const body = await c.req.json();
  const input = updateUserSchema.parse(body);

  // Validate the user is in this site
  const [membership] = await db.select().from(userSites).where(and(eq(userSites.siteId, siteId), eq(userSites.userId, id))).limit(1);
  if (!membership) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  // #1067: stay within the actor's scope. The Studio sends the unchanged
  // status with every save, so only an actual change counts.
  let statusChange = false;
  let liftsSuspension = false;
  let liftedSource: ReturnType<typeof effectiveSuspensionSource> = null;
  // The row as read, for the compare-and-set of a status change.
  let read: { status: string; suspendedBy: typeof users.$inferSelect["suspendedBy"] } | undefined;
  if (input.status !== undefined) {
    const [current] = await db
      .select({ status: users.status, suspendedBy: users.suspendedBy })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    read = current;
    statusChange = current?.status !== input.status;
    if (current && statusChange && current.status === 'suspended') {
      liftedSource = effectiveSuspensionSource(current);
      liftsSuspension = true;
    }
  }
  const refusal = await checkMemberChange(c, {
    targetUserId: id,
    roleId: input.roleId,
    statusChange,
  });
  if (refusal) return refuse(c, refusal);
  // #1202: an account outside the default pool is an end user and never gets
  // a role with Studio access.
  if (await pooledStudioRoleConflict(db, id, siteId, input.roleId)) return pooledStudioRoleResponse(c);
  // #1250 item 22: an administrator lifts only an administrator's
  // suspension; a directory sync's or an anomaly's stays until its source
  // lifts it. After the delegation checks (a caller who may not change the
  // member learns nothing about it), before any write (a refusal changes nothing).
  if (liftsSuspension && liftedSource !== 'admin') {
    return c.json(
      {
        errors: [
          {
            code: SUSPENSION_SOURCE_MISMATCH,
            message: 'This account was suspended by another source; only it can lift the suspension.',
            suspendedBy: liftedSource,
          },
        ],
      },
      409,
    );
  }

  if (input.roleId !== undefined) {
    await db.update(userSites)
      .set({ roleId: input.roleId })
      .where(and(eq(userSites.siteId, siteId), eq(userSites.userId, id)));
    await bumpPermissionVersion(c, siteId);
  }

  if (input.status !== undefined) {
    // `deleted` (#1049) is reached only through self-service deletion, which
    // also destroys every credential; setting it here would skip that.
    if (input.status === 'deleted') {
      return c.json({ errors: [{ code: 'VALIDATION', message: 'Accounts are deleted by their owner, not by a status change.' }] }, 400);
    }
    // And it is terminal: an admin cannot quietly reactivate a deleted account.
    // A change compare-and-sets on the status and source it read (#1250, item
    // 22), as `users.disable`/`enable` do: a writer landing in between is
    // never overwritten. An unchanged status keeps the source it has.
    const casOnRead = statusChange && read
      ? [
        eq(users.status, read.status),
        read.suspendedBy === null ? isNull(users.suspendedBy) : eq(users.suspendedBy, read.suspendedBy),
      ]
      : [];
    const [updated] = await db.update(users)
      .set({
        status: input.status,
        // The source of a suspension made here; cleared when one is lifted.
        ...(statusChange && input.status === 'suspended' ? { suspendedBy: 'admin' as const } : {}),
        ...(liftsSuspension ? { suspendedBy: null } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, id), ne(users.status, 'deleted'), ...casOnRead))
      .returning({ id: users.id });
    if (!updated) {
      const [now] = await db
        .select({ status: users.status, suspendedBy: users.suspendedBy })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      if (!now || now.status === 'deleted') {
        return c.json({ errors: [{ code: 'ACCOUNT_DELETED', message: 'This account was deleted by its owner.' }] }, 409);
      }
      // Already where the administrator asked (a suspension by another
      // source landed first): done, and that first source stays.
      if (now.status === input.status) return c.json({ data: { id } });
      const source = effectiveSuspensionSource(now);
      if (source !== null && source !== 'admin') {
        return c.json({
          errors: [{ code: SUSPENSION_SOURCE_MISMATCH, message: 'This account was suspended again by another source.', suspendedBy: source }],
        }, 409);
      }
      return c.json({ errors: [{ code: 'INVALID_STATE', message: 'The account changed state concurrently; read it again.' }] }, 409);
    }
  }

  return c.json({ data: { id } });
});

// Remove user from site
usersRouter.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const siteId = c.get('siteId');
  const db = c.get('db');

  const refusal = await checkMemberChange(c, { targetUserId: id });
  if (refusal) return refuse(c, refusal);

  // Records the removal so external-JWT JIT cannot re-create the membership.
  const row = await removeSiteMembership(db, siteId, id, c.get('auth')?.userId ?? null);

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  await bumpPermissionVersion(c, siteId);
  return c.json({ data: null });
});
