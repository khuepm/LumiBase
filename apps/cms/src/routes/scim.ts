/**
 * SCIM 2.0 provisioning routes — POST-GA4.
 *
 * Subset of RFC 7644 sufficient for Okta / Azure AD / Logto provisioning:
 *
 *   GET    /scim/v2/Users          — list users (with filtering)
 *   GET    /scim/v2/Users/:id      — get user
 *   POST   /scim/v2/Users          — create user
 *   PUT    /scim/v2/Users/:id      — replace user
 *   PATCH  /scim/v2/Users/:id      — partial update
 *   DELETE /scim/v2/Users/:id      — soft delete (active = false); for an
 *                                    account shared with another site, removes
 *                                    this site's membership only
 *   GET    /scim/v2/Groups         — list groups (mapped to LumiBase teams)
 *   POST   /scim/v2/Groups         — create group
 *   GET    /scim/v2/ServiceProviderConfig
 *   GET    /scim/v2/Schemas
 *   GET    /scim/v2/ResourceTypes
 *
 * Auth: this router expects a separate `Authorization: Bearer <token>` set
 * outside the normal Logto JWT pipeline. The expected token is read from
 * `c.env.SCIM_TOKEN`. For local dev, set `SCIM_TOKEN=dev-scim` in wrangler.toml.
 */

import { teams, teamMembers, userSites, users, scimTokens, activity } from "@lumibase/database";
import { and, eq, ilike, ne, notExists, or, isNull, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { emitAuthEvent } from "../services/auth/auth-events";
import { emailLookup, isEmailIdentityConflict } from "../modules/email-identity/service";
import { DEFAULT_IDENTITY_POOL_ID, resolvePoolForSite } from "../services/auth/identity-pool";
import { noteRequestMembers } from "../modules/account-filter/service";
import { provisionScimUser } from "../modules/email-identity/scim-provision";
import { formatSafeError } from '@lumibase/contracts/utils';
import { containsPattern } from "../services/like-pattern";
import { bumpPermissionVersion } from "../services/permission-invalidation";
import { removeSiteMembership } from "../services/site-membership-removal";
import { systemDbFor } from "../middleware/db";
import { reachesBeyondSite } from "../services/auth/account-reach";
import { effectiveSuspensionSource } from "../services/auth/suspension-source";

export const scimRouter = new Hono<AppEnv>();

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_LIST_RESPONSE = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCIM_ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";

/** RFC 7644 §3.3 / §3.12: the userName is already taken (#794). */
function scimUniqueness(c: Context<AppEnv>) {
  return c.json(
    { schemas: [SCIM_ERROR], status: "409", scimType: "uniqueness", detail: "userName is already in use" },
    409,
  );
}

/**
 * userName is the account email (#862). Trimmed here — the same `trim()` the
 * lookups apply — so a padded value is never stored and then missed by every
 * lookup; anything that is not a single `local@domain` token is rejected.
 */
function parseUserName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 320 || /\s/.test(trimmed)) return null;
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  return trimmed;
}

/** RFC 7644 §3.12: `invalidValue` for a userName that is not an address. */
function scimInvalidUserName(c: Context<AppEnv>) {
  return c.json(
    { schemas: [SCIM_ERROR], status: "400", scimType: "invalidValue", detail: "userName must be an email address" },
    400,
  );
}

// ── auth middleware ────────────────────────────────────────────────────────

