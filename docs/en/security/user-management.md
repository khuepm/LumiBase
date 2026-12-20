---
version: 47
lastUpdated: 2026-12-20T08:44:44.417Z
sourceLang: en
contentHash: a978be16891b01d5
codeVerified: 2026-12-20T08:44:44.417Z
codeVerifiedHash: a978be16891b01d5
codeVerifiedClaims: 220
---

# User Management Best Practices

> **Audience:** operators and integrators wiring a public frontend (e.g.
> Next.js) to a LumiBase site where visitors register, log in, and read
> content — while staff manage that content in Studio.
>
> **TL;DR:** One global `users` table is fine and intended. What keeps it
> safe is the **authorization boundary between realms**, not separate
> tables. Self-service visitors get a least-privilege `subscriber` role
> (`appAccess: false`); staff are invite-only with Studio roles; session
> tokens carry an `aud` claim so a frontend token can never reach Studio.
> See **ADR-011** for the decision record.

---

## 1. The core question: shared table vs. separate realms

A frequent question: *"If frontend visitors register into the same table
as admins, isn't that dangerous?"*

There are two readings:

| Interpretation | Verdict |
|----------------|---------|
| Give self-registered users an **admin role** | ❌ Never. Catastrophic. |
| Store them in the **same `users` table**, different role | ✅ Fine — *with* strict realm separation |

The risk lives in the **authorization boundary**, not the table. LumiBase
keeps a single identity store and separates *realms* by role + token
audience. Benefits of one store: a single human identity (one person can
be staff on one site and a subscriber on another), uniform auth, no
duplicate-account drift.

### Realms at a glance

| Realm | Who | Role | `appAccess` | Onboarding | Auth |
|-------|-----|------|-------------|------------|------|
| **Staff** | editors, admins, teammates | `administrator`, `member` | `true` | Invite-only (`POST /users/invite`) | CF Access JWT, or password `/login` (Studio token) |
| **Frontend end-user** | public visitors / subscribers | `subscriber` | `false` | Public self-service (`POST /auth/register`) | password `/login` (frontend token) |
| **Integration** | server-to-server (ISR, build) | n/a (API key) | per attached policy | Admin creates API key | `Authorization: Bearer lbk_…` |
| **Organization key** | organization automation | fixed `admin` | inherited site administrator | Owner/admin creates via `/orgs/:orgId/keys` | `Authorization: Bearer lbo_…` |

---

## 2. Data model (single identity store)

```
users (global)                 ← one row per human identity
  ├─ id (nanoid), email, passwordHash?, status (active|invited|suspended)
  └─ isBootstrap
user_sites (membership N–N)     ← which sites + the PRIMARY role there
  └─ (userId, siteId) → roleId
roles (per site)                ← administrator | member | subscriber | custom
  └─ adminAccess, appAccess, systemKey
policies → permissions          ← what a role can actually do (Policy DSL, ADR-008)
organization_members (membership N–N)
  └─ (userId, organizationId) → owner | admin | billing | member
organizations → sites.organizationId
api_keys → site role/policy links OR fixed organization admin (scope=organization)
```

- Site-plane queries filter by `site_id`; organization-plane queries filter by `organization_id`. Postgres RLS is the defense-in-depth backstop when `LUMIBASE_DB_RLS=enforce` (B130; off by default).
- **`subscriber`** is the least-privilege frontend role. It grants nothing
  until you attach content permissions to it (e.g. `articles::read WHERE
  status = 'published'`). It is created idempotently on first registration
  (`ensureSubscriberRole`), so existing instances need no backfill.

> ⚠️ **Never attach Studio/admin policies to `subscriber`.** That role's
> entire purpose is to be the safe floor for self-service signups.

---

## 2b. Email identity policy (aliases)

`users` is identity-global, so "are these two addresses the same account?" is
an instance-wide question. Before #794 the only rule was `lower(email)`:
`test+a@gmail.com`, `test+b@gmail.com` and `t.est@gmail.com` were three
accounts delivering to one mailbox. The policy is now chosen explicitly, in
two tiers — and a site can only be **stricter** than the instance:

| Instance mode | Site `strict` | Result |
|---|---|---|
| `exact` (default) | off (default) | Pre-#794 behaviour: every distinct address is its own account |
| `exact` | on | Aliases exist globally, but the site admits one membership per root mailbox |
| `root` | any | One root mailbox = one account instance-wide; the site flag is a no-op |

Root mailbox: `+tag` is stripped from the local part on every domain (a
leading `+` is kept); for Gmail the local part also loses its dots and
`googlemail.com` folds to `gmail.com`.

> **This is a policy, not a delivery guarantee.** Sub-addressing (`+tag`) is a
> provider convention. On a domain that does not implement it, `a+b@example.com`
> can be a different mailbox from `a@example.com`, and `root` mode (or a strict
> site) will still treat them as one identity — so its holders compete for one
> account or one membership. Choose `root` / strict only when that trade-off is
> acceptable for your user base; the default `exact` mode never applies it.

The rule lives twice, in `emailRoot()`
(`apps/cms/src/modules/email-identity/normalize.ts`) and in the SQL function
`lumibase_email_root()` (migration `0027`); an integration test pins both to
one fixture list. Both start from the same normaliser — trim the whitespace JS
`trim()` strips, then lower-case — in `normalizeEmail()` and in
`lumibase_email_normalize()` (migration `0041`), which is also the `exact`-mode
account key. SCIM trims `userName` and rejects a value that is not an address.
Database triggers write `users.email_canonical` /
`users.email_root` and `user_sites.identity_key`, so every writer — register,
invite, SCIM, setup, seeds — is keyed the same way, and unique indexes (not a
check-then-insert) enforce the result.

**Choosing and changing it.** The instance mode is picked in the Setup Wizard
(Security step, or the review step of quick setup); existing instances are
backfilled to `exact`, so upgrading changes nothing. Later, only the bootstrap
admin can change it (`PUT /api/v1/admin/email-identity/instance`); a site admin
toggles strict for their site (`PUT /api/v1/admin/email-identity/site`).
Tightening runs a check first and refuses with `409 IDENTITY_COLLISION` and the
list of colliding accounts — merge or rename them, then retry. Loosening always
succeeds. Both accept `dryRun: true`, and every applied change is audit-logged.

**Decisions.**

- **Login under `root` accepts any alias.** `POST /auth/login` (and
  forgot-password / resend-verification) resolves the typed address to the
  account by its root mailbox, so `test+anything@gmail.com` signs into the
  `test@gmail.com` account with that account's password. This follows from
  "one mailbox = one account": every alias delivers to the same inbox, so it
  grants no access the mailbox owner does not already have.
- **Lockout is per account row, not per typed address.** Failed attempts are
  counted against the resolved account's stored address and the lock is set on
  that row by primary key; the pre-check reads the lock through the same
  resolution. Rotating aliases neither resets the counter nor dodges a lock.
  Attempts against an address that matches no account are still counted on the
  typed address (and by IP), as before.
- **Anti-enumeration is unchanged.** `/register` answers the same generic
  `202` whether the address, one of its aliases, or a strict-site alias already
  exists; the account and its membership commit in one transaction, so a
  refused membership never leaves an orphan account.
