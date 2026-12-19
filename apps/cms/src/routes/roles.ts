import { managedPolicyRefusal, managedRoleOf } from '../services/role-flag-policy';
import { patchSchema } from '../utils/patch-schema';
import {
  rolePolicies,
  roles,
  scopeSite,
  userSites,
} from '@lumibase/database';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { AuditLogger } from '../modules/audit/logger';
import { buildAccessConflictReport } from '../services/access-conflict-report';
import { bumpPermissionVersion } from '../services/permission-invalidation';
import { checkMemberChange, DELEGATION_MESSAGES, DELEGATION_STATUS } from '../services/site-member-delegation';
import {
  PUBLIC_SYSTEM_KEY,
  isPublicRole,
  screenPolicyForPublicRole,
} from '../services/auth/public-role';
import {
  ancestorChain,
  checkParentAssignment,
  PARENT_REFUSAL_MESSAGES,
  type RoleNode,
} from '../services/role-inheritance';
import type { Database } from '@lumibase/database';
import {
  pooledStudioRoleConflict,
  pooledStudioRoleResponse,
  roleHasPooledMembers,
} from '../services/auth/identity-pool';

/** 400 body for an edit that would elevate the anonymous realm. */
const publicElevationError = (flags: string[]) => ({
  errors: [
    {
      code: 'PUBLIC_ROLE_ELEVATION',
      message:
        `The public (anonymous) role cannot carry ${flags.join(', ')}. ` +
        'Unauthenticated requests resolve to this role, so an elevation flag ' +
        'here would grant that access to every visitor.',
    },
  ],
});

/**
 * /roles — manage RBAC role definitions and their bound users/policies.
 *
 * Phase C surface:
 *   - GET    /roles                     list roles for the active site
 *   - POST   /roles                     create role
 *   - GET    /roles/:id                 detail (with attached policies + users)
 *   - PATCH  /roles/:id                 update name/description/flags
 *   - DELETE /roles/:id                 remove role (cascades binding rows)
 *   - POST   /roles/:id/policies        attach policy {policyId, priority?}
 *   - DELETE /roles/:id/policies/:pid   detach policy
 *   - POST   /roles/:id/users           assign role to {userId}
 *   - DELETE /roles/:id/users/:uid      remove user from role
 */

export const rolesRouter = new Hono<AppEnv>();

/**
 * Refusal for a `parentId` the role tree cannot take (ADR-357), or null.
 *
 * The parent must be a role of the same site; the result must be acyclic and
 * within the depth limit; the public role takes no parent. Checked at write
 * time so an operator sees the refusal — the evaluator fails closed on the
 * same conditions regardless, for rows written another way.
 */
async function parentRefusal(
  db: Database,
  siteId: string,
  roleId: string | null,
  parentId: string,
  role?: { systemKey?: string | null },
) {
  const rows = await db
    .select({ id: roles.id, parentId: roles.parentId, systemKey: roles.systemKey })
    .from(roles)
    .where(scopeSite(roles.siteId, siteId));
  const nodes = new Map<string, RoleNode>(rows.map((r) => [r.id, r]));
  const code = checkParentAssignment(roleId, parentId, nodes, role);
  return code ? { errors: [{ code, message: PARENT_REFUSAL_MESSAGES[code] }] } : null;
}

export const roleCreate = z.object({
  key: z.string().min(1).max(96).optional(),
  systemKey: z.string().min(1).max(96).optional(),
  name: z.string().min(1).max(64),
  description: z.string().max(512).optional(),
  icon: z.string().max(64).optional(),
  parentId: z.string().nullable().optional(),
  adminAccess: z.boolean().optional(),
  appAccess: z.boolean().optional(),
});

export const rolePatch = patchSchema(roleCreate);

export const attachPolicy = z.object({
  policyId: z.string(),
  priority: z.number().int().optional(),
  overrideWarnings: z.boolean().optional(),
});

export const assignUser = z.object({ userId: z.string() });

rolesRouter.get('/', async (c) => {
  const db = c.get('db');
  const data = await db
    .select()
    .from(roles)
    .where(scopeSite(roles.siteId, c.get('siteId')));
  return c.json({ data });
});