async function sha256(text: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

scimRouter.use("*", async (c, next) => {
  const auth = c.req.header("Authorization");
  if (!auth || !auth.startsWith("Bearer ")) {
    return c.json(
      {
        schemas: [SCIM_ERROR],
        status: "401",
        detail: "Missing or invalid Authorization header",
      },
      401,
    );
  }

  const bearer = auth.slice(7);
  const tokenHash = await sha256(bearer);
  const db = c.get("db");

  // Query database for this token
  const [token] = await db
    .select()
    .from(scimTokens)
    .where(and(eq(scimTokens.tokenHash, tokenHash), isNull(scimTokens.revokedAt)))
    .limit(1);

  if (!token) {
    return c.json(
      {
        schemas: [SCIM_ERROR],
        status: "401",
        detail: "Unauthorized SCIM client",
      },
      401,
    );
  }

  // Check expiration
  if (token.expiresAt && token.expiresAt < new Date()) {
    return c.json(
      {
        schemas: [SCIM_ERROR],
        status: "401",
        detail: "SCIM token has expired",
      },
      401,
    );
  }

  // Update lastUsedAt
  try {
    await db.update(scimTokens)
      .set({ lastUsedAt: new Date() })
      .where(eq(scimTokens.id, token.id));
  } catch (err) {
    console.error("Failed to update SCIM lastUsedAt", formatSafeError(err));
  }

  // Set siteId context to the token's siteId to enforce multi-tenant isolation
  c.set("siteId", token.siteId);
  c.set("scimToken" as any, token);

  await next();

  // Log SCIM write actions if the request succeeded
  if (c.res.status >= 200 && c.res.status < 300) {
    const method = c.req.method.toUpperCase();
    const path = c.req.path;
    let action = "";

    if (path.endsWith("/Users") && method === "POST") {
      action = "scim.user.create";
    } else if (path.includes("/Users/") && method === "PUT") {
      action = "scim.user.update";
    } else if (path.includes("/Users/") && method === "PATCH") {
      action = "scim.user.patch";
    } else if (path.includes("/Users/") && method === "DELETE") {
      action = "scim.user.delete";
    } else if (path.endsWith("/Groups") && method === "POST") {
      action = "scim.group.create";
    } else if (path.includes("/Groups/") && method === "PUT") {
      action = "scim.group.update";
    } else if (path.includes("/Groups/") && method === "PATCH") {
      action = "scim.group.patch";
    } else if (path.includes("/Groups/") && method === "DELETE") {
      action = "scim.group.delete";
    }

    if (action) {
      try {
        await db.insert(activity).values({
          siteId: token.siteId,
          action,
          // `user_id` references an account; "scim" there failed the foreign
          // key, so no SCIM write was ever audited. The token is the actor.
          userId: null,
          collection: "scim",
          itemId: path.split("/").pop() || null,
          payload: {
            actor: "scim",
            method,
            path,
            tokenLabel: token.label,
          },
        });
      } catch (err) {
        console.error("Failed to log SCIM activity", formatSafeError(err));
      }
    }
  }
});

// ── helpers ────────────────────────────────────────────────────────────────

interface ScimUser {
  schemas: string[];
  id: string;
  externalId?: string;
  userName: string;
  name: { givenName?: string | null; familyName?: string | null };
  emails: Array<{ value: string; primary: boolean }>;
  active: boolean;
  meta: { resourceType: "User"; created?: string; lastModified?: string };
}


function siteUserIds(siteId: string) {
  return (db: AppEnv["Variables"]["db"]) =>
    db.select({ id: userSites.userId }).from(userSites).where(eq(userSites.siteId, siteId));
}

/**
 * Identity pool a site's SCIM token owns (#1202): the site's end-user pool
 * when it has one, the default pool otherwise. Every SCIM read and write is
 * confined to it, so a pooled site's directory never reaches its staff
 * (default pool) or another pool's accounts.
 */
async function scimPoolId(db: AppEnv["Variables"]["db"], siteId: string): Promise<string> {
  return (await resolvePoolForSite(db, siteId)) ?? DEFAULT_IDENTITY_POOL_ID;
}

async function getSiteUser(db: AppEnv["Variables"]["db"], siteId: string, id: string) {
  const poolId = await scimPoolId(db, siteId);
  const [row] = await db
    .select({
      id: users.id,
      externalId: users.externalId,
      passwordHash: users.passwordHash,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      avatar: users.avatar,
      status: users.status,
      preferences: users.preferences,
      tfa: users.tfa,
      lastSeenAt: users.lastSeenAt,
      isBootstrap: users.isBootstrap,
      lockedUntil: users.lockedUntil,
      failedCount: users.failedCount,
      failedCountWindowStart: users.failedCountWindowStart,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    })
    .from(users)
    .innerJoin(userSites, eq(users.id, userSites.userId))
    .where(and(eq(userSites.siteId, siteId), eq(users.id, id), eq(users.poolId, poolId)))
    .limit(1);

  return row;
}

/**
 * `users` is instance-global, so an account can be a member of several sites.
 * A site's SCIM token must only ever own what belongs to that site. For an
 * account that reaches beyond it — a membership elsewhere, an organization
 * membership (inherited owner/admin reach), or the bootstrap admin, see
 * {@link reachesBeyondSite} — it may therefore:
 *   - not rewrite the global profile (`email`, names) — changing `email` and
 *     then running password recovery would take the account over on every
 *     site it belongs to;
 *   - not suspend the global account — `active: false` / DELETE remove this
 *     site's membership instead, which is what deprovisioning means here.
 */
/**
 * A self-deleted account (#1049) is terminal: no SCIM write may flip it back
 * to `active` (PUT / PATCH `active: true`) or overwrite it with `suspended`.
 * Such a row falls through to {@link writeSharedSiteUser}, which only reads it
 * back (reported `active: false`) or drops this site's membership.
 */
/**
 * The status columns of a SCIM `active` write (#1250, item 22). Deactivating
 * is a `directory_sync` suspension; an account already suspended keeps its
 * status and its first source. Re-activating lifts only a `directory_sync`
 * suspension: one by an administrator or an anomaly (or with no recorded
 * source, which reads as `admin`) stays as it is, and the client gets the
 * resource back inactive. Both are expressions on the row being written, so
 * the rule holds against a concurrent suspension without a separate read.
 */
function scimActiveSet(active: boolean): Record<string, unknown> {
  if (!active) {
    return {
      status: sql`CASE WHEN ${users.status} = 'suspended' THEN ${users.status} ELSE 'suspended' END`,
      suspendedBy: sql`CASE WHEN ${users.status} = 'suspended' THEN ${users.suspendedBy} ELSE 'directory_sync' END`,
    };
  }
  return {
    status: sql`CASE WHEN ${users.status} = 'suspended' AND coalesce(${users.suspendedBy}, 'admin') <> 'directory_sync' THEN ${users.status} ELSE 'active' END`,
  };
}

/** Audit a re-activation the suspension source refused (row still suspended). */
async function auditRefusedReactivation(
  c: Context<AppEnv>,
  row: { id: string; status: string; suspendedBy: string | null },
): Promise<void> {
  try {
    await c.get("db").insert(activity).values({
      siteId: c.get("siteId"),
      action: "scim.user.reactivation_refused",
      // `user_id` references an account; the SCIM client is not one.
      userId: null,
      collection: "scim",
      itemId: row.id,
      payload: { actor: "scim", suspendedBy: effectiveSuspensionSource(row) },
    });
  } catch (err) {
    console.error("Failed to log SCIM activity", formatSafeError(err));
  }
}

function notDeleted() {
  return ne(users.status, "deleted");
}

function notOnAnotherSite(siteId: string) {
  return (db: AppEnv["Variables"]["db"]) =>
    notExists(
      db
        .select({ one: sql`1` })
        .from(userSites)
        .where(and(eq(userSites.userId, users.id), ne(userSites.siteId, siteId))),
    );
}

/**
 * Applies a SCIM write to an account shared with another site: profile
 * attributes are ignored and deactivation only drops this site's membership.
 * Returns the resource as this site now sees it, or null when the account is
 * not (or no longer) a member of this site.
 */
async function writeSharedSiteUser(
  c: Context<AppEnv>,
  id: string,
  deactivate: boolean,
): Promise<ScimUser | null> {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const row = await getSiteUser(db, siteId, id);
  if (!row) return null;
  if (!deactivate) return toScimUser(row);
  await removeSiteMembership(db, siteId, id);
  await bumpPermissionVersion(c, siteId);
  return { ...toScimUser(row), active: false };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toScimUser(u: any): ScimUser {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: u.id,
    externalId: u.externalId,
    userName: u.email,
    name: { givenName: u.firstName, familyName: u.lastName },
    emails: [{ value: u.email, primary: true }],
    active: u.status === "active",
    meta: {
      resourceType: "User",
      created: u.createdAt?.toISOString?.() ?? undefined,
      lastModified: u.updatedAt?.toISOString?.() ?? undefined,
    },
  };
}

function parseFilter(filter: string): { field?: string; value?: string } {
  // Accept simple filters: `userName eq "alice@example.com"`
  const match = filter.match(/^(\w+)\s+eq\s+"([^"]+)"$/);
  if (!match) return {};
  return { field: match[1], value: match[2] };
}

