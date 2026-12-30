---
version: 121
lastUpdated: 2026-12-30T22:18:21.655Z
sourceLang: en
contentHash: c6c1149b697231c0
codeVerified: 2026-12-30T22:18:21.655Z
codeVerifiedHash: c6c1149b697231c0
codeVerifiedClaims: 1008
---

# Hono API Specification — LumiBase

> **For AI agents:** This page is also available as clean Markdown. Append `/index.md` to any LumiBase docs URL.
>
> **Base URL:** `https://api.<your-site>.lumibase.dev` (or `http://localhost:1989` in local dev)
>
> All endpoints are versioned under `/api/v1`. Every request must include:
> - `Authorization: Bearer <token>` — login `token`, or an API key (`lbk_…`)
> - `X-Lumi-Site: <siteId>` — site identifier (or resolved via subdomain routing)

---

## Response envelope

All responses follow this structure:

```json
{
  "data": <T>,
  "meta": {
    "total": 123,
    "page": 1,
    "pageSize": 50,
    "filter_count": 50
  }
}
```

Error response:

```json
{
  "errors": [
    {
      "code": "PERMISSION_DENIED",
      "message": "You don't have permission to read field 'secret'.",
      "path": ["fields", "secret"],
      "extensions": { "reason": "field_policy" }
    }
  ]
}
```

### Error codes