rolesRouter.post('/', async (c) => {
  const parsed = roleCreate.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const db = c.get('db');
  if (parsed.data.systemKey === PUBLIC_SYSTEM_KEY) {
    const flags = elevationFlags(parsed.data);
    if (flags.length) return c.json(publicElevationError(flags), 400);
  }
  if (parsed.data.parentId) {
    const refusal = await parentRefusal(db, c.get('siteId'), null, parsed.data.parentId, parsed.data);
    if (refusal) return c.json(refusal, 400);
  }
  const [row] = await db
    .insert(roles)
    .values({ ...parsed.data, siteId: c.get('siteId') })
    .returning();
  await bumpPermissionVersion(c);
  return c.json({ data: row }, 201);
});

/** Elevation flags the payload is turning ON. */
function elevationFlags(input: { adminAccess?: boolean; appAccess?: boolean }): string[] {
  const flags: string[] = [];
  if (input.adminAccess) flags.push('adminAccess');
  if (input.appAccess) flags.push('appAccess');
  return flags;
}

rolesRouter.get('/:id', async (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  const [row] = await db
    .select()
    .from(roles)
    .where(and(scopeSite(roles.siteId, c.get('siteId')), eq(roles.id, id)))
    .limit(1);
  if (!row) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Role not found.' }] }, 404);

  const [policiesAttached, members] = await Promise.all([
    db
      .select({ policyId: rolePolicies.policyId, priority: rolePolicies.priority })
      .from(rolePolicies)
      .where(eq(rolePolicies.roleId, id)),
    db
      .select({ userId: userSites.userId })
      .from(userSites)
      .where(and(eq(userSites.siteId, c.get('siteId')), eq(userSites.roleId, id))),
  ]);

  // What the evaluator would inherit for this role (ADR-357), so Studio can
  // show which ancestor contributes which policy. Same walk, same refusals.
  const siteRoles = await db
    .select({ id: roles.id, name: roles.name, parentId: roles.parentId, systemKey: roles.systemKey })
    .from(roles)
    .where(scopeSite(roles.siteId, c.get('siteId')));
  const nodes = new Map<string, RoleNode>(siteRoles.map((r) => [r.id, r]));
  const names = new Map(siteRoles.map((r) => [r.id, r.name]));
  const walk = ancestorChain(id, nodes);
  const chain = walk.ok ? walk.chain : [];
  const inheritedPolicies = chain.length
    ? await db
        .select({
          roleId: rolePolicies.roleId,
          policyId: rolePolicies.policyId,
          priority: rolePolicies.priority,
        })
        .from(rolePolicies)
        .where(inArray(rolePolicies.roleId, chain))
    : [];
  const inherited = chain.map((roleId, index) => ({
    roleId,
    name: names.get(roleId) ?? roleId,
    depth: index + 1,
    policies: inheritedPolicies
      .filter((p) => p.roleId === roleId)
      .map((p) => ({ policyId: p.policyId, priority: p.priority })),
  }));

  return c.json({
    data: {
      ...row,
      policies: policiesAttached,
      users: members,
      inherited,
      inheritance: { status: walk.ok ? ('ok' as const) : walk.reason },
    },
  });
});