// ── service provider config ───────────────────────────────────────────────

scimRouter.get("/ServiceProviderConfig", (c) =>
  c.json({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    documentationUri: "https://docs.lumibase.dev/scim",
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        name: "Bearer",
        description: "OAuth Bearer Token",
        type: "oauthbearertoken",
      },
    ],
  }),
);

scimRouter.get("/Schemas", (c) =>
  c.json({
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: 2,
    Resources: [{ id: SCIM_USER_SCHEMA }, { id: SCIM_GROUP_SCHEMA }],
  }),
);

scimRouter.get("/ResourceTypes", (c) =>
  c.json({
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: 2,
    Resources: [
      {
        id: "User",
        name: "User",
        endpoint: "/Users",
        schema: SCIM_USER_SCHEMA,
      },
      {
        id: "Group",
        name: "Group",
        endpoint: "/Groups",
        schema: SCIM_GROUP_SCHEMA,
      },
    ],
  }),
);

// ── /Users ─────────────────────────────────────────────────────────────────

scimRouter.get("/Users", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const filter = c.req.query("filter");

  let rows;
  const selectSiteUsers = () =>
    db
      .select({
        id: users.id,
        externalId: users.externalId,
        passwordHash: users.passwordHash,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        avatar: users.avatar,
        status: users.status,
        preferences: users.preferences,
        tfa: users.tfa,
        lastSeenAt: users.lastSeenAt,
        isBootstrap: users.isBootstrap,
        lockedUntil: users.lockedUntil,
        failedCount: users.failedCount,
        failedCountWindowStart: users.failedCountWindowStart,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .innerJoin(userSites, eq(users.id, userSites.userId));

  const poolId = await scimPoolId(db, siteId);
  const inPool = eq(users.poolId, poolId);
  if (filter) {
    const parsed = parseFilter(filter);
    if (parsed.field === "userName" && parsed.value) {
      // RFC 7643 §4.1.1: userName is caseExact=false. Identity-aware (#794):
      // under `root` mode an alias finds the account it resolves to, in the
      // site's identity pool (#1202).
      const { where } = await emailLookup(db, parsed.value, poolId);
      rows = await selectSiteUsers().where(and(eq(userSites.siteId, siteId), where));
    } else if (parsed.field === "externalId" && parsed.value) {
      rows = await selectSiteUsers().where(and(eq(userSites.siteId, siteId), inPool, eq(users.externalId, parsed.value)));
    } else {
      rows = await selectSiteUsers().where(
        and(eq(userSites.siteId, siteId), inPool, or(ilike(users.email, containsPattern(parsed.value ?? "")))),
      );
    }
  } else {
    rows = await selectSiteUsers().where(and(eq(userSites.siteId, siteId), inPool)).limit(200);
  }

  return c.json({
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: rows.length,
    startIndex: 1,
    itemsPerPage: rows.length,
    Resources: rows.map(toScimUser),
  });
});

scimRouter.get("/Users/:id", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const id = c.req.param("id");
  const row = await getSiteUser(db, siteId, id);
  if (!row) {
    return c.json(
      { schemas: [SCIM_ERROR], status: "404", detail: "User not found" },
      404,
    );
  }
  return c.json(toScimUser(row));
});