| Code | HTTP | Description |
|------|------|-------------|
| `PERMISSION_DENIED` | 403 | Policy check failed |
| `RECORD_NOT_FOUND` | 404 | Item does not exist or not visible to this role |
| `VALIDATION_FAILED` | 400 | Input schema validation error |
| `CONFLICT` | 409 | Unique constraint violated |
| `RATE_LIMITED` | 429 | Rate limit exceeded — honour `Retry-After` |
| `RATE_LIMIT_UNAVAILABLE` | 503 | Rate limiter's backing cache is unavailable and the deployment runs the throttle in **fail-closed** mode (`LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true`). Transient — retry with backoff. Not emitted in the default fail-open configuration |
| `SITE_NOT_FOUND` | 404 | `X-Lumi-Site` header resolves to unknown tenant |
| `TENANT_READ_ONLY` | 403 | The site is in read-only mode: `GET` / `HEAD` / `OPTIONS` are served, every other method is refused, except under `/api/v1/auth` (but not `POST /api/v1/auth/register` or `POST /api/v1/auth/site-invite`, which add someone to the site) and `/api/v1/me` and the realtime ticket routes. The guard's `reasonCode` is included only for a member or a site API key. Only emitted when the deployment registers a tenant state guard — see [Platform extension points](../architecture/platform-extension-points.md#tenant-state-guard) |
| `TENANT_SUSPENDED` | 403 | The site is suspended: every authenticated request is refused except `/api/v1/auth` (other than `POST /api/v1/auth/register` and `POST /api/v1/auth/site-invite`) and `/api/v1/me/data-export`. Only a member or a site API key gets this code; anyone else, and every public surface, gets `404 TENANT_NOT_FOUND` instead. Only emitted when the deployment registers a tenant state guard |
| `TOKEN_EXPIRED` | 401 | JWT has expired — refresh and retry |
| `SKILL_DENIED` | 403 | AI skill requires a capability the session lacks |
| `HITL_REQUIRED` | 202 | Dangerous operation gated for human approval |
| `VALIDATION` | 400 | Organization payload validation failed |
| `SCOPE_NOT_ALLOWED` | 400 | Organization keys must be minted through the organization API |
| `ORGANIZATION_FORBIDDEN` | 403 | Credential scope or organization role does not allow this action |
| `ORG_SIGNUP_DISABLED` | 403 | Organization signup is disabled for this caller |
| `SITE_NOT_IN_ORGANIZATION` | 403 | Selected site does not belong to the organization key |
| `ORGANIZATION_NOT_EMPTY` | 409 | Organization must have no sites before deletion |
| `LAST_OWNER` | 409 | At least one owner must remain |
| `REQUESTER_REVOKED` | 409 | Requester no longer holds live organization authority |
| `APPROVAL_ALREADY_DECIDED` | 409 | A conflicting approval decision is already committed |
| `POOLED_ACCOUNT_STUDIO_ROLE` | 409 | An account of a site's identity pool cannot hold a role with Studio access (#1202) |
| `SITE_HAS_END_USERS` | 409 | The site already has default-pool end users, so it cannot be given an identity pool (`members` = count) (#1202) |
| `IMPERSONATION_FORBIDDEN` | 403 | The access token carries an RFC 8693 `act` claim, and the self-service action (`action`: `password`, `mfa`, `linked_identities`, `sessions`, `consents`, `account_deletion`, `data_export`, `api_keys`) is its owner's alone (#1250) |
| `ACCOUNT_NOT_VERIFIED` | 403 | Sign-in with the right password to an account that has not verified its email address yet; a suspended account is `ACCOUNT_DISABLED` (#1250) |
| `SUSPENSION_SOURCE_MISMATCH` | 409 | `PATCH /users/:id` cannot re-activate an account another source (`suspendedBy`: `directory_sync`, `anomaly`) suspended (#1250) |
| `LIMIT_EXCEEDED` | 429 / 403 | A registered entitlement resolver refused: `429` for a request dimension (`api.requests`, `delivery.requests`), `403` for a count dimension (`sites`, `seats`, `hostnames`, `storage.bytes`, `agent.runs`) with `dimension`, `limit`, `retryable`, `current` and optional `helpUrl` / `upgradeUrl`. Never returned when no resolver is registered. See [Platform extension points](../architecture/platform-extension-points.md#count-dimensions) |

> **Soft limits.** With an entitlement resolver registered, a response may carry
> `X-Lumi-Entitlement-Warning: <dimension>; code=<code>[; limit=<n>][; current=<n>]`
> when a count dimension is close to its limit. The request succeeded; the
> header is informational.

> **Deprecation signalling.** A retiring endpoint returns the IETF `Deprecation`
> and `Sunset` response headers (RFC 8594) plus a `Link rel="deprecation"` to the
> changelog. Clients should log these and migrate before the `Sunset` date. See
> `docs/en/security/owasp-api-top-10-audit.md` (API9).

---

## Standard query parameters (list endpoints)

| Parameter | Example | Description |
|-----------|---------|-------------|
| `fields` | `fields=id,title,author.name` | Select specific fields + nested relations |
| `filter` | `filter[status][_eq]=published` _or_ `filter={"status":{"_eq":"published"}}` | Filter using rule operators — see [Filter forms](#filter-forms) |
| `sort` | `sort=-updated_at,title` | Comma-separated, `-` prefix for DESC |
| `page` | `page=2` | Page number (1-indexed) |
| `limit` | `limit=25` | Items per page (max 200) |
| `aggregate[count]` | `aggregate[count]=*` | Aggregate functions |
| `groupBy` | `groupBy=status` | Group aggregation results |
| `deep` | `deep[author][fields]=name,avatar` | Nested relation query params; to-many relations also take `deep[tags][limit]` |

> Full-text search is a **separate endpoint**, `GET /api/v1/search` (MeiliSearch),
> not a list-endpoint parameter. It supports single-collection and
> cross-collection (omit `collection`) queries and is diacritics-insensitive for
> Vietnamese. `locale=<code>` searches and returns translatable fields in one
> language; `POST /api/v1/search/reindex` (site admin) rebuilds a collection's
> documents page by page and removes those without a live item (`orphanScan`).
> Encrypted fields cannot be searched and are not in the hits. Hits are checked against the current items
> (`meta.liveChecked`), and `meta.failedCollections` names collections that could
> not be searched. See [features/search.md](../features/search.md).

### Filter operators

| Operator | Description |
|----------|-------------|
| `_eq` | Equals |
| `_neq` | Not equals |
| `_lt`, `_lte`, `_gt`, `_gte` | Comparison |
| `_in`, `_nin` | In / not in array |
| `_null`, `_nnull` | Is null / not null |
| `_contains`, `_icontains` | Contains (case-sensitive / insensitive) |
| `_starts_with`, `_ends_with` | String prefix/suffix |
| `_between` | Range (two-element array) |
| `_and`, `_or` | Logical grouping |
| `_json_contains` | JSONB `@>` — value/sub-object/array-membership containment |
| `_has_key` | The JSON object has this key |
| `_has_any_keys`, `_has_all_keys` | The JSON object has any / all of these keys (string array) |
| `_near`, `_within_bbox` | geopoint fields: within `{ lat, lng, radius }` metres / inside `[minLng, minLat, maxLng, maxLat]` — see [Geopoint fields](../features/geopoint.md) |

**Searching inside JSON.** A filter field key may be a **dotted path** into a
nested JSON/JSONB field — e.g. `filter={"metadata.author.country":{"_eq":"VN"}}`
compiles to a `data #>> '{metadata,author,country}'` lookup. Path segments are
restricted to `[A-Za-z0-9_]` and bound as parameters (injection-safe); depth is
capped at 8. The `_json_contains` / `_has_*` operators run against the JSONB and
use the existing GIN index. Top-level keys and structural fields behave exactly
as before.

**Sorting and filtering through a relation.** When the first segment of a
dotted key is a many-to-one relation of the collection, the key names a field
of the related item instead of a JSON path: `sort=author.name`,
`filter[author.name][_starts_with]=Ad`. One level only; to-many relations do
not sort or filter. The user needs read access to the related collection and
to that field, otherwise the request is refused with `403 FIELD_FORBIDDEN`
before any query runs — the same answer as for a hidden field of the
collection. Only related rows the user may read, in the requested
`publicationState`, take part; an item whose related row is outside that
scope sorts as if the field were empty and does not match. See
[Editorial UX](../features/editorial-ux.md#sorting-and-filtering-through-a-relation).

**Typed comparisons (Cast_Rule).** Item values are stored as JSONB, so a naive
comparison is textual (`'10' > '9'` is false). `_eq`, `_neq`, `_in`, `_nin`,
`_gt`, `_gte`, `_lt` and `_lte` therefore cast both sides by type:

| Field / value | Comparison |
|---------------|------------|
| Top-level field of type `integer`, `bigInteger`, `decimal`, `float` | `numeric` |
| Top-level field of type `boolean` | `boolean` |
| Top-level field of type `date`, `datetime`, `timestamp` | `timestamptz` |
| Nested path, `json` field or unknown key with a JSON number / boolean value | `numeric` / `boolean`, inferred from the value |
| Anything else (`string`, `text`, `uuid`, string values on nested paths) | text, as before |

The stored side uses a guarded cast: a row whose value does not look like the
type (for example `"n/a"` in a `decimal` field) compares as `NULL` and drops
out, instead of failing the query. A filter value that cannot be cast (for
example `{"price":{"_gt":"cheap"}}`) is rejected with `400 INVALID_FILTER`.
String operators (`_contains`, `_starts_with`, `_ends_with`) always compare text.
Sorting on a top-level numeric, boolean or date field uses the same cast, so
`sort=-price` orders numerically. Structural fields (`id`, `status`, `sort`,
`created_at`, …) keep their native column types.

```
GET /api/v1/items/products?filter={"price":{"_gt":10}}&sort=-price
GET /api/v1/items/products?filter={"metadata.rating":{"_gte":4.5}}
```

To make a typed filter on a hot path use an index, ask the
[index advisor](#json-path-index-advisor) for matching DDL.

### Filter forms

List endpoints accept the `filter` query parameter in **two equivalent forms** — use
whichever is more convenient. Both produce the same filter object server-side.

**1. Bracket form** — ergonomic for hand-written URLs and HTML forms:

```
GET /api/v1/items/articles?filter[status][_eq]=published&filter[views][_gte]=100
```

- Nesting maps directly: `filter[field][_op]=value`.
- Values are coerced: `true`/`false` → boolean, `null` → null, clean integers/decimals →
  number (leading-zero strings like `007` stay strings), everything else → string.
- Array operators (`_in`, `_nin`, `_between`) accept comma-separated values:
  `filter[status][_in]=published,scheduled`. An `_in` / `_nin` list holds at most
  1000 values; a longer one is refused with `400 INVALID_FILTER`.
- Logical groups use an index segment: `filter[_and][0][status][_eq]=published`.

**2. JSON form** — better for complex/programmatic filters and the SDK:

```
GET /api/v1/items/articles?filter={"status":{"_eq":"published"}}
```

> If **both** are supplied on the same request, the **JSON form wins**. A malformed JSON
> `filter` returns `400 VALIDATION`; a malformed bracket key is ignored rather than
> failing the whole request.

---

## 1. Auth

> **Captcha (#1261):** on a site whose `auth.captcha` setting is on,
> `register`, `login`, `forgot-password`, `otp/request`, `magic-link/request`
> and `resend-verification` need a Turnstile token in the body field `captchaToken`
> (`403 CAPTCHA_REQUIRED` / `CAPTCHA_INVALID`; an outage follows the site's
> failure policy: `503 CAPTCHA_UNAVAILABLE` or stricter limits).
> `GET /api/v1/auth/password-policy` returns the site key and actions as
> `data.captcha`. Staff sign-in (`realm: "studio"`) is not challenged. See
> [Bot protection](../security/captcha.md).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/v1/auth/login` | public | Exchange email + password for an access JWT + rotating refresh token (or an MFA challenge when a second factor is required) |
| `POST` | `/api/v1/auth/register` | public | Self-service subscriber sign-up (generic 202, anti-enumeration, rate-limited) |
| `POST` | `/api/v1/auth/verify-email` | public | Activate a self-service account from the emailed token |
| `POST` | `/api/v1/auth/resend-verification` | public | Re-send the activation email (generic 202, rate-limited) |
| `POST` | `/api/v1/auth/forgot-password` | public | Email a password-reset link to an account with access to this site (generic 202, rate-limited) |
| `POST` | `/api/v1/auth/reset-password` | public | Consume a reset token, set new password, revoke refresh tokens on every site |
| `POST` | `/api/v1/auth/accept-invite` | public | Set an invited teammate's first password from the invite link and activate the account (single use) |
| `POST` | `/api/v1/auth/site-invite` | public | Preview or accept the join link an existing account gets when a site invites it; only `accept` adds the membership |
| `POST` | `/api/v1/auth/refresh` | public | Rotate the refresh token (cookie or body) → fresh access JWT + new refresh token |
| `POST` | `/api/v1/auth/logout` | public | Revoke the presented refresh token's family + clear the cookie |
| `GET` | `/.well-known/jwks.json` | public | Public keys (JWK Set) for verifying ES256 session tokens; `404` when no signing key is configured — see [Token signing keys](../operations/token-signing-keys.md) |
| `POST` | `/api/v1/auth/verify-totp` | public | Second leg of a two-step login (Studio, or `frontend` on a site with `auth.frontendMfa` on) — exchange an MFA challenge token + TOTP (or recovery) code for a session |
| `POST` | `/api/v1/auth/email-otp/send` | public | Email a six-digit code for a `frontend` challenge whose `methods` include `email_otp` → `202` |
| `POST` | `/api/v1/auth/verify-email-otp` | public | Finish a `frontend` challenge with the emailed code (a right code spends the challenge; a wrong one uses one of its 5 attempts) → session, `amr: ["pwd","otp"]` |
| `POST` | `/api/v1/auth/otp/request` | public | Passwordless sign-in code for the frontend realm (`auth.frontendMfa.passwordless`); generic `202` |
| `POST` | `/api/v1/auth/otp/verify` | public | Redeem the passwordless code → `frontend` session, `amr: ["email_otp"]` |
| `POST` | `/api/v1/auth/magic-link/request` | public | Email a one-time sign-in link to `redirectUrl` (one of the site's `auth.frontendMfa.origins`); generic `202` |
| `POST` | `/api/v1/auth/magic-link/verify` | public | Redeem the link token → `frontend` session, `amr: ["email_link"]` |
| `GET` | `/api/v1/auth/me` | bearer | Get current user profile |
| `GET` | `/api/v1/me/tfa` | bearer | TOTP enrollment status (`{ enabled, enrolledAt, recoveryCodesRemaining }`) |
| `POST` | `/api/v1/me/tfa/setup` | bearer | Begin enrollment (password step-up) → one-time `secret` + `otpauthUrl` |
| `POST` | `/api/v1/me/tfa/confirm` | bearer | Confirm enrollment with a live code → single-use recovery codes + `session` (TFA-verified token pair, first factor only) |
| `POST` | `/api/v1/me/tfa/recovery-codes` | bearer | Regenerate recovery codes (password + TOTP code) |
| `DELETE` | `/api/v1/me/tfa` | bearer | Disable TOTP (password + either a TOTP code or a recovery code); revokes sessions and bumps `tokenVersion` |
| `POST` | `/api/v1/auth/passkey/options` | public | Passkey authentication options: with `challengeToken` = second factor, without = passwordless staff sign-in, with `realm: "frontend"` = passwordless sign-in to this site's frontend → `{ ceremonyId, options }` |
| `POST` | `/api/v1/auth/passkey/verify` | public | Finish a passkey ceremony → same session payload as login (`amr` contains `webauthn`, `tfaVerified`) |
| `GET` | `/api/v1/me/passkeys` | bearer | The caller's passkeys + `recoveryCodesRemaining`, `totpEnabled`, `available` |
| `POST` | `/api/v1/me/passkeys/registration-options` | bearer | Begin passkey registration (password step-up) → `{ ceremonyId, options }` |
| `POST` | `/api/v1/me/passkeys` | bearer | Finish registration → `{ passkey, recoveryCodes, session }` (codes and `session` only for a first factor) |
| `PATCH` | `/api/v1/me/passkeys/:id` | bearer | Rename a passkey |
| `DELETE` | `/api/v1/me/passkeys/:id` | bearer | Remove a passkey (password); the last second factor revokes sessions and bumps `tokenVersion` |
| `POST` | `/api/v1/me/passkeys/recovery-codes` | bearer | Regenerate recovery codes (password + a passkey-opened session) |
| `POST` | `/api/v1/me/change-password` | bearer | Verify current password, set new hash, revoke refresh tokens on every site + bump `tokenVersion` |
| `GET` | `/api/v1/me/sessions` | bearer | List the caller's active sessions (live refresh tokens, redacted) |
| `DELETE` | `/api/v1/me/sessions/:id` | bearer | Revoke one of the caller's sessions |
| `DELETE` | `/api/v1/me/sessions` | bearer | Revoke all of the caller's sessions; `?scope=others` keeps the current session |
| `GET` | `/api/v1/me/metadata` | bearer | The caller's `publicMetadata` on this site |
| `GET` | `/api/v1/me/security-history` | bearer | The caller's own security events (sign-ins, new devices, password/MFA changes, revocations), redacted; `?cursor=&limit=&scope=site\|account` — see [Security history](../security/security-history.md) |
| `GET` | `/api/v1/me/security-history/export` | bearer | Download the same history; `?format=json\|csv&scope=` (max 5,000 rows, 10 exports / 15 min) |
| `GET` | `/api/v1/auth/social/providers` | public | Social login providers enabled for the site |
| `POST` | `/api/v1/auth/social/:provider/start` | public | Begin sign-in with a built-in (Google / Apple / GitHub) or a configured generic OIDC / OAuth 2.0 provider (PKCE) → `authorizationUrl` |
| `GET`/`POST` | `/api/v1/auth/social/callback/:siteId/:provider` | provider | Provider callback (`POST` = Apple `form_post`); redirects to the allow-listed URI with a one-time code |
| `POST` | `/api/v1/auth/social/exchange` | public | Redeem the one-time code with the client `codeVerifier` → session (`aud: frontend`) |
| `GET` | `/api/v1/me/identities` | bearer | Linked login identities + `hasPassword` |
| `POST` | `/api/v1/me/identities/:provider/link` | bearer | Begin linking a provider to the signed-in account |
| `POST` | `/api/v1/me/identities/complete` | bearer | Finish linking (one-time code + `codeVerifier`) |
| `DELETE` | `/api/v1/me/identities/:id` | bearer | Unlink a provider (never the last login method) |
| `POST` | `/api/v1/auth/anonymous` | public | Create a guest (anonymous) account and sign it in; opt-in per site (`auth.anonymous`), rate-limited per IP — see [Anonymous accounts](../security/anonymous-accounts.md) |
| `GET` | `/api/v1/me/anonymous` | bearer | `{ isAnonymous, expiresAt }` of the signed-in account |
| `POST` | `/api/v1/me/anonymous/upgrade/email` | bearer | Guest upgrade: email a code to `{ email, password? }` (same `202` whether or not the address is free) |
| `POST` | `/api/v1/me/anonymous/upgrade/email/verify` | bearer | Finish the upgrade with `{ code }` → the same account, new session |
| `GET` | `/api/v1/admin/social-providers` | site-admin | Per-site social provider configuration (secrets write-only) |
| `GET` | `/api/v1/admin/social-providers/presets` | site-admin | Generic provider presets (Microsoft, Facebook, LINE, Zalo) |
| `PUT`/`DELETE` | `/api/v1/admin/social-providers/:provider` | site-admin | Configure / remove a provider — see [Social login](../security/social-login.md) |
| `POST` | `/api/v1/users/subscriber-access` | site-admin | Grant subscribers `read` on a collection (Policy DSL) |
| `GET`/`DELETE` | `/api/v1/users/subscriber-access[/:collection]` | site-admin | List / revoke subscriber read grants |
| `GET` | `/api/v1/me/preferences` | bearer | Current user's preferences blob (identity-global) |
| `PATCH` | `/api/v1/me/preferences` | bearer | Shallow-merge a preferences patch |
| `GET` | `/api/v1/me/consents` | bearer | List the current user's consent decisions |
| `PUT` | `/api/v1/me/consents/:type` | bearer | Grant or withdraw a consent (GDPR Art. 7, PDPD) |
| `GET` | `/api/v1/me/data-export` | bearer | Download the current user's personal data (GDPR Art. 15/20) |
| `GET` | `/api/v1/me/delete` | bearer | Account-deletion preflight: required re-auth (`password`, `secondFactors`, `recoveryCodes`, `reauthAvailable`) and `blockers` |
| `POST` | `/api/v1/me/delete/passkey-options` | bearer | Begin a passkey step-up for deletion → `{ ceremonyId, options }` |
| `POST` | `/api/v1/me/delete` | bearer | Self-service account deletion (#1049): `{ confirmEmail, password?, code? \| recoveryCode? \| passkey? }`; soft-deletes (`status: deleted`), revokes every session on every site, passkeys, TOTP, recovery codes and the user's API keys; `409` `LAST_ORGANIZATION_OWNER` / `LAST_SITE_ADMIN` / `LAST_INSTANCE_ADMIN` / `REAUTH_UNAVAILABLE` — see [User management §4e](../security/user-management.md) |
| `GET` | `/api/v1/me/restriction` | bearer | Current restriction-of-processing state (GDPR Art. 18) |
| `PUT` | `/api/v1/me/restriction` | bearer | Set restriction of processing (`{ restricted, reason? }`) |
| `GET` | `/api/v1/me/automated-decisions` | bearer | Agent-authored revisions on the user's content (GDPR Art. 22) |
| `GET` | `/api/v1/retention` | admin | Report configured retention horizons |
| `POST` | `/api/v1/retention/run` | admin | Prune `activity` + handled `notifications` past horizons |
| `GET` | `/api/v1/activity?limit=&offset=&sort=` | site-admin | Activity log, newest first. `sort`: `created_at`, `user_id`, `action`, `collection` or `ip`, `-` prefix for DESC; ties by newest entry, then id |

Cookie-sourced `/auth/refresh` + `/auth/logout` require the
`X-LumiBase-Refresh` header (CSRF brake). Refresh tokens are delivered both
as an `httpOnly` cookie and in the response body; see
`docs/en/security/user-management.md` §4d for per-realm TTLs and the
cross-domain cookie env (`REFRESH_COOKIE_SAMESITE`/`_DOMAIN`/`_SECURE`).

> Account erasure (GDPR Art. 17) and Subject Access Requests are served by the
> regulated-content-readiness feature at `/api/v1/admin/erasure` and
> `/api/v1/admin/sar`.

**Two-factor login (TOTP).** Optional and per-user. When a user with TOTP
enrolled logs into the Studio realm, `POST /api/v1/auth/login` does **not**
return a session. It returns a challenge instead:

```jsonc
// POST /api/v1/auth/login  →  200
{ "data": { "status": "mfa_required",
            "challengeToken": "eyJ…",   // aud: mfa-challenge, 5 min TTL
            "expiresIn": 300 } }

// POST /api/v1/auth/verify-totp  →  200 (same shape as a normal login)
{ "challengeToken": "eyJ…", "code": "123456" }
// …or, if the authenticator is lost:
{ "challengeToken": "eyJ…", "recoveryCode": "XXXX-XXXX-XXXX" }
```

The challenge token carries the `mfa-challenge` audience, so it cannot be
replayed as a session JWT. Its `jti` allows 5 second-factor attempts (tracked
in the cache provider): a wrong code uses one, a right one spends the challenge,
so one challenge opens at most one session. Verification is rate-limited per user and per IP. A successful
verify issues the access JWT with `amr: ["pwd", "totp"]`. Policy-driven
step-up (`anomalyAction: 'require_mfa'`) uses the same challenge flow when the
user has TOTP enrolled, and still returns `401 MFA_REQUIRED` when they do not.

Enrollment is a two-step, password-stepped-up flow: `POST /me/tfa/setup`
returns the base32 secret and `otpauthUrl` once (never re-readable), then
`POST /me/tfa/confirm` proves possession with a live code and returns eight
single-use recovery codes. When this is the account's first second factor, the
response also carries `session: { token, refreshToken, refreshTokenExpiresAt }`:
the current session, upgraded to TFA-verified (same `sid`, `amr` gains `totp`),
so an `enforceTfa` policy does not refuse it right after enrolment. The
refresh cookie is rotated too. `session` is `null` for a token without `sid`.
`POST /me/passkeys` does the same for a first passkey (`amr` gains
`webauthn`). The TOTP seed is persisted only as a KeyProvider
AEAD envelope, so enrollment requires `ENCRYPTION_KEY` in production;
recovery codes are stored as PBKDF2 hashes. Set `LUMIBASE_TOTP_ISSUER` to
control the label shown in authenticator apps (default `LumiBase`).

`confirm` refuses with `400 INVALID_CODE` (wrong code, retry with the same
secret), `410 SETUP_EXPIRED` (no pending setup), `409 SETUP_SUPERSEDED` (the
secret belongs to a setup that was started again since) or
`409 TFA_ALREADY_ENABLED` (already confirmed, for example by a parallel or
retried request).

Key availability is reported explicitly rather than as a `500`: `setup` returns
`503 ENCRYPTION_NOT_CONFIGURED` when the deployment has no active key, and
verify / regenerate return `409 TFA_KEY_UNAVAILABLE` when the key that wrapped
that particular seed is no longer configured. In the latter case `DELETE
/me/tfa` accepts a **recovery code** in place of a TOTP code, so the user can
remove an enrollment whose seed can no longer be decrypted. See
[Encryption key operations](../operations/encryption-keys.md).

**Passkeys (WebAuthn).** When the user also (or only) has passkeys, the
`mfa_required` response adds `methods` (`["totp"]`, `["webauthn"]` or both),
and the challenge can be finished with `POST /auth/passkey/options` +
`POST /auth/passkey/verify` instead of `verify-totp`. The same two endpoints
without a `challengeToken` give a passwordless staff sign-in. See
[Passkeys](../security/passkeys.md).

**Frontend second factors and passwordless sign-in.** Off unless the site sets
`auth.frontendMfa` (`mode`: `off` · `optional` · `required` · `risk`; see
[User management §4g](../security/user-management.md)). Then a `frontend`
sign-in can answer the same `mfa_required` challenge, whose `methods` may
include `email_otp`, finished with `POST /auth/email-otp/send` +
`POST /auth/verify-email-otp`; TOTP and site passkeys finish it as above. Error
codes added by these paths:

| Code | Status | When |
|---|---|---|
| `AUTH_POLICY_UNAVAILABLE` | 503 | A frontend path could not read `auth.frontendMfa` (fail closed) |
| `MFA_NOT_SUPPORTED` | 403 | The challenge's realm or the site's mode does not allow this factor, or the account has an enrolled TOTP or passkey (the emailed code never stands in for one) |
| `INVALID_CODE` | 401 | Wrong, expired or used emailed code |
| `PASSWORDLESS_DISABLED` | 404 | The site has not turned on `passwordless` |
| `PASSWORDLESS_NOT_ALLOWED` | 403 | The account has Studio access on this site, a second factor enrolled, or belongs to more than this site (another site, an organization, the bootstrap account) |
| `REDIRECT_NOT_ALLOWED` | 400 | `redirectUrl` is not on one of the site's origins |
| `MAGIC_LINK_INVALID` | 401 | Unknown, expired or used sign-in link |
| `PASSKEY_NOT_ENABLED` | 403 | Frontend passkeys are off for this site |
| `PASSKEY_REALM_MISMATCH` | 403 | A frontend passkey for an account that signs in through the Studio |
| `SETTING_INVALID` | 400 | `POST /settings` with an `auth.frontendMfa` value that does not validate, or an AI quota setting (`aiGeneration`, `aiEmbedding`, `aiRerank`) with a field that is unknown or not a whole number at or above its minimum |

**Consent management** (`:type` ∈ `marketing` · `analytics` · `personalization` · `functional` · `sale_share`):

```jsonc
// PUT /api/v1/me/consents/marketing
{ "granted": true, "source": "preference_center", "version": "v1" }

// Response
{ "data": { "consentType": "marketing", "granted": true,
            "grantedAt": "2026-06-24T10:00:00.000Z", "withdrawnAt": null,
            "source": "preference_center", "version": "v1",
            "updatedAt": "2026-06-24T10:00:00.000Z" } }
```

Each change writes a `consent_granted` / `consent_withdrawn` audit event. Only user
principals (not API keys) can manage consent. Current state is stored per
`(site_id, user_id, consent_type)` in `user_consents`; full history lives in the audit log.

**Email unsubscribe & suppression** (CAN-SPAM):

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/email/unsubscribe?token=…` | public | One-click unsubscribe (renders HTML confirmation) |
| `POST` | `/api/v1/email/unsubscribe` | public | RFC 8058 one-click (token in query or form body) |
| `GET` | `/api/v1/email/suppressions` | admin | List suppressed addresses |
| `POST` | `/api/v1/email/suppressions` | admin | Add an address (`{ email, reason? }`) |
| `DELETE` | `/api/v1/email/suppressions/:email` | admin | Remove an address (re-subscribe) |

The unsubscribe token is a stateless HS256 JWT (`{ siteId, email }`, no expiry) signed
with `JWT_SECRET`. Marketing sends (`EmailModuleService.send({ category: 'marketing' })`)
filter recipients against `email_suppressions` before dispatch. Unsubscribe/suppression
changes audit `email_unsubscribed` / `email_suppressed` / `email_unsuppressed`.

**Hosted auth pages** (sites without a web frontend; see
[User management §4h](../security/user-management.md#4h-hosted-auth-pages-sites-without-a-web-frontend)):

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/hosted-auth/verify-email?site=…#token=…` | public | Email-verification page (HTML); `404` unless the site setting `auth.hostedPages.enabled` is `true` |
| `GET` | `/api/v1/hosted-auth/reset-password?site=…#token=…` | public | Password-reset page (HTML); same gate |
| `GET` | `/api/v1/hosted-auth/hosted-auth.js` | public | Page script; calls `POST /api/v1/auth/verify-email` / `reset-password` |

The site comes from the host when it is a site domain (a different `?site=` answers `400`),
otherwise from `?site=`.

**Preferences & save action.** `PATCH /api/v1/me/preferences` shallow-merges a
validated patch into `users.preferences` (other sections like `language` /
`keybindings` are preserved). Send `{ "saveAction": "stay" | "return" |
"create_new" }` to set the Studio editor's post-save navigation; send
`{ "saveAction": null }` to fall back to the site default
(`sites.default_save_action`, set via `PATCH /api/v1/site`). Invalid enum → 400.

### Release flags

Features merged to `main` dark are released per deployment by a signed
manifest and chosen per site. Full guide: [Release flags](../features/release-flags.md).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/release-flags` | member | `{ key, enabled }[]` of released flags only for the active site; site admins get every flag plus stage, `releasedBy`, `enabledBy` (`release` / `site` / `organization` / `site-default`), `siteValue`, `organizationValue`, owner and `removeBy` |
| `PUT` | `/api/v1/release-flags/site` | site-admin | Body `{ flags: { "<key>": true \| false \| null } }`; `null` clears the choice. Switches that predate the registry (`content-os.*`, `ai-decisions.flows`/`drift`) are written to their original settings object (`contentOs`, `aiDecisions`). `400 UNKNOWN_FLAG` / `NOT_SITE_TOGGLE`; `403 HUMAN_REQUIRED` when an API key or a connector token switches on a `humanOnly` flag. Recorded in the feature history |
| `GET` | `/api/v1/orgs/{orgId}/release-flags` | org member (`org:read`) | Flags an organization can default: release state, `siteDefault`, `organizationValue`. Roles without `org:settings:write` see released flags only |
| `PUT` | `/api/v1/orgs/{orgId}/release-flags` | org owner/admin (`org:settings:write`), person only | Body `{ flags: { "<key>": true \| false \| null } }`; `null` clears the default. A site's own choice still wins. `400 UNKNOWN_FLAG` / `NOT_SITE_TOGGLE` / `NOT_ORGANIZATION_DEFAULT`; `403` for organization keys |
| `GET` | `/api/v1/release-flags/manifest` | bootstrap admin | Accepted manifest, trusted key ids, pull configuration, last pull result in this process (`lastPull`) and the deployment-wide pull history (`pullHistory`) |
| `PUT` | `/api/v1/release-flags/manifest` | bootstrap admin | Body `{ keyId, payload, signature }` (Ed25519 over the base64-decoded payload). `422` / `409` `MANIFEST_REJECTED` with a `reason` |
| `POST` | `/api/v1/release-flags/manifest/pull` | bootstrap admin | Fetch from `LUMIBASE_RELEASE_MANIFEST_URL` now. `409 PULL_NOT_CONFIGURED`, `502 PULL_FAILED` |

The manifest endpoints refuse API keys. A gated route answers `404 NOT_FOUND`
while its flag is off, like an unknown route.

### Feature discovery

Which additional features a deployment provides for the active site, so a
client can leave out UI for modules that are not installed. Guide:
[Platform extension points](../architecture/platform-extension-points.md#feature-gate).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/system/features` | member | `{ data: { features: string[] } }` — feature names, sorted, without duplicates. Always `{ "features": [] }` unless the deployment registers a feature gate. `Cache-Control: private, no-store` |

The list describes additions only. No built-in endpoint is switched by it.

### Feature catalog

The state, checks, changes and history of each feature of the site. Site admins
only. An API key cannot switch on a `humanOnly` flag or change a config field
only a person may change (`403 HUMAN_REQUIRED`). Guide:
[Feature lifecycle](../features/feature-lifecycle.md).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/system/feature-catalog` | site-admin | Every feature with its state on the site: switches, config values, dependencies, what switching it off does |
| `GET` | `/api/v1/system/feature-catalog/features/:key` | site-admin | One feature, plus the JSON Schema of each config field, `requires` and `checks`. `404 FEATURE_NOT_FOUND` |
| `POST` | `/api/v1/system/feature-catalog/features/:key/preflight` | site-admin | Body `{ change?: { flags?, config?, unset? } }` → `{ ok, findings, fingerprint, effective }`. Changes nothing |
| `GET` | `/api/v1/system/feature-catalog/features/:key/verify` | site-admin | `{ ok, findings, checkedAt }` for the feature as it is |
| `POST` | `/api/v1/system/feature-catalog/features/:key/changes` | site-admin | Body `{ flags?, config?, unset?, reason, expectedFingerprint? }` → `{ change, feature }`. `409 PREFLIGHT_FAILED` (`meta.findings`) / `STALE_PROPOSAL` / `NO_CHANGE`, `403 HUMAN_REQUIRED`, `503 HISTORY_UNAVAILABLE` |
| `GET` | `/api/v1/system/feature-catalog/changes` | site-admin | History, newest first. `?feature=`, `?limit=` 1–100 (default 25), `?cursor=` with `meta.nextCursor` of the page before |
| `POST` | `/api/v1/system/feature-catalog/changes/:id/rollback` | site-admin | Body `{ reason }`. Puts back the values from before the change. `404 CHANGE_NOT_FOUND`, `409 ROLLBACK_CONFLICT` (`meta.targets`) / `ALREADY_ROLLED_BACK`, `403 HUMAN_REQUIRED` |

### In-app upgrade

A running instance cannot replace itself: these endpoints check that an upgrade is safe and ask the
operator's deploy hook to roll the deployment. Full guide: [Upgrade operations](../operations/upgrades.md#in-app-upgrade-button).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/system/upgrade/preflight` | bootstrap admin (no API key) | In-app upgrade preflight (#898): current and target version, `minimumSafeUpgradeVersion`, pending migrations, `migrationWarning`, who runs migrations, provider configuration, `checks[]`, `canUpgrade`, latest request |
| `POST` | `/api/v1/system/upgrade` | bootstrap admin (no API key) | Body `{ targetVersion, backupAcknowledged: true, retry? }`. Calls the configured upgrade hook once per target version; `202` new request, `200` + `meta.idempotent` for one already recorded. `422 BACKUP_NOT_ACKNOWLEDGED`, `409 TARGET_MISMATCH` / `PREFLIGHT_FAILED` / `PREVIOUS_ATTEMPT_FAILED`, `502 UPGRADE_HOOK_FAILED`; audited at instance scope |
| `GET` | `/api/v1/system/upgrade` | bootstrap admin (no API key) | Latest upgrade request; `completed` once the deployment reports the target version, `overdue` after 30 minutes |

### Email identity policy

`users` is identity-global (one row per human across sites), so the rule that
decides whether two addresses are the same account is set in two tiers. A
site can only be **stricter** than the instance, never looser.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/admin/email-identity` | site-admin | `{ instanceMode, siteStrict, effective }` for the active site |
| `PUT` | `/api/v1/admin/email-identity/instance` | bootstrap admin | Change the instance mode — body `{ mode: "exact" \| "root", dryRun? }` |
| `PUT` | `/api/v1/admin/email-identity/site` | site-admin | Toggle per-site strict — body `{ strict: boolean, dryRun? }` |

- **Instance mode** (`exact` default, `root`). `exact` keeps every distinct
  address as its own account. `root` makes one root mailbox one account
  instance-wide: `+tag` is stripped on every domain, and for Gmail the local
  part also loses its dots and `googlemail.com` folds to `gmail.com`. Stripping
  `+tag` on every domain is a policy choice, not a guarantee that the alias
  reaches the same mailbox (sub-addressing is a provider convention). It is
  chosen in the Setup Wizard (`emailIdentityMode` in the
  `POST /api/v1/setup/complete` body; omitted → `exact`) and changed later only
  by the bootstrap admin — a user principal, never an API key (`403 FORBIDDEN`
  otherwise).
- **Site strict** (`false` default). Under `exact`, a strict site allows one
  membership per root mailbox, enforced by a unique index on
  `(site_id, identity_key)` rather than a check-then-insert. Under `root` the
  site flag is a no-op (`effective: "root"`).
- **Tightening** (`exact → root`, `strict: false → true`) first checks the
  existing data and answers `409 IDENTITY_COLLISION` with the colliding
  accounts — nothing changes. **Loosening** always succeeds. `dryRun: true`
  runs the same transaction and rolls it back.

```jsonc
// PUT /api/v1/admin/email-identity/instance  { "mode": "root" }  →  409
{ "errors": [{ "code": "IDENTITY_COLLISION",
               "message": "Existing accounts share a root mailbox; resolve them before tightening the policy.",
               "collisions": [{ "root": "test@gmail.com",
                                "accounts": [{ "userId": "u_1", "email": "test@gmail.com" },
                                             { "userId": "u_2", "email": "t.est+news@gmail.com" }] }] }] }

// …after resolving the duplicates  →  200
{ "data": { "previous": "exact", "current": "root", "changed": true, "dryRun": false } }
```

Every applied change writes an audit event (`email_identity_mode_changed` /
`site_email_identity_changed`). Effects on the other endpoints:

- `POST /api/v1/auth/register` keeps the identical generic `202` when the
  address — or, under `root`, any alias of it — already exists, or when a
  strict site already has a member with the same root mailbox. The account and
  its membership commit in one transaction, so a refused membership never
  leaves an orphan account.
- `POST /api/v1/auth/login`, `/forgot-password` and `/resend-verification`
  resolve the account under the instance mode: under `root`, any alias reaches
  the account. Lockout is tracked on the resolved account row, so rotating
  aliases does not reset or dodge it.
- `POST /api/v1/users/invite` looks the account up case-insensitively (and by
  root mailbox under `root`) and returns public fields only. Inviting an alias
  of an existing member of a strict site answers `409 EMAIL_IDENTITY_CONFLICT`.
  An existing account is bound only when its mailbox is proven (#856): a
  password account past email verification, a pending invitation, or a
  social-login account linked under that address. Any other match (an SSO JIT
  or SCIM account whose email came from the IdP, or a self-registration that
  never verified) answers `409 INVITEE_EMAIL_UNVERIFIED` and is not bound. The
  same rule applies to `POST /api/v1/orgs/:orgId/members` invited by `email`.
  A proven account that is not in the site yet is still not bound by the
  invite: its owner is emailed a join link and is added only on accepting it
  (`POST /api/v1/auth/site-invite`). Only an existing member, and a pending
  invitation that reaches nothing beyond the site (no other site's
  membership, no organization membership), are bound directly; a pending
  invitation from another site gets a join link too. Invite mail goes to the
  account's stored address, never the alias typed.
- SCIM `POST /scim/v2/Users` only creates new accounts. An address that
  resolves to any existing account answers one generic `409` with
  `scimType: "uniqueness"` and binds nothing: an account already in this site,
  an account of another site (proven or not), or a strict-site collision. A
  SCIM token never puts an existing account into its site: its owner joins
  only by accepting a join link. The `409` for an address the site cannot list
  does say that an account exists elsewhere; only a site administrator can
  mint a SCIM token. `userName` is trimmed; a value that is not a single
  `local@domain` token answers `400` with `scimType: "invalidValue"`.
- SCIM `POST /scim/v2/Groups` only groups users of the token's site. A
  `members[].value` that is not one answers `400` with
  `scimType: "invalidValue"`, and nothing is created; the group never adds a
  site membership.
- SCIM `PUT`, `PATCH` and `DELETE /scim/v2/Users/:id` on an account that
  reaches beyond the token's site (a member of another site, an organization
  member, or the bootstrap admin) do not change the account itself.
  `userName` and name changes are ignored, and the response returns the
  stored values. `active: false` and `DELETE` remove the account's membership
  of the token's site and leave the account active. An account that belongs
  only to the token's site is updated and suspended as before.
- `POST /api/v1/admin/security/unlock-user`, `/admin/security/recover` and
  `/admin/security/forgot-path` resolve the account under the instance mode in
  the same way as login.

### Identity pools

An instance may keep several end-user populations apart (#1202, ADR-011
amendment). Each account belongs to one identity pool; email, canonical email,
`external_id` and a social identity's `(issuer, subject)` are unique per pool.
Staff always live in the default pool (`__default__`, created by migration
`0080`). A site with `end_user_pool_id` set keeps its end users in that pool;
a site without one behaves exactly as before.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/admin/identity-pools` | bootstrap admin | List pools → `{ data: [{ id, name, isDefault, policy, createdAt, updatedAt }] }` |
| `POST` | `/api/v1/admin/identity-pools` | bootstrap admin | Create a pool — body `{ name, policy? }` → `201` |
| `PATCH` | `/api/v1/admin/identity-pools/:id` | bootstrap admin | Rename or set the policy — body `{ name?, policy? }`; a policy on the default pool → `409 DEFAULT_POOL_POLICY`; unknown id → `404` |
| `PUT` | `/api/v1/admin/identity-pools/sites/:siteId` | bootstrap admin | Set a site's end-user pool — body `{ poolId: string \| null }` (`null` or `"__default__"` = default pool); `409 POOL_IN_USE` with `members` while the site has end users of another pool; `409 SITE_HAS_END_USERS` with `members` when assigning a pool to a site whose default-pool members include end users (a role without Studio access, or none); `403 LIMIT_EXCEEDED` (`dimension: identity.enabled`) when the deployment's entitlements do not include Identity |

`policy` is `{ password?, lockout?, session? }`: `password` takes the instance
password-policy keys, `lockout` takes `userMaxFailedAttempts` (3–20) and
`userLockoutDurationSeconds` (60–86400), and `session` takes `accessTtlSeconds`
and `refreshTtlSeconds`. Each value is merged with the instance policy by the
stricter one. Unknown keys answer `400`. All four routes answer `403 FORBIDDEN`
to anyone but the bootstrap admin (never an API key), and each change is audited
(`identity_pool_created`, `identity_pool_updated`, `site_identity_pool_changed`).
Create pools and assign them to sites only after every instance runs the
version with migration `0080`: an older instance reads accounts without a pool,
and nothing records which versions are still running.

Effects on the public auth routes:

- `POST /api/v1/auth/login`, `/register`, `/forgot-password`,
  `/reset-password`, `/resend-verification`, `/otp/*`, `/magic-link/*` and
  `/passkey/options` accept an optional `realm` (`"studio"` | `"frontend"`;
  any other value → `400`). On a pooled site, `studio` reads the default pool
  and `frontend` or no realm reads the site's pool. On a site without a pool
  the realm is ignored. `/register` accepts `realm` but never reads it: it
  always creates an end user (in the site's pool on a pooled site).
- An account outside the default pool always gets `aud: frontend` and only its
  role on that site. Giving it a Studio role (`PATCH /users/:id`,
  `POST /roles/:id/users`) or turning on `appAccess` for a role it holds
  (`PATCH /roles/:id`) answers `409 POOLED_ACCOUNT_STUDIO_ROLE`.
- A trusted external issuer of a pooled site provisions by role: a Studio role
  (or none) is a default-pool staff account, matched by `external_id`; a role
  without Studio access is an account of the site's pool.
- Verification, reset, MFA challenge and passwordless link tokens carry a
  `poolId` claim outside the default pool and are refused for an account of
  another pool. Default-pool tokens are unchanged.
- `GET /api/v1/auth/password-policy` on a pooled site returns the merged rules
  of the site's pool; `?realm=studio` returns the instance rules. Sent with
  `Cache-Control: private, max-age=60` and `Vary: X-Lumi-Site`.

### Account existence check

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/v1/admin/account-existence/check` | bootstrap admin | Which of 1 to 1000 addresses belong to a member of the active site — body `{ emails: string[] }` |

```jsonc
// POST /api/v1/admin/account-existence/check  { "emails": ["a@example.com", "b@example.com"] }  →  200
{ "data": [{ "email": "a@example.com", "exists": true },
           { "email": "b@example.com", "exists": false }],
  "meta": { "source": "filter" } }
```

- Results keep the request order. Addresses are matched under the instance's
  email identity mode, and deleted accounts count as absent. Accounts that
  belong only to other sites are reported as absent.
- `exists: false` does not mean the address is free to register: a deleted
  account keeps its address, and so does an account on another site.
- `meta.source` is `filter` when the [account filter](../features/caching.md#account-filter)
  answered the misses, and `database` when every address was looked up.
- The answer reveals who has an account, so only the bootstrap admin signed in
  as a user may call it, never an API key (`403 FORBIDDEN`). It allows 60
  requests per minute (`429 RATE_LIMITED`) and refuses with
  `503 RATE_LIMIT_UNAVAILABLE` when the limiter is down.
- Each call writes an `account_existence_checked` audit event with counts, not
  addresses.

### External JWT authentication

A site can trust JWTs issued by an external IdP (Okta, Entra, Auth0, Logto,
Keycloak, Cloudflare Access…). Present the token as `Authorization: Bearer
<jwt>` with `X-Lumi-Site`. The auth chain verifies it against the issuer's
**public JWKS** (between the API-key and internal-JWT branches): it matches the
token's `iss` to a trusted issuer registered for that site, verifies the
signature + `aud`/`exp`/`nbf` with the issuer's allowed (asymmetric-only)
algorithms, maps role claims to LumiBase roles (**default-deny** — no mapping
means 403, never implicit admin), enforces that any `siteId` claim equals the
request site, and optionally JIT-provisions the user. A token whose `iss` isn't
trusted is ignored (falls through to internal auth); once an issuer matches,
verification is fail-closed.

Admin CRUD for trusted issuers (admin-only):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/admin/auth/issuers` | List trusted external issuers |
| `POST` | `/api/v1/admin/auth/issuers` | Register an issuer |
| `GET` | `/api/v1/admin/auth/issuers/:id` | Get one |
| `PATCH` | `/api/v1/admin/auth/issuers/:id` | Update |
| `DELETE` | `/api/v1/admin/auth/issuers/:id` | Remove |

**Issuer config:** `{ issuer, jwksUri | discoveryUrl, audience, algorithms
(RS*/ES* only), claimMapping: { email, roles, siteId?, externalId? }, roleMapping:
{ "<claim role>": { roleId | systemKey } }, defaultRoleId?, jitProvisioning,
clockSkewSeconds (≤300), enabled }`. Errors: `VALIDATION_FAILED` (422, incl. an
HS*/`none` algorithm), `ISSUER_ALREADY_EXISTS` (409), `NOT_FOUND` (404).

**Login request:**
```json
{
  "email": "admin@example.com",
  "password": "your-password"
}
```

**Login response:** a single bearer `token` plus the user profile. Send the token as
`Authorization: Bearer <token>` on subsequent requests.

```json
{
  "data": {
    "token": "eyJ...",
    "user": {
      "id": "usr_abc123",
      "email": "admin@example.com",
      "firstName": "Admin",
      "lastName": "User",
      "avatar": null
    }
  }
}
```

> For long-lived server-to-server access, create an API key
> (`POST /api/v1/api-keys`, token prefix `lbk_`) instead of using a login token.
> A key created without `expiresAt` expires after `API_KEY_DEFAULT_TTL_DAYS`
> (default 90); send `"expiresAt": null` for a key that never expires (#994).
> `POST /api/v1/api-keys/:id/rotate` replaces the token of a live or expired key; a
> revoked key stays revoked (`409 API_KEY_REVOKED`), so create a new one instead.
> `GET /api/v1/api-keys/unused?days=90` lists live keys not used for that many
> days, or never — the ones to review and revoke.
> `agentScope` binds a new key to one external agent, which can submit agent goals
> and read only its own runs, while `agent-runs.scoped-credentials` is on (`400
> VALIDATION` otherwise). See [agent run contract](../features/agent-run-contract.md).

---

## 1b. Organizations (ADR-013)

Organization requests use the authenticated identity and the target organization, without `X-Lumi-Site`. An organization key (`lbo_`) is bound to one organization and has its fixed admin role, except that it cannot change who holds authority: `PATCH /orgs/:orgId`, member writes and organization-key writes require a user session and return `403 ORGANIZATION_FORBIDDEN` to a key. A key requests those changes through organization MCP, where a human approves them. Staff identities use current organization membership. Site keys (`lbk_`), publishable keys (`lbk_pub_`), and frontend sessions cannot enter this plane. Missing membership or a resource outside the selected organization returns `404 NOT_FOUND`.

| Method | Endpoint | Authority / payload |
|---|---|---|
| `GET` | `/api/v1/orgs` | List the caller's organizations; an organization key returns exactly its organization |
| `POST` | `/api/v1/orgs` | Bootstrap operator, or Studio user with `LUMIBASE_ALLOW_ORG_SIGNUP=true`; `{ name, slug }`; caller becomes owner |
| `GET` | `/api/v1/orgs/:orgId` | `org:read`; includes the caller's role |
| `PATCH` | `/api/v1/orgs/:orgId` | `org:settings:write`; `{ name?, slug?, settings? }`; only owner can change slug |
| `DELETE` | `/api/v1/orgs/:orgId` | Owner; `X-Confirm-Delete: <orgId>`; organization must have no sites |
| `GET` | `/api/v1/orgs/:orgId/sites` | `org:read` |
| `POST` | `/api/v1/orgs/:orgId/sites` | `org:sites:create`; `{ name, id?, slug? }`; `id` and `slug` must agree if both supplied |
| `DELETE` | `/api/v1/orgs/:orgId/sites/:siteId` | Owner; `X-Confirm-Delete: <siteId>` |
| `POST` | `/api/v1/orgs/:orgId/sites/:siteId/transfer` | The same human must own both organizations; `{ toOrganizationId }` |
| `GET` | `/api/v1/orgs/:orgId/members` | `org:read` |
| `POST` | `/api/v1/orgs/:orgId/members` | `org:members:manage`; `{ userId?, email?, role }`; exactly one identity field |
| `PATCH` | `/api/v1/orgs/:orgId/members/:userId` | `org:members:manage`; `{ role }` |
| `DELETE` | `/api/v1/orgs/:orgId/members/:userId` | `org:members:manage` |
| `GET` | `/api/v1/orgs/:orgId/keys` | `org:read`; metadata only |
| `POST` | `/api/v1/orgs/:orgId/keys` | `org:keys:manage`; `{ name, description?, expiresAt? }`; plaintext returned at creation |
| `POST` | `/api/v1/orgs/:orgId/keys/:keyId/rotate` | `org:keys:manage`; old token stops working; plaintext returned at rotation |
| `DELETE` | `/api/v1/orgs/:orgId/keys/:keyId` | `org:keys:manage`; revoke the key |
| `GET` | `/api/v1/orgs/:orgId/approvals` | Human owner/admin only; summaries omit result secrets |
| `GET` | `/api/v1/orgs/:orgId/approvals/:approvalId` | Human owner/admin only; a minted key is never stored or returned again (`tokenRedacted: true`) |
| `POST` | `/api/v1/orgs/:orgId/approvals/:approvalId/decide` | Human owner/admin; `{ decision: "approved" }` / `{ decision: "rejected" }`; operation-specific owner checks still apply; approving `org:create_org_key` returns the plaintext key in this response only |

Create operations return `201`, other successful operations return `200`, using the standard `data` envelope. Organization roles are `owner`, `admin`, `billing`, and `member`. Admins cannot add/change/remove owners; the final owner cannot be removed or demoted. Owner/admin inherit site administrator authority on owned sites; billing/member do not. Organization keys are always admin and can never execute owner-only operations themselves. A member email that has no identity creates an invited identity; organization membership is separate from the staff account activation flow.

Site creation uses the same provisioning as setup. `settings` replaces the settings object when supplied, so preserve unrelated fields. Slug `default` can be renamed by its owner and is then available again. `POST /api/v1/api-keys` remains site-scoped and rejects `scope="organization"`; an organization key may mint site keys only for sites in its organization.

### Organization MCP approvals

Organization MCP is off until `settings.contentOs.mcp.allowOrganizationTools=true`; `LUMIBASE_MCP_ORG_TOOLS=off` overrides it. Every organization mutation creates a pending approval with a real organization parent. `confirm=true` cannot approve it, and no REST fallback exists for these MCP tools. The agent receives `pending_approval`, `approvalId`, `organizationId`, and a run id; it never receives a newly minted organization key.

Approval rechecks live requester access and the human decider's authority. Execution and the receipt commit atomically. Repeating the same decision returns the existing receipt; a conflicting decision returns `409 APPROVAL_ALREADY_DECIDED`. A revoked requester cannot be approved (`409 REQUESTER_REVOKED`), but can be rejected. Deleting a transfer destination does not prevent rejecting its pending request or replaying an already committed receipt. Pending transfer execution still requires both organizations and their human owner. Disabling MCP blocks approval (`403 MCP_DISABLED`) without blocking rejection. Discovery with MCP disabled returns `404 MCP_DISABLED`. See [Organization settings](../features/organizations.md) and [MCP](../mcp/index.md).

Organization errors additionally include `400 VALIDATION`, `400 SCOPE_NOT_ALLOWED`, `403 ORGANIZATION_FORBIDDEN`, `403 ORG_SIGNUP_DISABLED`, `403 SITE_NOT_IN_ORGANIZATION`, `404 NOT_FOUND`, `409 LAST_OWNER`, `409 ORGANIZATION_NOT_EMPTY`, and `409 CONFLICT`.

### Instance-plane provisioning (ADR-013 §6)

`POST /api/v1/instance/organizations` creates an organization with its first site in one transaction. It is not a tenant route: no `X-Lumi-Site`, no session, no API key. The caller sends `Authorization: Bearer <LUMIBASE_INSTANCE_TOKEN>` and a required `Idempotency-Key` header (8–128 visible ASCII characters). Without `LUMIBASE_INSTANCE_TOKEN` configured, or with a wrong credential, the route answers `404 NOT_FOUND`. This is the only route of the instance plane: it creates, and nothing under `/api/v1/instance` reads, updates or deletes.

```json
{
  "organization": { "slug": "acme", "name": "Acme" },
  "site": { "id": "acme-main", "name": "Acme" },
  "owner": { "email": "owner@acme.example" },
  "subdomain": "acme",
  "inviteOrigin": "https://studio.example.com"
}
```

`organization.slug`, `site.id`, `subdomain` and `inviteOrigin` are optional; unknown fields are rejected.

`organization.slug` follows the `POST /orgs` rule (lowercase letters, digits, `-` and `_`, starting with a letter or digit, at most 64 characters) and may not be a reserved name: every reserved free-subdomain label (`api`, `admin`, `studio`, `www` …) plus `default`, `instance`, `lumibase`, `new`, `null`, `org`, `orgs`, `organization`, `organizations`, `owner`, `platform`, `settings`, `setup`, `signup`, `site`, `sites`, `system` and `undefined` (`RESERVED_ORGANIZATION_SLUGS` in `@lumibase/contracts`). A reserved or malformed slug is `400 VALIDATION`. A slug the caller sends is used exactly and never altered. Without one, the server derives it from `name` (accents folded, other characters become `-`, at most 48 characters: `Công ty Đà Lạt` → `cong-ty-da-lat`) and appends a random 6-character suffix (`acme-k3x9q2`) when that slug is taken, reserved or empty. A replay returns the slug stored the first time. The response is `201` with `{ data: { organization: { id, slug, name }, site: { id, name }, owner: { userId, email, role: "owner", created }, subdomain: { id, hostname } | null } }`.

| Case | Response |
|---|---|
| First request with a key | `201`; user (created as a pending invitation, or an existing account linked), organization, `owner` membership, first site with its roles and the optional subdomain commit together |
| Same key, same payload | `201` with the stored result and `Idempotency-Replayed: true`; nothing new is created. `inviteOrigin` is not part of the payload comparison, so the key can be replayed with another or no origin |
| Same key, different payload | `422 IDEMPOTENCY_KEY_REUSED` |
| Missing or malformed key | `400 IDEMPOTENCY_KEY_REQUIRED` |
| Caller-chosen slug, site id or subdomain already used (including a concurrent request that committed first) | `409 ORGANIZATION_SLUG_TAKEN` / `409 SITE_ID_TAKEN` / `409 DOMAIN_TAKEN`; nothing is created |
| Subdomain that lands on a host of the instance itself (`LUMIBASE_PUBLIC_URL`, `LUMIBASE_STUDIO_URL`), as `POST /domains` refuses | `409 DOMAIN_RESERVED`; nothing is created |
| Owner email matches an account whose mailbox is unproven, or that is not active | `409 OWNER_NOT_ELIGIBLE` |
| Over the per-IP limit (`LUMIBASE_INSTANCE_RATE_LIMIT`, default 30/min) | `429 RATE_LIMITED`; `503 RATE_LIMIT_UNAVAILABLE` when the limiter cannot answer. Without a known client IP, holders of the credential and everyone else count against two separate buckets |

A refused request stores nothing, so its key can be reused. A new owner account has no password: when `inviteOrigin` is an origin the instance already trusts and email is configured, the owner receives the same accept-invite link as a teammate invite. Each provisioning writes one `instance_organization_provisioned` audit row with `organizationId` and a non-secret fingerprint of the credential.

After the commit the route finalizes the site's caches, writes the subdomain's host mapping and sends the invite. If one of these fails, the response is still `201` and carries `meta: { effects: "pending" }`, and one `instance_provisioning_effect_failed` warning is logged. Retry with the same key to repair it. A replay re-checks the current rows first: it does not repair a site that has since been deleted, or a hostname that now belongs to another site.

---

## 2. Schema Admin

### Collections

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/collections` | List all collections |
| `POST` | `/api/v1/collections` | Create a new collection |
| `GET` | `/api/v1/collections/:name` | Get collection detail |
| `PATCH` | `/api/v1/collections/:name` | Update collection meta (display name, icon, note) |
| `DELETE` | `/api/v1/collections/:name` | Soft-delete collection |
| `GET` | `/api/v1/collections/:name/schema` | Export collection schema as JSON |
| `PUT` | `/api/v1/collections/:name/schema` | Apply schema (idempotent, diff-aware) |
| `POST` | `/api/v1/collections/diff` | Compare bundle schema vs current |
| `GET` | `/api/v1/collections/:name/index-advice?path=&cast=` | JSON path index advisor (read-only, `schema:read`) |
| `GET` | `/api/v1/collections/:name/form-layout` | Item form layout: tabs, groups, dividers, conditions (`schema:read`); see [Form layout](../features/form-layout.md) |
| `PUT` | `/api/v1/collections/:name/form-layout` | Replace (or with `null` remove) the form layout (`schema:update`) |

**Create collection request:**
```json
{
  "name": "articles",
  "displayName": "Articles",
  "icon": "article",
  "note": "Blog articles",
  "singleton": false,
  "status_field": "status",
  "sort_field": "sort"
}
```

#### JSON path index advisor

`GET /api/v1/collections/:name/index-advice?path=<dot.path>[&cast=numeric|boolean|timestamp|text]`
returns `CREATE INDEX` DDL whose expression matches exactly what the filter
builder emits for that path and cast, so Postgres can use it for typed
`_eq`/`_in`/range filters. The index is partial on the collection
(`WHERE collection_id = … AND deleted_at IS NULL`). `cast` defaults to the
declared type of a top-level field; it is required for nested or `json` paths.
The endpoint never runs the DDL: an operator reviews it and runs it outside a
transaction (`CONCURRENTLY`). `timestamp` returns `ddl: null`, because
`timestamptz` casts are not `IMMUTABLE` and Postgres refuses to index them.

```json
{
  "data": {
    "path": "price",
    "cast": "numeric",
    "indexName": "items_products_price_numeric_idx",
    "expression": "(case when (data ->> 'price') ~ '…' then (data ->> 'price')::numeric end)",
    "ddl": "CREATE INDEX CONCURRENTLY IF NOT EXISTS items_products_price_numeric_idx ON lumibase_items ((…)) WHERE collection_id = '…' AND deleted_at IS NULL;",
    "notes": ["Run outside a transaction (CONCURRENTLY).", "…"]
  }
}
```

Errors: `400 VALIDATION` (missing/invalid `path`, unknown `cast`, or no `cast`
for a nested path), `404 NOT_FOUND` (collection or top-level field).

Clients: `client.schema.indexAdvice(collection, path, cast?)` in the SDK, and
the **Indexes** tab under **Data model → collection** in Studio, which shows the
expression, the DDL with a copy button, and the notes.

### Fields

Fields live under their collection. There is no separate `/api/v1/fields` route.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/collections/:name/fields` | List fields in a collection (`schema:read`) |
| `PUT` | `/api/v1/collections/:name/fields/:field` | Create or update a field (`schema:update`) |
| `DELETE` | `/api/v1/collections/:name/fields/:field` | Remove a field (`schema:delete`); query `force`, `backupToRevisions`, `confirmRiskyChange` |
| `POST` | `/api/v1/collections/:name/translatable/preview` | What turning translations on or off would do (#1164): body `{ enable?, disable? }` (field names), returns `{ collection, defaultLanguage, fields[{ field, action, changed, items, losingTranslations, refusal }] }`. Writes nothing (`schema:read`) |
| `POST` | `/api/v1/collections/:name/translatable` | Set or clear the `translatable` flag on several fields and convert stored values: on wraps each value as `{ [defaultLanguage]: value }`, off keeps the default-language value. Refused as a whole when one field cannot be translatable (`schema:update`) |

The field name comes from the path. `PUT` creates the field when it does not
exist and updates it otherwise; send `renameFrom` to rename an existing field
(its item values move to the new key).

**Create field request** (`PUT /api/v1/collections/articles/fields/title`):
```json
{
  "type": "string",
  "interface": "input",
  "display": "raw",
  "options": { "placeholder": "Article title" },
  "required": true,
  "sortOrder": 1
}
```

### Relations

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/relations` | List all relations |
| `POST` | `/api/v1/relations` | Create relation |
| `DELETE` | `/api/v1/relations/:id` | Remove relation |

### Code-First Configuration (Config Manifest)

Export / diff / apply a site's **schema configuration** — collections, fields,
relations, settings and webhooks — as a single declarative, version-controllable
JSON manifest (`lumibase.config@v1`). Built for CI/CD and environment sync (à la
Directus schema snapshot/apply). **Admin-only.** Does **not** include content
items, secrets, or access control (use `/api/v1/access/*` for the latter).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/config/export?scope=all\|schema\|settings\|webhooks` | Export the config manifest |
| `POST` | `/api/v1/config/import?dryRun=true&mode=<mode>` | Validate + diff a manifest (no write) |
| `POST` | `/api/v1/config/import?mode=<mode>&allowDestructive=true` | Apply a manifest in one transaction. Settings the platform owns (`environment.*`) or that would raise a platform limit are never written or deleted, in any mode; they are listed in `warnings[]` (`{ code, key, message }`, code `SETTING_RESERVED` or `SETTING_LIMIT_EXCEEDS_PLATFORM`), also on a dry run. Unless a signed-in person imports, a `humanOnly` release flag the manifest would switch on keeps the site's value, with the warning `SETTING_HUMAN_ONLY_FIELD`; the rest of that setting is applied |

`mode` ∈ `merge` (create/update only — never deletes), `replace-managed` (also
deletes resources within the manifest's `managedScopes`), `replace-all` (full
sync — deletes anything absent from the manifest). High-risk destructive changes
(dropping a collection/field with data, changing a field type, widening a
relation's `onDelete` to `cascade`) are rejected unless `allowDestructive=true`.

**Export response** (`{ data: ConfigManifest }`):
```json
{
  "data": {
    "version": "lumibase.config@v1",
    "exportedAt": "2026-06-22T00:00:00.000Z",
    "collections": [{ "name": "articles", "label": "Articles", "versioning": true }],
    "fields": [{ "collection": "articles", "field": "title", "type": "string", "interface": "input" }],
    "relations": [],
    "webhooks": [],
    "settings": [{ "key": "login_security_policy", "value": { } }],
    "managedScopes": ["articles"]
  }
}
```

**Dry-run / apply response** (`{ data: { valid, errors, diff, applied? } }`): the
`diff` lists per-resource `create | update | unchanged | delete` counts and a
top-level `risk` (`low | medium | high`). On apply, `applied` reports
`{ created, updated, deleted }`. Validation errors use codes
`UNSUPPORTED_MANIFEST_VERSION`, `DANGLING_REFERENCE`, `DUPLICATE_KEY`; a blocked
destructive apply returns HTTP 409 `DESTRUCTIVE_BLOCKED`.

CLI: `pnpm --filter @lumibase/cms config export|diff|apply` — see
[`docs/en/contributing/code-first-config.md`](../contributing/code-first-config.md).

---

## 3a. Pages (Delivery page-builder rows)

Studio-authenticated CRUD over `lumibase_pages` (consumed by
`GET /api/v1/deliver/page/:site_id/:slug`). Create and slug rename clear
matching negative-cache tombstones immediately.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/pages` | List pages for the active site |
| `POST` | `/api/v1/pages` | Create `{ slug, title, layoutConfig? }`. `400 VALIDATION` (`field: sections.N.source.status`) when a section `source` asks for a status other than `published` (#1006). `403 SOURCE_FORBIDDEN` when a section `source` names a collection the caller cannot read in full (every field, no row filter) |
| `GET` | `/api/v1/pages/blocks` | Registered page blocks (collections with `meta.pageBlock: true`) and their fields — the composer palette |
| `GET` | `/api/v1/pages/:id` | Get one page |
| `PATCH` | `/api/v1/pages/:id` | Partial update (`slug` / `title` / `layoutConfig`). `400 VALIDATION` for a non-published `source.status`, as on create. `403 SOURCE_FORBIDDEN` when the new layout adds a `source` on a collection the caller cannot read in full; sources the page already had are not re-checked |
| `DELETE` | `/api/v1/pages/:id` | Delete page |

Slug shape matches the Delivery guard (`^[a-z0-9]+(?:[/_-][a-z0-9]+)*$`, ≤200).

**Composer layouts** (`layoutConfig.version: 1`, epic #667 V06) are validated on
create and patch: every `sections[].component` must be a registered page block,
`data` is validated against that block's fields (nested `blocks` fields
included; unknown, encrypted and pii/phi fields are refused), regions must be
declared in `regions`, and `source` reads published items only. Errors are
`400` with one entry per problem, each carrying a `field` path such as
`sections.2.data.title`. Layouts without `version` are stored as before, apart
from the published-only `source.status` rule above (#1006). The
format is described in [Page composer](../features/page-composer.md); delivery
is unchanged.
**Access (#986).** Pages are public once delivered, so every route needs a
`lumibase_pages::<action>` permission (`read` / `create` / `update` /
`delete`); site admins bypass. Without it the route answers
`403 FORBIDDEN`. The grant's row rule is evaluated against
`{ id, slug, title }` — e.g. `{ "slug": { "_starts_with": "landing/" } }`
confines an editor to the landing pages. A page outside the caller's scope
answers `404`, and a create or rename that would land outside it answers
`403`. Field whitelists and presets on a `lumibase_pages` permission are not
applied. Each write records an `activity` row (collection `lumibase_pages`)
with the actor and the slug, title and layout SHA-256 before and after.

Admin cache purge (control-plane): `POST /api/v1/utils/cache/purge` with
`{ tags?: string[], keys?: string[] }` — every tag/key must include the
active `siteId`.

---

## 3. Items (Generic CRUD)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/items/:collection` | List items (paginated, filterable). `?locale=<code>&fallback=true\|false\|<code,code>` returns each translatable field as one value, runs filter and sort on that language, and adds `meta.locale: { locale, fallback[], fallbacks: { <itemId>: { <fieldPath>: <code> } } }`; `400 LOCALE_NOT_SUPPORTED` ([Translations and i18n](../features/translations-i18n.md)) |
| `POST` | `/api/v1/items/:collection` | Create item (or array for bulk) |
| `GET` | `/api/v1/items/:collection/export` | Stream the collection as CSV or JSON ([Data export](../features/data-export.md)) |
| `GET` | `/api/v1/items/:collection/:id` | Get single item; sends `ETag`. With `?locale=` (and optional `fallback=`) translatable fields are one value, the response adds `meta.locale`, and no `ETag` is sent |
| `PATCH` | `/api/v1/items/:collection/:id` | Partial update; honours `If-Match`. A translatable field's language map is merged into the stored one; `null` for one language removes that language |
| `PUT` | `/api/v1/items/:collection/:id` | Full replace; honours `If-Match` |
| `DELETE` | `/api/v1/items/:collection/:id` | Delete item — **409 if blocked by dependents** |
| `GET` | `/api/v1/items/:collection/:id/dependents` | List records that reference this item |
| `POST` | `/api/v1/items/:collection/:id/resolve-dependents` | Batch-resolve a relation's dependents |
| `POST` | `/api/v1/items/:collection/:id/reorder` | Manual ordering on a `meta.manualSort` collection: `{ after: id \| null }` or `{ before: id }` ([Editorial UX](../features/editorial-ux.md#manual-ordering)) |
| `POST` | `/api/v1/items/:collection/:id/duplicate` | Save-as-copy: a `draft` copy with unique fields suffixed (`relations` in the body; see below) |
| `POST` | `/api/v1/items/:collection/:id/move` | Move an item and its subtree in a tree collection; list with `?tree=children\|subtree\|ancestors` ([Hierarchical collections](../features/hierarchical-collections.md)) |
| `GET` | `/api/v1/items/:collection/:id/translation-status` | Status of the item's translations per field and language, one status per language, and `writableLanguages` (`null` = all) |
| `PATCH` | `/api/v1/items/:collection/:id/translation-status` | `{ language, status, fields? }` → marks the existing values of one language as `machine`, `draft`, `review` or `approved`. `403 LOCALE_FORBIDDEN` for a language the caller may not write |
| `GET` | `/api/v1/items/:collection/:id/revisions` | List revisions |
| `POST` | `/api/v1/items/:collection/:id/revert` | Revert to revision |
| `GET` | `/api/v1/items/:collection/:id/revisions/compare?from=&to=` | Field-level comparison of two snapshots: `from` = revision id or `empty` (default), `to` = revision id or `current` (default); read-masked ([Editorial UX](../features/editorial-ux.md#comparing-revisions)) |
| `POST` | `/api/v1/items/:collection/:id/revisions/:revisionId/restore` | Restore `{ fields?: string[] }` (all when omitted) from a revision via PATCH; writes a new revision |
| `GET` | `/api/v1/items/:collection/:id/versions` | List named draft versions (each has a `mainChanged` flag) |
| `POST` | `/api/v1/items/:collection/:id/versions` | Create a version `{ key, name }` (snapshots current main) |
| `GET` | `/api/v1/items/:collection/:id/versions/:key` | Get a version |
| `PATCH` | `/api/v1/items/:collection/:id/versions/:key` | Update a version `{ data?, name? }` (does not touch main) |
| `DELETE` | `/api/v1/items/:collection/:id/versions/:key` | Delete a version |
| `GET` | `/api/v1/items/:collection/:id/versions/:key/compare` | Field diff vs main → `{ main, version, changes }` |
| `POST` | `/api/v1/items/:collection/:id/versions/:key/promote` | Apply version to main (writes a revision); `meta.mainDiverged` |

**What a write returns.** Every write that answers with an item (create, bulk,
`PATCH`, `PUT`, revert, restore, promote) applies the caller's `read` permission
to it, like `GET`: masked fields are left out, and `data` is `{}` when the caller
has no `read` grant or its row rule does not match the written item. The
structural columns (`id`, `status`, `version`, …) are always present. The same
holds for the `data` of an updated version. Pins and translation status name only
fields the caller may read, and pins follow the row rule of `read` and `update`.

**Concurrent edits (`ETag` / `If-Match`).** Every item has a `version` counter
that each write changing its content increments. `GET /items/:collection/:id`
returns it as a strong `ETag` (`"3"`), and it is also present as `version` in
the response body. Send it back as `If-Match: "3"` on `PATCH` or `PUT` to make
the write conditional: if someone else changed the item first, the write fails
with **412 `PRECONDITION_FAILED`** and nothing is written. The check is part of
the same `UPDATE`, so two writers holding the same tag cannot both succeed.
Without `If-Match` the write overwrites unconditionally, as before. `*` accepts
any version; a weak tag (`W/"3"`) never matches. Successful `PATCH`/`PUT`
responses carry the new `ETag`. Cross-origin clients can send `If-Match` and
read `ETag` (both are in the CORS allow/expose lists). The SDK takes the tag as
`items(name).patch(id, input, { ifMatch: row.version })`.

**Write-time integrity (B240–B242).** Field values live in JSONB, so the
item service enforces what the schema declares on every write path (REST, MCP,
flows, imports and template seeds):
- **Defaults.** On create, a field with a `defaultValue` that the payload does
  not send gets that value before validation, so a field that is `required` and
  has a default can be left out. An explicit value, `null` included, is kept.
  Updates never fill defaults.
- **Unique.** A `unique` field refuses a value another live item of the same
  site and collection holds: **409 `RECORD_NOT_UNIQUE`**, on create, bulk create
  (also within the batch) and update. Concurrent writers of one value are
  serialised in the database, so exactly one succeeds. Soft-deleted items free
  their value. Encrypted fields are not checked (their ciphertexts differ).
- **References.** An m2o value (and the foreign key of an o2m's many side) must
  be the id of a live item of the related collection in the same site:
  **400 `INVALID_FOREIGN_KEY`** otherwise, and the target stays locked until the
  write commits. Relations to system or external collections are not checked.
  An update checks only the values it changes, so an existing dangling value
  does not block an unrelated edit.

**Dependent records.** Because item references live in JSONB (not physical FK
columns), a relation's `onDelete` is enforced in the application layer. On
`DELETE`, if a relation declared `restrict` still has records pointing at the
item, the delete is blocked with **409 `DEPENDENT_RECORDS_EXIST`** and a
`dependents` array. (`set null`/`cascade` are **not** auto-applied on
soft-delete — that would break soft-delete's recoverability; the editor clears
them explicitly.) Rich text that links to or embeds the item also blocks the
delete: those groups have `kind: "richtext"`, `relation: "richtext:<collection>.<field>"`
and `onDelete: "restrict"`, and are cleared by editing the referencing content
(see [Rich text](../features/rich-text.md)). `GET …/dependents` returns
`{ data: { blocking, dependents: [{ relation, kind, collection, field, onDelete,
count, sample }] } }`. `POST …/resolve-dependents` takes
`{ action: "set_null"|"delete"|"reassign", relation, newTargetId?, hard? }` and
runs transactionally (delete delegates to the normal item-delete path).
Errors: `DEPENDENT_RECORDS_EXIST` (409), `FIELD_REQUIRED` (409, set_null on a
required field), `INVALID_TARGET` (422, reassign), `RICHTEXT_REFERENCE` (422, a
rich-text group cannot be batch-resolved), `NOT_FOUND` (404).

**Export.** `GET /items/:collection/export?format=csv|json&fields=&locales=&relations=id|slug|embed&filter=&sort=&status=`
streams every matching row (keyset-paged, so any size). It uses the caller's
`read` permission and the list `filter`/`sort` syntax, runs the extensions'
`items.export.before` hook per row, and writes an `items_exported` audit entry.
CSV writes one `field.locale` column per locale of a translatable field and
neutralises spreadsheet formulas; JSON is
`{ collection, format: "lumibase-export@1", exportedAt, fields, locales, relations, items: [{ id, status, sort, created_at, updated_at, data }] }`.
Errors before streaming: `400 VALIDATION` / `400 UNKNOWN_FIELD` / `400 INVALID_FILTER`,
`403 FORBIDDEN`, `404 NOT_FOUND`. See [Data export](../features/data-export.md).

**Imports.** Background jobs that read the export formats back:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/imports?collection=&format=csv\|json&mode=create\|upsert` | Upload a file (multipart `file` or raw body) → `202 { data: job }` |
| `GET` | `/api/v1/imports?collection=&status=&limit=` | Recent jobs (own; site admins see all) |
| `GET` | `/api/v1/imports/:id` | Job progress and counters |
| `GET` | `/api/v1/imports/:id/errors` | Row errors; `?format=csv` downloads them |
| `POST` | `/api/v1/imports/:id/cancel` | Stop a queued or running job |

Bad files fail with `400 VALIDATION` / `413 PAYLOAD_TOO_LARGE` before a job is
created; missing `create` (or `update` for `upsert`) permission is `403`. See
[Data import](../features/data-import.md#background-import-jobs).

**List pagination & totals.** `GET /items/:collection` accepts `limit`
(1–200, default 25), `offset`, and `meta`:

- `meta=total_count` (default) — response is `{ data, meta: { total, limit, offset } }`.
- `meta=none` — skips the `count(*)` aggregate for a cheaper query;
  response is `{ data, meta: { limit, offset } }` (no `total`). Use for
  infinite-scroll / feed views that never render a total page count.

The default is unchanged, so existing clients keep receiving `meta.total`.
The `@lumibase/sdk` `readItems` accepts the same `meta` option.

**Publication state, cohorts and copies (epic #668).**

- **Publication stamps (#687).** Every item carries `firstPublishedAt` (set by
  the first publish, never moved), `publishedAt` (the most recent publish, kept
  on unpublish) and `hasUnpublishedChanges`. A write is a *publish* when the
  item becomes `published`, or when the body sends `status: "published"`
  explicitly (a re-publish). Editing the data of an item that has been
  published sets `hasUnpublishedChanges: true`; the next publish clears it. A
  no-op save changes nothing. `GET /items/:collection?modifiedSincePublish=true`
  lists only modified items. GraphQL exposes them as `_firstPublishedAt`,
  `_publishedAt` and `_hasUnpublishedChanges`.
- **Cohorts (#688).** `GET /items/:collection` and `GET /items/:collection/:id`
  accept `publicationState=live|preview|all`: `live` = `published` and inside
  the publish window, `preview` = `draft` + `published`, `all` = no cohort
  filter. Nested relation expansion (`fields=rel.*`, `deep`) follows the same
  cohort. Anonymous and frontend-realm callers are always served `live`,
  whatever they ask for. Without the parameter the behaviour is unchanged
  (RBAC alone decides). An unknown value is `400 VALIDATION`. GraphQL list and
  `_by_id` fields take the same `publicationState` argument; nested relations
  follow it.
- **Duplicate (#689).** `POST /items/:collection/:id/duplicate` with an
  optional body `{ relations?: "reference"|"deep"|"none", translations?: boolean,
  locale?: string, overrides?: object }` creates a `draft` copy through the
  normal create path (needs `read` on the source and `create` on the
  collection). Unique string fields (and `slug`) get a `-copy`, `-copy-2`, …
  suffix; other unique values are dropped. `reference` (default) copies m2m
  links, `deep` also copies one level of o2m children, `none` copies the item
  alone. `translations: false` keeps only `locale` (default: the site default
  locale) of `translatable-text` fields. Response `201 { data, meta: { sourceId,
  related } }`; an `item_duplicated` audit entry names the source.
- **Skipping revisions (#693).** `PATCH`/`PUT ?saveRevision=false` writes the
  item without a revision row (autosave, machine writes). Agent-authored writes
  always record their revision (provenance). A collection can cap its history
  with `meta.revisionRetention: { maxRevisions?, maxAgeDays? }`; an hourly
  sweep prunes older revisions but always keeps each item's newest revision,
  staged revisions, revisions pinned by a release and agent revisions.

See [Editorial UX](../features/editorial-ux.md).

**Optional headers:**
- `X-Lumi-Draft: true` — fetch draft version
- `X-Lumi-Locale: vi` — apply translation server-side

**Create item:**
```json
{ "title": "Hello World", "status": "draft", "author": "usr_abc123" }
```

**Bulk create (array body):**
```json
[
  { "title": "Article 1", "status": "published" },
  { "title": "Article 2", "status": "draft" }
]
```

---

## 3b. Content Releases

A **Release** collates specific item revisions across collections into a named
bundle that publishes all at once — manually or scheduled for a date/time
(à la Directus Releases). Publish delegates to the item update path, so the
editorial gate, validation, permissions and hooks all apply.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/releases` | Create a release (`draft`, or `scheduled` if `publishAt` set) |
| `GET` | `/api/v1/releases` | List releases (`?status=&page=&limit=`) |
| `GET` | `/api/v1/releases/:id` | Release detail + its items |
| `PATCH` | `/api/v1/releases/:id` | Update meta, `addItems`/`removeItems`, set `publishAt` |
| `GET` | `/api/v1/releases/:id/validate` | Pre-publish validation summary (#692) |
| `POST` | `/api/v1/releases/:id/publish` | Publish now (manual) |
| `DELETE` | `/api/v1/releases/:id` | Delete release (items cascade) |

**Create / patch body:**
```json
{
  "name": "Spring launch",
  "atomicityMode": "all_or_nothing",
  "publishAt": "2026-07-01T09:00:00Z",
  "maintenanceWindow": { "windows": [{ "dow": 1, "start": "09:00", "end": "17:00" }] },
  "addItems": [
    { "collection": "articles", "itemId": "itm_1", "targetStatus": "published", "revisionId": "rev_3" }
  ]
}
```

`atomicityMode`: `all_or_nothing` (pre-flight checks every item is publishable —
exists, not deleted, editorial gate satisfiable — and publishes nothing if any
is blocked) or `best_effort` (publishes each independently, recording a per-item
outcome). `revisionId` pins a specific revision's snapshot; omit it to publish
the item's live state at publish time.

**Publish response** (`{ data: { release, status, outcomes } }`): `status` is
`published` | `partially_failed` | `failed`; each outcome is
`{ collection, itemId, outcome: 'published'|'skipped'|'failed', reason? }`. A
partial/failed publish still returns **HTTP 200** with the outcomes.

**Error codes:** `EMPTY_RELEASE` (422), `ALREADY_PUBLISHED` (409),
`RELEASE_IMMUTABLE` (409, editing a published release's items), `ITEM_NOT_FOUND`
(404), `REVISION_STAGED` (409, pinning an uncommitted revision),
`VALIDATION_FAILED` (422, incl. `publishAt` in the past). Per-item publish
blockers surface as outcome reasons `EDITORIAL_GATE_REQUIRED` / `ITEM_DELETED` /
`FORBIDDEN`.

**Permissions.** Adding an item needs `update` on it including `status`;
changing, scheduling, publishing or deleting a release needs that on every item
in it (`403 FORBIDDEN`). Reads leave out the items the caller may not read; a
release with none left is a `404`, unless it is empty and the caller created it.
A site admin sees and can delete every release. End-user sessions and users
without Studio access get `403 APP_ACCESS_DENIED`; API keys use their own
permissions.

**Validation summary (#692).** `GET /releases/:id/validate` validates, in full
(required fields and form-layout conditions included), every item the release
would publish — the pinned revision's snapshot when there is one. Response:
`{ data: { valid, checked, items: [{ collection, itemId, issues: [{ field, code, message }] }] } }`;
`items` lists only items with problems, and `field` is the dotted path of the
offending field. Publishing runs the same check first: an invalid item never
publishes and gets the outcome reason `VALIDATION_FAILED` with its `issues`. In
`all_or_nothing` that fails the whole release; in `best_effort` the valid items
still publish. Studio's **Releases** page shows the summary with links that open
the item editor at the field (`#field=<name>`).

Scheduled releases publish via the shared `content-scheduler` tick
(`sweepDueReleases`) — idempotent and `maintenanceWindow`-aware. They publish with
the rights their scheduler holds at that moment. When the scheduler is unknown or
no longer allowed the release becomes `failed`, and `statusReason` starts with
`SCHEDULER_UNKNOWN`, `PRINCIPAL_NOT_MEMBER`, `PRINCIPAL_INACTIVE`,
`API_KEY_REVOKED` or `APP_ACCESS_DENIED`. A failed release can be scheduled again.

---

## 3c. Live preview (epic #667)

Preview tokens let a frontend read draft content for a short time. Security
model: [ADR-014](../architecture/decisions/adr-014-preview-bridge-threat-model.md);
guide: [Live preview & visual editing](../features/visual-editing.md).

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/preview/token` | Mint a token (user principals only; 30/min/user → `429`) |
| `GET` | `/api/v1/preview/tokens` | Live tokens (site admin: all; others: own) |
| `POST` | `/api/v1/preview/tokens/:id/revoke` | Revoke one (site admin: any; others: own) |
| `POST` | `/api/v1/preview/tokens/revoke-all` | Rotate — revoke every live token of the site (site admin) |
| `GET` | `/api/v1/preview/settings` | `{ allowedOrigins, ttlSeconds }` |
| `PUT` | `/api/v1/preview/settings` | Update them (site admin; exact origins only) |
| `GET` | `/api/v1/deliver/preview/:site_id` | Public: what the token targets (+ the item / release members) |
| `GET` | `/api/v1/deliver/preview/:site_id/items/:collection` | Public: live items + the token's overlay (`?limit=&offset=`, max 100) |
| `GET` | `/api/v1/deliver/preview/:site_id/items/:collection/:id` | Public: one item through the overlay |
| `GET` | `/api/v1/deliver/preview/:site_id/page/:slug` | Public: a page, each section `source` read through the overlay (`{ data: { page, sections }, meta }`). The only read that shows unpublished items on a page |

**Mint body** — an item (+ optional `versionKey`) or a release:
```json
{ "collection": "posts", "itemId": "itm_1", "versionKey": "redesign", "locale": "vi", "ttlSeconds": 900 }
```
`201 { data: { id, token, expiresAt, url, … } }` — `token` is shown once;
`url` is built from the collection's `meta.previewUrl` (or `null`).

**Public reads** take the token in the `x-lumibase-preview` header or
`?__preview=`. Every failure (malformed, other site, expired, revoked, creator
lost access) is `401 { errors: [{ code: "PREVIEW_UNAUTHORIZED" }] }` with an
identical body. Responses: `Cache-Control: private, no-store`,
`X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`. Audit events:
`preview.token_minted`, `preview.read`, `preview.token_rejected`,
`preview.token_revoked`, `preview.tokens_rotated`, `preview.settings_updated`.

---

## 3d. Content Environments (#853)

Fork a site into an isolated child site, then promote schema and content back.
Behind the `content-environments` release flag (every route `404` while off),
the control-plane guard and `requireSiteAdmin()` on the request's site (the
origin). Staff users only: an API key is refused with `403 STAFF_USER_REQUIRED`.
The environment is always loaded under the request's site, so another site's
key is `404 NOT_FOUND`. Guide: [Content Environments](../features/content-environments.md).

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/environments` | Environments of this site: `{ data: [{ id, key, name, status, statusReason, siteId, originSiteId, contentScope, progress, forkedAt, mergedAt, createdAt, updatedAt }] }`. `siteId` is the child site. |
| `POST` | `/api/v1/environments` | Fork `{ key, name, contentScope }` → `202` with `status: "forking"`. `contentScope`: `{ mode: "none" }`, `{ mode: "all" }` or `{ mode: "collections", collections }`. `400 VALIDATION`, `400 UNKNOWN_COLLECTION`, `409 ENVIRONMENT_KEY_TAKEN`, `409 ENVIRONMENT_LIMIT_REACHED` (`ENVIRONMENTS_MAX_PER_SITE`, default 3; setting `environments.maxPerSite` may only lower it), `409 ENVIRONMENT_ORGANIZATION_LIMIT_REACHED` (`ENVIRONMENTS_MAX_PER_ORGANIZATION`, default 20), `409 ENVIRONMENT_TOO_LARGE` (`ENVIRONMENTS_MAX_ITEMS_PER_FORK`, default 50 000, lowered by setting `environments.maxItemsPerFork`; `ENVIRONMENTS_MAX_FILES_PER_FORK`; `ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK`), `429 ENVIRONMENT_RATE_LIMITED` (`ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR` per site, `ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR` per organization, default 30; with `Retry-After`), `409 ENVIRONMENT_NESTING_UNSUPPORTED` |
| `GET` | `/api/v1/environments/:key` | Detail plus `originChanged`, `changedItems` (capped at 1 000) and `truncated` |
| `DELETE` | `/api/v1/environments/:key` | Delete the child site. `409 ENVIRONMENT_BUSY` while merging or while a fork step holds the lease |
| `POST` | `/api/v1/environments/:key/retry` | Resume a `failed` fork from its cursor (`202`). `409 ENVIRONMENT_NOT_RETRYABLE` |
| `POST` | `/api/v1/environments/:key/promote/schema` | `{ dryRun = true, resolutions?, confirmRiskyChange?, migrationPlans? }` → `{ data: { dryRun, plan, mergeRunId?, applied? } }`. `plan.entries[]`: `{ kind, key, collection, action, renameFrom?, changes?, risk, requires?, reason? }`, `action` one of `unchanged`, `origin-only`, `create`, `update`, `rename`, `delete`, `conflict`, `blocked`. Apply errors (`422`, `details.blockers`): `UNRESOLVED_CONFLICTS`, `RISKY_CHANGE_UNCONFIRMED`, `MIGRATION_PLAN_REQUIRED`, `MIGRATION_PLAN_UNSUPPORTED` (unknown strategy, or none for the new type), `MIGRATION_FAILED` (a stored value does not convert: `details.items`, nothing written), `COLLECTION_RENAME_UNSUPPORTED`, `ENCRYPTED_FIELD_RENAME_UNSUPPORTED`, `ENCRYPTION_CHANGE_UNSUPPORTED`, `RELATION_IDENTITY_CHANGED`. `409 ENVIRONMENT_BUSY`, `409 ENVIRONMENT_NOT_READY`, `409 MERGE_LOCK_LOST` |
| `POST` | `/api/v1/environments/:key/promote/content` | `{ dryRun = true, items?: [{ collection, itemId }] }` → `{ data: { dryRun, plan, mergeRunId?, outcomes?, counts? } }`. `plan.items[]`: `{ collection, itemId, action, reason?, changedFields? }`, `action` one of `unchanged`, `origin-only`, `promote`, `create`, `delete`, `conflict`, `skip`, `blocked`; `plan.truncated` past 2 000 items. `outcomes[]`: `{ collection, itemId, action, outcome, reason?, revisionId? }`, `outcome` one of `promoted`, `created`, `deleted`, `conflict`, `skipped`, `failed`, `unchanged`. Reasons: `ORIGIN_CHANGED`, `ORIGIN_DELETED`, `ITEM_ID_EXISTS`, `SCHEMA_NOT_PROMOTED`, `DEPENDENCY_NOT_PROMOTED`, `EXTERNAL_REFERENCE`, or the ItemService error code. `409 ENVIRONMENT_BUSY`, `409 ENVIRONMENT_NOT_READY`, `409 MERGE_LOCK_LOST` (the lock was taken over; the run stopped before its next write), `429 ENVIRONMENT_DRY_RUN_BUSY` (`ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS` dry runs already in flight). An apply with more than `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` writes (default 100) answers `202` with `{ mergeRunId, async: true, status: "running", progress: { done, total } }` and continues in the background (lease + minute tick, the creator's permissions re-checked at every step); poll `GET …/merge-runs/:id`. The lock stays held until it ends. |
| `POST` | `/api/v1/environments/:key/merge` | Three-way merge. `{ dryRun = true, items?, resolutions?: { "<collection>/<itemId>": { "<field>" \| "<field>:<locale>" \| "$item": "origin" \| "environment" \| { custom } } } }` → same shape as content promote; plan items may also be `action: "merge"` and carry `auto[]`, `conflicts[]` (`{ key, field, locale?, reason?, base?, origin?, env?, redacted? }`, `reason` one of `BOTH_CHANGED`, `PINNED`, `BASE_MISSING`; `redacted` `encrypted` or `hidden` withholds the values), `itemConflict` (`ENV_DELETED_ORIGIN_CHANGED`, `ORIGIN_DELETED_ENV_CHANGED`) and `unresolved[]`; `plan.unresolved` counts items still open. Outcomes add `merged` (reasons `NOTHING_TO_WRITE`, `KEPT_ORIGIN`, `TOOK_ENVIRONMENT_DELETE`) and `revertible`. `422 UNRESOLVED_CONFLICTS` (with `details.items`) and zero writes while any conflict has no resolution. `409 ENVIRONMENT_BUSY`, `409 ENVIRONMENT_NOT_READY`, `409 MERGE_LOCK_LOST`, `429 ENVIRONMENT_DRY_RUN_BUSY`. Large applies answer `202` as for content promote |
| `GET` | `/api/v1/environments/:key/merge-runs` | Applied promotes, merges and undos, newest first, paged: `?limit=` 1–100 (default 20), `?before=<runId>` for the next page → `{ data, meta: { limit, nextCursor } }`. Summary rows: `{ id, siteId, environmentId, kind, status, plan, revertible, counts, error, startedBy, startedAt, finishedAt, progress }` (`progress`: `{ done, total }` items written by an apply, `null` for schema and revert runs) (`plan` without its per-item list); `kind` one of `schema`, `content`, `merge`, `revert`; `status` one of `running`, `succeeded`, `failed`, `reverted`; `plan.undoExpired` once its undo data was dropped. `400 VALIDATION` |
| `GET` | `/api/v1/environments/:key/merge-runs/:id` | One run in full: the same fields plus the whole `plan` and `outcomes` (each with `revertible`). Undo data never leaves the server. `404 NOT_FOUND`, also for a run of another environment or site |
| `POST` | `/api/v1/environments/:key/merge-runs/:id/revert` | Undo a succeeded merge run, or the part a failed one wrote before it stopped → `{ data: { revertRunId, outcomes, counts } }`; `outcome` one of `reverted`, `conflict` (`ORIGIN_CHANGED`, `ORIGIN_DELETED`: edited since, left alone), `skipped` (`DELETE_NOT_REVERTIBLE`, `NOTHING_WRITTEN`, `NO_UNDO_DATA`), `failed`. `404 NOT_FOUND`, `409 NOT_REVERTIBLE` (schema or content run, already reverted, or undo data expired: `details.reason: "UNDO_EXPIRED"`, see `ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS` / `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS`), `409 ENVIRONMENT_BUSY`, `409 MERGE_LOCK_LOST` |

Content writes go through the caller's origin item service with `If-Match` set
to the planned origin `version`; a write that loses the race is reported as a
`conflict`. Revisions written by a promote carry
`sources: [{ type: "environment", environmentId, mergeRunId }]`.

The child site carries the platform setting `environment.origin`;
`POST /api/v1/settings` and `DELETE /api/v1/settings/:key` answer
`403 SETTING_RESERVED` for any `environment.*` key. Public delivery of an
environment answers `X-Robots-Tag: noindex, nofollow`.

---

## 4. Permissions, Roles & Policies

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/permissions/me` | Effective permission matrix for current user |
| `POST` | `/api/v1/permissions/check` | Debug: evaluate a policy rule |
| `GET/POST/PATCH/DELETE` | `/api/v1/roles` | Role CRUD. `parentId` makes the role inherit its ancestors' permission rows ([ADR-357](../architecture/decisions/adr-357-role-inheritance.md)); a parent that is the role itself, is not in the site, closes a cycle, exceeds 8 levels or is set on the public role answers `400` with `ROLE_PARENT_SELF` / `ROLE_PARENT_NOT_FOUND` / `ROLE_PARENT_CYCLE` / `ROLE_PARENT_TOO_DEEP` / `ROLE_PARENT_PUBLIC`. `GET /api/v1/roles/:id` adds `inherited` and `inheritance.status` |
| `GET/POST/PATCH/DELETE` | `/api/v1/policies` | Policy CRUD. A policy with `managedRoleId` carries a role's Admin access / App access flags and is kept by the database: editing or deleting it, adding permission rows or users, attaching it to another role or an API key, or detaching it from its role answers `409 ROLE_FLAG_POLICY_MANAGED` |
| `GET/POST/DELETE` | `/api/v1/policies/:id/permissions` | Permission rules in a policy |
| `POST` | `/api/v1/policies/:id/attach` | Attach policy to a role, user, or team |

**Permission rule shape:**
```json
{
  "collection": "articles",
  "action": "read",
  "fields": ["id", "title", "status"],
  "conditions": { "status": { "_eq": "published" } }
}
```

---

## 5. Users & Teams

| Method | Path | Description |
|--------|------|-------------|
| `GET/POST` | `/api/v1/users` | List / create users |
| `GET/PATCH/DELETE` | `/api/v1/users/:id` | Get / update / delete user |
| `GET`/`PATCH` | `/api/v1/users/:id/metadata` | Read / replace a member's `publicMetadata` and `privateMetadata` on this site (site admin) |
| `POST` | `/api/v1/users/invite` | Send invitation email |
| `GET` | `/api/v1/users/:id/sessions` | List active sessions |
| `DELETE` | `/api/v1/sessions/:id` | Revoke a session |
| `GET/POST/PATCH/DELETE` | `/api/v1/teams` | Team CRUD |

---

## 6. Files & Assets

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/files/presigned-url` | Get presigned R2/S3 PUT URL |
| `POST` | `/api/v1/files` | Register file metadata after upload; fills `contentHash` + embedded metadata, returns `meta.duplicates` |
| `GET` | `/api/v1/files` | List files: `?folder=<id\|root>&subfolders=true&search=&mime=image/*,application/pdf&ids=&limit=&offset=` → `meta.total` |
| `GET` | `/api/v1/files/:id` | File metadata |
| `PATCH` | `/api/v1/files/:id` | Rename (`filenameDownload`), move (`folder`), editorial `metadata`; id and storage key never change |
| `DELETE` | `/api/v1/files/:id` | Safe delete: `409 FILE_IN_USE` with references unless `?confirm=true` (policy `confirm`); never under policy `block` |
| `PUT` | `/api/v1/files/:id/content` | Replace the bytes in place (same id/key/references, `version`+1, previous kept for undo); `If-Match: "v<n>"`, `?filename=` |
| `GET` | `/api/v1/files/:id/content` | Deliver current bytes; `?v=<version>` → immutable; `423` while a malware scan is pending/failed |
| `GET` | `/api/v1/files/:id/versions` | Previous binaries within the retention window |
| `POST` | `/api/v1/files/:id/versions/:versionId/restore` | Restore a previous binary (itself a replace) |
| `GET` | `/api/v1/files/:id/usage` | Items and pages referencing the file |
| `POST` | `/api/v1/files/:id/scan` | Re-run the malware scan (site admin) |
| `GET` | `/api/v1/files/duplicates?hash=` | Same-content files (SHA-256 hex); also `POST` with `{ hash }` |
| `POST` | `/api/v1/files/bulk` | `{ ids, folder?, metadata? }` bulk move / editorial metadata; `meta.skipped` |
| `GET/PUT` | `/api/v1/files/settings` | DAM settings (`files.dam`); `PUT` site admin |
| `GET` | `/api/v1/files/folders` · `/folders/tree` | Folders (flat / nested with `path`) |
| `POST/PATCH/DELETE` | `/api/v1/files/folders[/:id]` | Create / rename+move (`409 FOLDER_CYCLE`) / delete empty (`409 FOLDER_NOT_EMPTY`); site admin |
| `OPTIONS` | `/api/v1/files/tus` | TUS 1.0 discovery: `Tus-Version`, `Tus-Extension: creation,termination,expiration`, `Tus-Max-Size` |
| `POST` | `/api/v1/files/tus` | Create a resumable upload: `Upload-Length` + `Upload-Metadata` (`filename`, `filetype`, optional `folder`, `alt`) → `201` with `Location`, `Upload-Expires` |
| `HEAD` | `/api/v1/files/tus/:id` | Committed `Upload-Offset` / `Upload-Length`; `X-Lumi-File-Id` once complete; `410` when expired |
| `PATCH` | `/api/v1/files/tus/:id` | Append a chunk at `Upload-Offset` (`application/offset+octet-stream`), all-or-nothing; `409 OFFSET_MISMATCH`; the final chunk creates the file (`X-Lumi-File-Id`) |
| `DELETE` | `/api/v1/files/tus/:id` | Terminate: abort the multipart upload and drop stored parts |
| `GET` | `/api/v1/files/:id/captions` | Caption/subtitle tracks of a video as `<track>` data (`kind`, `locale`, `label`, `isDefault`, version-pinned `src`) (#871) |
| `POST` | `/api/v1/files/:id/captions` | Attach a WebVTT file: `{ captionFileId, locale, kind?, label?, isDefault? }`; `409 CAPTION_EXISTS`, `415 CAPTION_NOT_VTT`, `422 LOCALE_NOT_ENABLED` |
| `PATCH/DELETE` | `/api/v1/files/:id/captions/:captionId` | Edit a track (one default per kind) / detach it (the WebVTT file stays) |
| `GET` | `/api/v1/files/:id/video` | Video processing state (`uploaded`/`processing`/`ready`/`failed`); `meta.enabled`, `meta.providerConfigured` (#871) |
| `POST` | `/api/v1/files/:id/video/retry` | Re-submit a failed or queued video (files `update`); `409 VIDEO_NOT_RETRYABLE`, `503 VIDEO_PROVIDER_NOT_CONFIGURED` |
| `GET` | `/api/v1/files/:id/video/playback` | `{ hls, poster, expiresAt }`, provider-signed and expiring with `video.signedPlayback`; `409 VIDEO_NOT_READY` |
| `POST` | `/api/v1/video/webhook/:provider` | **Public**, signature-verified provider callback (`cloudflare-stream`, `mux`); `401` on a bad signature |
| `GET` | `/api/v1/video/source/:token` | **Public**, short-lived signed URL the provider pulls the original from; one `404` for every failure |
| `GET` | `/api/v1/assets/:id` | Serve/transform image (query params below) |
| `POST` | `/api/v1/media/:key` | Upload raw media bytes (RBAC `media:create`; upload guard applies) |
| `GET` | `/api/v1/media/:key` | Download media (served as `attachment` + `nosniff`); with transform params → 302 to derivative |
| `DELETE` | `/api/v1/media/:key` | Delete media object |
| `GET` | `/api/v1/transform-presets` | List named image-transform presets (RBAC `media:read`) |
| `POST` | `/api/v1/transform-presets` | Create a preset `{ key, name, dsl }` (RBAC `media:create`) |
| `PATCH` | `/api/v1/transform-presets/:id` | Update a preset (RBAC `media:update`) |
| `DELETE` | `/api/v1/transform-presets/:id` | Delete a preset (RBAC `media:delete`) |
| `GET` | `/api/v1/uploads/config` | Effective upload policy + type catalogue (any member) |
| `PUT` | `/api/v1/uploads/config` | Update allowlist / size cap (site admin) |

**Image transform DSL (`/api/v1/media/:key` and `/api/v1/assets/:id`):**
```
?width=800&height=600&format=webp&quality=80&fit=cover&focal=0.5,0.5
?preset=thumbnail
```
On `/media/:key`, transform params are validated against `transformDslSchema`
(`@lumibase/contracts`; `MAX_DIM=5000`) and the request 302-redirects to the runtime
image URL (CF Image Resizing / Imgproxy). No params → the original bytes.
`?preset=<key>` resolves a saved `transform_presets` row for the site. See
`.kiro/specs/image-transform-dsl`.

**Access to `/api/v1/files`.** Site admins have full access; other members need a
`files` policy permission whose rule is evaluated per file against `folder`,
`folder_path`, `uploaded_by`, `mime` and `id` (folder-scoped permissions). See
`docs/en/features/digital-asset-management.md` (epic #670).

**Upload policy (`/api/v1/uploads/config`).** Enforced by the `file-upload-policy`
guard on every upload surface (`POST /api/v1/files`, `PUT /api/v1/files/upload/:key`,
`PUT /api/v1/files/:id/content`, `POST /api/v1/media/:key`, and the TUS creation
declaration `POST /api/v1/files/tus`): a public role cannot upload; the body is size-capped on
its true byte length; the declared MIME must be in the allowlist and match the
filename extension; raw bytes are content-sniffed (magic bytes) and executables /
active-content SVGs are rejected; raster images are scanned for an embedded
script/executable payload (polyglot) and rejected. The allowlist + cap resolve
`per-site DB (settings key upload_policy) → env (FILE_UPLOAD_*, held to the
upload type catalogue unless FILE_UPLOAD_ALLOW_UNCATALOGUED_MIME=true) → default`;
the signed upload path uses the token's site. Presigned keys are site-scoped
(`sites/<siteId>/files/…`) and `POST /api/v1/files` refuses a `filenameDisk`
outside the caller's site (`400 FILENAME_DISK_OUT_OF_SCOPE`, #993). Each
presigned key is claimed by the principal that asked for it: only that
principal can register it, once and only after its bytes were uploaded
(`400 UPLOAD_CLAIM_INVALID`, `409 UPLOAD_NOT_COMPLETE`), and a registered key
refuses further signed PUTs (`409 UPLOAD_ALREADY_REGISTERED`; replace through
`PUT /api/v1/files/:id/content`). See
the feature spec `.kiro/specs/upload-file-controls/` and
`docs/en/security/runtime-security-guards-plan.md` §3 for the full guarantees.

```
GET  /api/v1/uploads/config
→ { data: { maxBytes, allowedMimeTypes[], allowedExtensions[], catalogue[] } }

PUT  /api/v1/uploads/config           # site admin only
{ "maxBytes": 5242880, "allowedMimeTypes": ["image/png","image/jpeg"] }
```

### 6b. View presets (collection views + bookmarks)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/presets/effective?collection=` | Effective default view (precedence user > role-chain > global), with `sourceScope` |
| `GET` | `/api/v1/presets/bookmarks?collection=` | Named bookmarks visible to the principal, each with `sourceScope` |
| `GET` | `/api/v1/presets` | List presets (optional `?collection=`) |
| `POST` | `/api/v1/presets` | Create a preset/bookmark; user-scope self-managed, role/global require admin |
| `PATCH` | `/api/v1/presets/:id` | Update (authorized against the row's current scope) |
| `DELETE` | `/api/v1/presets/:id` | Delete (user owns own; role/global require admin) |

Scope is derived from ownership columns: `userId` set → user, `roleId` set →
role, neither → global. Role presets inherit down the `roles.parentId` chain.
See `.kiro/specs/presets-inheritance`.

### 6c. Translation memory

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/tm?source=&target=&entrySource=&limit=&offset=` | List TM entries (paginated; `meta { total, limit, offset }`) |
| `POST` | `/api/v1/tm` | Upsert an entry |
| `PATCH` | `/api/v1/tm/:id` | Edit target/quality/source (siteId-scoped, 404 cross-tenant) |
| `DELETE` | `/api/v1/tm/:id` | Delete an entry (siteId-scoped) |
| `POST` | `/api/v1/tm/lookup` | Best fuzzy match `{ query, sourceLang, targetLang, threshold? }` → `{ match: { entry, score } | null }`, `meta { threshold, limited }` |
| `POST` | `/api/v1/tm/translate` | MT pipeline `{ text, from, to, provider? }` (TM → glossary → provider). `503 MT_NOT_CONFIGURED` when the site has no translation provider |
| `POST` | `/api/v1/tm/translate-item` | `{ collection, from, to, values, provider? }` → translated field values for one language; nothing is saved |

Every `/api/v1/tm` route refuses publishable API keys and frontend (subscriber) sessions with `403 FORBIDDEN`; other callers need `lumibase_translation_memory` read (list, lookup), create, update or delete, and `lumibase_machine_translation` `create` plus memory read for `translate` and `translate-item` (site admins bypass). `POST /tm` answers `409 TM_FULL` at `TM_MAX_ENTRIES_PER_SITE`. A text is at most 20,000 characters; one `translate-item` call takes at most 500 texts and 100,000 characters (`413 MT_REQUEST_TOO_LARGE`). DeepL calls are charged to the site's MT budget (`429 MT_QUOTA_EXCEEDED` / `MT_PRINCIPAL_QUOTA_EXCEEDED` / `MT_BUDGET_EXCEEDED` with `Retry-After`, `503 MT_QUOTA_UNAVAILABLE`); see `MT_SITE_*` in `deployment/environment-variables.md`. `translate` and `translate-item` reuse a paid translation of the exact same text (same provider and model, pair, glossary and style guide) for 24 hours at no charge (`cached`); provider output is never written to translation memory, `mt` entries (unreviewed provider output) are matched exactly only, and a locale suggestion approved on its own is stored as `human` (one approved through `decide-bulk` stays `mt`). `MT_PRINCIPAL_QUOTA_EXCEEDED` with `Retry-After` means the job fits one user's or key's daily share but not what is left of it today; without `Retry-After`, the job is larger than that whole share (split it); `MT_BUDGET_EXCEEDED` without `Retry-After` means the job is larger than the site's whole daily budget. Fuzzy lookups take each text's candidates closest in length first (code points), at most 5,000 per text: within that the answer is a full scan's; above it a near match can be missed (on short strings, above about 5,000 entries), and `meta.limited` / `memory.limited` is then `true`, as it is when the work bound cut a lookup short. A possible miss is never silent. An indexed similarity search (`pg_trgm`) is the follow-up.

`TM_DEFAULT_THRESHOLD = 75` (`@lumibase/contracts`). Learn-TM (Studio) upserts
human translations on save when `translations.learnTm` is enabled.
See `.kiro/specs/translation-memory-ui`.

---

## 7. Flows / Automation

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/flows/operations` | Registered operation keys + option hints (editor palette / `validateGraph` knownKeys) |
| `GET` | `/api/v1/flows` | List flows (filter by `status`, `trigger`) |
| `POST` | `/api/v1/flows` | Create a new flow (validates graph when `active`; schedule flows require a valid cron) |
| `GET` | `/api/v1/flows/:id` | Get flow detail + graph |
| `PATCH` | `/api/v1/flows/:id` | Update flow (graph, status, options) |
| `DELETE` | `/api/v1/flows/:id` | Delete flow |
| `POST` | `/api/v1/flows/:id/run` | Manual trigger with body as input |
| `POST` | `/api/v1/flows/:id/trigger` | **Webhook trigger** — no CMS session; authenticate with the per-flow token (`x-flow-token` header or `Bearer`), compared constant-time. Input = `{ body, headers, query }` (credential headers stripped). 404 for non-webhook/inactive flows; 401 `WEBHOOK_NOT_CONFIGURED`/`UNAUTHENTICATED` |
| `GET` | `/api/v1/flows/:id/runs` | Execution history |
| `GET` | `/api/v1/flows/:id/runs/:runId` | Single run detail (steps output) |
| `GET` | `/api/v1/flows/doctor` | Admin. Read-only checks (`checks[]` with `pass`/`warn`/`fail`/`off`) and the Conditions that need a choice (`upgrade.flows[]`) |
| `POST` | `/api/v1/flows/:id/upgrade` | Admin. Body `{ baseUpdatedAt, choices: [{ nodeId, action }] }`, `action` = `no-branch` \| `error-edge` \| `end-on-false`; `400 FLOW_UPGRADE_CHOICE_INVALID` |
| `GET` | `/api/v1/flows/:id/revisions` | Admin. Earlier versions, newest first (up to 50) |
| `POST` | `/api/v1/flows/:id/revisions/:revisionId/revert` | Admin. Body `{ baseUpdatedAt }`; restores that version and keeps the current webhook token |

**Versions and warnings:** `PATCH /api/v1/flows/:id` accepts `baseUpdatedAt` (the `updatedAt` you read); upgrade and revert require it. When the flow has changed since, the answer is `409 FLOW_VERSION_CONFLICT` and nothing is written. Create and update return `meta.warnings` (`UNREACHABLE_NODE`, `BRANCH_MISSING`, `CONDITION_UNBRANCHED`, `CONDITION_LEGACY_NO_EDGE`, `MAIL_BODY_MISSING`), which never block a save. See [Flows](../features/flows-automation.md).

**Save-time gates:** an `active` flow must pass the shared graph validation — `400` with `GRAPH_DANGLING_EDGE` / `GRAPH_CYCLE` / `GRAPH_NO_ENTRY` / `GRAPH_UNKNOWN_OPERATION` (+ `nodeId`) otherwise; drafts may hold invalid work-in-progress. Schedule flows validate `triggerOptions.cron` (5-field, UTC): `400 CRON_INVALID` on a malformed expression, `400 CRON_REQUIRED` when activating without one; `next_run_at` is computed on save and advanced by the scheduler sweep before each enqueued run (idempotent).

**Triggers:** `event` flows fire on item create/update/delete via the `flow-events` queue (`triggerOptions.collection` / `.action` filter, string or array, missing = all); `schedule` flows are swept every scheduler tick; `webhook` flows use the endpoint above; `manual` runs inline via `/run`.

**Trigger a flow:**
```bash
POST /api/v1/flows/flw_abc123/run
Content-Type: application/json
Authorization: Bearer <token>

{ "userId": "usr_xyz", "action": "welcome" }
```

**Response:**
```json
{
  "data": {
    "runId": "run_def456",
    "status": "running",
    "startedAt": "2026-06-07T00:00:00Z"
  }
}
```

---

## 7c. Deployments

Per-site deployment targets (Vercel / Netlify), manual deploy triggers, build
status and logs (spec `deployment-integrations`), plus environments, promotion and
deploy approvals (#743, see `docs/en/features/deployment-environments.md`). Every
route except the inbound webhook needs a site admin or a `deploy:*` capability
(`lumibase_deploy:<scope>` permission rows): `400 TENANT_REQUIRED` without a
resolved site, `403 FORBIDDEN` without either. Target create/update/delete,
`PUT /environments` and `GET /:id/logs` stay site-admin only (`requireSiteAdmin`).
Provider tokens are encrypted
on write and never returned. Bodies are validated with
`DeploymentTargetCreateSchema` / `DeploymentTargetUpdateSchema` /
`DeployTriggerSchema` (`@lumibase/contracts`); a failed parse returns
`400 VALIDATION`. `400 UNKNOWN_PROVIDER` means the stored target names a
provider that is not registered in this deployment (only `vercel` and `netlify`
are).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/deployments/targets` | List targets for the site (token columns omitted) |
| `POST` | `/api/v1/deployments/targets` | Create `{ provider (vercel\|netlify), name, projectId, token, defaultBranch?, productionUrl? }` → `201`. The token is verified against the provider before anything is stored: `400 TOKEN_INVALID` |
| `PATCH` | `/api/v1/deployments/targets/:id` | Update `{ name?, projectId?, token?, defaultBranch?, productionUrl?, status? (active\|inactive) }`. A `token` is re-verified and re-encrypted (rotation). `404 NOT_FOUND`, `400 TOKEN_INVALID`, `400 UNKNOWN_PROVIDER` (only when a `token` is sent) |
| `DELETE` | `/api/v1/deployments/targets/:id` | Delete a target (its deployments cascade) → `{ data: null }`. `404 NOT_FOUND` |
| `POST` | `/api/v1/deployments/targets/:id/deploy` | Trigger a build `{ branch?, reason? }` → `201` with the new deployment row (`triggerSource: "manual"`). Needs `deploy:trigger:<targetId>`, `deploy:trigger:<env>` of an environment containing it, or `deploy:trigger:*`; when one of those environments has `requiresApproval` the response is `202 { data: { status: "pending_approval", environment, approval } }` and nothing is dispatched. `403 FORBIDDEN`, `404 NOT_FOUND`, `400 TARGET_INACTIVE`, `400 UNKNOWN_PROVIDER`, `429 RATE_LIMITED`, `502 TRIGGER_FAILED` (provider call failed; an `error` row is still recorded) |
| `GET` | `/api/v1/deployments` | List deployments, newest first (`createdAt` descending, `id` descending as tie-breaker). Filter `?targetId=&status=&limit=`. `limit` must be a non-negative integer: it defaults to 50 when absent or empty, `0` returns an empty list, and values above 200 are capped at 200. Any other value (`abc`, `-5`, `1.5`) returns `400 VALIDATION`. No `meta` |
| `GET` | `/api/v1/deployments/:id` | Get one deployment. `404 NOT_FOUND` |
| `GET` | `/api/v1/deployments/:id/logs` | Fetch the build log from the provider, secrets masked → `{ data: { log } }`. `404 NOT_FOUND` when the deployment does not exist or has no provider id yet, `400 UNKNOWN_PROVIDER` when its target or provider is unavailable |
| `POST` | `/api/v1/deployments/:id/refresh` | Force a status sync from the provider (no-op once the status is terminal). `404 NOT_FOUND` when the deployment does not exist. With no provider id yet, or with an unavailable target or provider, the row is returned unchanged (`200`, never `UNKNOWN_PROVIDER`) |
| `GET` | `/api/v1/deployments/access` | The caller's `{ admin, capabilities, humanDecider, environments: [{ key, canTrigger, canApprove }] }` |
| `GET` | `/api/v1/deployments/environments` | The environment map (settings key `deployment.environments`, defaults `preview` / `staging` → `production` / `production` with `requiresApproval`). `500 ENVIRONMENTS_INVALID` when the stored map does not validate |
| `PUT` | `/api/v1/deployments/environments` | Site admin. Replace the map `{ environments: [{ key, name, targetIds, requiresApproval, promotesTo }] }` (`DeploymentEnvironmentsUpdateSchema`). `400 VALIDATION` (duplicate key, unknown `promotesTo`), `400 UNKNOWN_TARGET` |
| `POST` | `/api/v1/deployments/environments/:key/deploy` | Deploy every target of the environment `{ branch?, reason? }`. Needs `deploy:trigger:<key>` (or on every target, or `*`). `201 { data: { status: "dispatched", environment, results: [{ targetId, ok, deployment, error? }] } }`, or `202 { data: { status: "pending_approval", environment, approval } }` when `requiresApproval`. `403 FORBIDDEN`, `404 ENVIRONMENT_NOT_FOUND`, `409 NO_TARGETS` |
| `POST` | `/api/v1/deployments/environments/:key/promote` | Promote the environment's newest `ready` deployment (or `{ deploymentId }`) into its `promotesTo` environment `{ deploymentId?, reason? }`; same build where the provider can promote, else the same commit re-triggered. Needs the trigger grant on the destination. `201` / `202` as above. `404 NOT_FOUND` (deployment not in the environment), `409 NO_PROMOTION_TARGET`, `409 SOURCE_NOT_READY` |
| `GET` | `/api/v1/deployments/approvals` | Deploy approvals, newest first, default `?status=pending` (`status=all` for every status), each with `canDecide` for the caller |
| `POST` | `/api/v1/deployments/approvals/:id/decide` | `{ decision: "approved" \| "rejected", reason? }` (`DeployApprovalDecisionSchema`). Approve needs a signed-in person, not the requester, holding `deploy:approve:<env>` or `deploy:approve:*`; the requester may reject (withdraw) their own. `403 HUMAN_APPROVER_REQUIRED` / `SELF_APPROVAL_FORBIDDEN` / `FORBIDDEN`, `404 NOT_FOUND`, `409 APPROVAL_ALREADY_DECIDED` / `APPROVAL_EXPIRED` / `REQUESTER_REVOKED` / `PLAN_STALE` |

Public (no session; signature-verified):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/deployments/webhook/:provider/:siteId` | Inbound status webhook (`vercel` \| `netlify`) with path tenant (works on the shared API host without `X-Lumi-Site`). `404 UNKNOWN_PROVIDER`, `400 TENANT_INVALID` / `TENANT_MISMATCH`, `401 INVALID_SIGNATURE`, `429 RATE_LIMITED` (per-IP, `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT`); otherwise `200 { data: null }`, including when the body matches no deployment |
| `POST` | `/api/v1/deployments/webhook/:provider` | Inbound status webhook (`vercel` \| `netlify`). Tenant comes from `withTenant` (`X-Lumi-Site` or host mapping). `404 UNKNOWN_PROVIDER`, `401 INVALID_SIGNATURE`, `429 RATE_LIMITED` (per-IP, `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT`); otherwise `200 { data: null }`, including when the body matches no deployment |

**Target shape** (`data` of the target routes): `{ id, provider, name, projectId, defaultBranch, productionUrl, status, createdAt, updatedAt }`.

**Deployment shape** (`data` of the deployment routes and the trigger): `{ id, siteId, targetId, provider, providerDeploymentId, status (queued|building|ready|error|canceled), branch, commitSha, commitMessage, url, triggeredBy, triggerSource (manual|auto|agent), errorMessage, logExcerpt, createdAt, updatedAt, completedAt }`.

**Trigger rate limit:** each target has a two-tier budget, 5 triggers per 60 s and 30 per 3600 s, keyed by site and target (`apps/cms/src/services/deployment/trigger-rate-limit.ts`). It applies to every `triggerSource` (`manual`, `auto`, `agent`). A coalesced auto trigger reuses a recent build and does not consume budget. When the limiter backend is unreachable the trigger is allowed (fail-open). A rejected trigger creates no row and returns:

```json
{
  "errors": [
    {
      "code": "RATE_LIMITED",
      "message": "Too many deploy triggers for this target. Please try again later.",
      "retryAfterSeconds": 42
    }
  ]
}
```

with a matching `Retry-After: 42` header.

**Webhook signatures:** the secret is the per-site setting `deployment.webhook.<provider>` (value `{ "secret": "…" }`), never a request header. An empty or missing secret rejects every request (fail-closed). Vercel sends `x-vercel-signature`, the lowercase hex HMAC-SHA1 of the raw body. Netlify sends `x-webhook-signature`, a compact JWS (HS256) whose `sha256` claim must equal the SHA-256 hex digest of the raw body (a JWS whose payload is the raw body itself is also accepted). Both comparisons are constant-time.

**Trigger a deploy:**
```bash
POST /api/v1/deployments/targets/dpt_abc123/deploy
Content-Type: application/json
Authorization: Bearer <token>
X-Lumi-Site: <siteId>

{ "branch": "main", "reason": "Homepage copy update" }
```

**Response (`201`, abridged):**
```json
{
  "data": {
    "id": "dep_def456",
    "targetId": "dpt_abc123",
    "provider": "vercel",
    "status": "queued",
    "branch": "main",
    "triggerSource": "manual"
  }
}
```

---

## 8. AI Copilot

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/ai/chat` | Send natural-language instruction to AI Copilot. `403 FORBIDDEN` before the body is read for publishable API keys, `frontend`-audience sessions, unresolved principals and roles with no permission. `429` / `503` from the per-site generation quota (below), refused before the turn is stored. `503 LLM_NOT_CONFIGURED` when `LLM_PROVIDER` names an unknown provider or one without its credentials |
| `GET` | `/api/v1/ai/approvals` | List pending HITL approvals |
| `POST` | `/api/v1/ai/approvals/:id/decide` | Approve or reject a pending action. Approving a [human-only skill](../ai-skills.md) needs a user signed in to LumiBase: `403 HUMAN_APPROVAL_REQUIRED` otherwise. An API key decides nothing: `403 HUMAN_APPROVAL_REQUIRED` for approve and reject. `403 EXPIRED` past the deadline. Other refusals of the harness also keep their own code |
| `GET` | `/api/v1/ai/conversations` | List conversation history |
| `GET` | `/api/v1/ai/conversations/:id/messages` | Get messages in a conversation |
| `DELETE` | `/api/v1/ai/conversations/:id` | Delete a conversation |
| `POST` | `/api/v1/ai/decisions` | Ask the decision model (TypeSafe Jev or equivalent) typed questions |
| `GET` | `/api/v1/ai/review-profiles` | List active draft review profiles (`?collection=`) |
| `GET` | `/api/v1/ai/review-profiles/:key` | Get a review profile (`?version=` for an older one) |
| `POST` | `/api/v1/ai/review-profiles` | Create version 1 of a review profile (admin) |
| `POST` | `/api/v1/ai/review-profiles/:key/versions` | Publish the next version of a review profile (admin) |
| `POST` | `/api/v1/ai/reviews` | Review an item or an unsaved draft with a profile (suggest-only) |
| `GET` | `/api/v1/ai/reviews?collection=&itemId=` | List the review runs of an item |
| `GET` | `/api/v1/ai/reviews/:id` | Get a review run with its staleness |
| `POST` | `/api/v1/ai/reviews/:id/feedback` | Record accept / edit / reject on a run's answers |
| `GET` | `/api/v1/ai/reviews/rollout?collection=` | Draft-review pilot mode of a collection: `off`, `baseline` or `assisted` |
| `POST` | `/api/v1/ai/reviews/sessions` | Record one editor review session on a pilot collection (timing) |
| `GET` | `/api/v1/ai/reviews/metrics?from=&to=` | Draft-review pilot metrics (admin) |
| `GET` | `/api/v1/ai/automation/templates` | Jev automation flow templates (admin) |
| `POST` | `/api/v1/ai/automation/templates/:key/build` | Build a draft manual flow from a template; writes nothing (admin) |
| `GET` | `/api/v1/ai/automation/actions` | Automation action history with its audit chain (admin) |
| `GET` | `/api/v1/ai/automation/actions/:id` | One automation action with its audit chain (admin) |
| `POST` | `/api/v1/ai/automation/actions/:id/feedback` | Accept / override / reject the decision behind an action (admin) |
| `POST` | `/api/v1/ai/automation/actions/:id/revert` | Restore the value before an applied action (admin) |
| `GET` | `/api/v1/ai/automation/metrics?from=&to=` | Shadow precision and coverage in the auto-action zone (admin) |

**Generation quota.** Every paid generation call other than a decision — the Copilot turn (`POST /api/v1/ai/chat`, synchronous and async), the generation skills from the Copilot, MCP `tools/call` and agent runs, `POST /api/v1/intents/compile`, `POST /api/v1/agent/constitution/compile` and the LLM judge (`POST /api/v1/agent/constitution/:id/dry-run` answers a refusal with the same `429`/`503`; in the publish gate it stays a blocking evaluator error, fail closed) — is charged to a per-site quota before the provider is called: calls per site per hour (`AI_SITE_REQUESTS_PER_HOUR`, default 300), calls per user or API key per site per hour (`AI_PRINCIPAL_REQUESTS_PER_HOUR`, default 120), calls in flight (`AI_SITE_MAX_CONCURRENT`, default 4) and estimated tokens per UTC day (`AI_SITE_TOKENS_PER_DAY`, default 5,000,000, settled with the provider-reported usage). A site may tighten them in its `aiGeneration` setting, never raise them. Over a limit → `429 AI_GENERATION_QUOTA_EXCEEDED` / `AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED` / `AI_GENERATION_CONCURRENCY_LIMITED` / `AI_GENERATION_BUDGET_EXCEEDED` with `Retry-After` (and `retryAfterSeconds` in the error); counters unavailable → `503 AI_GENERATION_QUOTA_UNAVAILABLE` (fail closed). On MCP and in agent runs the refusal is the tool result's `code`. Counters are separate from the decision quota, which is not charged here. No provider configured (`echo`): nothing is charged.

**Chat request:**
```json
{ "message": "Create a collection called 'products' with title, price, and status fields" }
```

**Attaching images and PDFs** (#709). `attachments` sends up to 4 media-library
files with the turn. Accepted types are PNG, JPEG, GIF and WebP images (≤ 5 MB
each) and PDFs (≤ 10 MB each), 20 MB per turn. Files are read with the caller's
own `files::read` access. The stored message keeps `{ fileId, name, mimeType, size }`
in `metadata.attachments`, never the bytes, and older turns are not re-sent with
their files. A turn with files always runs synchronously, even with
`Prefer: respond-async`. The response echoes `attachments`. Errors:
`403 FORBIDDEN` (no file access), `404 NOT_FOUND`, `409 FILE_NOT_AVAILABLE`
(quarantined, not yet scanned or missing bytes), `413 ATTACHMENT_TOO_LARGE`,
`415 UNSUPPORTED_MEDIA_TYPE`, `422 LLM_ATTACHMENTS_UNSUPPORTED` (Workers AI).
See [AI skills → Images and PDFs](../ai-skills.md#images-and-pdfs-as-input-709).
```json
{ "message": "Write alt text for this image", "attachments": [{ "fileId": "f_8Kq2" }] }
```

**Safe skill response:**
```json
{
  "data": {
    "status": "executed",
    "data": { "collectionName": "products", "fieldsCreated": 3 }
  }
}
```

**HITL required (dangerous skill) response:**
```json
{
  "data": {
    "status": "pending_approval",
    "approvalId": "apr_ghi789",
    "message": "Creating a collection requires admin approval."
  }
}
```

**Decide on an approval:**
```json
{ "decision": "approved" }
```

**Decision request** (`POST /api/v1/ai/decisions`) — **Experimental in `1.0.0`** (along with `/api/v1/ai/review-profiles*`, `/api/v1/ai/reviews*`, and `/api/v1/ai/automation*`; outside the `1.0` semver freeze per [`contributing/versioning-policy.md`](../contributing/versioning-policy.md) until live-data validation `#548` completes). 1–32 questions keyed by `[A-Za-z0-9_-]{1,64}`; `noul` = yes/no, `choice` = 2–255 options, `score` = 2–10 rubric levels (lowest first). `state` is a string, object or array. The whole request (state, instructions, criteria and nesting) must fit the input budget: ≤ `DECISION_MAX_INPUT_BYTES` UTF-8 bytes (default 131,072) **and** ≤ `DECISION_MAX_INPUT_TOKENS` estimated tokens (default 24,000), checked before the provider is called. Read-only, so no HITL approval:
```json
{
  "state": { "title": "Summer sale", "body": "Buy now!!!" },
  "questions": {
    "spam": {
      "type": "noul",
      "instructions": "Is this post spam?",
      "criteria": { "true": "spam", "false": "legitimate" }
    },
    "topic": {
      "type": "choice",
      "instructions": "Pick the topic",
      "criteria": { "promo": "Promotion", "news": null }
    },
    "quality": {
      "type": "score",
      "instructions": "Rate editorial quality",
      "criteria": ["poor", "ok", "great"]
    }
  }
}
```

**Decision response** — `calibrated` is `false` when `DECISION_PROVIDER=llm`, because those probabilities are self-reported by the LLM. `usage.inputTokens` / `usage.outputTokens` are `null` when the provider did not report them (unknown, never a made-up `0`):
```json
{
  "data": {
    "provider": "typesafe",
    "model": "jev-1.13",
    "calibrated": true,
    "answers": {
      "spam": { "type": "noul", "noul": 0.12 },
      "topic": { "type": "choice", "choice": "promo", "probabilities": { "promo": 0.9, "news": 0.1 }, "confidence": 0.9 },
      "quality": { "type": "score", "score": 1.4, "legend": { "0": "poor", "1": "ok", "2": "great" }, "probabilities": { "0": 0, "1": 0.6, "2": 0.4 }, "confidence": 0.6 }
    },
    "usage": { "inputTokens": 120, "outputTokens": 0 }
  }
}
```

Errors: `403 FORBIDDEN` (no `ai:decide`, or the caller is a publishable API key or a `frontend` session), `403 DECISION_DISABLED`, `422 DECISION_FIELD_NOT_ALLOWED`, `429 DECISION_QUOTA_EXCEEDED` / `DECISION_CONCURRENCY_LIMITED`, `503 DECISION_QUOTA_UNAVAILABLE` (see Governance below), `400 VALIDATION`, `413 DECISION_INPUT_TOO_LARGE` (over the byte or token budget; the message gives sizes only), `503 DECISION_NOT_CONFIGURED` (no `DECISION_PROVIDER`), `429 DECISION_RATE_LIMITED`, `503 DECISION_UNAVAILABLE` (upstream overloaded or unreachable), `504 DECISION_TIMEOUT`, `499 DECISION_CANCELLED` (the client closed the request), `422 DECISION_VALIDATION`, `502 DECISION_AUTH` / `DECISION_UPSTREAM` / `DECISION_PARSE_FAILED`.

Deadlines and retries: one decision has a total deadline (`DECISION_TIMEOUT_MS`, default 20 s) that includes every retry and backoff, and each upstream attempt has its own timeout (`DECISION_ATTEMPT_TIMEOUT_MS`, default 8 s, capped by what remains of the deadline). Only `429`/`503`/`529`, network errors and attempt timeouts are retried, at most `DECISION_MAX_RETRIES` times (default 2), with full-jitter exponential backoff that honours `Retry-After`. A wait that would run past the deadline is not started. Auth, validation and parse failures are never retried. When the client disconnects, the in-flight upstream call is aborted and no retry follows. The `llm` provider is bounded by the same deadline and budget but makes a single call; the deadline and a client disconnect abort that LLM request.

The token count is an estimate, not the provider's tokenizer: about 4 ASCII characters per token, and every non-ASCII code point (e.g. Vietnamese diacritics) as one token. It over-counts on purpose; the 24,000 default leaves 25% headroom under Jev's 32,000-token context.

The CMS validates upstream answers before returning them: required values must be finite and in range, Choice/Score distributions must include exactly the declared options/levels and sum to 1 within an absolute tolerance of `1e-6`, and Score must lie in `0..N-1`. Missing or malformed answers return `502 DECISION_PARSE_FAILED`; values are never clamped or defaulted into decisions. Confidence is required for Choice/Score and is not inferred from the winning probability. The LLM provider uses the same validation.

**`DECISION_PROVIDER=llm`** is an equivalent provider you select by configuration; it is **not** an automatic failover, and nothing switches to it when Jev fails. It calls `LLM_PROVIDER` in structured decision mode: a dedicated decision system prompt, no Copilot skills and no tool calling. A Score answer from the LLM is the weighted expected level `Σ i·p(i)` computed from its validated level probabilities, on the same `0..N-1` scale as Jev and never rounded; the level the model names is ignored, so one distribution yields one score on every adapter. Because the probabilities are uncalibrated, thresholds tuned for Jev must not be reused for `llm` as-is. Tool-only or non-JSON replies fail with `502 DECISION_PARSE_FAILED`. With `llm`, the estimated size of the complete answer is also checked against `DECISION_LLM_MAX_OUTPUT_TOKENS` before the call (`413 DECISION_INPUT_TOO_LARGE`), a 2xx reply that is not JSON or has the wrong envelope is `502 DECISION_PARSE_FAILED` (as with Jev), an unreachable provider is `503 DECISION_UNAVAILABLE`, upstream HTTP statuses map to the same codes as Jev, and upstream error bodies are never logged or returned.

**Governance (#511).** Every gate below runs before the provider is called, in this order, and a request that fails one never reaches it:

1. **Capability `ai:decide`.** Grant it with a policy permission `create` on the reserved collection `lumibase_ai_decisions`; site admins already satisfy it. That permission grants nothing else (no `items:write`). Without it → `403 FORBIDDEN`. Anonymous callers, members without the capability and principals of another site are all refused here. Publishable API keys (`lbk_pub_…`) and `frontend`-audience sessions are always refused here with `403 FORBIDDEN`, even when a role or policy grants `create` on `lumibase_ai_decisions` or admin access (#562). Those credentials live in browsers and apps, so paid decision calls must come from Studio users or from a server that holds a secret API key. The refusal comes before the body is read. It applies to every `ai:decide` route (decisions, review profiles, reviews, feedback, rollout, sessions) and to Flows `ai:decision` nodes. Refusals at this step are audited in aggregate, not one event per request (see the audit paragraph below).
2. **Provider configured** → otherwise `503 DECISION_NOT_CONFIGURED`.
3. **Site opt-in.** The site sends content to the provider only after a site admin stores the `aiDecisions` setting with `enabled: true` (`POST /api/v1/settings`). It is off by default, and a malformed value reads as off. Setting it back to `false` (or deleting the key) is the per-site kill switch: the next request gets `403 DECISION_DISABLED`. Only the decision endpoints, draft review and Flows `ai:decision` nodes read this setting, so editing, publishing and Copilot chat are unaffected. Unsetting `DECISION_PROVIDER` is the platform-wide switch.
4. **Field allowlist.** With `allowedStateFields` set, `state` must be an object whose top-level keys are all listed; otherwise `422 DECISION_FIELD_NOT_ALLOWED`.
5. **Input budget** → `413 DECISION_INPUT_TOO_LARGE` (above).
6. **Site quota**, accounted atomically with the runtime counter (Redis `INCRBY` on Docker, the per-site `PageviewCounter` Durable Object on Cloudflare): admitted decisions per hour, decisions in flight, and estimated tokens per UTC day. The token reservation is the worst case, every attempt the provider can send included: with Jev/OpenRouter, (estimated input + estimated output) × (`DECISION_MAX_RETRIES` + 1); with `llm`, which sends one request and never retries, estimated input + the output cap sent upstream (thinking headroom included). Once the provider answers, the site is charged the reported usage plus an estimate for each earlier failed attempt, and the rest is refunded. An unknown count is charged at the estimate, never as free. A timeout or failure after attempts were sent is charged per attempt; a request that never reached the provider is fully refunded. A limit that would be exceeded → `429 DECISION_QUOTA_EXCEEDED` or `429 DECISION_CONCURRENCY_LIMITED` with `Retry-After`. A request whose worst-case reservation alone exceeds the daily token budget can never be admitted, so its `429 DECISION_QUOTA_EXCEEDED` carries no `Retry-After`. If the counter backend is down or answers with a non-numeric value, the request fails closed with `503 DECISION_QUOTA_UNAVAILABLE`. `Retry-After` is listed in `Access-Control-Expose-Headers`, so cross-origin callers (Studio on Pages, the desktop shell, browser SDK) can read it.

The site `aiDecisions` setting can tighten the platform ceilings, never raise them:

```json
{ "key": "aiDecisions", "value": { "enabled": true, "allowedStateFields": ["title", "body"], "requestsPerHour": 100, "maxConcurrent": 2, "budgetPerDay": 200000 } }
```

Each admitted call, and each call refused after this first step, writes one `ai_decision` audit event with the request ID, the principal (type and ID), provider, model, a rubric fingerprint (`sha256:` of the questions, so the same rubric gives the same version), question types, outcome, HTTP status, latency, reported usage, attempts, and reserved and charged tokens. It never records `state`, instructions, criteria, answers, the actor's email or the client IP. Audit rows follow the audit log retention (`LUMIBASE_AUDIT_RETENTION_DAYS`, default 90 days). `POST /ai/decisions` stores no decision content. Draft review runs (below) store the answers, never the reviewed content. What the provider keeps is governed by the provider's own terms.

**Refusals are audited in aggregate (#564).** A `403 FORBIDDEN` from step 1 does not write one event per request, so a flood of refused requests cannot flood the audit log. Refusals are counted per site, refusal reason and subject: the principal (type and ID), or a keyed hash of the client IP when there is no principal. The first refusal in each `DECISION_REFUSAL_AUDIT_WINDOW_SECONDS` window (default 300 s) writes an event with `refusal.count: 1`. Later refusals in the same window write again only at counts 10, 100, 1000, and so on. The first event of the next window carries `refusal.previousWindowCount`, the exact count of the window before. If no refusal follows, the last event's count is a lower bound, and the metric `lumibase_ai_decision_refusals_total{reason,principal,audit}` has the exact number of every refusal. If the counter store is unavailable, every refusal writes an event (evidence is never dropped). `0` turns aggregation off. Each refusal event has `metadata.refusal` (`reason`, `count`, `dedup`: `first` / `checkpoint` / `unbounded`, `windowStart`, `windowSeconds`) and `clientIpHash`: HMAC-SHA256 of the site and IP keyed by `JWT_SECRET`, 16 hex characters, or `null` when the IP is unknown. The `ip` column stays empty. Rotating `JWT_SECRET` changes the hashes. `refusal.reason` is one of `publishable_api_key`, `frontend_session`, `unclassified_caller`, `capability_missing`, `principal_unresolved`, `principal_site_mismatch`, `principal_not_found`, `principal_inactive`, `principal_not_member`, `api_key_revoked`, `api_key_expired`, `dev_principal_forbidden`, `principal_denied`, `other`. A key of another site is reported as `principal_not_found`.

**Abuse bounds for `/api/v1/ai/*` (#564).** Every request under `/api/v1/ai` counts against a per-client-IP, per-site limit, `LUMIBASE_AI_IP_RATE_LIMIT` (default 300 per minute, 60-second window, `0` = off). It runs after the site check and before authentication, so a blocked request costs no token or API-key check, no quota reservation, no provider call and no audit event. Over the limit → `429 RATE_LIMITED` with `Retry-After` (listed in `Access-Control-Expose-Headers`); the counter is `lumibase_ai_ip_rate_limited_total`. If the limiter store is unavailable, the request passes, or gets `503 RATE_LIMIT_UNAVAILABLE` when `LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true` (the same rule as the other limiters). The limit is skipped when the client IP cannot be resolved. On Docker the client IP is the TCP socket peer; behind a reverse proxy, list the proxy in `LUMIBASE_TRUSTED_PROXIES` so the client is read from its `X-Forwarded-For` (right to left, skipping listed proxies). From any other peer `X-Forwarded-For` is ignored, and `CF-Connecting-IP` is ignored on Docker from every peer.

As an outer defence, add a Cloudflare WAF rate-limiting rule in front of the Worker or the Docker origin: expression `(http.request.uri.path wildcard "/api/v1/ai/*")` (optionally `and http.request.method eq "POST"`), counting by IP, for example 120 requests per 1 minute, action **Block** for 1 minute (block, not a challenge, because callers are APIs). The CMS limits stay in force behind it.

**Draft review (#512).** A review profile is a versioned rubric: the top-level fields a review reads and the Decision questions it asks (same shapes as above). A review run applies one profile version to one item, or to an unsaved draft, through the governed path above (so the `ai:decide` capability, site opt-in, field allowlist, budgets and the `ai_decision` audit event all apply), and stores the answers with their provenance. Reviews only suggest: no endpoint here changes an item.

- **Profiles.** Reading needs `ai:decide`; creating and versioning need a site admin. Rows are immutable: `POST /review-profiles/:key/versions` inserts version + 1 and archives the previous active version in one transaction, so a run always points at the exact questions it was answered against. A profile may be bound to one `collection` (others get `422 REVIEW_COLLECTION_MISMATCH`) and may set `minConfidence`.
- **Presets.** `taxonomy` is a `choice` over `presetOptions.categories` plus `other` and `unknown`. `brand-voice` scores tone match and clarity on atomic 5-level rubrics (against `presetOptions.voice`) and adds a `needs_review` flag. `brief-alignment` compares the content with the `sourceField` (a brief or source the editor supplies). Without a `sourceField` it only checks internal coherence and the profile stores the note `no source — not a fact-check`. No preset claims to verify facts.
- **Reading content.** With `itemId`, the server reads the profile's fields with the caller's own row and field permissions. Fields the caller cannot read are not sent and are listed in `omittedFields`. With `snapshot` (an unsaved draft), each key must be one of the profile's fields and one the caller may read and write (`create`, or `update` when `itemId` is also given). Otherwise the request fails with `422 REVIEW_FIELD_NOT_ALLOWED` before any provider call. Content travels only in `state` and the questions come from the stored profile, so text inside the content cannot change what is asked.
- **Provenance and staleness.** A run records the actual provider, model, `calibrated`, the profile key and version, the latest live revision, the principal, latency, usage and `contentHash` (`sha256:` of the canonical JSON of the reviewed fields). `GET /reviews/:id` recomputes the hash and revision. When either changed, the run comes back `stale: true` with `staleReason` `content_changed`, `revision_changed` or `item_unavailable`. A caller who can no longer read a field the run reviewed gets `404`. Snapshot runs are visible only to their author and admins.
- **Abstention.** `status` is `abstained` when every `choice` answer is `other`/`unknown`, or when a confidence is below the profile's `minConfidence`.
- **Idempotency.** Keys are scoped to the caller: the same `idempotencyKey` (body) or `Idempotency-Key` header from the same principal returns the same run (`200`) with no second provider call, while another principal using the same key gets its own run. A run that ended in `error` is retried in place, so it never becomes a second row. The retry re-reads the item and rebinds the run (content hash, revision, profile version, omitted fields) to what it actually reviewed. A run still `running` five minutes after it started (its process died) is reclaimed the same way; until then a replay returns it as `running`. If the original call does finish after that, its answers are discarded: a run is completed only by the attempt that holds the current claim, so the response of the late call is the run as stored.
- **Feedback.** `POST /reviews/:id/feedback` takes `entries` of `{ questionKey, verdict: accept | edit | reject, editedValue? }`. It stores one row per run, question and principal; a retried submission adds none and returns the stored rows. The first verdict is final: resubmitting a different verdict (or `editedValue`) for the same question does not overwrite it, and the response carries the stored verdict, so compare it with what you sent. `accept` or `edit` on a stale run returns `409 REVIEW_STALE` unless the body says `acknowledgeStale: true`, so a review is never silently applied to a different revision. For snapshot runs, send the current draft's `contentHash` to get the same check. `reject` is always accepted.
- **Retention.** The hourly job deletes runs older than `DECISION_REVIEW_RETENTION_DAYS` (default 180), and their feedback with them. Profiles are kept.
- **Pilot rollout (#516).** The `aiDecisions` setting has a `review` object: `{ enabled, pilotCollections, mode: 'baseline' | 'assisted' }`. It is off when absent or malformed. `POST /reviews` and new feedback need the collection in the pilot in `assisted` mode (which also needs `aiDecisions.enabled`); otherwise they return `403 DECISION_DISABLED` before any content is read. `GET /reviews/rollout?collection=` reports the mode (`ai:decide`). Turning the pilot off deletes nothing: runs, feedback and sessions stay readable.
- **Flows (#517).** A flow node `ai:decision` runs one review with a pinned `profileVersion` on one item and returns `branch`: `true`/`false`/`unknown` for a `noul` question (`noulThreshold`), the option key or `unknown` for a `choice` question (`minConfidence`, abstention), or `error`. It needs the `aiDecisions` setting to have both `enabled: true` and `flows: true`; `flows` is off by default. When the node executes, the server re-resolves the principal that started the run, checks `ai:decide` on that live grant and re-reads both switches, so a revoked grant or a later kill switch stops queued runs too. Only manual runs (`POST /flows/:id/run`) carry a principal; event, schedule and webhook runs are refused (`FORBIDDEN`). A failure (forbidden, disabled, quota, timeout, cancel, provider error) takes the node's `error` branch when one is mapped and otherwise fails the node (`onError`); it is never `true`. The review idempotency key is `flow:<flowRunId>:<nodeId>`, so re-executing a run replays the stored decision with no second provider call. See [Flows](../features/flows-automation.md).
- **Sessions.** `POST /reviews/sessions` (`ai:decide`, signed-in users only: API keys and the dev principal get `403 FORBIDDEN`) records `{ collection, itemId?, mode, runId?, viewedQuestions?, durationMs, locale? }`: one editor session from opening the editor to the first save. The mode must match the collection's current mode (`409 REVIEW_SESSION_MODE_MISMATCH`), the collection must be in the pilot (`403 DECISION_DISABLED`), and a `runId` must be the caller's own run on the same collection and item, with `viewedQuestions` it answered (`422 REVIEW_SESSION_RUN_INVALID`). No content is stored. The run retention purge sets `run_id` to null and keeps the session.
- **Metrics.** `GET /reviews/metrics?from=&to=` (site admin, window at most 366 days, default the last 30) returns time per item (baseline vs assisted p50/p95), accept/edit/reject/no-action rates over **viewed** suggestions only with 95% Wilson intervals, coverage, abstention, error rate, latency p50/p95, tokens per run, splits by locale, provider and profile version, sample counts (with distinct editors and items per mode), and the pre-registered criteria of protocol `jev-pilot-v1` with `insufficientSample` flags. Only sessions and verdicts of `user` principals count. Run counts are operational denominators, never user value. See [Draft-review pilot](../features/jev-draft-review-pilot.md).
- **Automation (#518).** Flow nodes `ai:apply-tags` and `editorial:route` read an upstream `ai:decision` and record one row per flow run, node and item in `lumibase_ai_automation_actions`. They are **shadow** by default: the proposal is recorded and nothing is written. A proposal is live only when `aiDecisions.automation` has `mode: 'live'`, a `gate` (`approvedBy`, `approvedAt`, `evidenceRef`) and a threshold for the item's locale and the action whose `provider`, `model`, `profileKey`, `profileVersion` and `questionKey` match the decision (read from the stored review run, which must be about the node's item), and the confidence is at or above its `minConfidence`; anything else (including a malformed block) is shadow. A live proposal goes through the governed harness (`updateItem`, agent `jev-automation`, `autonomyCap: 1`), so it becomes an approval or is refused at L0; automation never writes directly. The `updateItem` call carries `expect: { <field>: <value the proposal was computed from> }`, which the harness re-checks when the approved write runs; a field a human changed in between fails the approval with `ITEM_PRECONDITION_FAILED` and nothing is written (row `denied`, reason `stale_at_approval`). `expect` is an optional `updateItem` argument for any caller. Only the target field is proposed, never `status`, deletes or schema; the `submit_review` transition is proposed only. Stale decisions, decisions an editor overrode, pinned or unreadable fields are skipped and recorded. `/api/v1/ai/automation/*` is control plane (site admin). `POST /automation/actions/:id/revert` restores `previous` of an applied action through the caller's ItemService, and refuses with `409 AUTOMATION_REVERT_CONFLICT` when the field changed since. `GET /automation/metrics` reports precision and coverage in the auto-action zone with `insufficientSample` and `shadowRequired`; it switches nothing on. See [Jev automation](../features/jev-automation.md).

```json
POST /api/v1/ai/reviews
{ "profile": "spam-check", "collection": "posts", "itemId": "itm_1", "idempotencyKey": "review-itm_1-0001" }
```

Errors: `403 FORBIDDEN`, `404 REVIEW_PROFILE_NOT_FOUND` / `REVIEW_ITEM_NOT_FOUND` / `REVIEW_RUN_NOT_FOUND`, `409 REVIEW_PROFILE_EXISTS` / `REVIEW_PROFILE_CONFLICT` / `REVIEW_STALE` / `REVIEW_NOT_COMPLETE`, `422 REVIEW_FIELD_NOT_ALLOWED` / `REVIEW_COLLECTION_MISMATCH` / `REVIEW_SESSION_RUN_INVALID`, `409 REVIEW_SESSION_MODE_MISMATCH`, `400 VALIDATION`, plus every decision error above.

### Agent API (Content OS)

All routes mount under the authenticated chain; the token's roles are the capability set.

| Method | Path | Description |
|--------|------|-------------|
| `GET/POST` | `/api/v1/agent/goals` | List / create goals (`execution: 'async'` enqueues a queued run). `dispatchKey` makes a submission idempotent: a repeat answers `200` with `replayed: true`, a different request under the same key `409 DISPATCH_KEY_CONFLICT`. `GET` takes `?dispatchKey&status&limit&cursor`; `GET :id` answers one goal |
| `POST` | `/api/v1/agent/goals/:id/decompose` | Planner: create role-scoped sub-goals inheriting remaining budget |
| `POST` | `/api/v1/agent/goals/:id/settle` | Settle a parent goal from its children's terminal states |
| `GET` | `/api/v1/agent/run-contract` | Contract versions, limits, prerequisites (`checks[]`) and who the caller is (`principal`). Read-only. See [agent run contract](../features/agent-run-contract.md) |
| `GET` | `/api/v1/agent/runs[/:id]` | Runs, newest first: `?goalId&status&stopReason&limit` (default 50, at most 200) `&cursor`, `meta: { nextCursor, limit }`; one run adds `terminal`, `stopReason` and `counts`. `400 INVALID_CURSOR`; `404` unknown, other-tenant or another agent's run |
| `GET` | `/api/v1/agent/runs/:id/result` | Versioned result document (`?schemaVersion=1`): run, goal, tool calls, approvals, questions, artifacts, usage; secrets masked, values over 64 KB truncated. `400 UNSUPPORTED_SCHEMA_VERSION` |
| `POST` | `/api/v1/agent/runs/:id/cancel` | Cancel an unfinished run, body `{ reason? }`. `409 NOT_CANCELLABLE` |
| `POST` | `/api/v1/agent/runs/:id/retry` | Re-execute a `failed`/`cancelled` run as a new `queued` run (`retryOfRunId` → the original), enqueued on `agent-runs` under the requester's re-resolved rights. Only the goal's latest attempt, only while nothing on the goal is in flight — at most one new execution per request. `201` `{ goalId, runId, agentName, status, retryOfRunId }`; `404` unknown or other-tenant run; `409` not retryable, in flight, effect already recorded (`RUN_EFFECT_RECORDED`), superseded, goal closed or busy, intent not active, or task unrecoverable; `423` frozen; `400` no queue adapter; `503` enqueue failed. See [agent harness](../features/agent-harness-layer.md) |
| `GET/POST/PATCH/DELETE` | `/api/v1/agent/roles[/:name]` | Agent role library CRUD (admin) — seeded with Planner, Writer, … |
| `GET` | `/api/v1/agent/autonomy` | Trust ledger: grants + open incidents |
| `GET/POST` | `/api/v1/agent/autonomy/promotions[...]` | Promotion proposals; `POST :id/decide` is the only path to a higher level (admin, signed in to LumiBase; `403 HUMAN_APPROVAL_REQUIRED` otherwise) |
| `GET` | `/api/v1/agent/receipts` | Agent receipts (#713): read-only aggregation of runs (by status/agent, failure rate), tool calls by skill × outcome with p50 latency, approvals (status, approver, latency p50/p90/avg), vetoes, `askUser` questions, human overrides, token/USD cost, drift, incidents, autonomy grants and promotions, a daily series and the alert thresholds crossed. `?since&until` (ISO, default the last 30 days, at most 180 days; `400 VALIDATION` / `WINDOW_TOO_WIDE`). Admin (control plane). See [agent receipts](../features/agent-receipts.md) |
| `GET` | `/api/v1/agent/receipts/export` | CSV (`text/csv`) of `?kind=runs` (default) \| `tool_calls` \| `approvals` over the same window, at most 10,000 rows (`X-Export-Rows`, `X-Export-Truncated`). Tool inputs/outputs are never exported; text cells that start with `= + - @` are prefixed with `'` |
| `GET/PUT` | `/api/v1/agent/receipts/alerts` | Alert thresholds (`maxRunFailureRate`, `maxVetoRate`, `maxOverrideRate`, `maxApprovalLatencyP90Minutes`, `maxCostUsd`, `maxTokens`, `maxOpenDrift`, `maxIncidents`); an absent key is not checked. Stored in the `agent.receipts.alerts` setting; unknown keys or rates outside 0–1 → `400 VALIDATION` |
| `GET` | `/api/v1/languages` | Site language registry (#1164): `{ version, defaultLanguage, languages[{ code, name, direction, enabled, fallback }], supported }`. Any member of the site. `GET /api/v1/languages/catalog` lists suggested languages; `GET /api/v1/languages/:code/usage` returns `{ items, strings }` held in that language and `GET /api/v1/languages/completeness` returns `[{ code, filled, total, percent }]` over all translatable values (both site admin) |
| `POST` | `/api/v1/languages` | Add a language `{ code, name?, direction?, enabled?, fallback? }`; `code` is a BCP-47 tag stored in canonical form. `201`; `400 VALIDATION` / `LANGUAGE_FALLBACK_*`; `409 LANGUAGE_DUPLICATE`. Site admin |
| `PATCH` | `/api/v1/languages/:code` | Change `name`, `direction`, `enabled`, `fallback` (omitted keys are left alone). `404 LANGUAGE_NOT_FOUND`; `409 LANGUAGE_DEFAULT_DISABLED`; `400 LANGUAGE_FALLBACK_SELF` / `_UNKNOWN` / `_DISABLED` / `_CYCLE`. Site admin |
| `PUT` | `/api/v1/languages/order` \| `/default` | `{ codes }` reorders (must list every language once, else `400 LANGUAGE_ORDER_MISMATCH`); `{ code }` makes a registered language the site default (`sites.default_language`). Site admin |
| `DELETE` | `/api/v1/languages/:code` | Remove from the registry. Content is never deleted: `409 LANGUAGE_IN_USE` with `usage` while items or translation strings hold values in it, until repeated with `?confirm=true`; `409 LANGUAGE_IS_DEFAULT` for the default language. Site admin. See [translations](../features/translations-i18n.md) |
| `POST` | `/api/v1/locale-generation/jobs` | One-shot translation generator for a new locale (#714). Body `{ locale, sourceLocale? = 'en', collections, includeUi? = true, provider? }`; adds the locale to the `locales` setting and queues a job that translates missing `translatable-text` values and `ui` strings (translation memory → glossary → MT) into the review queue. `202` with the job; `400` `VALIDATION` / `NO_TRANSLATABLE_FIELDS` / `PROVIDER_UNAVAILABLE`; `409 JOB_ACTIVE`. Control plane (site administrators). See [locale generator](../features/locale-generator.md) |
| `GET` | `/api/v1/locale-generation/jobs[/:id]` | Jobs with `status`, `cursor`, `counters`; one job adds `review` (suggestions by state) |
| `POST` | `/api/v1/locale-generation/jobs/:id/cancel` \| `/resume` | Cancel a queued/running job between chunks; re-queue a failed/cancelled job at its cursor (`409` otherwise) |
| `GET` | `/api/v1/locale-generation/suggestions` | Review queue, `?locale&status&jobId&collection&limit&offset`, `{ data, meta: { total, limit, offset } }` |
| `POST` | `/api/v1/locale-generation/suggestions/:id/decide` | `{ decision: 'approve', text? }` \| `{ decision: 'reject' }`. Approval writes through the reviewer's item service (RBAC, validation, revision); `{ status: 'stale' }` when the source changed or the locale was already written; `409 ALREADY_DECIDED`; `422` when the write is refused (the suggestion stays pending) |
| `POST` | `/api/v1/locale-generation/suggestions/decide-bulk` | `{ decision, locale, ids?, jobId?, collection?, limit? ≤ 200 }` → `{ approved, rejected, stale, failed, processed, failures }` |
| `GET/POST` | `/api/v1/agent/staged[...]` | Veto window: pending stagings enriched with `approvalId/collection/itemId/patch/agentRole` from the staging revision (null fields when the staging is gone); `POST :id/veto` discards a staging |
| `GET` | `/api/v1/agent/approvals` | Approval inbox, newest first, at most 100 rows. `?status=pending` (default) \| `deciding` \| `approved` \| `rejected` \| `expired` \| `cancelled` \| `failed` \| `all`; any other value → `400 VALIDATION`. `askUser` questions are never listed (see `/questions`) |
| `GET/PUT` | `/api/v1/agent/approvals/policy` | Approval policy: `{ ttlHours, source, bounds, counts: { pending, pendingWithoutExpiry, expiringWithin24h, expiredLast30d }, nextExpiryAt, humanOnlySkills, findings }`. `PUT` body `{ ttlHours }` (1–2160 or `null`) sets how long approvals parked from then on wait; only an admin signed in to LumiBase (`403 HUMAN_APPROVAL_REQUIRED` for a key, a token or an agent), `400 APPROVAL_TTL_INVALID` outside the range. See [expiry](../features/agent-harness-layer.md#approvals-human-only-and-expiry) |
| `POST` | `/api/v1/agent/approvals/:id/decide` | Human decision on a parked action. Body `{ decision: 'approved' \| 'rejected', reason? }`; needs `approvals:decide` (403 otherwise), `404` for an unknown or other-tenant id, `409` when the approval already left `pending`, `409 EXPIRED` past its `expiresAt`. A caller without a user id (any API key) gets `403 HUMAN_APPROVAL_REQUIRED` for either decision. On `approved` the harness owns the state transition, so execution and the status write happen once. Execution re-resolves **the requester's** current rights and runs with `requester ∩ decider`: an approval whose requester was since revoked, demoted or removed is denied, and one with no recorded requester (parked before provenance existed) is denied with `APPROVAL_PROVENANCE_MISSING`. An approval stored with `approvalPolicy: human_required` (every [external-action tool](../features/external-action-tools.md) and every [human-only skill](../ai-skills.md)) is released only by a signed-in user: an API key, a connector token or an agent gets `403 HUMAN_APPROVAL_REQUIRED`, and the approval stays `pending`. A human-only skill also refuses a session from a trusted external issuer's JWT |
| `POST` | `/api/v1/agent/approvals/:id/reopen` | Return a `failed` approval to `pending` so it can be decided again. Body `{ reason }` is **required** and audited; needs `approvals:decide`. A skill that reached a service and then failed is parked rather than re-offered, because retrying could repeat a non-idempotent write — this is the deliberate way back. The approval gets a new deadline; an `expired` one cannot be reopened. A `veto` approval whose staged patch is already live (a commit that died after applying it) answers `409 VETO_ALREADY_APPLIED` instead, since reopening would apply it twice |
| `POST` | `/api/v1/agent/approvals/:id/agent-decide` | Agent-as-reviewer decision (needs `review:<domain>`; self-review forbidden). `403 HUMAN_ONLY` for an approval only a person may decide, `409 EXPIRED` past its deadline |
| `GET` | `/api/v1/agent/questions` | `askUser` clarification questions, newest first. `?status=pending` (default) \| `answered` \| `expired` \| `cancelled` \| `all`. Each item: `{ id, runId, goalId, toolCallId, agentName, question, options, allowFreeText, context, status, expiresAt, createdAt, answer, answeredAt, answeredBy }`. Questions are not listed by `/approvals`, and `/approvals/:id/decide` and `/reopen` answer `409 NOT_AN_APPROVAL` for a question id. See [agent harness](../features/agent-harness-layer.md#asking-a-human-askuser-710) |
| `GET` | `/api/v1/agent/questions/:id` | One question, for an administrator or the signed-in user whose run asked it; `404` for an unknown or other-tenant id, and for a question of somebody else |
| `POST` | `/api/v1/agent/questions/:id/answer` | Answer a question and resume its `waiting_user` run. Body `{ answer }` (1–2000 chars, trimmed; one of `options` when `allowFreeText` is false). Only a signed-in user answers: any API key, site- or organization-scoped and whatever its capabilities, gets `403`. Allowed for a holder of `approvals:decide` (or control-plane admin) and for the run's requesting **user**, who does not have to be an administrator. The claim and the resume are one transaction. `200` with the answered question (run `succeeded`); `400` `VALIDATION` / `ANSWER_INVALID` / `ANSWER_NOT_AN_OPTION`; `403`; `404`; `409` `ALREADY_ANSWERED`, `EXPIRED`, `QUESTION_CLOSED`, `RUN_NOT_WAITING`, `REQUESTER_REVOKED` (the requester lost access; the run is failed); `423` `FROZEN` (the run is cancelled) |
| `GET/POST` | `/api/v1/agent/constitution[...]` | Versions, draft, `/compile` (NL→evaluators), `:id/dry-run`, `:id/activate` |
| `*` | `/api/v1/agent/skills[...]` | Site Skills — playbooks injected into matching agent runs: CRUD by id or slug, `:id/activate\|archive\|draft`, `:id/versions`, `:id/versions/:version/restore`, `/import`, `/export`, `/match`. Every write needs a control-plane admin (`403 FORBIDDEN` otherwise; there is no delegated author and `riskClass` is a label only). `PATCH` takes `expectedVersion` and status actions take `version` (`409 VERSION_MISMATCH`); `DELETE` refuses a skill that was ever active (`409 SKILL_HAS_BEEN_ACTIVE`); `/import` refuses content changes to active skills unless `updateActive: true` (`ACTIVE_SKILL_CHANGE`). See [features/site-skills.md](../features/site-skills.md) |
| `GET/PUT/DELETE` | `/api/v1/agent/tool-secrets[/:name]` | Secrets of external-action tools, per site. `GET` lists names, key version and timestamps; `PUT /:name` with `{ value }` (8 to 8192 characters) stores or replaces; `DELETE /:name` removes. No route returns a value. All need a signed-in site administrator: an API key or connector token gets `403 FORBIDDEN` even with administrative rights. `400` for an invalid name or value, `404` deleting an unknown name, `503 KEYS_UNAVAILABLE` when no `KeyProvider` is configured. See [features/external-action-tools.md](../features/external-action-tools.md) |
| `GET/POST` | `/api/v1/agent/kill-switch[/lift]` | Four-scope stop (`run/intent/role/site`); freezes need `agents:freeze`. Freezing a role or the site, pausing an intent and cancelling a run also cancel runs waiting on an `askUser` question in that scope (`stopReason: frozen`) and close their questions |
| `*` | `/api/v1/agent/intents[...]` | Content intents CRUD, `:id/pause|resume|scan|drifts`, `/compile` |
| `POST` | `/api/v1/intents/:id/scan` | One reconciliation cycle: `{ scan, reconcile, dispatch }`. `dispatch` advances each reconciler goal one step (draft → promote → verify) and reports `dispatched/completed/skipped/blocked` plus `queueUnavailable` on runtimes without a queue adapter. See [reconciler repair loop](../features/reconciler-repair-loop.md). When the intent has `semantic` rules, `scan.semantic` reports the separately budgeted semantic pass (`status` `ran`/`off`/`unavailable`, counts, `completed`, `cursor`), and `scan.semanticOrphansResolved` counts rows of removed semantic rules it resolved. Updating an intent so a stored semantic rule changes profile, question, context or fields without a `version` bump returns `422 SEMANTIC_RULE_VERSION_REQUIRED`; see [semantic drift](../features/jev-semantic-drift.md) |
| `POST` | `/api/v1/mcp` | MCP server (Streamable HTTP, JSON-RPC 2.0) — gated by `contentOs.mcp` flag. Besides `tools/*`, `prompts/list` and `prompts/get` expose the site's active skills to control-plane admins (empty for any other caller). A `tools/call` of `askUser` returns a normal tool result with `status: "waiting_user"`, `questionId` and `runId` |
| `POST` | `/api/v1/mcp/sites/:siteId` | Same MCP server, site taken from the path (for hosted OAuth connectors that cannot send `X-Lumi-Site`) |
| `GET` | `/.well-known/oauth-protected-resource/api/v1/mcp[/sites/:siteId]` | RFC 9728 Protected Resource Metadata (public; `404` unless MCP is on and a trusted issuer lists the resource URI in `audience`) — see [OAuth connector](../agent-setup/oauth-connector.md) |
| `GET/DELETE` | `/api/v1/items/:collection/:id/pins[/:field]` | Law Zero pins: list / release |
| `GET` | `/api/v1/deliver/llms.txt/:site_id` | Public llms.txt index per site |

---

## 9. Realtime (WebSocket)

**Endpoint:** `wss://api.<your-site>.lumibase.dev/api/v1/realtime`

**Auth (ticket exchange):** browsers cannot send `Authorization` on the WS
handshake, so exchange the session for a short-lived (1 min) ticket first:
`POST /api/v1/realtime/ticket` (studio) or `POST /api/v1/realtime/audience-ticket`
(end-user), then connect:
```
wss://...realtime?ticket=<ticket>
```
The studio ticket embeds the collections the principal can `read`; the hub
rejects any other `subscribe` with `{ "type": "error", "code": "SUBSCRIBE_FORBIDDEN" }`.

**Subscribe to collection** (optional Directus-style `filter`, evaluated
server-side over the event envelope `collection`/`action`/`itemId`):
```json
{ "type": "subscribe", "collection": "articles", "filter": { "action": { "_eq": "delete" } } }
```

**Server event** — signal-only: no row data on the wire (clients re-fetch via
`/items`, which enforces RBAC + field masking):
```json
{ "type": "event", "collection": "articles", "action": "update", "itemId": "art_001", "payload": null }
```

**Server notification frame** (push-noti feature) — broadcast to every session
for the site (not collection-scoped):
```json
{ "type": "notification", "notification": { "id": "…", "kind": "approval", "severity": "info", "title": "…", "body": "…", "deepLink": "/mission-control/inbox?entry=approval:…", "entityId": "…", "ts": "2026-06-23T01:00:00Z" } }
```

See [features/websockets-realtime.md](../features/websockets-realtime.md) for full protocol reference.

---

## 9b. Push notifications

Web Push (VAPID) + in-app realtime for agent events. Tenant-scoped; the VAPID
key is a shared deployment resource. Needs Studio access. See
[features/push-notifications.md](../features/push-notifications.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/push/vapid-public-key` | Application-server public key (`404 PUSH_NOT_CONFIGURED` when unset). Same key for every tenant. |
| `GET` | `/api/v1/push/status` | `{ vapidConfigured, realtimeAvailable, subscriptions }` for the active site. |
| `POST` | `/api/v1/push/test` | Dispatch a one-off `test` notification to the active site (both transports). Site admins only. |
| `POST` | `/api/v1/push/subscriptions` | Upsert a browser subscription: `{ endpoint, keys: { p256dh, auth } }`. `endpoint` is a public `https` URL (`400 PUSH_ENDPOINT_NOT_ALLOWED` otherwise); 10 per person and 500 per site (`409 PUSH_SUBSCRIPTION_LIMIT`). |
| `DELETE` | `/api/v1/push/subscriptions` | Remove a subscription by `{ endpoint }`. |

---

## 9c. Field co-editing

Rich-text fields edited by several people at once (#854). Behind the release
flag `co-editing` (stage `dark`): off unless the instance released it
(manifest, or `LUMIBASE_RELEASE_FLAGS=co-editing=on`) and the site opted in
with `PUT /api/v1/release-flags/site` (every route answers `404` while off). Studio users only: API keys, frontend sessions and anonymous
callers get `403`. Full guide: [Field co-editing](../features/co-editing.md).

`doc` is `collection/item/version|~/field/locale|~` (`formatCoEditDocKey`).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/coedit/state?doc=&sv=` | Document state (base64 Yjs update), or only what state vector `sv` is missing; plus `generation`, `stateVector`, `canEdit`, `pending` (`{ updates, bytes, overdue }`), `checkpointError` and a 60-second, single-use doc `grant` for the realtime room. Needs unmasked read access to the field. A reader gets generation `0` until someone who may change the field joined. `409 NOT_COEDITABLE` when the stored value is over the structure limits (edit it with the normal save). |
| `POST` | `/api/v1/coedit/updates` | `{ doc, generation, updateId, update }` → `{ status, duplicate, generation, checkpointed, itemBehind, checkpointError? }`. Stored before it is acknowledged and relayed; a repeated `updateId` is stored once (`duplicate: true`). Needs update access to the field. Header `X-Lumi-Realtime-Session` skips the echo. `409 GENERATION_CHANGED` (with `generation`), `413 TOO_LARGE` (the content alone is over the size limit and the update grows it; a full document is otherwise compacted), `409 NOT_COEDITABLE` (the stored value is over the structure limits), `400 INVALID_UPDATE`, `422 VALIDATION` (the document cannot be converted to rich text; the field's own rules are checked by the checkpoint), `429 RATE_LIMITED` (300 updates per user and document per minute, or a recovery compaction less than 60 seconds after the last one; with `Retry-After`). When the update made a checkpoint due, `generation` is the one after it. |
| `POST` | `/api/v1/coedit/checkpoint` | `{ doc }`. Folds pending updates into the item (or content version) with one revision listing `contributors`. `409 CHECKPOINT_CONFLICT`, `409 CHECKPOINT_REFUSED`, `422 VALIDATION` |
| `POST` | `/api/v1/coedit/reset` | `{ doc }`. Drops the pending updates and starts a new generation from the stored value. Needs update access, and a document that can no longer be saved whose pending updates are all yours (or an admin). Recorded in the activity log (`coedit.reset`). `409 RESET_NOT_ALLOWED` |

Realtime frames on the studio socket: client `doc.join` (`{ doc, grant }`),
`doc.leave`, `doc.awareness`; server `doc.joined`, `doc.left`, `doc.update`,
`doc.reset`, `doc.awareness`, `doc.error`.

---

## 10. Settings

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/settings` | Get all site settings |
| `PATCH` | `/api/v1/settings` | Update multiple settings |
| `GET` | `/api/v1/settings/:key` | Get single setting by key |
| `PUT` | `/api/v1/settings/:key` | Set single setting |
| `POST` | `/api/v1/settings/export` | Export settings as JSON bundle |
| `POST` | `/api/v1/settings/apply` | Apply settings bundle |

Writing a settings key of the [feature catalog](../features/feature-lifecycle.md)
(`contentOs`, `aiDecisions`, `release.flags`) with `POST /api/v1/settings` or
`DELETE /api/v1/settings/:key` adds to the feature history. It answers
`403 HUMAN_REQUIRED` when an API key or a connector token would switch on a
`humanOnly` flag that way.

### Site configuration

The active site's identity, branding and theme defaults live on the `sites`
row (not the key/value `settings` table). Scoped to the active tenant via the
`X-Lumi-Site` header.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/site` | Get the active site's configuration |
| `PATCH` | `/api/v1/site` | Update site identity / branding / theme (partial) |

`PATCH /api/v1/site` accepts any subset of: `name`, `displayTitle`, `siteUrl`,
`descriptor`, `domain`, `defaultLanguage`, `defaultAppearance`
(`auto`\|`light`\|`dark`), `defaultSaveAction`
(`stay`\|`return`\|`create_new` — the site-wide default save action a user's
personal preference overrides), `branding` (`{ logoUrl, faviconUrl, brandColor }`),
`themeOverrides` (`{ light, dark }` maps of whitelisted CSS tokens → `H S% L%`
values), and `customCss`. An empty string clears a nullable field. A duplicate
`domain` returns `409 { errors: [{ code: 'DOMAIN_TAKEN' }] }`.

Theme model: the site holds the global defaults; per-user appearance/theme/
language overrides (resolved client-side) take precedence.

---

## 10b. Regulated / sensitive content (admin)

Opt-in capability set (spec: `regulated-content-readiness`). All admin routes
require the `admin` role; field-level decryption additionally requires the
`read_decrypted` permission. Sensitive `pii`/`phi` field reads are recorded in
`field_access_log`; decrypt failures fail closed (`500 DECRYPTION_FAILED`) and
are audited — never a placeholder.

### Encryption — keys & envelope mode

Key **material** lives only in the runtime `KeyProvider` (Workers Secrets /
env: `ENCRYPTION_KEY_<id>` + `ENCRYPTION_ACTIVE_KEY_ID`); these surfaces record
metadata + audit and drive migrations.

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/v1/admin/encryption/keys` | List configured key metadata (id/status/algo). |
| `POST` | `/api/v1/admin/encryption/keys/rotate` | Promote a provisioned key to active; retires the previous. Body `{ keyId }`. Audits `encryption_key_rotated`. `422 KEY_NOT_PROVISIONED` if the bytes are absent. |
| `POST` | `/api/v1/admin/encryption/keys/rewrap` | Re-encrypt retired-key ciphertext (and re-wrap per-record DEKs) onto the active key. Idempotent, resumable, bounded per call. |
| `GET`  | `/api/v1/admin/encryption/envelope` | Current envelope-mode setting + migration progress. |
| `POST` | `/api/v1/admin/encryption/envelope` | Toggle envelope (per-record DEK) mode. Body `{ enabled, password }` — **step-up auth** re-verifies the admin password (`401 INVALID_CREDENTIALS` on mismatch). Records `encryption.envelope`, audits `envelope_mode_changed`, enqueues the background migration and drains a bounded inline batch. |
| `POST` | `/api/v1/admin/encryption/envelope/migrate` | Drain more migration batches (resumable). Poll until `{ done: true }`. |

### Editorial review → publish

Mounted at `/api/v1/editorial`. Per-collection toggle via collection
`meta.editorialWorkflow`; `meta.requireSeparateReviewer` enforces a different
reviewer than the author. Transitions audit `editorial_transition`.

Every route needs `update` on the item, and a transition that changes `status`
needs the right to write `status`; approving an item that has a `publishAt` needs
the right to publish it. Approve and reject need a signed-in person: an API key
or an impersonated session gets `403 HUMAN_REVIEWER_REQUIRED`. End-user sessions
and users without Studio access get `403 APP_ACCESS_DENIED`. An item that changed
during the transition answers `409 ITEM_CHANGED`.

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/v1/editorial/reviews` | List review requests for the items the caller may read (filter by status/assignee). |
| `POST` | `/api/v1/editorial/:collection/:id/submit-review` | Move `draft → in_review`; assign a reviewer. |
| `POST` | `/api/v1/editorial/:collection/:id/approve` | `in_review → approved` (→ publish per workflow). |
| `POST` | `/api/v1/editorial/:collection/:id/reject` | `in_review → rejected`. Body `{ reason }`. |

### GDPR erasure (dual-control)

Mounted at `/api/v1/admin/erasure`. Crypto-shreds (drops per-record DEK) or
hard-deletes `items` + `revisions` while **preserving** the tamper-evident
`data_erased` audit (no cascade). Dual-control via `erasureDualControl` setting.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/admin/erasure` | Create an erasure request. Body `{ collection, filter }` + reason. Stores a subject hash, never plaintext. |
| `POST` | `/api/v1/admin/erasure/:id/confirm` | Second-admin confirmation (dual-control). |
| `POST` | `/api/v1/admin/erasure/:id/execute` | Execute the confirmed erasure; audits `data_erased` with `recordCount`. Also removes the items from the search engine and returns the outcome as `search`; when a removal was not confirmed the request is `failed`, and calling `execute` again retries only that. |

### Field access log & Subject Access Request

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/v1/admin/field-access-log` | Query decrypted-read audit of `pii`/`phi` fields (never values). |
| `POST` | `/api/v1/admin/sar/export` | Subject Access Request: export one subject's decrypted records + provenance. Forces a `field_access_log` entry (Req 13.2). The scope `forms:submissions` is paged: send `nextCursor` back as `cursor`. |

---

## 11. Extensions

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/extensions` | List installed extensions |
| `POST` | `/api/v1/extensions/upload` | Upload extension bundle (multipart) |
| `POST` | `/api/v1/extensions/:id/enable` | Enable extension |
| `POST` | `/api/v1/extensions/:id/disable` | Disable extension |
| `POST` | `/api/v1/extensions/:id/capabilities` | Grant capabilities |
| `GET` | `/api/v1/extensions/ui/manifest` | UI manifest for dynamic Studio import |

**Signing & official extensions.** Every install/load path (marketplace install,
generic CRUD `POST /extensions`, the dynamic endpoint mount, and hook dispatch)
routes through a shared verifier. Detached Ed25519 signatures are checked against
publisher keys resolved from `MARKETPLACE_PUBLIC_KEYS` (env) merged with the
`lumibase_publisher_keys` table (**DB overrides env** for `official`/`revoked`).
`isOfficial` is derived server-side (name in the `lumibase-` namespace **and** a
signature by an official key) — never from a manifest claim. Official extensions
are **fail-closed**: an unverifiable bundle never loads. Third-party enforcement
follows `LUMIBASE_EXT_SIGNATURE_POLICY` (`require` default, or `warn`). The
`lumibase-` namespace is reserved: community `/marketplace/submit` rejects it, and
official extensions with `autoInstall`/`enabledByDefault` are installed during
setup / on site-create by the reconciler. Sign bundles with the
`@lumibase/extension-cli` (`lumibase-ext keygen|sign|verify`).

A direct `POST /extensions` (or `PATCH /extensions/:id` with a new bundle)
carries the signature metadata in the body: `bundleSha256` (64 hex),
`signature` (base64), `publisherKeyId` and `signatureAlg` (`ed25519`, or
`ed25519+ml-dsa-65` for a hybrid publisher key — ADR-017). It is
verified on install and stored on the row, and every later load verifies
against it. A change to any of these fields re-verifies like a new bundle.
Without them, a site under the `require` policy answers
`400 SIGNATURE_REQUIRED` and names the missing fields (B228).

---

## 11a. Pageviews (visitor counting)

Public beacon + authenticated read for the built-in pageview module. Per-site
config lives in the `pageviews` settings key (`scope: 'module'`): `strategy`
(`db-rollup` default | `hot-counter` | `cdc` | `hll`), `userTable`,
`respectConsent`, `botFilter`, `hashSalt`, `flushIntervalS`. Authenticated hits
are attributed to a user only with `analytics` consent; anonymous hits use a
salted hash (never a raw IP). Counters flush to `lumibase_pageview_daily` every 5
minutes.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/pageviews/:site_id/hit` | Public beacon; bot/DNT/GPC-filtered, rate-limited; returns `204` |
| `GET` | `/api/v1/pageviews/stats?from=&to=&path=` | Daily views/uniques for a range. Site admin only; `400 INVALID_QUERY` when the range is over 366 days or `to` is before `from` |

---

## 11b. Email (templates, layouts, send)

Site-admin scope (`requireSiteAdmin`). Backed by the shared EmailService
(SMTP / MailChannels) + a site-scoped template/layout store. Full guide:
`docs/en/features/email-service.md`.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/email/capabilities` | Transport availability + default `from` |
| `GET` | `/api/v1/email/layouts` | List layouts |
| `POST` | `/api/v1/email/layouts` | Create layout (HTML shell with `{{content}}`) |
| `PATCH` | `/api/v1/email/layouts/:id` | Update layout |
| `DELETE` | `/api/v1/email/layouts/:id` | Delete layout |
| `GET` | `/api/v1/email/templates` | List templates |
| `POST` | `/api/v1/email/templates` | Create template |
| `PATCH` | `/api/v1/email/templates/:id` | Update template |
| `DELETE` | `/api/v1/email/templates/:id` | Delete template |
| `POST` | `/api/v1/email/templates/:key/preview` | Render without sending |
| `POST` | `/api/v1/email/send` | Render (if `templateKey`) + send — extension entry point |
| `POST` | `/api/v1/email/test` | Send a one-off test mail |

`POST /api/v1/email/send` body: `{ to[], cc?, replyTo?, variables?, ` and
exactly one of `templateKey` or `inline: { subject, html?, text? }` `}`.
Returns `502 DELIVERY_FAILED`, `404 NOT_FOUND` (template), or
`503 EMAIL_NOT_CONFIGURED` (degraded mode).

### Forms (epic #870)

Guide: [features/forms.md](../features/forms.md). `:formId` is the id or the key. The two public routes never read a token; staff routes check the rights `lumibase_forms` and `lumibase_form_submissions`. While the release flag `forms` is off, all of them answer `404 NOT_FOUND`, except the status check once forms are released.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/forms/:formId/public` | public | The form as a visitor may see it: fields, consent text and version, thank-you text, human check. No recipients, retention or spam settings. Cacheable when `?site=` names the site. `404` for a draft, `410 FORM_CLOSED`, `429 RATE_LIMITED` |
| `POST` | `/api/v1/forms/:formId/submissions` | public | Send an answer: `{ data, consent?, challengeToken?, idempotencyKey?, elapsedMs?, website? }`. `201 { id }`; `422 VALIDATION` with `field` = `data.<name>`; `422 CONSENT_OUTDATED`, `CHALLENGE_FAILED`; `403 ORIGIN_NOT_ALLOWED`; `413 PAYLOAD_TOO_LARGE`; `429 RATE_LIMITED` (per IP, per form, or per site and day); `503 RATE_LIMIT_UNAVAILABLE`, `CHALLENGE_UNAVAILABLE` |
| `GET` | `/api/v1/forms/status` | site admin | Whether forms work here: `released`, `enabled`, the worst `status`, `checks` with a `code` each, and `counts`. Answers while forms are off for the site |
| `GET` | `/api/v1/forms` | staff | Forms, with the number of answers per status in `meta.counts` |
| `POST` | `/api/v1/forms` | staff | Create a form. `409 KEY_TAKEN`; `422 ENCRYPTION_UNAVAILABLE` when it opens with personal questions and no key is configured |
| `GET` | `/api/v1/forms/:id` | staff | One form |
| `PATCH` | `/api/v1/forms/:id` | staff | Change a form. A changed consent text becomes a new version |
| `DELETE` | `/api/v1/forms/:id` | staff | Delete a form and its answers (audited) |
| `GET` | `/api/v1/forms/:id/submissions` | staff | Answers, newest first: `?status=&from=&to=&cursor=&limit=`. Personal data is `[masked]`; `?reveal=true` needs `read_decrypted` and is audited |
| `GET` | `/api/v1/forms/:id/submissions/export` | staff | `?format=csv` or `json`, same filters and masking (audited). A large export stops early; continue with `?cursor=` from the header `X-LumiBase-Next-Cursor` |
| `PATCH` | `/api/v1/forms/:id/submissions/:submissionId` | staff | `{ status }`: `received`, `processed` or `spam` (audited) |
| `DELETE` | `/api/v1/forms/:id/submissions/:submissionId` | staff | Delete one answer (audited) |
| `POST` | `/api/v1/forms/block/install` | site admin | Add the `form_embed` block collection (idempotent). `409 COLLECTION_EXISTS` when the site has its own collection of that name |

### Memberships & newsletters (epic #672)

Guide: [features/memberships.md](../features/memberships.md). Admin routes are site-admin only (`requireSiteAdmin`) and sit on the Studio plane; Portal routes are public or need a `frontend` member session.

| Method | Path | Description |
|--------|------|-------------|
| `GET/PATCH` | `/api/v1/members/settings` | Portal switch, `allowSelfSignup`, `redirectUris` (exact-match magic-link landings), `defaultNewsletterIds`, `signupCopy` per locale, `senderName` |
| `GET/POST` | `/api/v1/members` | List (`?limit&offset&search&segmentId&filter&sort`, `{ data, meta: { total, limit, offset } }`) / create `{ email, name?, status, tierId?, tierExpiresAt?, labels?, note?, newsletterIds? }`. `409 MEMBER_EXISTS`, `400 TIER_REQUIRED` / `TIER_STATUS_MISMATCH` |
| `GET/PATCH/DELETE` | `/api/v1/members/:id` | One member; a status/tier change re-syncs the tier policy on the member's account and bumps the permission version |
| `PUT` | `/api/v1/members/:id/newsletters/:newsletterId` | `{ subscribed }` toggle |
| `GET/POST` | `/api/v1/members/tiers` | Tiers (`memberCount`) / create `{ key, name, kind, prices?, currency?, benefits?, externalIds? }`; each tier gets a `member-tier:<key>` policy |
| `PATCH/DELETE` | `/api/v1/members/tiers/:id` | Update (key and kind are immutable); delete only without members (`409 TIER_IN_USE`) |
| `GET/PUT` | `/api/v1/members/tiers/:id/access` | Read grants of the tier policy / grant `{ collection, publishedOnly?, fields? }` (read only) |
| `DELETE` | `/api/v1/members/tiers/:id/access/:collection` | Revoke |
| `GET/POST` | `/api/v1/members/segments` | Saved segments with a live `count` / create `{ name, description?, filter }` |
| `POST` | `/api/v1/members/segments/preview` | `{ filter, limit? }` → `{ count, sample }` without saving |
| `GET/PATCH/DELETE` | `/api/v1/members/segments/:id` | One segment |
| `GET/POST` | `/api/v1/members/newsletters` | Newsletters (`subscriberCount`) / create `{ key, name, senderEmail?, audience, subscribeOnSignup, trackOpens, trackClicks, layoutKey? }` |
| `PATCH/DELETE` | `/api/v1/members/newsletters/:id` | Update; delete archives a newsletter that has sends |
| `GET` | `/api/v1/members/newsletters/:id/audience` | `?segmentId` → `{ count }` |
| `GET/POST` | `/api/v1/members/newsletters/:id/sends` | Issues / send an item `{ collection, itemId, segmentId?, publish?, compose? }` → `202`. `409 ALREADY_SENT` / `SENDER_DOMAIN_UNVERIFIED` / `NEWSLETTER_ARCHIVED`, `503 EMAIL_NOT_CONFIGURED` |
| `GET` | `/api/v1/members/sends/:id` | Status and counters (`recipients, sent, failed, skipped, opened, clicked`) |
| `POST` | `/api/v1/members/sends/:id/cancel` | Cancel a queued or sending issue |
| `GET` | `/api/v1/members/sequences/templates` | `welcome`, `onboarding`, `win-back` |
| `POST` | `/api/v1/members/sequences/from-template` | `{ template, key?, segmentId?, fromEmail?, fromName? }` → a draft sequence |
| `GET/POST` | `/api/v1/members/sequences` | Sequences with enrolment counts / create `{ key, name, trigger, triggerOptions, steps[], status }` |
| `GET/PATCH/DELETE` | `/api/v1/members/sequences/:id` | One sequence |
| `GET` | `/api/v1/members/sequences/:id/enrollments` | Enrolments (`stepIndex`, `status`, `nextRunAt`, `stoppedReason`) |
| `POST` | `/api/v1/members/sequences/:id/enroll` | `{ memberId }`; `409 SEQUENCE_NOT_ACTIVE` |
| `POST` | `/api/v1/members/signup-card/install` | Install the `signup_card` block template (idempotent) |
| `GET/POST` | `/api/v1/email/sending-domains` | Domains with DNS records + status / add `{ domain }` (2048-bit DKIM) |
| `GET/DELETE` | `/api/v1/email/sending-domains/:id` | One domain |
| `POST` | `/api/v1/email/sending-domains/:id/check` | Look up SPF / DKIM / DMARC (alignment) now |
| `POST` | `/api/v1/email/sending-domains/:id/rotate` | Start a DKIM rotation; `409 ROTATION_IN_PROGRESS` |

Member Portal (`404 PORTAL_DISABLED` until enabled):

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/portal/config?locale=` | public | Newsletters, active tiers, resolved signup copy |
| `GET` | `/api/v1/portal/signup-card?locale=` | public | Resolved signup-card copy |
| `POST` | `/api/v1/portal/magic-link` | public | `{ email, name?, newsletters?, redirectUri?, intent, locale? }` → `202` (anti-enumeration); `400 REDIRECT_NOT_ALLOWED`, `429 RATE_LIMITED` |
| `POST` | `/api/v1/portal/magic-link/verify` | public | `{ token }` → `frontend` session (same shape as `/auth/login`); `400 MAGIC_LINK_INVALID`, `409 PASSWORD_LOGIN_REQUIRED` for a staff account |
| `GET/PATCH/DELETE` | `/api/v1/portal/me` | member | Profile; `{ name?, newsletters?: { [id]: boolean }, unsubscribeAll? }`; leave |
| `POST` | `/api/v1/portal/me/tier` | member | `{ tier, interval?, returnUrl? }` → `{ status: 'switched' }` (free tier) or `{ status: 'checkout', checkoutUrl }`; `402 PAYMENT_PROVIDER_NOT_CONFIGURED` |
| `GET` | `/api/v1/portal/comments?collection=&item=` | reader (member session or the `public` role) | Approved comments + the reader's own held ones. `404 COMMENTS_DISABLED` unless comments are open on the collection; `404` when the caller cannot read the item (#725) |
| `POST` | `/api/v1/portal/comments` | member; anyone when `access = 'open'` | `{ collection, itemId, body, parentId?, name?, website? }` (honeypot `website`). Screened: blocked terms, links, duplicates → `pending`. `401 MEMBERS_ONLY`, `403 PAID_MEMBERS_ONLY`, `404 PARENT_NOT_FOUND`, `429 RATE_LIMITED` |
| `PATCH/DELETE` | `/api/v1/portal/comments/:id` | author | Edit within `editWindowMinutes` (`409 EDIT_WINDOW_CLOSED`), delete |
| `GET` | `/api/v1/comments?status=&collection=&before=` | site-admin | Moderation queue with `flags`, `memberEmail`; `meta.counts` per status |
| `POST` | `/api/v1/comments/moderate` | site-admin | `{ ids, status: pending \| approved \| rejected \| spam }` |
| `DELETE` | `/api/v1/comments/:id` | site-admin | Delete (and its replies) |
| `GET/PUT` | `/api/v1/comments/settings` | site-admin | `enabled`, `access`, `moderation`, `collections`, `blockedTerms`, `maxLinks`, `editWindowMinutes`, `anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap` |
| `GET/PUT` | `/api/v1/activitypub/settings` | site-admin | `enabled`, `baseUrl` (https origin), `handle`, `displayName`, `summary`, `iconUrl`, `collections` (`[{ collection, titleField, summaryField?, contentField?, urlTemplate, mode: summary \| full }]`), `maxFollowersPerDomain` (null = deployment default), `uncappedFollowerDomains`. Enabling creates the actor key (#724). Read-only: `followerLimit` (refusals by a follower cap), `deploymentFollowerCaps` |
| `GET` / `DELETE` | `/api/v1/activitypub/followers[/:id]` | site-admin | Followers / remove one |
| `POST` | `/api/v1/activitypub/sync` | site-admin | Publish pending `Create` / `Update` / `Delete` now |
| `GET` | `/.well-known/webfinger?resource=acct:handle@host` | public | JRD pointing at the actor; `404` while disabled |
| `GET` | `/api/ap/actor`, `/api/ap/outbox[?page=]`, `/api/ap/followers`, `/api/ap/objects/:collection/:id` | public | `application/activity+json`; `404` while disabled |
| `POST` | `/api/ap/inbox` | HTTP Signature | Signed `Follow` / `Undo` / `Delete`; the signer must be the activity's actor. `401` otherwise, `413` over 256 KiB |
| `GET/POST` | `/api/v1/portal/email/unsubscribe?token=` | public | Member unsubscribe. `GET` only renders a confirmation form and changes nothing (mail scanners prefetch links); `POST` is the only mutation: RFC 8058 one-click (`List-Unsubscribe=One-Click` → `200`, empty) or the form (→ confirmation page) |
| `GET` | `/api/v1/portal/email/o?t=` | public | Open pixel (opt-in tracking) |
| `GET` | `/api/v1/portal/email/c?t=` | public | Click redirect to the signed URL only |

---

## 12. Firebase Sync

Sync content (`items`) to a Firebase target — Cloud Firestore or Realtime Database — in real time. All endpoints require **site-scoped admin**. Firebase credentials are **write-only** (supplied on create/update, encrypted at rest with `ENCRYPTION_KEY`, never returned). See [features/firebase-sync.md](../features/firebase-sync.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/firebase-sync/pipelines` | List sync pipelines for the active site |
| `POST` | `/api/v1/firebase-sync/pipelines` | Create a pipeline |
| `GET` | `/api/v1/firebase-sync/pipelines/:id` | Pipeline detail (credentials omitted) |
| `PATCH` | `/api/v1/firebase-sync/pipelines/:id` | Update config / rotate credentials |
| `DELETE` | `/api/v1/firebase-sync/pipelines/:id` | Delete pipeline (cascades its log) |
| `GET` | `/api/v1/firebase-sync/pipelines/:id/log` | Recent sync attempts |
| `POST` | `/api/v1/firebase-sync/pipelines/:id/backfill` | Push all matching items to Firebase now |

**Create a pipeline (Firestore):**
```bash
POST /api/v1/firebase-sync/pipelines
Content-Type: application/json
Authorization: Bearer <token>
X-Lumi-Site: <siteId>

{
  "name": "blog-to-firestore",
  "target": "firestore",
  "projectId": "my-firebase-project",
  "credentials": {
    "project_id": "my-firebase-project",
    "client_email": "svc@my-firebase-project.iam.gserviceaccount.com",
    "private_key": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
  },
  "collections": ["articles", "authors"],
  "targetPath": "content/{collection}",
  "syncOnCreate": true,
  "syncOnUpdate": true,
  "syncOnDelete": true
}
```

For `target: "rtdb"`, `credentials` is `{ "databaseUrl": "https://<project>.firebaseio.com", "secret": "<rtdb-secret>" }`.

**Response (201):**
```json
{
  "data": {
    "id": "V1StGXR8_Z5jdHi6B-myT",
    "name": "blog-to-firestore",
    "target": "firestore",
    "status": "active",
    "projectId": "my-firebase-project",
    "collections": ["articles", "authors"],
    "targetPath": "content/{collection}",
    "syncOnCreate": true,
    "syncOnUpdate": true,
    "syncOnDelete": true,
    "lastSyncAt": null,
    "lastSyncItemCount": null,
    "createdAt": "2026-06-17T00:00:00Z",
    "updatedAt": "2026-06-17T00:00:00Z"
  }
}
```

**Backfill response:**
```json
{ "data": { "scanned": 120, "pushed": 118, "failed": 2, "truncated": false } }
```

Error codes specific to this section: `ENCRYPTION_KEY_REQUIRED` (400 — `ENCRYPTION_KEY` not configured, cannot encrypt credentials), `VALIDATION_ERROR` (400 — body / credential shape does not match the selected `target`).

---

## 12a. Translation Memory

Reusable translations feeding the MT pipeline (TM → glossary → provider).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/tm` | List entries; filters `?source=&target=&entrySource=`; paginated `?limit=&offset=` → `{ data, meta: { total, limit, offset } }` |
| `POST` | `/api/v1/tm` | Upsert a TM entry |
| `PATCH` | `/api/v1/tm/:id` | Update `targetText`/`quality`/`context`/`source` |
| `DELETE` | `/api/v1/tm/:id` | Delete an entry |
| `POST` | `/api/v1/tm/lookup` | Fuzzy match (threshold default 75, shared `TM_DEFAULT_THRESHOLD`) |
| `POST` | `/api/v1/tm/translate` | Full pipeline (TM → glossary → MT provider) |

---

## 12b. Insights (Dashboards)

User-built dashboards of aggregate panels over collections. Panel queries are
executed safely: every referenced field must be in the collection's field
whitelist and the query is scoped to the active site — no user input reaches SQL
identifiers.

A panel query is a read of its collection and returns only what the caller could
read through `/items`: without `read` on the collection it answers
`403 { errors: [{ code: 'FORBIDDEN' }] }` (before saying whether the collection
exists), the rows are narrowed by the same row rule, and a field the permission
hides cannot be used as `field`, `groupBy`, `filter` key or `dateRange.field`
(`400 INVALID_FIELD`). A caller limited to some rows always reads the item store,
even for a panel on a materialized source. Creating, editing and deleting
dashboards and panels needs a role with Studio access (or an administrator),
else `403 FORBIDDEN`; listing, reading and the two query routes are open to every
principal of the site.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/dashboards` | List dashboards |
| `POST` | `/api/v1/dashboards` | Create dashboard `{ name, icon?, color?, note? }` |
| `GET` | `/api/v1/dashboards/:id` | Get dashboard |
| `PATCH` | `/api/v1/dashboards/:id` | Update dashboard |
| `DELETE` | `/api/v1/dashboards/:id` | Delete dashboard |
| `GET` | `/api/v1/dashboards/:id/panels` | List panels |
| `POST` | `/api/v1/dashboards/:id/panels` | Create panel `{ name, type, position, query }` |
| `PATCH` | `/api/v1/dashboards/:id/panels/:panelId` | Update panel (incl. `position` for layout) |
| `DELETE` | `/api/v1/dashboards/:id/panels/:panelId` | Delete panel |
| `POST` | `/api/v1/dashboards/:id/panels/:panelId/data` | Run a panel → `{ data, meta: { executedAt, rowCount, durationMs } }` |
| `POST` | `/api/v1/dashboards/:id/panels/preview` | Dry-run a `PanelQuery` (editor preview) |

`PanelQuery` (shared contract `@lumibase/contracts`): `{ collection, aggregate
(count|sum|avg|min|max), field?, groupBy?, filter? (condition rule), dateRange?,
limit? }`. `field` is required for non-`count` aggregates. A field outside the
collection whitelist returns `400 { errors: [{ code: 'INVALID_FIELD' }] }`.

### Experiments (A/B tests, #763)

Site admins only. An experiment splits a page's or an item's traffic between
arms; a winner is promoted only through an approval. See
[A/B experiments](../features/experiments.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET/POST` | `/api/v1/experiments` | List (`?status=`) / create `{ key, name, hypothesis?, subjectType, subjectId, goal, minSampleSize?, arms[] }`; `404 SUBJECT_NOT_FOUND`, `409 EXPERIMENT_KEY_TAKEN` |
| `GET/PATCH/DELETE` | `/api/v1/experiments/:id` | Detail with `report` / update (`arms` only while `draft`) / delete (not while `running`) |
| `POST` | `/api/v1/experiments/:id/start` | `draft`/`stopped` → `running`; `409 SUBJECT_BUSY`, `409 TOO_MANY_RUNNING` (5 per site) |
| `POST` | `/api/v1/experiments/:id/stop` | `running` → `stopped` |
| `GET` | `/api/v1/experiments/:id/report` | `{ experiment, report: { arms[], totals, sampleReached, recommendation }, daily[] }` |
| `POST` | `/api/v1/experiments/:id/promote` | `{ arm, rationale? }` → `202` with a parked `promoteExperimentWinner` approval; never promotes directly |
| `POST` | `/api/v1/experiment-events/:site_id` | Public beacon `{ events: [{ experiment, arm, kind, goal? }] }` (≤ 10), needs `X-Lumi-Consent: analytics` and `X-Lumi-Visitor`. Per visitor: one exposure, in the arm assignment gives them, and at most one conversion after it, which must carry the experiment's `goal`. Always `204`, except `400` for a conversion without `goal`, a missing or malformed `X-Lumi-Visitor`, or a malformed body |

Arms: 2–4, one `control` (no overrides). Per arm the report gives exposures,
conversions, `rate`, `uplift`, `z`, `pValue` (two-proportion z-test against
control) and `significant` (alpha 0.05, Bonferroni-corrected).

### Studio home dashboard layout

The widget grid of the Studio home page (`/dashboard`). A layout is
`{ version: 1, widgets: [{ id, type, x, y, w, h, title?, config? }] }` on a
12-column grid (`x + w ≤ 12`, at most 40 widgets, `config` ≤ 4 KB, unique
`id`s); `type` is a built-in widget name or `extension:<name>` for a `panel` UI
extension. An invalid layout returns `400 { errors: [{ code: 'VALIDATION' }] }`.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/dashboard/layout` | Effective layout for the caller → `{ data: { layout, source } }`, `source` one of `user`, `site`, `default` (`layout: null` means the built-in default). |
| `PUT` | `/api/v1/dashboard/layout` | Save the caller's own layout `{ layout }`. Needs a signed-in user (`403 USER_REQUIRED` for an API key). |
| `DELETE` | `/api/v1/dashboard/layout` | Drop the caller's layout; returns the effective layout it falls back to. |
| `GET` | `/api/v1/dashboard/layout/site-default` | The site default layout. Site admins only. |
| `PUT` | `/api/v1/dashboard/layout/site-default` | Set the site default `{ layout }`. Site admins only; audited as `dashboard_default_set`. |
| `DELETE` | `/api/v1/dashboard/layout/site-default` | Clear the site default. Site admins only; audited as `dashboard_default_cleared`. |

### Activation milestones

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/activation` | The active site's milestone funnel → `{ data: { siteId, milestones, reached, total } }`. Site admins only (`403 FORBIDDEN`). |

Each entry of `milestones` is `{ key, reachedAt, source, secondsSinceSiteCreated }` with `key` one of `site_created`, `item_published`, `delivery_request`, `agent_run`. Milestones are write-once and site-scoped. See [Activation milestones and usage telemetry](../operations/usage-telemetry.md).

---

## 12c. Git Integration (GitHub / GitLab)

Per-site connections to source repositories: track pull requests + CI, view/store
CI logs, post a content-validation status back, reconcile declarative intents
(GitOps), and run auto preview environments. Authenticated routes require site
admin and `ENCRYPTION_KEY` (tokens are stored encrypted, never returned).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/git` | List integrations for the site |
| `POST` | `/api/v1/integrations/git` | Create `{ provider (github\|gitlab), repoFullName, displayName, authMethod (app\|pat), token?, installationId? }` → 409 on duplicate `(provider, repo)` |
| `GET` | `/api/v1/integrations/git/:id` | Get one |
| `PATCH` | `/api/v1/integrations/git/:id` | Update display name / token / status / sync config |
| `DELETE` | `/api/v1/integrations/git/:id` | Disconnect (forgets token) |
| `POST` | `/api/v1/integrations/git/:id/rotate-secret` | Rotate the webhook secret |
| `GET` | `/api/v1/integrations/git/:id/oauth/authorize` | Returns `{ authorizeUrl }` (single-use cache state) |
| `GET` | `/api/v1/integrations/git/:id/pull-requests` | List cached PRs |
| `POST` | `/api/v1/integrations/git/:id/pull-requests/refresh` | Pull PRs live from the provider (upsert cache) |
| `GET` | `/api/v1/integrations/git/:id/pull-requests/:number/ci` | CI runs for the integration |
| `POST` | `/api/v1/integrations/git/:id/pull-requests/:number/validate` | Validate config + post `lumibase/content-validation` commit status |
| `GET` | `/api/v1/integrations/git/:id/ci-runs/:runId/logs` | Fetch + cache CI log (blob storage) |
| `POST` | `/api/v1/integrations/git/:id/gitops/sync` | Reconcile `lumibase/intents.json` into content intents (+ drift scan/reconcile); `lumibase/schema.json` becomes a pending schema approval (`data.schema`) |
| `POST` | `/api/v1/integrations/git/:id/gitops/schema/plan` | Dry run: diff + risk of `lumibase/schema.json` against the site (no writes) |
| `GET` | `/api/v1/integrations/git/:id/gitops/approvals` | Pending GitOps schema approvals (`?status=all` for history) |
| `POST` | `/api/v1/integrations/git/:id/gitops/approvals/:approvalId/decide` | Approve/reject a schema apply; `{ decision, reason?, confirmDestructive? }` — signed-in person only |
| `POST` | `/api/v1/integrations/git/:id/gitops/export` | Write back schema + intents + roles/policies as a PR on `lumibase/sync-<timestamp>`; `{ base?, draft? }` → `opened` / `updated` / `no_changes` |
| `GET` | `/api/v1/integrations/git/:id/provenance` | Provenance `?collection=&itemId=` — which commit/PR changed an item |

Public (no session; signature-verified or single-use state):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/git/oauth/:provider/callback` | OAuth code → token exchange (bound to cache state) |
| `POST` | `/api/v1/integrations/git/webhook/:provider/:siteId/:integrationId` | Webhook receiver — GitHub HMAC-SHA256 (`X-Hub-Signature-256`) / GitLab token (`X-Gitlab-Token`); idempotent by delivery id |

Preview environments are opt-in per integration (`sync_config.preview = true`):
on PR open/sync LumiBase seeds an ephemeral site (`${siteId}__pr-${number}`)
served at `/api/v1/deliver/page/${ephemeralSiteId}/...`; on close/merge it is
torn down. CI failure records an `agent_incident` (role `git-sync`) + a
`git_ci_failed` audit entry.

---

## 12d. Figma import (#758)

Site admin only. Turns a Figma frame into a block template (hidden collection
with mapped fields + display template). See
[Figma import](../features/figma-import.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/figma` | `{ hasToken }` |
| `PUT/DELETE` | `/api/v1/integrations/figma/token` | Store `{ token }` (encrypted site tool secret `FIGMA_TOKEN`, never returned) / remove it |
| `POST` | `/api/v1/integrations/figma/preview` | `{ url, collection?, label? }` → `{ collection, label, fields, displayTemplate, tokens, theme, warnings, source }`; no writes |
| `POST` | `/api/v1/integrations/figma/import` | `{ url, collection?, label?, addToBlocksField?: { collection, field } }` → `201`; `409 COLLECTION_EXISTS`, `404 BLOCKS_FIELD_NOT_FOUND`, `422 FIGMA_NO_FIELDS` |

Figma errors: `400 FIGMA_URL_INVALID`, `422 FIGMA_TOKEN_REJECTED` (also when no
token is stored), `404 FIGMA_NOT_FOUND`, `422 FIGMA_NOT_A_FRAME`,
`429 FIGMA_RATE_LIMITED`, `502 FIGMA_UNAVAILABLE`. Agent skills
`mapDesignTokens` (read-only) and `applyThemeOverrides` (governed, HITL) map the
preview's `tokens` to Studio theme overrides.

---

## 12e. Commerce adapters (#764)

Site admins connect Medusa or Shopify; products and promotions sync into the
`commerce_products` / `commerce_promotions` collections. See
[Commerce content](../features/commerce.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/commerce` | Providers with `connected`, `apiUrl` / `shopDomain` and `webhookUrl` (never a secret) |
| `PUT` | `/api/v1/integrations/commerce/:provider` | Connect `medusa` `{ apiUrl, apiKey, webhookSecret }` or `shopify` `{ shopDomain, accessToken, webhookSecret }`; credentials are checked first (`?verify=false` skips); `422 COMMERCE_CREDENTIALS_REJECTED`, `502 COMMERCE_UNREACHABLE` |
| `DELETE` | `/api/v1/integrations/commerce/:provider` | Disconnect |
| `POST` | `/api/v1/integrations/commerce/:provider/sync` | Full sync → `{ products, promotions, truncated }` (created / updated / deleted counts) |
| `POST` | `/api/v1/commerce-webhooks/:site_id/:provider` | **Public**, signed provider webhook (`X-Lumi-Signature` for Medusa, `X-Shopify-Hmac-Sha256` for Shopify); `401` bad signature, `404` not connected |

## 12f. Backend templates (catalog)

Each site's private template catalog (#902, epic #900). Site admins only;
scoped to the request's site. See [Backend templates](../features/backend-templates.md#catalog).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/backend-templates` | Site templates (`?limit=&offset=`), with `meta.total` |
| `GET` | `/api/v1/backend-templates/official` | Read-only official templates bundled with the CMS |
| `POST` | `/api/v1/backend-templates` | Create a draft `{ document }` (object or raw JSON text) → `201`; `409 CONFLICT` on a duplicate slug |
| `GET` | `/api/v1/backend-templates/:id` | One template by id or slug: draft, `draftRevision`, `validation`, revisions |
| `PATCH` | `/api/v1/backend-templates/:id` | Replace the draft `{ document, draftRevision }`; `409 DRAFT_CONFLICT` if it moved on |
| `POST` | `/api/v1/backend-templates/:id/validate` | `{ valid, digest }` or `{ valid: false, errors }` |
| `POST` | `/api/v1/backend-templates/:id/publish` | Publish an immutable revision (`{ draftRevision? }`) → `201`, or `200` for an identical retry; `409 IMMUTABLE_REVISION`; `422 INVALID_TEMPLATE` |
| `GET` | `/api/v1/backend-templates/:id/revisions/:version` | The published canonical document (export) |
| `POST` | `/api/v1/backend-templates/capture` | Draft from the site's own schema `{ collections, slug, displayName, templateVersion?, description?, seed? }` → `201`; `422 MISSING_DEPENDENCY` (with `missing`); `403` if seed items cannot be read |
| `POST` | `/api/v1/backend-templates/plans` | Preview an install (#903) `{ template: { source, sourceSiteId?, slug \| displayName, version, digest? }, targetSiteId, namespace?, seedMode? (none\|pack), seedPack? }` → `201` plan with `report`; `400 MISSING_INPUT` / `SITE_MISMATCH`; `409 AMBIGUOUS_TEMPLATE` / `NAME_CONFLICT`; `422 INCOMPATIBLE_RUNTIME` / `INVALID_TEMPLATE`. Writes no schema or content |
| `GET` | `/api/v1/backend-templates/plans/:planId` | Read a plan (target site only) |
| `POST` | `/api/v1/backend-templates/plans/:planId/verify` | Re-check expiry, target fingerprint and runtime; `409 STALE_PLAN` closes it |
| `POST` | `/api/v1/backend-templates/installations` | Apply a plan atomically (#904) `{ planId, idempotencyKey }` → `201`, or `200` (`meta.replayed`) for a retry; `409 STALE_PLAN` / `NAME_CONFLICT` / `IDEMPOTENCY_CONFLICT`; `403` if no longer site admin; `422 INCOMPATIBLE_RUNTIME` |
| `GET` | `/api/v1/backend-templates/installations/:installationId` | Read an installation (identity, digest, namespace, seed pack, baseline, resources) |

---

## 12g. Chat agent (Slack / generic webhook)

The Content Agent from a chat tool (#711). A message from a **linked** chat user
runs one Copilot turn (`POST /api/v1/ai/chat`) **as that LumiBase user**, with
their capabilities, autonomy level, approvals and audit trail. An approval is
decided as the linked user who clicks it. Admin routes need site admin and
`ENCRYPTION_KEY`; secrets are stored encrypted and never returned, except the
generated webhook secret, which appears once in the create (and rotate)
response. See [Chat agent](../features/chat-agent.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/chat-agent/integrations` | List integrations with their `endpoints` (no secrets) |
| `POST` | `/api/v1/chat-agent/integrations` | Install `{ provider (slack\|webhook), name, externalId?, signingSecret?, botToken? }`. Slack needs `externalId` (workspace `team_id`) and `signingSecret`; a webhook generates its secret → `201` with `signingSecret` once |
| `PATCH` | `/api/v1/chat-agent/integrations/:id` | Update `name`, `enabled`, `externalId`, `signingSecret`, `botToken` (`null` removes it) |
| `POST` | `/api/v1/chat-agent/integrations/:id/rotate-secret` | Webhook only: new `signingSecret` (shown once); the old one stops verifying |
| `DELETE` | `/api/v1/chat-agent/integrations/:id` | Uninstall (links and events are removed with it) |
| `GET` | `/api/v1/chat-agent/integrations/:id/links` | Linked chat users |
| `PUT` | `/api/v1/chat-agent/integrations/:id/links/:externalUserId` | Link `{ userId }` (must be a member of the site; `400` otherwise) |
| `DELETE` | `/api/v1/chat-agent/integrations/:id/links/:externalUserId` | Unlink |

Public (no session; signature-verified; the site and integration are in the path):

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/chat-agent/slack/:siteId/:integrationId/events` | Slack Events API: `url_verification`; `app_mention` → turn as the linked user, reply in the thread (`chat.postMessage`, bot token). Acks at once; idempotent by `event_id` |
| `POST` | `/api/v1/chat-agent/slack/:siteId/:integrationId/commands` | Slash command → ephemeral "Working on it…", answer via `response_url` |
| `POST` | `/api/v1/chat-agent/slack/:siteId/:integrationId/interactions` | Approve / Reject buttons → `POST /ai/approvals/:id/decide` as the clicking user's link |
| `POST` | `/api/v1/chat-agent/webhook/:siteId/:integrationId/messages` | `{ userId, text, threadId? }` → synchronous Copilot result (`+ threadId`). The same signed request sent again is `409 DUPLICATE_DELIVERY`; optional `X-Lumibase-Delivery` also dedupes a retry signed again |
| `POST` | `/api/v1/chat-agent/webhook/:siteId/:integrationId/approvals/:approvalId/decide` | `{ userId, decision: approved\|rejected }` → decided as the linked user. The caller states who decides, so this cannot approve a [human-only skill](../ai-skills.md) (`403 HUMAN_APPROVAL_REQUIRED`) |

Signatures: Slack `X-Slack-Signature: v0=hex(HMAC-SHA256(secret, "v0:" + ts + ":" + body))`
with `X-Slack-Request-Timestamp`; webhook `X-Lumibase-Signature: v1=hex(HMAC-SHA256(secret, ts + "." + body))`
with `X-Lumibase-Timestamp`. Both refuse a timestamp more than 300 s away.
Errors: `401 INVALID_SIGNATURE`, `403 WRONG_WORKSPACE` (Slack `team_id` differs),
`403 USER_NOT_LINKED` (webhook), `404 NOT_FOUND` (unknown, disabled, other-provider
or other-site integration), `500 SECRET_UNAVAILABLE`.
Every public chat-agent request first passes a per-client-IP limiter
(`LUMIBASE_CHAT_AGENT_RATE_LIMIT`, default 600 req/min, keyed by IP only): over it
the route answers `429 RATE_LIMITED` with `Retry-After` before the integration is
loaded or its secret decrypted (skipped when the client IP is unknown; per proxy address
behind an untrusted reverse proxy); a limiter outage follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`
(`503 RATE_LIMIT_UNAVAILABLE` when `true`). Rejected signatures are audited per
integration, reason and window (`LUMIBASE_CHAT_AGENT_AUDIT_WINDOW_SECONDS`, default
300): the first and then the 10th, 100th, … rejection write a
`chat_agent_signature_rejected` row with `metadata.rejection.count`; the metric
`lumibase_chat_agent_signature_rejections_total` has the exact total.

---

## 13. Delivery (Public)

No `Authorization` header needed. Permission applied via `public` role.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/deliver/page/:slug` | 1-roundtrip page hydration. `?locale=<code>&fallback=` flattens translatable fields of section items and adds a top-level `locale` key; the cache key and `ETag` use the resolved language chain; an unsupported locale is `400 LOCALE_NOT_SUPPORTED` with `no-store` |
| `GET` | `/api/v1/deliver/items/:collection` | Public item list |
| `GET` | `/api/v1/deliver/menu/:key` | Menu config |

**HTTP caching** (`GET /deliver/page/:site_id/:slug`): responses without
credentials are shared-cacheable so any CDN/proxy can absorb repeat reads.

| Request | Response headers |
|---------|------------------|
| No credentials (default) | `Cache-Control: public, s-maxage=60, stale-while-revalidate=300` · `ETag: W/"…"` · `Vary: X-Lumi-Site` |
| `Authorization` header present | `Cache-Control: private, no-store` (no shared `ETag`) |
| Page not found | `404` + `Cache-Control: no-store` |
| Identifier shape invalid (`site_id` / `slug`) | `404` + `Cache-Control: no-store` (identical body to a real miss — not `400`) |
| Client IP over `LUMIBASE_DELIVER_RATE_LIMIT` | `429` + `Retry-After` + `Cache-Control: no-store` |

Conditional requests: send `If-None-Match` with the last `ETag`; a match
returns `304 Not Modified` with an empty body and skips section hydration
entirely. The ETag is a site-level content fingerprint — any item write (or a
scheduled publish/unpublish taking effect) rotates it, so a stale 304 is never
served at the cost of a lower revalidation hit-rate.

Tunables (env): `LUMIBASE_DELIVER_SMAXAGE` (seconds, default `60`, `0`
disables public caching), `LUMIBASE_DELIVER_SWR` (seconds, default `300`),
`LUMIBASE_NEGATIVE_CACHE_TTL` (seconds, default `30`, `0` disables
tombstones), `LUMIBASE_DELIVER_RATE_LIMIT` (req/min/IP, default `1200`,
`0` disables). See [Caching — penetration](../features/caching.md).

**Personalisation** (#762): when the site has audiences, the page route
resolves one from `CF-IPCountry` / `X-Vercel-IP-Country` /
`CloudFront-Viewer-Country`, `?locale=`, `utm_*` and `X-Lumi-Attrs` (the last
two only with `X-Lumi-Consent: personalization`; `DNT` / `Sec-GPC` withdraw
it), applies that audience's published page and item variants, and returns
`personalisation: { audience, variants }` plus `X-Lumi-Variant: <key|_>`.
`Vary` then lists those headers, and the edge key, app-cache key and `ETag`
include the audience. With `X-Lumi-Consent: analytics` one exposure is
counted per day, slug and audience. See
[Personalisation](../features/personalisation.md).

| Method | Path | Description |
|--------|------|-------------|
| `GET/POST` | `/api/v1/personalisation/audiences` | List / create audiences (site admin); `409 AUDIENCE_EXISTS` |
| `PATCH/DELETE` | `/api/v1/personalisation/audiences/:id` | Update / delete (its variants are deleted too) |
| `GET/POST` | `/api/v1/personalisation/variants` | List (`?subjectType=&subjectId=&audienceId=`) / create `{ subjectType, subjectId, audienceId, overrides, status? }`; `404 SUBJECT_NOT_FOUND` / `AUDIENCE_NOT_FOUND`, `409 VARIANT_EXISTS`, `413 OVERRIDES_TOO_LARGE` |
| `PATCH/DELETE` | `/api/v1/personalisation/variants/:id` | `{ overrides?, status? }` / delete |
| `GET` | `/api/v1/personalisation/exposures` | Daily exposure counts per slug and audience (`?from=&to=`, ≤ 366 days) with `meta.totals` |

**A/B experiments** (#763): with running experiments that touch the page, a
visitor sending `X-Lumi-Visitor` and `X-Lumi-Consent: analytics` is assigned
an arm deterministically and gets that arm's content, with
`experiments: [{ key, arm }]` and `X-Lumi-Experiments: key=arm,…`. Without
them the visitor gets `control` and is not listed. `Vary` adds
`X-Lumi-Visitor`; the edge key (`__exp=`), app-cache key and `ETag` include
the assigned arms, never the visitor id. See
[A/B experiments](../features/experiments.md).

---

## 14. Utility endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/utils/health` | Health check (DB, cache, storage, search, queue) |
| `GET` | `/api/v1/utils/version` | API version info |
| `POST` | `/api/v1/utils/render-template` | Render a display template server-side. Needs a signed-in user or an API key |
| `POST` | `/api/v1/utils/revalidate` | Send cache tags `{ tags }` to the revalidation targets of the site. Site admins only |
| `POST` | `/api/v1/utils/jsonata/test` | Evaluate JSONata expression |
| `GET` | `/api/v1/metrics` | Prometheus metrics (Docker mode only) |
| `GET` | `/api/v1/openapi.json` | Live OpenAPI 3.1 document for the caller's site and permissions — `404` until enabled |
| `GET` | `/api/v1/openapi/config` | Read the live OpenAPI switch (site admin) |
| `PUT` | `/api/v1/openapi/config` | `{ enabled, realms }` — enable it and choose realms (site admin, audited) |

The live OpenAPI document is described in [Live OpenAPI document](live-openapi.md).

**Health response:**
```json
{
  "data": {
    "status": "healthy",
    "checks": {
      "database": "ok",
      "cache": "ok",
      "storage": "ok",
      "search": "ok",
      "queue": "ok"
    },
    "version": "1.0.0",
    "runtime": "cloudflare"
  }
}
```

---

## 15. Rate limits

| Scope | Limit |
|-------|-------|
| Auth endpoints | 30 req/min per IP |
| Items write | 600 req/min per user |
| Items read | 6,000 req/min per user |
| File upload | 100 req/min per user |
| Realtime connections | 50 concurrent per site |
| AI Chat | 60 req/min per user |
| AI routes (`/api/v1/ai/*`), before auth | 300 req/min per client IP per site (`LUMIBASE_AI_IP_RATE_LIMIT`) |

Rate limit headers:
```
X-RateLimit-Limit: 600
X-RateLimit-Remaining: 598
X-RateLimit-Reset: 1749254460
```

---

## 16. Versioning

Breaking changes get a new path prefix (`/api/v2`). The previous version is maintained for at least 12 months.

Send `X-Lumi-API-Version: 1` to pin to a specific API version. Default is the latest stable.


## Change Feed (`/api/v1/cdc` — spec cdc-extension-integration)

Mounted on the authenticated `api` app BEFORE the ClickHouse CDC control-plane router. Frontend-realm tokens are rejected on every route (ADR-011).

| Method | Path | Guard | Description |
|---|---|---|---|
| GET | `/cdc/events` | capability `cdc:subscribe` (admin implies) | Keyset-paginated change events. Query: `cursor`, `collections` (CSV), `operations` (CSV), `limit` (≤500), `wait` (long-poll seconds ≤25 — holds an empty first read until an event arrives). Returns `{ data, meta: { nextCursor, hasMore } }`. Envelope `type` is `<resource>.<operation>` (`items.*` content, `collections.*`/`fields.*` schema, `settings.*` site settings with secrets redacted). 400 malformed cursor; 410 `CURSOR_EXPIRED` + `earliestCursor` past retention. |
| GET | `/cdc/stream` | capability `cdc:subscribe` (admin implies) | The same feed over Server-Sent Events. Query: `cursor` (or header `Last-Event-ID`), `from` (`earliest`\|`now`), `collections` (CSV), `operations` (CSV), `payload` (`snapshot`\|`reference`), `heartbeat` (seconds, 5–60). Events: `change` (data = envelope, SSE `id` = its cursor), `end` after five minutes (reconnect), `error`. At-least-once; resume with the last id. 400 malformed cursor; 410 `CURSOR_EXPIRED` + `earliestCursor` before the stream opens. |
| GET/POST | `/cdc/subscriptions` | site admin | List (with per-subscription lag) / create (max 50 per site → 403; duplicate name → 409; `kind=webhook` requires a webhook **with a secret** → 400). |
| GET/PATCH/DELETE | `/cdc/subscriptions/:id` | site admin | Detail / update filters + pause/resume (invalid transition → 409) / delete (audited). |
| POST | `/cdc/subscriptions/:id/ack` | capability `cdc:subscribe` | Commit a pull checkpoint. Forward-only — rewind → 409 `ACK_REGRESSION`. Other kinds → 409 `ACK_NOT_ALLOWED`. |
| POST | `/cdc/subscriptions/:id/replay` | site admin | Rewind inside retention (`{cursor}` xor `{occurred_after}`); resets dead/stale → active. Audited. |
| POST | `/cdc/subscriptions/:id/dispatch` | site admin | On-demand dispatch (no-queue fallback). 202. |
| GET | `/cdc/subscriptions/:id/deliveries` | site admin | Delivery-attempt history, newest first (`limit`, `page`; `meta.total`). |

Webhook deliveries are signed: `X-LumiBase-Signature: t=<unix>,v1=<hmac_sha256_hex>` over `` `${t}.${rawBody}` `` — see `docs/en/features/cdc-change-feed.md` for the verify snippet and envelope reference.