- **A refused membership is an error, never a silent success.** Every
  `user_sites` writer names `(user_id, site_id)` as its conflict target, so
  "already a member" stays a no-op while an alias of an existing member of a
  strict site surfaces: setup answers `409 EMAIL_IDENTITY_CONFLICT`. (SCIM
  `POST /Groups` no longer writes memberships at all: every member must
  already be a user of the token's site, or it answers `400 invalidValue`.)
- **SSO JIT never links by email.** An external-JWT login whose email claim
  collides with another account (an alias under `root`, or an alias of a member
  of a strict site) is rejected with `403` — the server log and the
  `external_auth_denied` audit row carry `EMAIL_IDENTITY_CONFLICT` — instead of
  failing with a 500. The existing account is not linked: an IdP email claim is
  not proof of control of that mailbox. The JIT account and its membership
  commit in one transaction.
- **Strict covers organization-inherited access.** An organization owner or
  admin reaches the organization's sites without a `user_sites` row. On a
  strict site that inherited role is dropped when another alias of the same
  root mailbox holds the site's seat: the alias that is a site member or, when
  none is, the earliest-created alias with an owner/admin role in the
  organization.

Several external identities can be linked to one account through the
`lumibase_user_identities` table (one row per `(issuer, subject)`). Members use
it for social login — see [Social login](./social-login.md); automatic linking
there only happens when the provider asserts the email is verified, and email
matching follows the mode above.

---

## 2c. Identity pools (separate end-user populations)

By default an instance has one population: one account per address, shared by
every site the person belongs to. **Identity pools** (#1202, ADR-011
amendment) let a site keep its own end users apart. With a pool, the same
address can register independently on two sites, as two accounts with two
passwords.

```
identity_pools                  ← '__default__' (created by migration 0080) + one per population
  └─ id, name, policy (password / lockout / session overrides, stricter only)
users.pool_id      NOT NULL     ← the account's pool; never changes
sites.end_user_pool_id          ← NULL = the default pool (behaviour as before)
```

- **Uniqueness is per pool.** `email`, the canonical email (§2b), `external_id`
  and a social identity's `(issuer, subject)` are unique inside a pool. Staff
  always live in the default pool, so a staff account and an end user may share
  an address. On a strict site (§2b) they are two different identity keys.
- **Realm before account.** The public auth routes (`/auth/login`,
  `/auth/register`, `/auth/forgot-password`, `/auth/reset-password`,
  `/auth/resend-verification`, passwordless codes and links, passkeys, social
  login) accept an optional `realm`, either `"studio"` or `"frontend"`. On a
  site **with** a pool, `studio` reads the default pool (staff) and `frontend`
  or no realm reads the site's pool. On a site **without** a pool the realm is
  ignored and everything behaves as before. Studio always sends
  `realm: "studio"`. One exception: `/auth/register` ignores `realm`
  everywhere and always creates an end user (in the site's pool on a pooled
  site), so public sign-up can never create a staff-pool account. Studio's
  passkey sign-in retries once without `realm` when an older CMS answers
  `400 VALIDATION` to `realm: "studio"`.
- **End users stay end users.** An account outside the default pool always
  gets the `frontend` audience and only its role on that site. It never
  inherits an organization role or bootstrap power, and Studio passkey sign-in
  refuses it.
- **Pooled accounts are never staff.** The pool of an invited or
  external-issuer account follows its role: a role with Studio access (or no
  role) is staff in the default pool, so an issuer that maps to a Studio role
  matches the existing staff account by `external_id` instead of creating a
  second one; only a role without Studio access puts the account in the site's
  pool. Giving a pooled account a Studio role (`PATCH /users/:id`,
  `POST /roles/:id/users`, the AI access tools, access import) or turning on
  Studio access for a role a pooled account holds (`PATCH /roles/:id`) is
  refused with `409 POOLED_ACCOUNT_STUDIO_ROLE`.
- **Tokens are bound to the pool.** Email verification, password reset, the MFA
  challenge and passwordless login links carry a `poolId` claim outside the
  default pool. They are refused for an account of another pool, and issued
  only for members of the requesting site. Default-pool tokens are unchanged.
- **Lockout is per pool.** Failed attempts outside the default pool are counted
  under a pool-qualified key, so locking an address in one pool does not lock
  the same address in another.
- **The database enforces membership.** A user may join a site only when the
  user is in the default pool or in the site's pool. `users.pool_id` is
  immutable, and a site's pool cannot change while end users of another pool
  are members. All three raise `23514`.

### Per-pool policy

A pool's `policy` may override the password policy (`minLength`,
`requireLowercase`, `requireUppercase`, `requireDigit`, `requireSpecial`,
`minStrength`, `breachCheck`), the lockout
(`userMaxFailedAttempts`, `userLockoutDurationSeconds`) and the session lifetime
(`accessTtlSeconds`, `refreshTtlSeconds`). It is merged with the instance policy
by taking the **stricter** value of each rule, so a pool can raise the floor
but never lower it. The default pool has no overrides: its rules are the
instance policy. `GET /auth/password-policy` on a pooled site returns the
merged rules (`?realm=studio` returns the instance rules). Because the answer
varies by site, it is sent `Cache-Control: private, max-age=60` with
`Vary: X-Lumi-Site`, so a shared cache never serves one site's rules to
another.

### Managing pools

Bootstrap admin only (`/api/v1/admin/identity-pools`):

| Method | Path | Notes |
|--------|------|-------|
| `GET` | `/admin/identity-pools` | List pools; the default pool has `isDefault: true` |
| `POST` | `/admin/identity-pools` | `{ name, policy? }` → `201` |
| `PATCH` | `/admin/identity-pools/:id` | `{ name?, policy? }`; a policy on the default pool → `409 DEFAULT_POOL_POLICY` |
| `PUT` | `/admin/identity-pools/sites/:siteId` | `{ poolId \| null }`; `409 POOL_IN_USE` while the site has end users of another pool; `409 SITE_HAS_END_USERS` (with `members`) when assigning a pool to a site that already has default-pool end users; `403 LIMIT_EXCEEDED` when the deployment's entitlements do not include `identity.enabled` |

Each change is audited (`identity_pool_created`, `identity_pool_updated`,
`site_identity_pool_changed`). Pools are instance-level, like `users`, and have
no RLS policy.

**Pool a site before it has end users.** Accounts never move between pools, so
a site whose default-pool members include end users (a role without Studio
access, or no role) is refused a pool with `409 SITE_HAS_END_USERS` and their
count: they would no longer be able to sign in there. Staff members (Studio
roles) do not count. There is no migration path for existing end users yet.

**Create pools only after every instance runs this version.** Migration `0080`
keeps the unique index names, so an instance of the previous version still
answers `409` for a taken address during a rolling upgrade. It does not know
about pools, though: it reads accounts by address alone. Nothing records which
app versions are still running, so the admin API cannot refuse for you; finish
the rollout before creating a pool or assigning one to a site.

Lookups that stay on the default pool on purpose: Cloudflare Access and
external-id-only principals (staff identity providers), bootstrap recovery,
setup and organization membership. Those identities are always staff.

---

## 3. Authentication methods

`withAuth` (`apps/cms/src/middleware/auth.ts`) tries, in order:

1. **Dev token** (`Bearer dev:<email>:<role>`) — local dev only, triple-gated.
2. **Cloudflare Access JWT** (`cf-access-jwt-assertion` header) — the
   primary **staff/Studio** flow in production.
3. **API key** (`Authorization: Bearer lbk_…`) — integration principals.
4. **Custom JWT** (`Authorization: Bearer <HS256>`) — issued by
   `POST /auth/login` for both staff (when not using CF Access) and
   frontend subscribers.

### Token audiences (`aud`)

Custom JWTs carry an `aud` claim pinned at sign time
(`services/auth/token-audience.ts`):

| `aud` | Meaning | Can reach Studio? | Access TTL | Refresh TTL |
|-------|---------|-------------------|-----------|-------------|
| `studio` | bootstrap admin or a role with `appAccess` | ✅ (still subject to `appAccess`/TFA) | `12h` (`STUDIO_SESSION_TTL`) | `30d` (`STUDIO_REFRESH_TTL`) |
| `frontend` | subscribers / appAccess-less roles | ❌ **hard-rejected by `withStudioAccess`** | `15m` (`FRONTEND_SESSION_TTL`) | `90d` (`FRONTEND_REFRESH_TTL`) |
| `email-verify` | one-shot registration link token | n/a (not a session token) | 24h (link) | — |
| `password-reset` | one-shot password-reset link token | n/a (not a session token) | 1h (link) | — |
| `mfa-challenge` | one-shot step-up token between password and TOTP (§4f) | n/a (not a session token) | 5m | — |

**Per-realm TTL** (`sessionTtlFor` / `refreshTtlFor`): the two realms do
not share one lifetime. The access JWT is the working credential; the
refresh token (§4d) silently renews it up to the refresh horizon, which is
what keeps a user signed in. A subscriber's access token lives `15m`: a
service that verifies it locally from the JWKS cannot see a sign-out or a
revoked session until the token expires, so this is how long a sign-out
takes to reach every API. Subscribers stay signed in for the `90d` refresh
horizon as before.

Overrides accept a compact duration (`15m`, `12h`) or a number of seconds.
`FRONTEND_SESSION_TTL` must lie between `60` seconds and `30d`: the Node
server refuses to start with `Invalid session configuration` naming the
value, and a Workers deployment (no start-up step) logs the same message and
uses `15m`. A malformed `STUDIO_SESSION_TTL` falls back to `12h`.

**Upgrading from v2.5 or earlier**, where the frontend default was `30d`:
access tokens already issued keep their own `exp` and stay valid until it
passes, so nobody is signed out by the upgrade; every token issued afterwards
lives `15m` and is renewed by the refresh token. To keep the old behaviour,
set `FRONTEND_SESSION_TTL=30d`. An identity pool's `accessTtlSeconds` (§2c)
only ever shortens the lifetime, so a pool value above `900` no longer has an
effect under the new default.

The audience wall is **defense-in-depth**: even if a role were
misconfigured to grant `appAccess`, a `frontend` token is rejected before
the policy bundle is consulted.

Sign-in itself is shared, so an account without `appAccess` still gets a
session. When Studio's first request answers `403 APP_ACCESS_DENIED`, Studio
opens its **No access to Studio** page (`/no-access`, under the admin path
when there is one), which explains the refusal and offers to sign out.

**Signature.** Session tokens are HS256 over `JWT_SECRET` by default. A
deployment can sign them with an ES256 key pair instead, so other services can
verify them from `/.well-known/jwks.json`; see
[Token signing keys](../operations/token-signing-keys.md). The single-purpose
tokens in the table stay HS256.

