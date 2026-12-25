---
sourceLang: en
version: 9
lastUpdated: 2026-12-18T20:52:31.834Z
contentHash: b903954b62126cdb
codeVerified: 2026-12-18T20:52:31.834Z
codeVerifiedHash: b903954b62126cdb
codeVerifiedClaims: 62
---

# Social Login for Members (Google, Apple, GitHub and any OIDC / OAuth 2.0 provider)

> **Audience:** operators who want their site's public members (the
> `frontend` / subscriber realm) to sign in with Google, Apple, GitHub or any
> other OpenID Connect / OAuth 2.0 provider (Microsoft, Facebook, LINE, Zalo,
> a company IdP…), and frontend developers wiring the flow into a website or
> app.
>
> **TL;DR:** configure a provider per site in **Settings → Social login**,
> register the shown callback URL at the provider, list your frontend's
> redirect URIs, then run a PKCE flow: `start` → provider → our callback →
> your redirect URI with a one-time `code` → `exchange` for a session (or, when
> the account has a second factor, the same `mfa_required` challenge as a
> password sign-in). Social login always issues a **subscriber** session (`aud: frontend`), never Studio
> access. A provider that is not built in is added by **configuration only**
> (§3, "Generic providers") — no code, no deploy.

Module: `apps/cms/src/modules/social-auth/routes.ts` · tables
`lumibase_user_identities` and `lumibase_social_auth_providers` (migration
`packages/database/drizzle/0033_social_login_identities.sql`).

---

## 1. How it works

```
frontend                     LumiBase CMS                        provider
   │ POST /auth/social/google/start                                  │
   │   { redirectUri, codeChallenge, state } ──►  state + nonce +     │
   │                                              server PKCE saved   │
   │ ◄── { authorizationUrl }                                         │
   │ browser ─────────────────────────────────────────────────────────►│
   │                                 ◄── GET/POST callback?code&state ─│
   │                                     token exchange (PKCE, secret) │
   │                                     ID token verified (JWKS) or   │
   │                                     GitHub /user + /user/emails   │
   │ ◄── 303 redirectUri?code=<one-time>&state=<yours>                 │
   │ POST /auth/social/exchange { code, codeVerifier } ──►             │
   │ ◄── { token, refreshToken, user }  (aud: frontend, sid set)       │
   │   or { status: "mfa_required", challengeToken, expiresIn, methods }│
   │ POST /auth/verify-totp | /auth/passkey/verify | /auth/verify-email-otp
   │ ◄── { token, refreshToken, user }  (amr: ["fed", <factor>])       │
```

- **Two PKCE pairs.** The CMS holds its own verifier for the provider token
  call; your frontend holds a second verifier and must present it to redeem
  the one-time code. A code lifted from a URL, or a flow an attacker started
  and pushed onto someone else's browser, cannot be redeemed.
- **State and nonce** are random, server-side, single use, and expire after
  10 minutes; the one-time result code expires after 2 minutes. Single use is
  enforced by an atomic claim on the runtime counter (Redis `INCR`, the
  in-process counter, or the per-site Durable Object on Workers): only the
  first redemption wins. If no atomic claim can be made — no Durable Object
  binding, or a cache outage — the redemption fails closed and the user
  starts the sign-in again.
- **No tokens in URLs.** The redirect back to your site carries only the
  one-time `code`, your `state`, and `intent` (or `error`).
- **Google / Apple:** the ID token is verified with `jose` against the
  provider's JWKS — signature, `iss`, `aud` (your client id), expiry — and its
  `nonce` must match the one we sent.
- **GitHub** has no ID token: the CMS reads `/user` (stable numeric id) and
  `/user/emails`, and only the **primary** address counts, and only as
  verified when GitHub says `verified: true`.
- **Apple** answers with `response_mode=form_post` (an HTML form POST to the
  callback), and its client secret is a short-lived ES256 JWT the CMS signs
  per exchange with your `.p8` key. Apple sends the user's **name only on the
  first authorization**; the CMS stores it then, and a returning Apple user
  keeps that name. A provider never overwrites a name the member already has.
