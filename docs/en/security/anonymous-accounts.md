---
sourceLang: en
version: 4
lastUpdated: 2026-12-17T13:41:50.025Z
contentHash: 987d5d433800b50f
codeVerified: 2026-12-17T13:41:50.025Z
codeVerifiedHash: 987d5d433800b50f
codeVerifiedClaims: 16
---

# Anonymous (Guest) Accounts

> **Audience:** operators who want visitors to use a site before they sign
> up, and frontend developers wiring guest sessions and the upgrade into an
> app.
>
> **TL;DR:** enable the site setting `auth.anonymous`, call
> `POST /api/v1/auth/anonymous` to get a frontend session for a new guest
> account with a stable id, and later upgrade that **same** account — by an
> emailed code (optionally with a password) or by linking a social provider.
> Guests are short-lived, rate-limited per IP, cannot use sensitive actions,
> and an upgrade into an address that belongs to another account is refused
> without revealing that the address exists.

Module: `apps/cms/src/modules/anonymous-auth/` · columns
`lumibase_users.is_anonymous` and `anonymous_expires_at` (migration
`packages/database/drizzle/0084_generic_oidc_anonymous.sql`).

---

## 1. Enabling guest accounts

Guest accounts are **off** by default. A site admin turns them on with the
setting `auth.anonymous` (Settings store, `POST /api/v1/settings`):

```json
{ "enabled": true, "ttlHours": 168, "maxPerIpPerHour": 10 }
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Whether `POST /api/v1/auth/anonymous` creates accounts on this site. |
| `ttlHours` | `168` (7 days) | Lifetime of a guest that is never upgraded (1–2160). |
| `maxPerIpPerHour` | `10` | Guest sign-ups per client IP per hour (1–1000). |

The value is validated when written (`400 SETTING_INVALID` for an unknown
field or an out-of-range number) and again when read; an absent, invalid or
unreadable value reads as **disabled**.

## 2. Creating a guest

```http
POST /api/v1/auth/anonymous
X-Lumi-Site: site_abc
Content-Type: application/json

{ "captchaToken": "optional-bot-check-response" }
```

The answer is a normal frontend session (same shape as `/auth/login`:
`token`, `refreshToken`, `user`), with `amr: ["anon"]`. The account:

- has a **stable user id** — everything the visitor creates is attached to it
  and stays attached after the upgrade;
- has no address: `email` is an undeliverable placeholder under the reserved
  `no-email.lumibase.invalid` domain, which no provider can assert and no
  email rule matches;
- gets the site's `subscriber` role in the site's frontend identity pool;
- expires `ttlHours` after creation. Past that, its tokens are refused (`401`)
  and the hourly cleanup job deletes it (or retires it as `deleted` when
  another table still references it without a cascade).

| Error | When |
|---|---|
| `404 ANONYMOUS_DISABLED` | The site has not enabled guest accounts. |
| `429 RATE_LIMITED` | `maxPerIpPerHour` reached for this client IP. |
| `403 SIGN_UP_DENIED` / `503 AUTH_HOOK_UNAVAILABLE` | The deployment's `beforeSignUp` hook refused. |

**CAPTCHA hook point.** The CMS does not verify CAPTCHAs itself. It hands the
`captchaToken` to the deployment's `beforeSignUp` auth hook with
`method: "anonymous"` (and an empty `email`); the hook verifies it with the
CAPTCHA service of your choice and refuses the sign-up when it fails.

## 3. What a guest may not do

`withAuth` reads the guest flag from the account row on every request (not
from the token), and `withAnonymousAccountGuard` answers
`403 ANONYMOUS_ACCOUNT_RESTRICTED` on:

- `/api/v1/me/change-password`, `/api/v1/me/tfa…`, `/api/v1/me/passkeys…`,
  `/api/v1/me/passkey-options` — credentials and second factors;
- `/api/v1/api-keys…`, `/api/v1/orgs…` — things that outlive the guest;
- `/api/v1/me/data-export…`.

Studio is out of reach anyway: a guest session is always `aud: frontend`. A
guest may read and write content as its role allows, manage its sessions and
consents, delete itself, and upgrade. The restriction lifts on the next
request after the upgrade.

## 4. Upgrading in place

The upgrade keeps the user id, so memberships, content and every other row
keyed by it stay where they are. Merging into another account is **not**
supported: when the target address already belongs to another account the
upgrade is refused.

### By email code (with or without a password)

```http
POST /api/v1/me/anonymous/upgrade/email
Authorization: Bearer <guest token>