rolesRouter.patch('/:id', async (c) => {
  const parsed = rolePatch.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const db = c.get('db');
  const id = c.req.param('id');
  const flags = elevationFlags(parsed.data);
  if (flags.length && (await isPublicRole(db, c.get('siteId'), id))) {
    return c.json(publicElevationError(flags), 400);
  }
  // #1202: a role held by an end user of the site's identity pool cannot gain
  // Studio access — pooled accounts are never staff.
  if (parsed.data.appAccess === true && (await roleHasPooledMembers(db, c.get('siteId'), id))) {
    return pooledStudioRoleResponse(c);
  }
  if (parsed.data.parentId) {
    // `systemKey` from the payload wins: a PATCH that renames the role into
    // the public realm and gives it a parent in one call is refused too.
    const refusal = await parentRefusal(
      db,
      c.get('siteId'),
      id,
      parsed.data.parentId,
      parsed.data.systemKey ? { systemKey: parsed.data.systemKey } : undefined,
    );
    if (refusal) return c.json(refusal, 400);
  } else if (parsed.data.systemKey === PUBLIC_SYSTEM_KEY) {
    // Becoming the public role while keeping an existing parent.
    const [current] = await db
      .select({ parentId: roles.parentId })
      .from(roles)
      .where(and(scopeSite(roles.siteId, c.get('siteId')), eq(roles.id, id)))
      .limit(1);
    if (current?.parentId && parsed.data.parentId !== null) {
      return c.json(
        { errors: [{ code: 'ROLE_PARENT_PUBLIC', message: PARENT_REFUSAL_MESSAGES.ROLE_PARENT_PUBLIC }] },
        400,
      );
    }
  }
  const [row] = await db
    .update(roles)
    .set(parsed.data)
    .where(and(scopeSite(roles.siteId, c.get('siteId')), eq(roles.id, id)))
    .returning();
  if (!row) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Role not found.' }] }, 404);
  await bumpPermissionVersion(c);
  return c.json({ data: row });
});

rolesRouter.delete('/:id', async (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  // The public role is not a generic role: dropping it here would disable the
  // anonymous realm through the back door, skipping `disablePublicAccess` —
  // which also deletes the realm policy and its permission rows so a later
  // re-enable starts clean — and skipping the `public_access_disabled` audit
  // event. Route the operator to the endpoint that does both.
  if (await isPublicRole(db, c.get('siteId'), id)) {
    return c.json(
      {
        errors: [
          {
            code: 'PUBLIC_ROLE_NOT_DELETABLE',
            message:
              'The public (anonymous) role is managed by the access-grants API. ' +
              'Use POST /access/grants/public/disable to turn anonymous access off; ' +
              'it also clears the realm policy and its grants, and records an audit event.',
          },
        ],
      },
      409,
    );
  }
  const deleted = await db
    .delete(roles)
    .where(and(scopeSite(roles.siteId, c.get('siteId')), eq(roles.id, id)))
    .returning({ id: roles.id });
  if (deleted.length === 0) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Role not found.' }] }, 404);
  }
  // `parent_id` has no foreign key: detach the children so no row keeps
  // pointing at an id a later role could never reuse but an import might.
  await db
    .update(roles)
    .set({ parentId: null })
    .where(and(scopeSite(roles.siteId, c.get('siteId')), eq(roles.parentId, id)));
  await bumpPermissionVersion(c);
  return c.body(null, 204);
});

// ---------- policy attachments ----------

rolesRouter.post('/:id/policies', async (c) => {
  const parsed = attachPolicy.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const db = c.get('db');
  const roleId = c.req.param('id');
  // A managed flag policy belongs to one role; attached elsewhere it would
  // hand that role's Admin/App access to another and change with it.
  const managedRole = await managedRoleOf(db, c.get('siteId'), parsed.data.policyId);
  if (managedRole) return c.json(managedPolicyRefusal(managedRole), 409);
  // Screened before the generic conflict report: an elevated policy on the
  // public role is not a mergeable conflict, it is a refusal.
  if (await isPublicRole(db, c.get('siteId'), roleId)) {
    const flags = await screenPolicyForPublicRole(db, c.get('siteId'), parsed.data.policyId);
    if (flags.length) return c.json(publicElevationError(flags), 400);
  }
  const report = await buildAccessConflictReport({
    db,
    siteId: c.get('siteId'),
    target: { type: 'role', id: roleId },
    addPolicies: [parsed.data.policyId],
  });
  if (report.conflicts.length > 0) {
    return c.json({
      errors: [{ code: 'ACCESS_POLICY_CONFLICT', message: 'Policy conflicts must be resolved before attaching.' }],
      data: report,
    }, 409);
  }
  if (report.warnings.length > 0 && !parsed.data.overrideWarnings) {
    return c.json({
      errors: [{ code: 'ACCESS_POLICY_WARNING', message: 'Policy warnings require explicit override.' }],
      data: report,
    }, 409);
  }
  if (report.warnings.length > 0) {
    await new AuditLogger({ db, siteId: c.get('siteId') }).write({
      event: 'access_policy_warning_overridden',
      actorEmail: c.get('auth')?.email ?? null,
      ip: c.get('ip') ?? null,
      userAgent: c.get('userAgent') ?? null,
      requestId: c.get('requestId') ?? null,
      metadata: {
        targetType: 'role',
        targetId: roleId,
        policyId: parsed.data.policyId,
        warnings: report.warnings,
      },
    });
  }
  const [row] = await db
    .insert(rolePolicies)
    .values({
      roleId,
      policyId: parsed.data.policyId,
      priority: parsed.data.priority ?? 100,
    })
    .returning();
  await bumpPermissionVersion(c);
  return c.json({ data: row }, 201);
});