scimRouter.post("/Users", async (c) => {
  const db = c.get("db");
  const body = (await c.req.json()) as Partial<ScimUser> & {
    password?: string;
  };

  if (body.userName === undefined || body.userName === null || body.userName === "") {
    return c.json(
      { schemas: [SCIM_ERROR], status: "400", detail: "userName required" },
      400,
    );
  }
  const userName = parseUserName(body.userName);
  if (userName === null) return scimInvalidUserName(c);

  const siteId = c.get("siteId");
  // Creates a new account only. An address that resolves to any existing
  // account answers 409 `uniqueness` (RFC 7644 §3.3): a SCIM token never puts
  // an existing account into its site, since its owner never agreed (see
  // `scim-provision.ts`). Account + membership commit together (#794).
  const result = await provisionScimUser(db, {
    siteId,
    userName,
    externalId: body.externalId ?? null,
    givenName: body.name?.givenName ?? null,
    familyName: body.name?.familyName ?? null,
    active: body.active,
  });
  if (!result.ok) return scimUniqueness(c);
  if (result.created) emitAuthEvent(c, { type: 'user.created', userId: result.user.id, method: 'scim' });
  await noteRequestMembers(c, [result.user.id]);

  return c.json(toScimUser(result.user), 201);
});

scimRouter.put("/Users/:id", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const id = c.req.param("id");
  const body = (await c.req.json()) as Partial<ScimUser>;

  let email: string | undefined;
  if (body.userName !== undefined && body.userName !== null) {
    const parsed = parseUserName(body.userName);
    if (parsed === null) return scimInvalidUserName(c);
    email = parsed;
  }

  let updated: Array<typeof users.$inferSelect> = [];
  try {
    if (!(await reachesBeyondSite(systemDbFor(c), id, siteId))) updated = await db
      .update(users)
      .set({
        email,
        firstName: body.name?.givenName ?? null,
        lastName: body.name?.familyName ?? null,
        ...scimActiveSet(body.active !== false),
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, id), eq(users.poolId, await scimPoolId(db, siteId)), notDeleted(), inArray(users.id, siteUserIds(siteId)(db)), notOnAnotherSite(siteId)(db)))
      .returning();
  } catch (err) {
    // A new userName that another account (or strict-site member) already owns.
    if (isEmailIdentityConflict(err)) return scimUniqueness(c);
    throw err;
  }

  if (updated.length === 0) {
    // Not a member, or an account that reaches beyond this site.
    const shared = await writeSharedSiteUser(c, id, body.active === false);
    if (shared) return c.json(shared);
    return c.json(
      { schemas: [SCIM_ERROR], status: "404", detail: "User not found" },
      404,
    );
  }
  if (body.active !== false && updated[0]!.status === "suspended") await auditRefusedReactivation(c, updated[0]!);
  // The address may have changed, and with it the account filter key.
  await noteRequestMembers(c, updated.map((user) => user.id));
  return c.json(toScimUser(updated[0]));
});