- The session is minted by the same code path as password login, so it has a
  `sid` (shows up in **Active sessions**), a refresh token and the refresh
  cookie, and `amr: ["fed"]` — or `amr: ["fed", <factor>]` after a second
  factor (§2a).

## 2. Accounts and linking

Identities live in `lumibase_user_identities` — one row per
`(issuer, subject)`, e.g. Google account `1234`, pointing at one LumiBase
account. On `exchange`:

| Situation | Result |
|---|---|
| The provider identity is already linked | Sign in that account (it must be `active`). |
| Same, but the account has Studio access on **this** site (or is the bootstrap admin) | `403 SOCIAL_SIGN_IN_NOT_ALLOWED` — a staff account signs in at `/auth/login`, where its second factor is challenged. Its linked identity still signs it in on sites where it is a member only. |
| New identity, **no** account with this email | Create an `active` account with the site's `subscriber` role, link the identity. Requires a provider-verified email. |
| New identity, an account with this email exists, the provider is a **built-in** one (Google, Apple, GitHub) and verified the email, the account verified its own address, and the account is a member-only account | Link automatically, then sign in. If the account has a second factor, nothing is linked until it is verified (§2a). |
| Same, but the provider is a **generic** (site-configured) one, or the account's address is vouched for only by generic identities (no password, every linked identity from a generic provider) | `409 LINK_REQUIRES_SIGN_IN` — a site admin controls what a generic provider asserts (`email_verified`, `trustEmail`), so it never links into an existing account on its own: sign in, then link. |
| Same, but the provider did not verify the email | `403 SOCIAL_EMAIL_UNVERIFIED` |
| Same, but the account has not verified its address (`invited`) | `409 LINK_REQUIRES_VERIFIED_ACCOUNT` |
| Same, but the account has Studio access on any site (or is the bootstrap admin) | `409 LINK_REQUIRES_SIGN_IN` — sign in normally, then link from the account. |
| The provider shared no email | `422 SOCIAL_EMAIL_MISSING` |
| The account was removed from this site by a site admin or SCIM | `403 MEMBERSHIP_REMOVED` — a login never re-creates the membership; a site admin has to add the member back. |
| New identity from a generic provider configured `emailOptional` (it releases no verified address, e.g. Zalo) | Create an account without an address (an undeliverable placeholder); it is never matched or linked by email. |

Email matching follows the instance email-identity mode
(`apps/cms/src/modules/email-identity/service.ts`): in `root` mode an alias
matches its root mailbox, in `exact` mode only the same address matches.

**Sign in, then link.** A signed-in member links a provider with
`POST /me/identities/{provider}/link` and `POST /me/identities/complete` (same
PKCE flow, `intent=link`). The provider email does not have to match — the
member proved control of both. An identity already linked to someone else is
refused with `409 IDENTITY_ALREADY_LINKED`. One account may hold several
identities (Google, LINE, a company IdP…), each linked once. On a **guest
(anonymous) account**, completing a link upgrades the account in place — see
[Anonymous accounts](anonymous-accounts.md). A member with a second factor
proves it again when starting the link (§2a).

### 2a. Second factor

A provider assertion proves control of a mailbox or provider account — a first
factor, like a password. It never replaces a second factor the account has
enrolled (`apps/cms/src/modules/social-auth/second-factor.ts`):

- **Staff first.** An account with Studio access on the site (or the
  bootstrap admin) is refused with `403 SOCIAL_SIGN_IN_NOT_ALLOWED` before
  any challenge: it signs in at `/auth/login`. The challenge below is for
  member accounts only.
- **Sign-in.** When the account has a verified TOTP or any passkey, or the
  site's `auth.frontendMfa.mode` is `required`, `exchange` answers exactly
  what `/auth/login` answers after a correct password:
  `{ data: { status: "mfa_required", challengeToken, expiresIn: 300, methods } }`
  — no token, no refresh cookie. The challenge token is the password flow's
  (5 minutes, single use, same verify endpoints and rate limits) and carries
  `firstFactor: "fed"`, so the session opened by `POST /auth/verify-totp`
  (code or recovery code), `POST /auth/passkey/verify` or
  `POST /auth/verify-email-otp` has `amr: ["fed","totp"]`,
  `["fed","webauthn"]` or `["fed","otp"]` and `tfaVerified: true`.
