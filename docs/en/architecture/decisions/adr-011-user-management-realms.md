---
version: 4
lastUpdated: 2026-12-27T17:33:45.110Z
sourceLang: en
contentHash: 4c78fb3029df71ab
codeVerified: 2026-12-27T17:33:45.110Z
codeVerifiedHash: 4c78fb3029df71ab
codeVerifiedClaims: 24
---

# ADR-011: User Management Realms (single identity store, role-scoped realms, token audiences)

**Date:** 2026-06-18
**Status:** Accepted

## Context

LumiBase is a headless Content OS: the CMS backend serves a Studio admin
surface **and** public consumer frontends (e.g. a Next.js site where
visitors register, log in, and read articles). Two very different
populations therefore authenticate against the same backend:

1. **Staff / operators** — editors, admins, teammates who manage content
   in Studio. High privilege, small N, onboarded deliberately.
2. **Frontend end-users (subscribers)** — visitors who self-register on a
   consumer site. Low privilege, potentially very large N, self-service.

A recurring design question (and the trigger for this ADR) was: *should
self-registered frontend users land in the same `users` table as admins,
and is that dangerous?*

Two latent problems existed in the code before this ADR:

- `POST /api/v1/auth/register` read `c.get('auth')` and required an
  `admin` role, **but** `withAuth` bypasses that path entirely — so the
  principal was always `undefined` and the route threw. Self-service
  registration was effectively broken.
- The default role literal `roleId: 'member'` did not match any real
  `roles.id` (roles use `nanoid`/`system_key`), so even if reached the
  insert would violate the `user_sites.role_id` FK. And the `member`
  system role carries `appAccess: true` — it is a *Studio* role, not a
  least-privilege consumer role.

The crux: it is **not the shared table** that is dangerous; it is a weak
or missing **authorization boundary** between realms.

## Decision

### 1. Keep ONE global `users` identity store

A person is one identity (`users.email` unique-ish, global `users.id`).
Multi-tenancy and realm are expressed through `user_sites.role_id`, not
through separate user tables. This preserves the "one human, many
sites/roles" property (a staffer can also be a subscriber elsewhere) and
keeps the auth surface uniform.

### 2. Separate realms by ROLE, enforced at three layers

| Realm | Role | `appAccess` | Onboarding |
|-------|------|-------------|------------|
| Staff | `administrator`, `member` | `true` | Invite-only (`POST /users/invite`, admin-gated) |
| Frontend end-user | **`subscriber`** (new) | **`false`** | Public self-service (`POST /auth/register`) |

A dedicated least-privilege **`subscriber`** system role
(`system_key='subscriber'`, `adminAccess=false`, `appAccess=false`) is the
default for self-service registration. It grants nothing until an operator
attaches content policies/permissions to it. It is provisioned idempotently
on first registration (`ensureSubscriberRole`, mirroring the Setup Wizard's
lazy `upsertMemberRole`), so no setup-transaction change or backfill is
required.

### 3. Token audiences (`aud` claim) as a hard wall

`POST /auth/login` mints HS256 Custom JWTs for both realms through one
endpoint and one `JWT_SECRET`. We pin an `aud` claim at sign time:

- `studio` — bootstrap admin or any role with `appAccess`.
- `frontend` — everyone else (subscribers / appAccess-less roles).

`withStudioAccess` **rejects `frontend`-audience tokens outright**, before
any policy evaluation. This is defense-in-depth on top of the existing
`appAccess` bundle check: even if a future misconfiguration granted a
subscriber `appAccess`, their token still cannot be replayed against the
Studio management surface because its audience says `frontend`.

A third audience, `email-verify`, tags the registration verification
token so a verification link can never be used as a session token.

### 4. Self-service registration guardrails

The rewritten public `POST /auth/register`:

1. **Server-resolved role** — always `ensureSubscriberRole(...)`; the
   request body can never choose a role.
2. **Inactive until verified** — account is created `status: 'invited'`;
   `/auth/login` already gates on `status === 'active'`. A stateless
   `email-verify` JWT is emailed; `POST /auth/verify-email` flips the user
   to `active`. Single-use is enforced by the state transition.
3. **Per-IP rate limit** — a best-effort runtime-cache counter brakes
   scripted mass-registration (fails open on cache outage).
4. **Anti-enumeration** — an identical generic `202` is returned whether
   or not the email already exists.

Email verification is intentionally **stateless** (a signed JWT, no token
table) to stay edge-native and avoid a migration; the trade-off is the
loss of per-token revocation, acceptable for a 24h link.

## Consequences

**Positive**

- Self-registered visitors can never obtain Studio/admin access — enforced
  at role resolution (server-side), `appAccess`, and token audience.
- Registration is finally functional (the old route was dead code) and
  follows current best practice (verification, rate limit, no enumeration).
- One identity store keeps the model simple and supports dual-role humans.
- No schema migration and no backfill (subscriber role is lazy + data-only;
  audiences are additive JWT claims; verification is stateless).

**Negative / trade-offs**

- Email verification tokens cannot be individually revoked before expiry
  (mitigation: short TTL; rotate `JWT_SECRET` to invalidate all).