scimRouter.patch("/Users/:id", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const id = c.req.param("id");
  const body = (await c.req.json()) as {
    Operations?: Array<{ op: string; path?: string; value?: unknown }>;
  };

  const set: Record<string, unknown> = { updatedAt: new Date() };
  let active: boolean | undefined;
  for (const op of body.Operations ?? []) {
    if (op.op.toLowerCase() === "replace") {
      if (op.path === "active") {
        active = Boolean(op.value);
        Object.assign(set, scimActiveSet(active));
      }
      else if (op.path === "name.givenName") set["firstName"] = op.value;
      else if (op.path === "name.familyName") set["lastName"] = op.value;
      else if (op.path === "userName") {
        const parsed = parseUserName(op.value);
        if (parsed === null) return scimInvalidUserName(c);
        set["email"] = parsed;
      }
    }
  }

  let updated: Array<typeof users.$inferSelect> = [];
  try {
    if (!(await reachesBeyondSite(systemDbFor(c), id, siteId))) updated = await db
      .update(users)
      .set(set)
      .where(and(eq(users.id, id), eq(users.poolId, await scimPoolId(db, siteId)), notDeleted(), inArray(users.id, siteUserIds(siteId)(db)), notOnAnotherSite(siteId)(db)))
      .returning();
  } catch (err) {
    if (isEmailIdentityConflict(err)) return scimUniqueness(c);
    throw err;
  }
  if (updated.length === 0) {
    const shared = await writeSharedSiteUser(c, id, active === false);
    if (shared) return c.json(shared);
    return c.json(
      { schemas: [SCIM_ERROR], status: "404", detail: "User not found" },
      404,
    );
  }
  if (active === true && updated[0]!.status === "suspended") await auditRefusedReactivation(c, updated[0]!);
  // The address may have changed, and with it the account filter key.
  await noteRequestMembers(c, updated.map((user) => user.id));
  return c.json(toScimUser(updated[0]));
});