rolesRouter.delete('/:id/policies/:pid', async (c) => {
  const db = c.get('db');
  // Detaching the managed flag policy would not revoke anything (the
  // evaluator finds it by its role), so say how to revoke instead.
  const managedRole = await managedRoleOf(db, c.get('siteId'), c.req.param('pid'));
  if (managedRole) return c.json(managedPolicyRefusal(managedRole), 409);
  await db
    .delete(rolePolicies)
    .where(
      and(
        eq(rolePolicies.roleId, c.req.param('id')),
        eq(rolePolicies.policyId, c.req.param('pid')),
      ),
    );
  await bumpPermissionVersion(c);
  return c.body(null, 204);
});

// ---------- user assignments ----------

rolesRouter.post('/:id/users', async (c) => {
  const parsed = assignUser.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
  }
  const db = c.get('db');
  const siteId = c.get('siteId');
  const roleId = c.req.param('id');
  // Sets the primary role of someone already in the site. It used to upsert
  // the membership, so any account id on the instance could be put into this
  // site without its owner knowing; joining now goes through
  // `POST /users/invite`, which asks an existing account's owner first.
  // Same delegation rules as `PATCH /users/:id` (#1067).
  const refusal = await checkMemberChange(c, { targetUserId: parsed.data.userId, roleId });
  if (refusal) {
    return c.json({ errors: [{ code: refusal, message: DELEGATION_MESSAGES[refusal] }] }, DELEGATION_STATUS[refusal]);
  }
  // #1202: an account outside the default pool never gets a Studio role.
  if (await pooledStudioRoleConflict(db, parsed.data.userId, siteId, roleId)) {
    return pooledStudioRoleResponse(c);
  }
  // user_sites is the source of truth for the user's primary role per site.
  const [row] = await db
    .update(userSites)
    .set({ roleId })
    .where(and(eq(userSites.userId, parsed.data.userId), eq(userSites.siteId, siteId)))
    .returning();
  if (!row) {
    return c.json(
      { errors: [{ code: 'NOT_A_MEMBER', message: 'This user is not a member of this site. Invite them first.' }] },
      404,
    );
  }
  await bumpPermissionVersion(c);
  return c.json({ data: row }, 201);
});

rolesRouter.delete('/:id/users/:uid', async (c) => {
  const db = c.get('db');
  await db
    .update(userSites)
    .set({ roleId: null })
    .where(
      and(
        eq(userSites.userId, c.req.param('uid')),
        eq(userSites.siteId, c.get('siteId')),
      ),
    );
  await bumpPermissionVersion(c);
  return c.body(null, 204);
});

/** Bulk lookup helper — used by /permissions/me to enumerate role members. */
export async function rolesForUser(
  db: AppEnv['Variables']['db'],
  siteId: string,
  userId: string,
): Promise<string[]> {
  const rows = await db
    .select({ roleId: userSites.roleId })
    .from(userSites)
    .where(and(eq(userSites.userId, userId), eq(userSites.siteId, siteId)));
  return rows.flatMap((r) => (r.roleId ? [r.roleId] : []));
}

/** Used by PermissionService cache invalidation entry-points. */
export async function policiesForRoles(
  db: AppEnv['Variables']['db'],
  roleIds: string[],
): Promise<string[]> {
  if (!roleIds.length) return [];
  const rows = await db
    .select({ policyId: rolePolicies.policyId })
    .from(rolePolicies)
    .where(inArray(rolePolicies.roleId, roleIds));
  return rows.map((r) => r.policyId);
}