- **Methods offered:** `totp` when TOTP is enrolled (recovery codes go to the
  same endpoint); `webauthn` when the site has frontend passkeys on and the
  account has a passkey for this site; `email_otp` only for an account with
  nothing enrolled on a site that requires a factor. An enrolled factor is
  asked for whatever the site mode. A factor that cannot be presented here
  (for example a Studio-only passkey) answers `401 MFA_REQUIRED` — sign in
  with the password instead.
- **Automatic link.** When the matching account has a factor, the identity is
  not written at `exchange`; it is attached only after the factor is
  verified. An abandoned or failed challenge links nothing.
- **Linking from the account.** With a factor enrolled,
  `POST /me/identities/{provider}/link` also takes a fresh proof:
  `code` (TOTP), `recoveryCode`, or `passkey: { ceremonyId, response }` from
  `POST /me/identities/passkey-options`. Without it the answer is
  `401 SECOND_FACTOR_REQUIRED` with `methods`; a wrong code `401 INVALID_CODE`.
  `complete` refuses a flow started without a proof while the account now has
  a factor (`403 STEP_UP_REQUIRED`).
- **No new oracle.** The challenge, like the password one, is only ever
  returned after a valid first factor — here a verified provider assertion
  redeemed with the client's PKCE verifier.
- Accounts without a factor, on sites that do not require one, see no change.


**Unlink.** `DELETE /me/identities/{id}` removes a linked provider, but never
the last way into the account: with no password and no other identity it
answers `409 LAST_LOGIN_METHOD`. Identities that came from an external JWT
issuer (backfilled from `users.external_id`) are listed as `external` and
cannot be unlinked here (`409 IDENTITY_MANAGED_EXTERNALLY`).

## 3. Provider setup

In Studio open **Settings → Social login**. Each provider card shows the
**callback URL** to register at the provider; it has the form
`{LUMIBASE_PUBLIC_URL}/api/v1/auth/social/callback/{siteId}/{provider}` (the
request origin is used when `LUMIBASE_PUBLIC_URL` is not set — set it behind a
proxy so the URL is stable). Secrets are encrypted with the deployment's
`ENCRYPTION_KEY` (the same KeyProvider vault as TOTP seeds) and are write-only:
the page shows whether one is stored, never its value. Saving a secret without
`ENCRYPTION_KEY` is refused with `503 ENCRYPTION_NOT_CONFIGURED`.

### Google

1. Google Cloud Console → **APIs & Services → OAuth consent screen**: set it up
   (scopes `openid`, `email`, `profile`).
2. **Credentials → Create credentials → OAuth client ID → Web application**.
3. Add the callback URL from Studio under **Authorized redirect URIs**.
4. Paste the **Client ID** and **Client secret** into the Google card.

### Apple

1. Apple Developer → **Identifiers → App IDs**: enable *Sign in with Apple* on
   your primary App ID.
2. **Identifiers → Services IDs**: create one (this is the **client id**),
   enable *Sign in with Apple*, add your domain and the callback URL from
   Studio as a **Return URL**.
3. **Keys**: create a key with *Sign in with Apple*, download the `.p8` file
   (it can be downloaded once) and note its **Key ID**.
4. In the Apple card enter the Services ID, your **Team ID**, the Key ID, and
   paste the full `.p8` file contents (`-----BEGIN PRIVATE KEY-----…`).

Apple does not document PKCE for web sign-in, so the CMS does not send a
challenge to Apple; the code is bound by the client-secret JWT, `state` and
the ID-token `nonce`. Private relay addresses
(`…@privaterelay.appleid.com`) are verified addresses and are used as the
account email.

### GitHub

1. GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. **Authorization callback URL**: the callback URL from Studio.
3. Generate a client secret; paste the **Client ID** and secret into the
   GitHub card.

### Generic OIDC / OAuth 2.0 providers (no code)

Any other provider is added by configuration: `PUT
/api/v1/admin/social-providers/{id}` with an id of your choice (a lowercase
slug, `^[a-z][a-z0-9-]{1,31}$`, not a built-in or reserved name). Module:
`apps/cms/src/modules/social-auth/generic.ts`; presets in `generic-presets.ts`.

```json
{
  "enabled": true,
  "displayName": "Acme SSO",
  "clientId": "acme-client",
  "clientSecretRef": "env:LUMIBASE_OAUTH_ACME",
  "allowedRedirectUris": ["https://www.example.com/auth/callback"],
  "config": {
    "kind": "oidc",
    "discoveryUrl": "https://idp.acme.example/.well-known/openid-configuration",
    "scopes": ["openid", "email", "profile"],
    "claims": { "subject": "sub", "email": "email", "emailVerified": "email_verified", "picture": "picture" },
    "pkce": true,
    "trustEmail": false
  }
}
```

| Field | Meaning |
|---|---|
| `config.kind` | `oidc` (the ID token is verified) or `oauth2` (no ID token; the userinfo endpoint is the profile). |
| `config.issuer` / `config.discoveryUrl` | OIDC issuer; derived from a discovery URL ending in `/.well-known/openid-configuration`. The discovery document must name the same issuer (checked on cached reads too). For `oauth2`, `issuer` is the canonical id of the provider. A multi-tenant issuer may contain `{tenantid}` (Microsoft `common`): it is replaced by the token's `tid`. Identities are stored under `<issuer>#lumibase:<siteId>:<providerId>`, so a generic provider can never assert a built-in's or another site's identity, even by naming the same issuer. Responses (discovery, token, userinfo) are capped at 1 MiB. |
| `config.authorizationEndpoint`, `tokenEndpoint`, `userinfoEndpoint`, `jwksUri` | Explicit endpoints; they win over discovered ones. All `https`, not on private, loopback or metadata addresses; re-checked against DNS at call time; redirects are not followed. |
| `config.scopes` | Requested scopes (`openid` is required for `oidc`). |
| `config.claims` | Claim mapping, dot paths allowed: `subject` (default `sub`), `email`, `emailVerified`, `name`, `givenName`, `familyName`, `picture` (e.g. `picture.data.url`). `null` turns a claim off. |
| `config.pkce` | S256 PKCE, **on** by default. |
| `config.tokenAuthMethod` | `client_secret_post` (default), `client_secret_basic`, `client_secret_header` (+ `tokenSecretHeader`), or `none` (public client, PKCE required). `clientIdParam` renames `client_id` (Zalo: `app_id`). |
| `config.userinfoAuth` | `bearer` (default), `header` or `query` (+ `userinfoTokenParam`). `useUserinfo` also reads it for `oidc`; its `sub` is required and must equal the ID token's. |
| `config.idTokenAlgs` | Accepted ID-token algorithms, default `RS256`, `ES256`. `none` is never accepted; `HS256` (MAC keyed with the client secret) only when listed. `exp`, `iat` and `sub` are required. |
| `config.trustEmail` | **Off by default.** An address counts as verified only when the mapped `email_verified` claim says so; turn this on only for a provider that releases verified addresses only. |
| `config.emailOptional` | The provider releases no (verified) address: accounts are created without one and never linked by email. |
| `config.authorizationParams` | Extra authorization parameters (`prompt`…); never `state`, `nonce`, `redirect_uri`, `code_challenge`, `scope` or the client id. |
| `clientSecret` / `clientSecretRef` | The secret is sealed like the built-ins' (write-only), **or** referenced as `env:LUMIBASE_OAUTH_<NAME>` and read from the deployment environment at sign-in. Only that prefix is accepted, so a reference can never point at another server secret. A reference is bound to sites: it resolves only when the companion variable `LUMIBASE_OAUTH_<NAME>_SITES` lists the site id (comma-separated) or is `*` (every site, single-tenant deployments); otherwise sign-in fails closed with `SOCIAL_PROVIDER_KEY_UNAVAILABLE`. Without it, one site's admin could name another site's variable and receive its secret at their own token endpoint. |
| `preset` | Start from a preset; your fields override it. |