scimRouter.delete("/Users/:id", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const id = c.req.param("id");
  const updated = (await reachesBeyondSite(systemDbFor(c), id, siteId)) ? [] : await db
    .update(users)
    .set({ ...scimActiveSet(false), updatedAt: new Date() })
    .where(and(eq(users.id, id), eq(users.poolId, await scimPoolId(db, siteId)), notDeleted(), inArray(users.id, siteUserIds(siteId)(db)), notOnAnotherSite(siteId)(db)))
    .returning({ id: users.id });
  if (updated.length === 0) {
    if (await writeSharedSiteUser(c, id, true)) return c.body(null, 204);
    return c.json(
      { schemas: [SCIM_ERROR], status: "404", detail: "User not found" },
      404,
    );
  }
  return c.body(null, 204);
});

// ── /Groups (mapped to LumiBase teams) ────────────────────────────────────

scimRouter.get("/Groups", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");
  const rows = await db.select().from(teams).where(eq(teams.siteId, siteId)).limit(200);

  return c.json({
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: rows.length,
    startIndex: 1,
    itemsPerPage: rows.length,
    Resources: rows.map((t) => ({
      schemas: [SCIM_GROUP_SCHEMA],
      id: t.id,
      displayName: t.name,
      meta: { resourceType: "Group" },
    })),
  });
});

scimRouter.post("/Groups", async (c) => {
  const db = c.get("db");
  const siteId = c.get("siteId");

  const body = (await c.req.json()) as {
    displayName: string;
    members?: Array<{ value: string }>;
  };
  // A group only groups this site's own users. It used to insert a
  // membership for every `members[].value`, so a site's SCIM token could put
  // any account id on the instance into its site, then rewrite that account's
  // email and take it over through password recovery.
  const memberIds = [...new Set((body.members ?? []).map((m) => m.value))];
  if (memberIds.some((v) => typeof v !== "string" || v === "")) {
    return c.json(
      { schemas: [SCIM_ERROR], status: "400", scimType: "invalidValue", detail: "Invalid member value" },
      400,
    );
  }
  if (memberIds.length > 0) {
    const known = await db
      .select({ id: userSites.userId })
      .from(userSites)
      .where(and(eq(userSites.siteId, siteId), inArray(userSites.userId, memberIds)));
    if (known.length !== memberIds.length) {
      return c.json(
        {
          schemas: [SCIM_ERROR],
          status: "400",
          scimType: "invalidValue",
          detail: "Every member must be a user of this site; provision it with POST /Users first",
        },
        400,
      );
    }
  }
  // Team + team memberships commit together (#861).
  const inserted = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(teams)
        .values({ siteId, name: body.displayName })
        .returning();
      for (const userId of memberIds) {
        await tx
          .insert(teamMembers)
          .values({ teamId: rows[0]!.id, userId })
          .onConflictDoNothing();
      }
      return rows;
    });

  return c.json(
    {
      schemas: [SCIM_GROUP_SCHEMA],
      id: inserted[0]!.id,
      displayName: inserted[0]!.name,
      meta: { resourceType: "Group" },
    },
    201,
  );
});