{ "email": "ann@example.com", "password": "optional — checked against the password policy" }
```

→ `202 { "status": "code_sent", "expiresIn": 600 }`. A 6-digit code is
emailed to the address. The answer is **the same** when the address belongs
to another account — then no code is sent, so the guest cannot learn whether
the address is registered. The password, when given, must pass the password
policy (`400` naming the failed rules) and is hashed before it is held with
the code for 10 minutes. Rate-limited per guest and per IP.

```http
POST /api/v1/me/anonymous/upgrade/email/verify
Authorization: Bearer <guest token>

{ "code": "123456" }
```

→ a **new session** for the same account, now regular
(`amr: ["pwd", "email_otp"]` with a password, `["email_otp"]` without). The account's
`tokenVersion` is bumped and every refresh token of the account is revoked (on
every site), so the guest's sessions end — none can be renewed into the upgraded
account.

| Error | When |
|---|---|
| `400 UPGRADE_CODE_INVALID` | Wrong, expired or already used code — also when no code was sent. |
| `409 UPGRADE_REFUSED` | The address was registered by another account in the meantime. |
| `409 NOT_ANONYMOUS` | The account is not a guest. |

### By a social provider

Use the normal link flow from the guest session:
`POST /api/v1/me/identities/{provider}/link`, then
`POST /api/v1/me/identities/complete` (see
[Social login](social-login.md)). Completing it on a guest upgrades the
account in place:

- the provider address becomes the account's address only when the provider
  verified it (or the provider is configured `trustEmail`);
- a provider configured `emailOptional` (no address, e.g. Zalo) upgrades the
  account without one;
- an unverified address is refused (`403 SOCIAL_EMAIL_UNVERIFIED`), a missing
  one too (`422 SOCIAL_EMAIL_MISSING`);
- an address that belongs to another account → `409 UPGRADE_REFUSED`; an
  identity linked to another account → `409 IDENTITY_ALREADY_LINKED`. Both
  leave the guest unchanged (one transaction).

The session rotates like the email upgrade: `tokenVersion` is bumped, every
refresh token of the account is revoked, and the answer carries a fresh session
for the same account next to the link result:
`{ status: "linked", identity, session: { token, refreshToken, refreshTokenExpiresAt, user } }`
(`amr: ["social"]`). Switch the client to that session.

## 5. API reference

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /api/v1/auth/anonymous` | public, rate-limited | `{ captchaToken? }` → session of a new guest account. |
| `GET /api/v1/me/anonymous` | session | `{ isAnonymous, expiresAt }`. |
| `POST /api/v1/me/anonymous/upgrade/email` | guest session | `{ email, password? }` → `202 { status: "code_sent", expiresIn }`. |
| `POST /api/v1/me/anonymous/upgrade/email/verify` | guest session | `{ code }` → session of the upgraded account. |

SDK (`@lumibase/sdk`, `auth()` plugin): `signInAnonymously({ captchaToken? })`,
`anonymousStatus()`, `startAnonymousUpgrade({ email, password? })`,
`verifyAnonymousUpgrade(code)`; the sign-in and verify methods adopt the new
session on the client.

## 6. Multi-tenancy and operations

- The setting, rate-limit counters, pending upgrade codes and the membership
  are per site; the account lives in the site's frontend identity pool.
- The cleanup job (`runScheduledAnonymousCleanup`) runs hourly on both
  runtimes (Docker `node-cron`, Workers Cron Trigger) on the system
  connection: `lumibase_users` is a control-plane table.
- Audit events: `anonymous_account_created`, `anonymous_account_upgraded`
  (`method: "password" | "email_otp" | "social"`) and
  `anonymous_upgrade_refused`. Auth events: `user.created`
  (`method: "anonymous"`) and `user.verified` on upgrade.