**Presets** (`GET /api/v1/admin/social-providers/presets`):

| Preset | Kind | Notes |
|---|---|---|
| `microsoft` | `oidc` | Multi-tenant `common` endpoint, issuer `https://login.microsoftonline.com/{tenantid}/v2.0`. No `email_verified` claim. |
| `facebook` | `oauth2` | Facebook Login + Graph `/me`; picture from `picture.data.url`. No `email_verified` flag. |
| `line` | `oidc` | LINE Login v2.1; channel ID / channel secret; `ES256` or `HS256` ID tokens. No `email_verified` claim. |
| `zalo` | `oauth2` | `app_id`, secret in the `secret_key` header, token in the `access_token` userinfo header; no email (`emailOptional`). |

No preset turns `trustEmail` on: Microsoft, Facebook and LINE addresses are
unverified (no automatic linking, no sign-up on the address) until an admin
who checked the provider's guarantee does. Register the callback URL
(`…/callback/{siteId}/{id}`) at the provider like for a built-in.

### Redirect URIs (all providers)

List every URI your frontend will ask to return to, one per line. Matching is
**exact** (scheme, host, port, path, query) — no prefixes, no wildcards.
`https://` is required except for `http://localhost` during development;
custom schemes such as `myapp://oauth` are allowed for native apps. A
`redirectUri` not on the list is refused with `400 REDIRECT_URI_NOT_ALLOWED`
before the provider is contacted, so the callback can never be used as an
open redirect. A provider cannot be enabled without at least one entry and its
secret (`400 PROVIDER_INCOMPLETE`).

## 4. Frontend integration

```ts
const site = 'site_abc';
const api = 'https://cms.example.com/api/v1';

// 1. PKCE pair, kept in sessionStorage across the redirect.
const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
sessionStorage.setItem('lb_pkce', verifier);

// 2. Start.
const start = await fetch(`${api}/auth/social/google/start`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Lumi-Site': site },
  body: JSON.stringify({ redirectUri: 'https://www.example.com/auth/callback', codeChallenge: challenge, state: 'my-csrf' }),
}).then((r) => r.json());
location.href = start.data.authorizationUrl;

// 3. On https://www.example.com/auth/callback?code=…&state=my-csrf
const params = new URLSearchParams(location.search);
if (params.get('error')) showError(params.get('error'));
const session = await fetch(`${api}/auth/social/exchange`, {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json', 'X-Lumi-Site': site },
  body: JSON.stringify({ code: params.get('code'), codeVerifier: sessionStorage.getItem('lb_pkce') }),
}).then((r) => r.json());
// session.data → { token, refreshToken, refreshTokenExpiresAt, user }
// or, for an account with a second factor (§2a):
// session.data → { status: 'mfa_required', challengeToken, expiresIn, methods }
// → finish it exactly as after a password, e.g. POST /auth/verify-totp
//   { challengeToken, code }.
```

With `@lumibase/sdk`, `lumi.auth.startSocialSignIn(provider, input)` and
`lumi.auth.exchangeSocialCode({ code, codeVerifier })` do steps 2 and 3;
`exchangeSocialCode` resolves with the same result as `login` — a session or
an `mfa_required` challenge — and adopts the session only in the first case.

Check that the returned `state` equals the one you sent. `GET
/auth/social/providers` lists which providers are enabled, for rendering
buttons.