- The per-IP rate limit is best-effort (non-atomic cache); a hard quota
  needs an edge WAF rule or an atomic counter backend.
- `member` vs `subscriber` is a convention operators must respect: never
  attach Studio policies to `subscriber`.

**Security notes (Reality Filter)**

- The audience wall and `appAccess` check are *observed-in-code* controls
  verified by unit tests (`studio-access.test.ts`,
  `token-audience.test.ts`); they reduce — not provably eliminate —
  privilege-escalation risk. [Inference]

## Amendment (2026-12, #1202): identity pools

Decision 1 ("one global `users` identity store") is narrowed. An instance
may now hold **several end-user populations**: an account belongs to
exactly one **identity pool** (`lumibase_identity_pools`, migration
`0080_identity_pools.sql`), and `users.email`, `users.email_canonical`,
`users.external_id` and `user_identities (issuer, subject)` are unique
**per pool**, not per instance. The same address can therefore register
independently on two sites, as two accounts with two passwords.

- **The default pool** (`__default__`) is created by the migration. Every
  existing account lands in it, and staff always live there.
- **A site opts in** with `sites.end_user_pool_id`. `NULL` means the
  default pool, and the site behaves exactly as before this amendment: one
  account per address, audience from the role (decision 3 unchanged).
- **Realm before account.** On a pooled site, the public auth routes
  resolve the realm first: `realm: "studio"` reads the default pool (staff),
  while `realm: "frontend"` or no realm reads the site's pool. An account of a
  non-default pool always gets the `frontend` audience and only its
  membership role on that site; it never inherits organization roles or
  bootstrap power. Public self-registration (`POST /auth/register`) ignores
  `realm` and always creates an end user: in the site's pool on a pooled
  site, so `realm: "studio"` can never create a staff-pool account.
- **Pooled accounts are never staff.** Who lands in which pool follows the
  role, for an admin invite and an external issuer alike: a role with Studio
  access (or no role) is staff in the default pool, so an issuer mapping to
  a Studio role matches the existing staff row by `external_id`; only a role
  without Studio access puts the account in the site's pool. Assigning a
  Studio role to a pooled account, or turning Studio access on for a role a
  pooled account holds, is refused with `409 POOLED_ACCOUNT_STUDIO_ROLE`
  (service-level, in every admin path that writes a membership role).
- **Single-purpose tokens are pool-bound.** Verification, password reset,
  MFA challenge and passwordless login links carry a `poolId` claim outside
  the default pool, and are refused for an account of another pool. They
  are issued only for members of the requesting site. Default-pool tokens
  carry no new claim.
- **The database enforces compatibility.** A membership may join a user and
  a site only when the user is in the default pool or in the site's pool;
  `users.pool_id` is immutable; a site's pool cannot change while end users
  of another pool are members. All three raise `23514`, and the admin API
  answers `409`.
- **A site with end users cannot be pooled.** Giving a pool to a site whose
  default-pool members include end users (a role without Studio access, or
  none) is refused with `409 SITE_HAS_END_USERS` and their count: accounts
  never move between pools, so they would be locked out. There is no
  migration path yet; pool a site before it has end users.
- **Only after the rollout.** Migration `0080` keeps the unique index names,
  so an older instance still answers `409` for a taken address during a
  rolling upgrade. But an older instance reads accounts without a pool, and
  nothing records which app versions are still running: create pools and
  assign them to sites only after every instance runs this version.
- **Per-pool policy, only stricter.** A pool may set password, lockout and
  session rules (`lumibase_identity_pools.policy`). They merge with the
  instance policy by taking the stricter value, so a pool can never relax
  the instance floor.
- **Instance-level, like `users`.** Pools are not in `rls-policies.sql`.
  They are managed by the bootstrap admin at `/api/v1/admin/identity-pools`.

Consequence: decision 1's "a staffer can also be a subscriber elsewhere"
still holds on sites without a pool. On a pooled site, the same person is
two accounts (staff in the default pool, end user in the site's pool).
That is the point: the site's end users cannot sign in to Studio with their
frontend password, and a breach of one population's credentials does not
reach the other.

## MCP exposure (future) — feasibility

See `docs/en/security/user-management.md` § "Exposing user management over
MCP" for the full evaluation. Summary: the **management** surface
(`/users`, `/users/invite`, role assignment) is a reasonable candidate for
an MCP tool *server* gated by an API key bound to an admin policy; the
**public auth** surface (`register`/`login`/`verify-email`) should NOT be
exposed as MCP tools (it is an end-user credential flow, not an agent
capability). Any MCP tool that can mint or elevate users MUST route through
the existing HITL `ai_approvals` path (Strict Rule #4).

## References

- `apps/cms/src/routes/auth.ts` — register / verify-email / login
- `apps/cms/src/middleware/auth.ts`, `middleware/studio-access.ts`
- `apps/cms/src/services/auth/{frontend-role,token-audience,email-verification}.ts`
- `apps/cms/src/modules/auth/registration-guard.ts`
- `apps/cms/src/services/auth/identity-pool.ts`, `apps/cms/src/routes/admin-identity-pools.ts` (#1202)
- ADR-007 (Logto for auth, superseded), ADR-008 (Policy DSL)