---

## 4. Self-service registration flow (frontend visitors)

```
Visitor (Next.js)            CMS                              Email
     │  POST /auth/register   │                                 │
     │ {email,password,name}  │  rate-limit per IP (cache)       │
     │───────────────────────▶│  create user status=invited     │
     │                        │  bind subscriber role (server)   │
     │                        │  sign email-verify JWT ──────────▶ verification link
     │   202 (generic)        │  audit: user_registered          │
     │◀───────────────────────│                                 │
     │                                                          │
     │  click link → frontend reads ?token=…                    │
     │  POST /auth/verify-email {token}                         │
     │───────────────────────▶│  verify JWT, status→active       │
     │   {status:'verified'}  │  audit: email_verified           │
     │◀───────────────────────│                                 │
     │  POST /auth/login {email,password}                       │
     │───────────────────────▶│  LoginGuard + anomaly checks     │
     │  {token (aud=frontend)} │  status must be 'active'         │
     │◀───────────────────────│                                 │
     │  GET /items/articles  (Authorization: Bearer <token>)    │
```

### Endpoints

| Endpoint | Auth | Notes |
|----------|------|-------|
| `POST /api/v1/auth/register` | public | Creates `subscriber`, `status=invited`. Per-IP rate-limited. Returns generic `202` (no enumeration). A site that sets `auth.registration` to `{ "enabled": false }` answers `403 REGISTRATION_DISABLED` before any other work (#994). |
| `POST /api/v1/auth/verify-email` | public | Body `{token}` (or `?token=`). Flips `invited`→`active`. Idempotent (`already_verified`). |
| `POST /api/v1/auth/login` | public | Issues `frontend`/`studio` JWT. Gated on `status='active'`, LoginGuard, anomaly detector. |
| `POST /api/v1/auth/resend-verification` | public | Body `{email}`. Per-IP rate-limited. Generic `202`; re-emails the activation link only for a not-yet-active, password-based account with access to the requesting site (lost-email recovery). |
| `POST /api/v1/auth/forgot-password` | public | Body `{email}`. Per-IP rate-limited. Generic `202` (no enumeration); emails a reset link only for an active, password-based account with access to the requesting site (same rules as `/login`). See [Who carries the reset link](#who-carries-the-reset-link). |
| `POST /api/v1/auth/reset-password` | public | Body `{token,password}`. Consumes a stateless `password-reset` token (1h TTL), checks site access again, sets the new password hash, and revokes all refresh tokens on every site. |
| `POST /api/v1/auth/accept-invite` | public | Body `{token,password,firstName?,lastName?}`. Consumes the `invite-accept` token from an invite email (7-day TTL), sets the first password and flips a pending invitee `invited`→`active` in one conditional update (single use). Never matches a self-registration or an active account. Returns the admin path so the Studio can link to sign-in. |
| `POST /api/v1/auth/site-invite` | public | Body `{token,action}` with `action` `preview` or `accept`. Consumes the `site-join` token (7-day TTL) an existing account gets when a site invites it. `preview` returns `{siteName,email}` and changes nothing; `accept` adds the account to the site with the invited role (dropped if it no longer belongs to the site). Accepting again is a no-op; a removal from the site recorded after the link was minted voids it. |
| `POST /api/v1/auth/refresh` | public | Rotates the presented refresh token (cookie or body `{refreshToken}`) → fresh access JWT + rotated refresh token. Reuse of a revoked token revokes the whole family. |
| `POST /api/v1/auth/logout` | public | Revokes the presented refresh token's family and clears the cookie. Idempotent. |

**Password hashing (#994, B230).** New passwords are hashed with the scheme
`PASSWORD_HASH_SCHEME` picks:

- `scrypt` (the default on Node/Docker): memory-hard, N=2^15, r=8, p=3
  (32 MiB per hash, the OWASP minimum), stored as
  `scrypt$N$r$p$salt$hash`. Node computes it natively.
- `pbkdf2` (the default on Cloudflare Workers): PBKDF2-SHA256, 100,000
  iterations, raised with `PASSWORD_PBKDF2_ITERATIONS` (100,000–2,000,000).
  On Workers, *new* PBKDF2 hashes stay at 100,000 because Web Crypto refuses
  more.

A successful login re-hashes a password stored with another scheme or a lower
cost than the target, so existing PBKDF2 hashes move to scrypt as users sign
in. The "unknown email" path uses a dummy hash of the same scheme and cost, so
login timing does not reveal which emails exist.

Every stored hash verifies on every runtime, so moving a database from Docker
to Workers locks nobody out. Workers verify scrypt hashes and PBKDF2 hashes
above 100,000 iterations in JavaScript instead of Web Crypto, which costs about
300 ms (scrypt) to 1 s (PBKDF2 at 600,000) of CPU per login. On a Workers plan
with a tight CPU limit, keep `PASSWORD_HASH_SCHEME=pbkdf2` from the start, or
expect logins of users hashed elsewhere to need that budget. Set
`PASSWORD_HASH_SCHEME=scrypt` on Workers only on a plan whose CPU limit allows
it.
| `POST /api/v1/me/change-password` | bearer | Body `{currentPassword,newPassword}`. Verifies current password, sets new hash, revokes all refresh tokens. |
| `GET /api/v1/me/sessions` | bearer | The caller's active sessions (live refresh tokens), redacted. |
| `DELETE /api/v1/me/sessions/:id` | bearer | Revoke one of the caller's own sessions (`:id` = `sessionId`); effective immediately. |
| `DELETE /api/v1/me/sessions` | bearer | Revoke ALL of the caller's sessions (logout everywhere); `?scope=others` keeps the current one. |
| `GET /api/v1/me/delete` | bearer | Account-deletion preflight: `{email,password,secondFactors,recoveryCodes,blockers,reauthAvailable}`. |
| `POST /api/v1/me/delete/passkey-options` | bearer | Start a passkey step-up ceremony bound to the caller (for deletion). |
| `POST /api/v1/me/delete` | bearer | Body `{confirmEmail,password?,code?,recoveryCode?,passkey?}`. Soft-deletes the caller's account (§4e). |
| `GET /api/v1/auth/me` | bearer | Current principal incl. `isFrontendUser`. |

### Guardrails baked in

1. **Server-resolved role** — the request body cannot pick a role.
2. **Email verification** — inactive until verified; stateless `email-verify`
   JWT (24h), no token table, single-use via state transition.
3. **Per-IP rate limit** — `DEFAULT_REGISTRATION_RATE_LIMIT` (5/hour),
   best-effort, fails open on cache outage.
4. **Anti-enumeration** — identical `202` regardless of whether the email
   exists; password hashing only on the new-email path.

### Required configuration

| Env | Purpose |
|-----|---------|
| `JWT_SECRET` | Signs Custom JWTs **and** email-verify/reset tokens. Required. |
| `STUDIO_SESSION_TTL`, `FRONTEND_SESSION_TTL` | Optional per-realm access-token TTL (defaults `12h` / `15m`; `FRONTEND_SESSION_TTL` accepts `60` seconds to `30d`). |
| `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` | Optional refresh grace window of the `frontend` realm, whole seconds `0`–`60` (default `10`, `0` = off; see §4d). |
| `STUDIO_REFRESH_REUSE_GRACE_SECONDS` | Optional refresh grace window of the `studio` (staff) realm, whole seconds `0`–`60` (default `0` = off: staff keep strict reuse detection; see §4d). |
| `STUDIO_REFRESH_TTL`, `FRONTEND_REFRESH_TTL` | Optional per-realm refresh-token TTL / login horizon (defaults `30d` / `90d`). |
| `REFRESH_COOKIE_SAMESITE`, `REFRESH_COOKIE_DOMAIN`, `REFRESH_COOKIE_SECURE` | Optional cross-domain refresh-cookie attributes (see §4d). |
| `LUMIBASE_SMTP_URL`, `LUMIBASE_MAIL_FROM` | Outbound verification email. Without it, the user stays `invited` (no link sent). |
| `CORS_ALLOWED_ORIGINS` | Must include your Next.js origin. |
| site `siteUrl` | Builds the `…/verify-email?token=` link in the email, unless `auth.hostedPages` is on (§4h). |

---

## 4b. Granting subscribers read access to content

A freshly registered subscriber can log in but **sees nothing** — the
`subscriber` role is empty by design. Grant content read explicitly
(admin-only, `requireSiteAdmin`):

```
# Subscribers can read PUBLISHED articles (default publishedOnly=true)
POST /api/v1/users/subscriber-access
  { "collection": "articles" }

# All rows, only some fields:
POST /api/v1/users/subscriber-access
  { "collection": "pages", "publishedOnly": false, "fields": ["title","body"] }

GET    /api/v1/users/subscriber-access            # list current grants
DELETE /api/v1/users/subscriber-access/articles   # revoke
```

This attaches `read` permissions (Policy DSL) to a shared `subscriber`
policy bound to the role — `publishedOnly: true` compiles to the row-level
filter `{ status: { _eq: 'published' } }`. Grants take effect within ~60s
for already-authenticated subscribers (PermissionService bundle cache TTL).

> Use this instead of hand-editing policies in Studio when you just want
> "subscribers can read published X" — it is the minimal, audited primitive.

### Email templates

The verification, resend, and reset emails render a site DB template when
one exists (and is enabled), else a built-in inline fallback — so the flows
work out of the box. To customize, add an enabled email template with key:

| Key | Used by | Vars |
| --- | --- | --- |
| `email_verification` | register + resend-verification | `email`, `siteName`, `siteUrl`, `verifyUrl`, `token` |
| `password_reset` | forgot-password | `email`, `siteName`, `siteUrl`, `resetUrl`, `token` |

`verifyUrl`/`resetUrl` are empty when the site has no `siteUrl`; the link is
otherwise `${siteUrl}/verify-email?token=…` / `${siteUrl}/reset-password?token=…`.

## 4c. Forgot / reset password (end-users)

Self-service password recovery (distinct from the admin backup-code
recovery in the Setup Wizard):

```
POST /auth/forgot-password { email }      → generic 202; emails a 1h reset link
   (link → frontend /reset-password?token=…)
POST /auth/reset-password  { token, password }  → sets new password hash
```

The reset token is a stateless `password-reset` JWT (same pattern as
email verification). Trade-off: no per-token revocation and the link stays
valid for its 1h TTL; rotate `JWT_SECRET` to invalidate all outstanding
links. A successful reset **revokes all refresh tokens** for the user on
every site (the password is global), so existing sessions can no longer be silently renewed (any still-valid access
JWT survives only until its short TTL expires).

### Who carries the reset link

The password opens every site the account belongs to, but a site's URL and
`password_reset` template are edited by that site's admin. So the link depends
on how far the account reaches:

| Account | Link |
| --- | --- |
| No access to the requesting site | No email; same generic `202` |
| Belongs only to the requesting site | Site link: `${siteUrl}/reset-password?token=…`, site template |
| Also belongs to another site, is in an organization, or is the bootstrap admin | Instance link: Studio page `${LUMIBASE_STUDIO_URL}/reset-password` (or `${LUMIBASE_PUBLIC_URL}/reset-password`), built-in email |

**Set `LUMIBASE_STUDIO_URL`** to the origin that serves the Studio when it differs
from the API's; when Studio and the API share one origin, `LUMIBASE_PUBLIC_URL` is
enough. Without either, accounts in the last row get no reset email and the server
logs a warning. The link is never built from the request's `Host` or `Origin`.

## 4d. Silent session renewal (refresh tokens)

The access JWT (`12h`/`15m`) is a short working credential; a rotating,
server-tracked **refresh token** renews it without re-entering credentials,
up to the realm's refresh horizon (default `studio` 30d / `frontend` 90d,
env `STUDIO_REFRESH_TTL` / `FRONTEND_REFRESH_TTL`).

```
POST /auth/login    → { token, refreshToken, refreshTokenExpiresAt }  (+ httpOnly cookie)
POST /auth/refresh  → { token, refreshToken, refreshTokenExpiresAt }  (rotates; cookie or body)
POST /auth/logout   → revokes the family + clears the cookie
```

Security model (`services/auth/refresh-token.ts`, table `lumibase_refresh_tokens`):

- **Hashed at rest** — only `sha256(plaintext)` is stored; plaintext is
  returned once per login/refresh.
- **Rotation** — every refresh revokes the presented row and issues a
  successor in the same `familyId` (one-time use).
- **Reuse detection** — presenting an already-revoked token (theft signal)
  revokes the entire family, forcing a fresh login.
- **Grace window** — with a `15m` access token, two tabs or two serverless
  instances often refresh with the same token at once. A `frontend` token
  rotated less than `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` ago (default `10`, `0`
  turns it off, at most `60`) that is presented again gets the **same** successor refresh
  token the first caller received, plus an access token for the same session,
  instead of a family revoke. Every condition must hold: the token was retired
  by a rotation (not by a sign-out), the successor is in the same family and
  has not been used or revoked, the request carries the same `User-Agent` the
  successor was issued to, and the grace was not used yet — it is granted
  **once per rotation** (column `grace_used_at`, migration `0083`). Anything
  else is reuse, exactly as before. The window is measured with the
  database clock, so clock skew between app instances does not move it. A
  sign-out or revoke that is still in
  progress wins: the successor row is locked before the answer, so a
  revoked successor is never handed out. The `studio` (staff) realm keeps
  strict reuse detection unless `STUDIO_REFRESH_REUSE_GRACE_SECONDS` opts in.
  The successor's secret is derived from the presented token with
  HMAC-SHA256 under a purpose subkey of `JWT_SECRET`
  (`HMAC(JWT_SECRET, "lumibase:refresh-successor:v1")`), so it can be returned
  again without the plaintext being stored. Changing `JWT_SECRET` only affects
  rotations made in the seconds before the change: their re-presentation is
  treated as reuse. The `User-Agent` is not a secret: whoever holds a token
  that was rotated seconds ago and sends the same `User-Agent` also receives
  the successor, once. That is the price of the window; set `0` where a
  double refresh is never expected. Every grace answer is recorded: an audit
  row `refresh_grace_used` and the auth event `session.refresh_grace`, with
  the user and session ids, the realm, the rotation's age in ms and a keyed
  per-site hash of the `User-Agent` — no token, no IP, no raw `User-Agent`.
- **Realm never widens** — every renewal resolves roles and realm again, so a
  role demoted out of Studio renews as `frontend`. The reverse is refused: a
  `frontend` family (social sign-in, email code, magic link, site passkey —
  none of them challenges a staff second factor) whose account now has Studio
  access on the site is revoked with `401 SIGN_IN_REQUIRED`, and the user signs
  in again at `/auth/login`.

**Transport — both:** the token is set as an `httpOnly` cookie (path-scoped
to `/api/v1/auth`) **and** returned in the body. Cookie suits browser apps;
the body value suits cross-origin SPAs/SDKs where the cookie may be dropped.

Cookie attributes are env-configurable for cross-domain setups
(`refreshCookieSettings`):

| Env | Default | Notes |
| --- | --- | --- |
| `REFRESH_COOKIE_SAMESITE` | `Lax` | Set `None` when the frontend is on a **different site** than the API (cross-site). `None` forces `Secure`. `Strict` also accepted. |
| `REFRESH_COOKIE_DOMAIN` | _(host-only)_ | e.g. `.example.com` to share the cookie across subdomains (`app.` ↔ `api.`). |
| `REFRESH_COOKIE_SECURE` | `true` | Set `false` only for local `http` dev. Ignored (forced `true`) when SameSite=`None`. |

For a cross-site browser frontend you must also: serve both over HTTPS, set
`CORS_ALLOWED_ORIGINS` to the exact frontend origin (no `*`), and have the
client send `credentials: 'include'`.

**CSRF:** because the cookie is ambient (auto-sent under `SameSite=None`),
`/refresh` and `/logout` require a custom **`X-LumiBase-Refresh`** header
when the token comes from the cookie. A cross-site simple request cannot set
a custom header (and doing so from JS triggers a CORS preflight the server
gates), so this neutralises CSRF for the cookie path. Body-token callers are
exempt. The header is allow-listed in CORS; cross-site clients must send it
(any non-empty value).

## 4e. Account self-service (authenticated)

For a logged-in user (`bearer`, under `/api/v1/me`):

- **Change password** — `POST /me/change-password` verifies the current
  password, sets the new hash, and revokes all refresh tokens so other
  sessions can't be silently renewed. SSO/passwordless accounts get
  `NO_PASSWORD`.
- **Session management** — now that refresh tokens are tracked,
  `GET /me/sessions` lists the caller's active sessions (no token material),
  `DELETE /me/sessions/:id` revokes one, and `DELETE /me/sessions` revokes
  all (logout everywhere). Expired/revoked rows are swept by the hourly
  prune (§4d).
- **Sessions & devices (#730).** A *session* is one refresh-token rotation
  family. Every login and refresh signs the family id into the access JWT
  as `sid`, so:
  - each `GET /me/sessions` row carries a stable `sessionId` (survives
    rotation), `startedAt` (oldest retained token of the session),
    `lastSeenAt` (last refresh), `lastIp`, `lastUserAgent` and
    `current: true` for the session making the request;
  - `DELETE /me/sessions/:id` takes the `sessionId` (the live row `id` still
    works for older clients) and returns `{ sessionId, revoked, current }`;
    revoking the current session also clears the refresh cookie;
  - `DELETE /me/sessions?scope=others` signs out every session except the
    current one (`{ status: 'other_sessions_revoked', revoked }`). A token
    without `sid` gets `409 NO_CURRENT_SESSION` instead of being treated as
    "all";
  - **revocation is immediate on both runtimes**: `withAuth` rejects an
    access JWT whose `sid` has no live refresh row left (one indexed lookup
    per bearer request, on the system handle so a Studio token acting on a
    sibling site still resolves). Access tokens minted before `sid` existed
    skip the check until they expire;
  - **confirming TOTP enrolment** (`POST /me/tfa/confirm`) signs out every
    *other* session — they were authenticated with the password alone —
    and keeps the enrolling device. When it is the first factor (TOTP or a
    first passkey), the enrolling session itself is upgraded to TFA-verified
    and the response returns its new token pair (#1048). Password
    change/reset still kills every session, including the current one
    (`tokenVersion` bump);
  - audit events: `session_revoked` (`sessionId`, `current`) and
    `sessions_revoked` (`scope: all | others`, `revoked`); `mfa_enrolled`
    gains `revokedOtherSessions`.

  Studio shows the list under **Settings → Security → Active sessions**,
  with "Sign out" per device and "Sign out other sessions".

- **Delete account (#1049).** `POST /me/delete` (POST, not `DELETE /me`:
  the request carries secrets, and some proxies drop a body on DELETE).
  `GET /me/delete` is the preflight the Studio reads first.
  - **Typed confirmation**: `confirmEmail` must equal the account email
    (case-insensitive, trimmed), else `400 EMAIL_CONFIRMATION_MISMATCH`.
  - **Re-authentication**, decided by the account, not by the body:
    a password account sends `password` (`400 PASSWORD_REQUIRED`,
    `401 INVALID_CREDENTIALS`) plus one enrolled second factor — `code`
    (TOTP), `recoveryCode`, or `passkey` — else
    `401 SECOND_FACTOR_REQUIRED` (with `methods`), `401 INVALID_CODE`,
    `401 INVALID_PASSKEY`. An account without a password must present a
    passkey with user verification (`401 PASSKEY_REQUIRED`); a recovery
    code alone is not enough there. An account with neither a password nor
    a passkey (SSO, Cloudflare Access) gets `409 REAUTH_UNAVAILABLE`: a live
    session alone is not re-authentication, so an administrator (or SCIM)
    removes it. The passkey comes from
    `POST /me/delete/passkey-options` → `{ceremonyId, options}`, a
    `stepup` ceremony bound to the caller that cannot be used to sign in.
    Every attempt draws from the caller's TOTP verify budget (`429`).
  - **Guards** (`409`, one error per blocker, each with `ids`):
    `LAST_ORGANIZATION_OWNER` (the only *active* owner of an organization),
    `LAST_SITE_ADMIN` (holds an `admin_access` role on a site no other
    active account can administer — another admin role holder, an
    organization owner/admin, or the bootstrap admin), and
    `LAST_INSTANCE_ADMIN` (the bootstrap admin while no other active
    account holds an administrator role). They run before the password and
    second factor are checked, so a recovery code is never spent on a
    refused request.
  - **On success** (`{ data: { status: 'deleted' } }`), in one transaction:
    `users.status = 'deleted'`, `tokenVersion + 1` (every access JWT dies),
    `passwordChangedAt = now` (every reset link dies), every refresh token
    on **every** site revoked, passkeys, TOTP credential and recovery codes
    deleted, API keys the user created revoked. The refresh cookie is
    cleared and `account_deleted` is audited (re-auth method and counts in
    `metadata`).
  - `deleted` is **terminal**: login, refresh, passkey and social sign-in,
    Cloudflare Access, password reset, email verification and its resend,
    invites, SCIM `PUT`/`PATCH`/`DELETE` and the admin `PATCH /users/:id`
    never turn it back into `active` (the admin edit answers
    `409 ACCOUNT_DELETED`; setting `status: 'deleted'` there is refused
    because it would skip the credential sweep).
  - **Out of scope** for now: what happens to the profile and to content,
    items and revisions the user authored (hard delete, anonymisation,
    grace period), admin deletion of another account, and GDPR Art. 17
    request handling. The `users` row, its memberships and its email stay; the
    address cannot be re-registered.

  Studio: **Settings → Security → Delete account**, a danger-zone section
  with "Download my data" (`GET /me/data-export`) and a dialog that asks
  for the email, the password, and the TOTP code only when TOTP is
  enrolled (or a recovery code or passkey). On success it signs out locally
  and returns to the login page.

## 4f. Two-factor authentication (TOTP)

Native, per-user, **opt-in**. Enrollment lives in Studio under
**Settings → Security**; there is no wizard step and no tenant-wide switch
(the existing `enforceTfa` policy flag is what makes 2FA mandatory for a
role). Only the `studio` realm is challenged — subscriber (`frontend`)
logins are unaffected unless the site turns on `auth.frontendMfa` (§4g).

**Login becomes two legs.** `POST /auth/login` verifies the password as
before, then, if the user has a verified TOTP credential, returns
`{ status: 'mfa_required', challengeToken, expiresIn }` instead of a session.
The client posts that token plus a code to `POST /auth/verify-totp`, which
returns the normal login payload with `amr: ["pwd", "totp"]`.

The challenge token is a 5-minute HS256 JWT on the `mfa-challenge` audience,
so `withAuth` will never accept it as a session. Each challenge allows 5
second-factor attempts: a wrong code uses one and leaves the challenge usable,
the fifth wrong one spends it, and a right one spends it at once (only one
session per challenge, even for two right codes sent together). Attempts are
counted in the cache provider under the challenge's `jti`, so a captured token
cannot be replayed (`takeMfaChallengeAttempt` / `completeMfaChallenge` in
`apps/cms/src/modules/mfa/totp-service.ts`). A counter that fails (Redis down
or reconnecting) refuses the attempt with `401 INVALID_TOKEN`; only a
deployment with no counter at all (Workers without the counter Durable Object)
falls back to one attempt per challenge. `verify-totp`
is a public path (the caller has no session yet) and is therefore listed in
the `withAuth`, `site-membership`, and `studio-access` public sets — the
handler derives `userId`/`siteId` from the signed challenge, never from
client input, and re-checks the challenge's `siteId` against the resolved
tenant. Attempts are rate-limited per user (10) and per IP (30) per 15 min.

**Where secrets live.** The base32 seed is written only as a KeyProvider AEAD
envelope (`lumibase_user_totp_credentials.secret_ciphertext` +
`secret_key_id`), so production enrollment requires `ENCRYPTION_KEY`. The
plaintext seed is returned exactly once, by `POST /me/tfa/setup`, and is not
readable afterwards. The eight recovery codes are shown once and persisted as
PBKDF2 hashes (`lumibase_user_totp_recovery_codes`), single-use, with the
consuming IP recorded. Replay inside the verify window is blocked by
`last_used_step`. `users.tfa` holds only non-secret enrollment state.

**Confirming takes one setup, once.** Only the latest `POST /me/tfa/setup` can
be confirmed: `POST /me/tfa/confirm` with the secret of an earlier one (a
second tab) answers `409 SETUP_SUPERSEDED`. Of two parallel confirms one wins
and the other gets `409 TFA_ALREADY_ENABLED`, so the recovery codes on screen
are always the stored ones. A setup that was never confirmed enables nothing
and expires after 10 minutes (`410 SETUP_EXPIRED`).

**Do not leave before saving the recovery codes.** While the code is being
checked, and until you choose **I have saved these codes**, Studio asks before
you leave the page. If the tab was closed or the connection dropped anyway,
**Settings → Security** in the same browser offers to create a new set with
the password and an unused code (`POST /me/tfa/recovery-codes`); the old codes
stop working.

**Mutating 2FA needs step-up.** Setup, recovery-code regeneration, and
disable all require the current password; the latter two also require a second
factor — a live TOTP code, or, for disable only, a recovery code, so that a
user whose seed can no longer be decrypted can still remove the dead factor. Disabling bumps `tokenVersion` and revokes refresh tokens, so a
stolen session cannot quietly downgrade the account's protection. Enroll and
disable both write audit events (`mfa_enrolled` / `mfa_disabled`); failed
verifies write `mfa_verify_failed`. TOTP codes, seeds, recovery codes, and
challenge tokens are on the audit logger's drop list, so none of them can
reach the audit trail.

**Key lifecycle.** The seed is wrapped by whichever key was active at
enrollment, and the row pins that version in `secret_key_id`; decryption
resolves the key from the envelope. Two consequences operators get wrong: the
envelope migration (`POST /admin/encryption/envelope/migrate`) re-wraps item
fields only and never touches this table, so **an old key must stay configured
for as long as any seed references it**; and because one deployment-wide key
wraps every seed, **rotating after a key leak does not protect existing
enrollments** — those users must re-enroll. The AAD (`totp-secret|<userId>`)
prevents replaying one user's ciphertext under another id; it is not a
confidentiality boundary. Full procedures in
[Encryption key operations](../operations/encryption-keys.md).

**Multi-tenancy.** A TOTP credential belongs to the **identity**, not to a
site — the tables are keyed by `user_id` only, matching the single identity
store (§2) and the existing `lumibase_admin_backup_codes`. Enrolling once
protects the user's login on every site they belong to, which is the intended
behaviour; there is no per-site enrollment and nothing to isolate by
`site_id`. Tenant-scoped side effects still are: the audit events are written
with the request's `siteId`, and disable revokes refresh tokens for the
current site. Env knobs are deployment-wide: `ENCRYPTION_KEY` (required to
enroll) and `LUMIBASE_TOTP_ISSUER` (label in authenticator apps, default
`LumiBase`).

**Passkeys.** Passkeys (WebAuthn) sit beside TOTP: as the second factor after
the password (`amr: ["pwd","webauthn"]`) or as a passwordless staff sign-in
(`amr: ["webauthn"]`), both setting `tfaVerified`. When a user has a passkey,
`/auth/login` adds `methods` to the `mfa_required` response. Recovery codes are
shared with TOTP. See [Passkeys](./passkeys.md).

**Where `enforceTfa` applies.** A policy with `enforceTfa: true` requires a
TFA-verified session for **every** route the session reaches — items, files,
media, flows, imports, releases, AI and MCP as well as the Studio management
API — whatever the client (Studio, SDK, script or `curl`). Before #987 the
check ran only on requests that identified themselves as Studio or hit a
Studio management prefix, so an un-enrolled user under an `enforceTfa` policy
could still write content from a non-Studio client. The rules:

- A user who must have 2FA but has not enrolled reaches the enrollment
  endpoints (`/me/tfa`, `/me/tfa/setup`, `/me/tfa/confirm`, `/me/passkeys`,
  `/me/passkeys/registration-options`) and nothing else; every other request
  answers `403 TFA_REQUIRED`.
- An enrolled user needs a session whose token carries `tfaVerified` (or an
  `amr` with `totp` / `webauthn`); a password-only session answers
  `403 TFA_REQUIRED`. The session that enrolls the first factor is the
  exception: proving the factor upgrades it, and the enrolment response
  carries its TFA-verified token pair (#1048).
- API keys are non-interactive credentials and are **not** subject to
  `enforceTfa`; restrict them with their own policies and expiry. Anonymous
  (public-role) requests have no session and are not affected either.
- `appAccess` is unchanged: it is still checked only on the Studio surface.
- The Studio's boot reads (`GET /permissions/me`, `GET /me/preferences`,
  `GET /me/admin-path`) are also open to an un-enrolled user, so the Studio
  can load and route them.
- Each `403 TFA_REQUIRED` says why in `errors[0].details.reason`:
  `enrollment_required` (enrol a factor) or `verification_required` (sign in
  again with it). The Studio uses it: the first sends the user to
  **Settings → Security** with a banner, the second signs them out to the
  login screen with a notice. After enrolling, the session is still
  password-only, so the next request answers `verification_required` and the
  user signs in once more with the new factor.

**Administrator MFA at setup.** The setup wizard binds an **Administrator
MFA** policy (key `administrator_mfa`, `enforceTfa: true`, no other access)
to the Administrator role when `LUMIBASE_ADMIN_REQUIRE_MFA` is `true`, or,
when that variable is unset, in production (`LUMIBASE_ENV` or `NODE_ENV` is
`production`) with an encryption key configured — without one TOTP enrolment
is not available. `LUMIBASE_ADMIN_REQUIRE_MFA=false` turns it off. To drop it
later, detach or delete the policy in Settings → Access. Sites created later
from an organization do not get the policy; add `enforceTfa` to their
policies yourself.

**Second factor across renewal.** The refresh-token family records the
login's `amr` (`lumibase_refresh_tokens.amr`, migration `0044`), so
`/auth/refresh` re-issues `tfaVerified` + `amr` for a session that started
with TOTP or a passkey. Families minted before `0044` renew without the claim
— those users sign in again once to start a family that carries it.

## 4g. Second factors and passwordless sign-in for subscribers (frontend realm)

Off by default. A site turns it on with the site setting `auth.frontendMfa`
(written through `POST /api/v1/settings`, which validates it and answers
`400 SETTING_INVALID` for a value the sign-in path could not use):

```json
{
  "mode": "optional",
  "passkeys": true,
  "emailOtp": true,
  "passwordless": true,
  "origins": ["https://shop.example.com"],
  "rpId": "example.com"
}
```

| `mode` | What a `frontend` password sign-in does |
|---|---|
| `off` (also: absent or malformed) | Exactly what it did before: a token from the password alone. |
| `optional` | Challenge a user who has a TOTP, or a passkey on this site. |
| `required` | Always challenge, so a `frontend` token is never issued from the password alone. A user with nothing enrolled is offered the emailed code. |
| `risk` | Challenge only when the anomaly detector triggers. With no factor to offer: `401 MFA_REQUIRED`. |

The challenge is the same `mfa_required` response as the Studio's.
`methods` lists the user's `totp`, `webauthn` (a passkey registered on this
site, with `passkeys: true`). `email_otp` is listed only for a user with neither
(with `emailOtp: true`, or always under `required`): the emailed code never
stands in for an enrolled factor. Each is finished on its own endpoint, and they share
the challenge's 5 attempts: a wrong factor uses one, a right one spends the challenge
(one session per challenge, §4f):

- `totp`: `POST /api/v1/auth/verify-totp`, as in §4f. TOTP stays per user, so
  a subscriber enrols it through the same `/me/tfa/*` endpoints.
- `webauthn`: `POST /api/v1/auth/passkey/options` + `/passkey/verify`, on the
  site's own relying party. See [Passkeys §9](./passkeys.md).
- `email_otp`: `POST /api/v1/auth/email-otp/send` with the `challengeToken`
  emails a six-digit code (`202`); `POST /api/v1/auth/verify-email-otp`
  with the `challengeToken` and `code` returns the session, `amr: ["pwd","otp"]`
  and `tfaVerified`.

The code is stored in the runtime cache as an HMAC keyed with `JWT_SECRET`,
for 10 minutes, with at most 5 attempts and single use
(`apps/cms/src/services/auth/email-otp.ts`). Sending is rate limited per user
(5) and per IP (20) per 15 minutes; checking per user (10) and per IP (30).

**Passwordless (`passwordless: true`).** A separate switch from `emailOtp`,
allowed with `mode: "optional"` only: a mailbox alone is weaker than a password
plus a factor, and passwordless sign-in runs no anomaly detector, so it cannot
coexist with `required` or `risk` (the setting is refused on write). Four public
endpoints, answering `404 PASSWORDLESS_DISABLED` when the site has not turned
them on:

| Endpoint | Body | Answer |
|---|---|---|
| `POST /api/v1/auth/otp/request` | `{ email }` | `202` always |
| `POST /api/v1/auth/otp/verify` | `{ email, code }` | session, `amr: ["email_otp"]` |
| `POST /api/v1/auth/magic-link/request` | `{ email, redirectUrl }` | `202` always; `400 REDIRECT_NOT_ALLOWED` when `redirectUrl` is not on one of `origins` |
| `POST /api/v1/auth/magic-link/verify` | `{ token }` | session, `amr: ["email_link"]` |

A request answers the same `202` for every address. A code or link (15
minutes, single use, appended to `redirectUrl` as `?token=`) is mailed only to
an active, unlocked member of this site whose role has no Studio access, who
has **no second factor enrolled** (an account with a TOTP or a passkey signs in
with it, not around it), and who belongs to **this site alone**. The session is
always `frontend` and is **not** TFA-verified (one factor: the mailbox). The
mail uses the site's `login_code` / `login_link` email template when one is
enabled, otherwise a built-in message.

**Accounts of more than this site never sign in without their password.** An
account that also belongs to another site or to an organization, or the
bootstrap account (the password reset's `instance` reach), gets no code or link
here, and one mailed before it reached further is refused at `verify` with
`403 PASSWORDLESS_NOT_ALLOWED`. This site's admin edits both the mail template
and the `origins` the link points to, so could read either; the session would
then serve that account everywhere (a linked social identity signs in on its
other sites, where `/auth/refresh` resolves the Studio realm). For the same
reason the `email_otp` second-factor code of such an account is always sent in
the built-in message, never the site's `login_code` template.

**Every path ends in the same gate.** Every session above is minted by
`completePasswordLoginSession`, so the auth hooks run first and the sign-in is
recorded (`login_success` with `method: email_otp` / `magic_link`) only once
they let it through.

**Fail closed.** A frontend sign-in that cannot read `auth.frontendMfa` answers
`503 AUTH_POLICY_UNAVAILABLE` instead of skipping a factor the site may require.
Studio sign-ins never read the setting. The rules live in
`apps/cms/src/services/auth/frontend-mfa-settings.ts`; the endpoints in
`apps/cms/src/routes/frontend-otp.ts`.

## 4h. Hosted auth pages (sites without a web frontend)

A site whose end users sign in from a desktop or mobile app has no web page
for the links in the verification and password-reset emails, which are built
as `${siteUrl}/verify-email?token=…` and `${siteUrl}/reset-password?token=…`.
The site setting `auth.hostedPages` makes the instance serve those two pages
itself (written through `POST /api/v1/settings`, which answers
`400 SETTING_INVALID` for a value it cannot use):

```json
{
  "enabled": true,
  "returnUrl": "wordai://auth/callback",
  "appName": "WordAI"
}
```

| Field | Meaning |
|---|---|
| `enabled` | Required. `true` points the emails at the hosted pages. |
| `returnUrl` | Optional. The "Open the app" button shown after success, with `event=email_verified` or `event=password_reset` added. Checked against an allowlist: an `https` URL (`http` on loopback only), or the app's own URL scheme in the form `myapp://…` (or a reverse-DNS scheme such as `com.example.app:/…`). Browser-internal and operating-system handler schemes (`javascript:`, `file:`, `ms-msdt:`, `search-ms:`, `intent:` …) are refused. It never carries a token: the app signs in through `/auth/login` afterwards. |
| `appName` | Optional, 1–60 characters. The name on the pages; defaults to the site's display title. |

**Where the pages live.** `GET /api/v1/hosted-auth/verify-email` and
`GET /api/v1/hosted-auth/reset-password`, on the site's own host: its primary
active domain, else an active free subdomain (`<label>.lumibase.dev`, see
[Free subdomains](#free-subdomains-for-hosted-pages)), else any active domain,
else the instance's `LUMIBASE_PUBLIC_URL`. With none of these the email keeps
the `siteUrl` link. The link carries `?site=<id>` and puts the token in the
fragment (`#token=…`), so the token never reaches the server's access logs;
the page script removes it from the address bar.

**What the pages do.** Nothing of their own. The page script
(`/api/v1/hosted-auth/hosted-auth.js`, same origin, no inline script) calls
`POST /api/v1/auth/verify-email` or `POST /api/v1/auth/reset-password` with
`X-Lumi-Site`, so the rate limits, password policy, identity-pool and
site-access checks and audit events of those endpoints apply unchanged. A host
that is a site's domain only serves that site's pages (`?site=` naming another
site answers `400`). `?site=` picks the site only on a shared host: the host of
`LUMIBASE_PUBLIC_URL`, `api.<free suffix>` (`api.lumibase.dev`), the other
platform hosts or `localhost`; any other host that is not a site's domain
answers `400`. A site that has not turned the pages on answers `404`, the same
English page as an unknown site id. Pages reached by `?site=` on a shared host
count against a small per-IP budget (`429` beyond it). After a network error, a
server error or a `429`, the verify page offers "Try again" with the same token.
The pages follow the site's `defaultLanguage` (Vietnamese or English) and
`branding.brandColor`.

**Scope.** Only the two site emails change. A reset for an account that reaches
beyond the site (the `instance` reach) still links to the Studio reset page.
The pages do not sign anyone in; a desktop app signs in with `/auth/login`,
or with the emailed code of §4g (`/auth/otp/*`), which needs no page at all.

### Free subdomains for hosted pages

A site claims `<label>.lumibase.dev` with
`POST /api/v1/domains` `{ "kind": "subdomain", "hostname": "<label>" }`
(site admin). The row in `lumibase_site_domains` is active at once and maps the
host to the site; no deploy or configuration change is needed per site. The
host mapping is cached without expiry and deleted with the domain. When it is
missing from the cache, the tenant middleware reads `lumibase_site_domains` on
the default database and refills the cache, within a per-IP budget of such
lookups. Site domains are control plane: they live on the default database
even for a site on its own database (database routing), so that site is found
the same way.
Reserved labels (`api`, `studio`, `docs`, `www` …, `RESERVED_SUBDOMAIN_LABELS`
in `@lumibase/contracts`) and the hosts of `LUMIBASE_PUBLIC_URL` and
`LUMIBASE_STUDIO_URL` cannot be claimed (a validation error, or
`409 DOMAIN_RESERVED`) and never route to a site. A
deployment serves these hosts once a wildcard DNS record for the free-domain
suffix (`LUMIBASE_FREE_DOMAIN_SUFFIX`) points at the API. On Cloudflare Workers
the route `*.<suffix>/api/*` already covers the hosted pages.

## 5. Staff onboarding (do NOT use self-service)

Staff are created **invite-only**:

```
POST /api/v1/users/invite     (requireSiteAdmin)
  { "email": "editor@acme.com", "roleId": "<member|administrator role id>" }
```

This creates/links the user with a Studio role (`appAccess: true`) and
sends a best-effort invite email. A new invitee is a pending placeholder
(`status: 'invited'`, no password), so the email carries an accept link to the
Studio page `/accept-invite?token=…`, where they set their first password
(`POST /api/v1/auth/accept-invite`) and the account becomes `active`. The link
is built from the inviting request's `Origin` only when that origin is already
trusted (same origin as the API, `LUMIBASE_PUBLIC_URL`, or
`CORS_ALLOWED_ORIGINS`); otherwise the email has no link. It expires after 7
days; inviting the same address again sends a fresh one. Teammates invited in
the Setup Wizard get the same email once setup completes.

An address that already belongs to an account outside the site is **not**
added on the inviter's word: accounts are instance-wide, so that would let any
site administrator put someone else's account into their site. The owner gets
the built-in message (never the site's `teammate_invite` template) with a link
to `/accept-invite?mode=join&token=…`, which names the site and adds them only
when they confirm (`POST /api/v1/auth/site-invite`). Until then the invite
response carries only the account id and the address typed, and the account
does not appear in the site's members. The AI `inviteUser` skill cannot send
that link and refuses such an address with `CONSENT_REQUIRED`. The same holds
for a pending invitation from **another** site: a placeholder is bound
directly only while it reaches nothing beyond the inviting site (no other
site's membership, no organization membership). Invite mail always goes to
the account's stored address, never the alias the inviter typed (under the
`root` identity mode those can be different mailboxes).

The site's `teammate_invite` template is edited by the site administrator, so
a set-password link may pass through it only while the account belongs to
that site alone. For an account that reaches beyond the site, the link goes
out in the built-in message only, and `POST /api/v1/auth/accept-invite`
refuses a link minted while the account was site-only once it reaches beyond
the site (ask for a new invitation). SCIM follows the same consent rule:
`POST /Users` never binds an existing account, `POST /Groups` only groups the
site's own users, and `PUT`/`PATCH`/`DELETE` never rewrite an account that
reaches beyond the site.
`POST /api/v1/roles/:id/users` and an access import only change the role of
someone already in the site; neither creates a membership. Enforce TFA on admin roles via a policy
with `enforceTfa: true` (`withStudioAccess` then requires a TFA-verified
session on every route, not only in Studio — see §4f).

### Inviting teammates during setup

The quick setup wizard's **Invite teammates (optional)** list sends
`invites: [{ email, role }]` with `POST /api/v1/setup/complete`. Each invitee is
created as a `status: 'invited'` user in the same transaction as the bootstrap
admin. The roles, highest first (a new row defaults to `member`):

| Role | What setup writes | Access once the account is active |
|------|-------------------|-----------------------------------|
| `owner` | `organization_members` role `owner` on the organization setup creates, plus `user_sites` and `user_roles` with the default site's `administrator` role | The bootstrap admin's access — every site and project of the organization, its members, keys and billing — without `isBootstrap` |
| `admin` | `user_sites` with the `administrator` role | Administrator of the default site; no organization membership |
| `member` | `user_sites` with the `member` role | Standard Studio access without admin privileges |

- Only the bootstrap admin runs setup, so only the bootstrap admin can grant
  `owner` there. Later changes go through `POST /api/v1/orgs/:orgId/members`,
  where only an owner can add or change an owner.
- Several owners are allowed. Removing or demoting the last owner is still
  refused with `409 LAST_OWNER`.
- The membership rows exist from the start but act for nothing while the
  account is `invited`: organization authority requires `status: 'active'`.
- Setup creates one site, so `admin` there is already scoped to it. Admin of
  another site is granted later from that site's **Users** page (see below).

### Admin scope and delegation

Admin authority follows the existing data model; there is no separate project
tier below a site:

| Tier | How it is held | Administers |
|------|----------------|-------------|
| Organization | `organization_members` role `owner` or `admin`, or the bootstrap admin | Every site of the organization (inherited administrator role, audited as `organization_site_access`) |
| Site | `user_sites` / `user_roles` with that site's `administrator` role | That one site |
| Member | Any other role of the site | What the role's policies allow |

Authority is delegated downward only:

- Organization owners and admins are managed at `/api/v1/orgs/:orgId/members`.
  Only an owner can add, change or remove an owner, and `LAST_OWNER` applies.
- On `/api/v1/users` (`requireSiteAdmin`), the `roleId` on invite and update
  must be one of the active site's roles, or `400 ROLE_NOT_IN_SITE`.
- A site-scoped admin (not an organization owner/admin) cannot update or remove
  the bootstrap admin or an owner/admin of the site's organization:
  `403 OUTRANKS_SCOPE`.
- Account `status` is account-wide, so a site-scoped admin can change it only
  for someone who belongs to no other site: `403 STATUS_OUTSIDE_SCOPE`.
  Sending the unchanged status with a role change is not a change.
- A suspension records its source (`suspended_by`: `admin`, `directory_sync`,
  `anomaly`), and only that source lifts it (#1250). `PATCH /api/v1/users/:id`
  suspends as `admin`, and re-activating an account another source suspended
  answers `409 SUSPENSION_SOURCE_MISMATCH` with `suspendedBy`, nothing changed.
  SCIM suspends as `directory_sync` and its `active: true` lifts only that
  source's suspension; any other stays and the resource reads `active: false`.
- There is no impersonation endpoint. A token that carries an RFC 8693 `act`
  claim (minted by a host) is refused the owner-only self-service actions with
  `403 IMPERSONATION_FORBIDDEN`; see
  [Platform extension points](../architecture/platform-extension-points.md#acting-as-a-user-impersonation).
- `GET /api/v1/users` returns `organizationRole` (`owner`, `admin` or null) and
  `manageable` for each member. Studio's Users page shows the organization role
  and offers no edit or remove action on members the caller cannot manage.

---

## 6. Frontend (Next.js) integration notes

- **Store the token** as an httpOnly, `Secure`, `SameSite` cookie set by
  your Next.js route handler — not in `localStorage` (XSS exfiltration).
- **Send the tenant**: include `X-Lumi-Site: <siteId>` (or rely on
  subdomain resolution) on every CMS call.
- **Never call Studio APIs** (`/collections`, `/roles`, `/users`, …) from
  the public frontend — those require a `studio` token and `appAccess`; a
  `frontend` token is rejected by design.
- **Use an API key for build-time/ISR** server-to-server reads, not a user
  token; scope it to a read-only policy.
- **Token lifetime** is 24h; implement a refresh/re-login UX.

---

## 7. User and organization management over MCP

The stdio server in `packages/mcp-server` already exposes site user/team management, including `list_users`, `get_user`, `invite_user`, `update_user`, and `remove_user`. ADR-013 adds a separate organization plane; granting site administrator does not grant organization authority.

### Credential profiles

| Credential | Advertised tools | Site routing |
|---|---|---|
| `lbk_` | Existing site tool list | `LUMIBASE_SITE_ID` required |
| `lbo_` with a site pin | Site tools plus `get_organization`, `list_sites` | Pinned site |
| `lbo_` without a pin | Eight organization tools plus site tools | Each site tool requires `site`; organization calls omit the site header |

`LUMIBASE_READ_ONLY=true` hides mutation tools for every profile. Organization roles are fixed: owner/admin manage the organization, billing/member have no inherited site authority. An organization key is always admin, never owner, and cannot change who holds authority: member, organization-key and organization-settings writes require a user session, so a leaked key cannot add its holder as a human admin, mint replacement keys or enable its own MCP tools. It requests those changes through organization MCP for a human to approve; an approved `create_org_key` shows the new key once to the approver and the stored receipt keeps no plaintext. The same human must own both organizations to approve a transfer. Owners can rename the personal organization's `default` slug. Settings shows Organization to owner/admin even with one organization; only the switcher is hidden in that case.

### Mandatory organization approvals

Organization tools are gated by `contentOs.mcp.allowOrganizationTools` (off by default), overridden by `LUMIBASE_MCP_ORG_TOOLS=off`. Writes always use the organization harness and `ai_approvals`, regardless of the legacy site governance mode. `confirm=true` cannot grant approval and cannot trigger a REST fallback.

The requesting user/key is recorded and checked again before execution. A human owner/admin decides through the organization approval API or Studio. Owner-only changes still need an owner, and organization keys cannot read or decide human receipts. Domain changes and the receipt commit atomically, so retries cannot create duplicate sites or keys. A newly minted organization key appears only in the human receipt. Run audits carry `organizationId` and `runId`, including organization requests with zero sites.

### Site management and the auth boundary

Legacy site tools retain their existing governance modes. `LUMIBASE_MCP_GOVERNED=on` refuses a mutation without a canonical governed mapping; compatibility modes may use REST. Do not assume those site modes provide the mandatory organization approval contract. See [Governed tool contract](../mcp/governed-tool-contract.md).

Public registration, password login, verification, and reset remain HTTP authentication flows rather than MCP tools. Staff identity activation and organization membership remain separate operations. Use the existing invitation flow to activate a new staff account. See [Organization settings](../features/organizations.md) for the human workflow and the site-free recovery boundary.

---

## 8. Quick reference — files

| Concern | File |
|---------|------|
| Register / verify-email / resend-verification / login / forgot+reset password | `apps/cms/src/routes/auth.ts` |
| Subscriber content access endpoints | `apps/cms/src/routes/users.ts` |
| Auth methods + audience parsing | `apps/cms/src/middleware/auth.ts` |
| Studio access + frontend wall | `apps/cms/src/middleware/studio-access.ts` |
| Subscriber role provisioning | `apps/cms/src/services/auth/frontend-role.ts` |
| Subscriber content-read grants | `apps/cms/src/services/auth/subscriber-access.ts` |
| Token audiences + access/refresh TTL helpers | `apps/cms/src/services/auth/token-audience.ts` |
| Rotating refresh tokens (issue/rotate/revoke) | `apps/cms/src/services/auth/refresh-token.ts` (table `lumibase_refresh_tokens`) |
| Email-verify / password-reset tokens | `apps/cms/src/services/auth/{email-verification,password-reset}.ts` |
| Per-IP rate limit (register/resend/forgot) | `apps/cms/src/modules/auth/registration-guard.ts` |
| Identity pools (realm → pool resolution, pool-bound tokens, admin API) | `apps/cms/src/services/auth/identity-pool.ts` · `apps/cms/src/routes/admin-identity-pools.ts` |
| Email identity policy (normaliser, lookups, guarded mode change, invite) | `apps/cms/src/modules/email-identity/` · `apps/cms/src/routes/admin-email-identity.ts` |
| Verification / reset emails | `apps/cms/src/modules/email/{verify-email,password-reset}.ts` |
| Decision record | `docs/en/architecture/decisions/adr-011-user-management-realms.md` |

---

## 9. Hardening notes & known limitations

Verified fixes shipped with this feature (see CHANGELOG):

- **Single-use password-reset (H1).** `users.password_changed_at` (migration
  `0006`) is stamped on every reset/change; a reset token whose `iat`
  predates it is rejected (`isResetTokenStale`). A leaked or replayed link
  cannot set a second password, and issuing a newer reset invalidates older
  links.
- **Global unique email (H3).** Unique index on `lower(email)` (migration
  `0006`) is the DB backstop behind the check-then-insert in `/register`;
  a lost registration race surfaces as the same generic `202`.
- **Atomic refresh rotation (M1).** Rotation claims the row with a
  conditional `UPDATE … WHERE revoked_at IS NULL`; a concurrent loser is
  treated as reuse and the family is revoked, unless it is the same client
  inside the `frontend` grace window (§4d), which gets the winner's successor.
- **Audience-pinned session verify (M5).** `verifyCustomJwt` requires
  `aud ∈ {studio, frontend}`; a single-purpose `email-verify`/`password-reset`
  JWT can never be replayed as a session token. Tokens minted before
  per-realm audiences existed are rejected → the holder re-authenticates.
- **`/refresh` re-checks realm (M4).** Membership is re-verified and the
  audience recomputed from the role's *current* `appAccess` on every renewal.
- **Client IP off Cloudflare (H2, B160).** On the Docker/Node runtime the
  client IP is the TCP socket peer. `X-Forwarded-For` is used only when that
  peer is listed in `LUMIBASE_TRUSTED_PROXIES`, and is walked right to left
  past listed proxies, so the client-written left part is ignored.
  `CF-Connecting-IP` is not trusted on Node at all. A client can therefore
  neither rotate a header to escape an IP limit nor collapse all callers into
  one `unknown` bucket. Cloudflare Workers keep using `CF-Connecting-IP`.

Known limitations — **tracked follow-ups, not yet fixed** (accept or address
before relying on them in a hostile deployment):

- **M2 — no absolute session lifetime.** Refresh rotation grants a fresh TTL
  every hop, so a chain that refreshes at least once per refresh-TTL window
  lives indefinitely. Only a password change (which revokes all tokens) or
  explicit logout/session-revoke ends it. Add a family-origin cap if an
  absolute cap is required.
- **L2 — refresh cookie is host-scoped across tenants.** The
  `lumibase_refresh` cookie uses one name per host; on a shared-host
  multi-tenant deployment, logging into site B overwrites site A's cookie
  (a subsequent site-A cookie `/refresh` then 401s and clears). Body-token
  transport is unaffected — cross-tenant SPAs should prefer it.

Operational note — the `lower(email)` unique index (`0006`) fails to create
if the `users` table already holds case-insensitive duplicate emails.
De-duplicate first:

```sql
SELECT lower(email), count(*) FROM users GROUP BY 1 HAVING count(*) > 1;
```