## 5. API reference

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/v1/auth/social/providers` | public | Enabled providers (`[{ provider, kind, displayName }]`). |
| `POST /api/v1/auth/social/{provider}/start` | public, rate-limited | `{ redirectUri, codeChallenge, codeChallengeMethod?: "S256", state? }` → `{ authorizationUrl, expiresIn }`. |
| `GET` / `POST /api/v1/auth/social/callback/{siteId}/{provider}` | provider | Callback (`POST` = Apple `form_post`). Redirects `303` to `redirectUri`. |
| `POST /api/v1/auth/social/exchange` | public, rate-limited | `{ code, codeVerifier }` → session or `mfa_required` challenge (same shapes as `/auth/login`). |
| `GET /api/v1/me/identities` | session | `{ identities: [{ id, provider, issuer, emailAtLink, createdAt, unlinkable }], hasPassword }`. |
| `POST /api/v1/me/identities/{provider}/link` | session | Same body as `start`, plus `code` / `recoveryCode` / `passkey` when a second factor is enrolled; `intent=link`. |
| `POST /api/v1/me/identities/passkey-options` | session | Passkey step-up ceremony for `link` → `{ ceremonyId, options }`. |
| `POST /api/v1/me/identities/complete` | session | `{ code, codeVerifier }` → `{ status: "linked" \| "already_linked", identity }`; on a guest account also `session` (the upgrade rotates the session, see anonymous accounts). |
| `DELETE /api/v1/me/identities/{id}` | session | Unlink (not the last login method). |
| `GET /api/v1/admin/social-providers` | site admin | Provider configs (secrets reported as `hasClientSecret` / `hasApplePrivateKey`, references by name) + `callbackUri`; built-ins first, then generic providers. |
| `GET /api/v1/admin/social-providers/presets` | site admin | Generic provider presets. |
| `PUT /api/v1/admin/social-providers/{provider}` | site admin | `{ enabled?, clientId, clientSecret?, clientSecretRef?, appleTeamId?, appleKeyId?, applePrivateKey?, allowedRedirectUris, displayName?, preset?, config? }` (the last three for generic providers). |
| `DELETE /api/v1/admin/social-providers/{provider}` | site admin | Remove the configuration. |

Errors on the redirect come back as `?error=<CODE>`: `SOCIAL_CANCELLED`,
`SOCIAL_PROVIDER_ERROR`, `SOCIAL_CODE_REJECTED`, `SOCIAL_ID_TOKEN_INVALID`,
`SOCIAL_PROVIDER_NOT_CONFIGURED`. Errors on `exchange` / `complete` use the
standard `{ errors: [{ code, message }] }` body: `SOCIAL_CODE_INVALID`,
`SOCIAL_PKCE_MISMATCH`, `MFA_REQUIRED`, `SECOND_FACTOR_REQUIRED`,
`INVALID_CODE`, `STEP_UP_REQUIRED`, plus the linking codes in §2.

## 6. Multi-tenancy

- **Isolated per site:** provider configuration (`lumibase_social_auth_providers`,
  RLS `site_isolation`), the redirect allow-list, the encrypted secrets (bound to
  site + provider by AAD, so a row copied to another site does not decrypt),
  the flow state and one-time codes (cache keys carry the site id and the record
  is checked against the request's site), rate-limit counters, and the
  membership/role a login produces.
- **Shared, by design:** `lumibase_user_identities`, like `lumibase_users`, is
  identity-global — a Google account is the same person on every site. Signing
  in on site B with an identity first used on site A adds a `subscriber`
  membership on B; it never carries A's role over. A membership a site admin
  or SCIM removed is recorded in `lumibase_user_site_removals` and is not
  re-created by a later login (`403 MEMBERSHIP_REMOVED`); a login also never
  changes the role of an existing membership.
- **Verified by:** the two-site route test (a state or code from site A is
  refused on site B) and the AAD test in
  `apps/cms/src/modules/social-auth/__tests__/config-service.test.ts`.

## 7. Audit events

`social_login`, `social_account_created`, `social_login_mfa_required` (the
exchange answered with a challenge, or `refused: true`),
`social_identity_linked` (`automatic: true|false`), `social_identity_unlinked`,
`anonymous_account_upgraded` (`method: "social"`), `social_login_failed`
(with a `reason` code), `social_provider_configured` (changed field **names**
only) and `social_provider_deleted`. No token, code or secret is written to the
audit log.
