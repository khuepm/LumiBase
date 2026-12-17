---
sourceLang: en
version: 6
lastUpdated: 2026-12-15T06:53:44.993Z
contentHash: 227d74c062d31bb4
codeVerified: 2026-12-15T06:53:44.993Z
codeVerifiedHash: 227d74c062d31bb4
codeVerifiedClaims: 72
---

# End-user authentication in the SDK

> **Package:** `@lumibase/sdk` · tracking issue [#1248](https://github.com/khuepm/LumiBase/issues/1248)
>
> `createAuthClient` signs your app's users in with every method the CMS
> serves, keeps the session, refreshes it, keeps browser tabs in step, and
> verifies tokens on your server. No UI is included.

| Import | What it gives you | Runs on |
|--------|-------------------|---------|
| `@lumibase/sdk` (or `@lumibase/sdk/auth`) | `createAuthClient`, storage adapters, `AuthError`, `verifyAccessToken` | browser, Node ≥ 18, Workers, Edge, Deno, Bun |
| `@lumibase/sdk/server` | `verifyAccessToken`, `JwksCache` only | anywhere with WebCrypto |
| `@lumibase/sdk/oidc` | `createOidcClient`: hosted login through any OIDC provider (code flow + PKCE) — see [Hosted login](./oidc.md) | browser, React Native / Expo |
| `@lumibase/sdk/react` | `AuthProvider`, `useAuth`, `useSession`, `useUser`; `OidcProvider`, `useOidc`, `<SignIn/>`, `<SignUp/>`, `<UserButton/>`, `<OrganizationSwitcher/>` | React ≥ 18 (optional peer) |
| `@lumibase/sdk/next` | `createAuthMiddleware`, `createServerAuthClient`, `getUser`, `safeNextPath` | Next.js ≥ 14 App Router (optional peer) |

The core has no dependencies; React and Next.js are only loaded through their
own subpaths. Source: `packages/sdk/src/auth/client.ts`,
`packages/sdk/src/auth/verify.ts`, `packages/sdk/src/react.ts`,
`packages/sdk/src/next.ts`.

## Quickstart: web

```ts
import { createAuthClient, createLumiClient } from '@lumibase/sdk'

export const auth = createAuthClient({ url: 'https://cms.example.com', siteId: 'my-site' })

// REST calls run as the signed-in user; the token is refreshed when needed.
export const lumi = createLumiClient({ url: 'https://cms.example.com', siteId: 'my-site', token: '', fetcher: auth.fetch })

auth.onAuthStateChange((event, session) => {
  // INITIAL_SESSION, SIGNED_IN, TOKEN_REFRESHED, USER_UPDATED, SIGNED_OUT — from any tab
})

const result = await auth.signIn.password({ email, password })
if (result.status === 'mfa_required') {
  // result.challenge.methods: 'totp' | 'webauthn' | 'email_otp'
  await auth.mfa.verifyTotp({ challengeToken: result.challenge.challengeToken, code })
}

await auth.signOut()
```

`auth.fetch` adds the bearer and `X-Lumi-Site` only to requests for the CMS
origin, never to other origins. The compiled version of this snippet is
`packages/sdk/examples/auth-web.ts`.

## Sign-in methods

Every method resolves `{ status: 'signed_in', session }` or
`{ status: 'mfa_required', challenge }` and, on success, stores the session and
emits `SIGNED_IN`.

| Method | SDK call | CMS route | The site needs |
|--------|----------|-----------|----------------|
| Password | `auth.signIn.password({ email, password })` | `POST /api/v1/auth/login` | — |
| Email code | `auth.signIn.emailOtp.request({ email })`, then `.verify({ email, code })` | `POST /api/v1/auth/otp/request`, `POST /api/v1/auth/otp/verify` | `auth.frontendMfa` with `passwordless: true` |
| Magic link | `auth.signIn.magicLink.request({ email, redirectUrl })`, then `.verify()` on the landing page | `POST /api/v1/auth/magic-link/request`, `POST /api/v1/auth/magic-link/verify` | `passwordless: true`; `redirectUrl` on one of `auth.frontendMfa.origins` |
| Social | `auth.signIn.social.start({ provider, redirectUri })`, then `.callback()` on `redirectUri` | `POST /api/v1/auth/social/:provider/start`, `POST /api/v1/auth/social/exchange` | the provider enabled, `redirectUri` in its allow-list |
| Passkey | `auth.signIn.passkey()` | `POST /api/v1/auth/passkey/options`, `POST /api/v1/auth/passkey/verify` | `auth.frontendMfa` with `passkeys: true` and its `origins` |

- **Social** keeps a PKCE verifier and a random `state` in the session storage
  between `start` and `callback`, checks the `state` that comes back (a forged
  or replayed callback fails with `SOCIAL_STATE_MISMATCH`) and redeems the
  one-time code with the verifier. `start` navigates to the provider in a
  browser; pass `redirect: false` to get `authorizationUrl` instead.
  `auth.signIn.social.providers()` lists what the site enabled.
- **Passkeys** use `navigator.credentials`. Off the browser they fail with
  `WEBAUTHN_UNSUPPORTED`, unless you pass a `webauthn` adapter
  (`{ get(options), create(options) }` over the JSON forms) — that is how a
  native app plugs in its platform passkey API. The passkey ceremonies are
  covered by unit tests with a stubbed authenticator; they have **not been
  verified against a real authenticator** in this release.
- **Realm.** On a site with its own identity pool, `realm: 'frontend' | 'studio'`
  (per call or on `createAuthClient`) picks which accounts a sign-in addresses.
  Passwordless passkey sign-in defaults to `frontend`.

New sign-in methods are added under `auth.signIn.*`. Hosted login through an
OIDC provider is a separate client, `createOidcClient` — see
[Hosted login (OIDC + PKCE)](./oidc.md).

## Second factor

When `signIn.*` answers `mfa_required`, finish with one of:

| Factor | SDK call | CMS route |
|--------|----------|-----------|
| Authenticator app | `auth.mfa.verifyTotp({ challengeToken, code })` | `POST /api/v1/auth/verify-totp` |
| Recovery code | `auth.mfa.verifyRecoveryCode({ challengeToken, recoveryCode })` | `POST /api/v1/auth/verify-totp` |
| Passkey | `auth.mfa.verifyPasskey({ challengeToken })` | `POST /api/v1/auth/passkey/options`, `POST /api/v1/auth/passkey/verify` |
| Email code | `auth.mfa.sendEmailCode({ challengeToken })`, then `auth.mfa.verifyEmailCode({ challengeToken, code })` | `POST /api/v1/auth/email-otp/send`, `POST /api/v1/auth/verify-email-otp` |

A challenge is **single-use**: any attempt spends it, a wrong code included.
On `INVALID_CODE`, call `signIn.*` again for a new challenge. End users get a
second factor only on sites that set `auth.frontendMfa` (`mode` other than
`off`); otherwise the CMS answers `MFA_NOT_SUPPORTED`.

## Enrolling and removing factors

All of these need a session and re-ask for the password.

| Task | SDK call | CMS route |
|------|----------|-----------|
| TOTP status | `auth.mfa.totp.status()` | `GET /api/v1/me/tfa` |
| Start TOTP | `auth.mfa.totp.enroll({ password })` → `{ secret, otpauthUrl }` | `POST /api/v1/me/tfa/setup` |
| Confirm TOTP | `auth.mfa.totp.confirm({ secret, code })` → `{ recoveryCodes }` | `POST /api/v1/me/tfa/confirm` |
| Turn TOTP off | `auth.mfa.totp.disable({ password, code \| recoveryCode })` | `DELETE /api/v1/me/tfa` |
| New recovery codes | `auth.mfa.recoveryCodes.regenerate({ password, code })` | `POST /api/v1/me/tfa/recovery-codes` |
| List passkeys | `auth.mfa.passkeys.list()` | `GET /api/v1/me/passkeys` |
| Add a passkey | `auth.mfa.passkeys.register({ password, name? })` | `POST /api/v1/me/passkeys/registration-options`, `POST /api/v1/me/passkeys` |
| Rename / remove | `auth.mfa.passkeys.rename(id, name)`, `auth.mfa.passkeys.remove(id, { password })` | `PATCH /api/v1/me/passkeys/:id`, `DELETE /api/v1/me/passkeys/:id` |

What the client does with the session afterwards follows the CMS: confirming a
first factor signs out the account's other sessions and upgrades this one (the
client adopts the new pair, `USER_UPDATED`); turning TOTP off, or removing the
last passkey (`signedOut: true`), ends every session including this one, so the
client signs out locally.

## Password, email and account

| Task | SDK call | CMS route |
|------|----------|-----------|
| Sign up | `auth.signUp({ email, password, firstName?, lastName? })` | `POST /api/v1/auth/register` |
| Verify email | `auth.email.verify({ token })` | `POST /api/v1/auth/verify-email` |
| Resend verification | `auth.email.resendVerification({ email })` | `POST /api/v1/auth/resend-verification` |
| Forgot / reset | `auth.password.forgot({ email })`, `auth.password.reset({ token, password })` | `POST /api/v1/auth/forgot-password`, `POST /api/v1/auth/reset-password` |
| Change password | `auth.password.change({ currentPassword, newPassword })` | `POST /api/v1/me/change-password` |
| Password rules | `auth.password.policy()` | `GET /api/v1/auth/password-policy` |
| Who am I | `auth.getUser()` | `GET /api/v1/auth/me` |
| Sign out | `auth.signOut({ scope: 'local' \| 'global' \| 'others' })` | `POST /api/v1/auth/logout`, `DELETE /api/v1/me/sessions` |

Sign-up answers the same whether or not the address has an account, and the
user signs in only after verifying. Changing the password signs out every
session, this one included. `signOut()` drops the local session first, then
revokes the latest refresh token in shared storage (one another tab rotated to
counts), giving up after 5 s; it signs you out even when the server cannot be
reached.

## Sessions: storage, refresh, tabs

**Storage.** `storage` takes any `{ getItem, setItem, removeItem }` (sync or
async). Defaults: `browserStorage()` (`localStorage`) in a browser,
`memoryStorage()` elsewhere. On a server, create one client per request (or
use `@lumibase/sdk/next`, which stores the session in an httpOnly cookie). In a
SPA the refresh token is readable by any script that can read `localStorage` —
keep third-party scripts out, or keep the session on a server.

**Refresh.** The access token is refreshed 60 s before it expires
(`refreshMarginSeconds`) when you ask for it (`getSession`, `getAccessToken`,
`auth.fetch`), on a timer in browsers (`autoRefresh`), and once after a `401`
that means the session expired (never after a wrong password or code).
Refresh tokens rotate on every use, and the CMS revokes the whole session when
a rotated token is presented again. So:

- one refresh at a time per client — concurrent callers share it;
- one at a time across tabs — Web Locks where available; after taking the lock
  the client re-reads storage and adopts a session another tab already rotated
  instead of refreshing again;
- a refused refresh checks storage once more before signing out, so losing a
  race to another tab never ends the session;
- a refresh still in flight when the user signs out (or in as someone else)
  does not bring the old session back: the pair it produced is revoked.

**Tabs.** Sign-in, refresh and sign-out reach the other tabs through
`BroadcastChannel`, or `storage` events where it is missing. On by default in
a browser only: Node, Bun and Deno share one `BroadcastChannel` per process, so
on a server per-request clients would share one user's session — leave
`crossTab` off there. Pass `crossTab: false` to opt out in a browser.

**Clock skew.** Expiry is judged on the server's clock: the client learns the
offset from each new token's `iat`, so a device clock that is minutes off
neither refreshes in a loop nor sends expired tokens.

**Events.** `onAuthStateChange((event, session) => …)` fires
`INITIAL_SESSION` once the stored session is loaded, then `SIGNED_IN`,
`TOKEN_REFRESHED`, `USER_UPDATED` and `SIGNED_OUT`. `getState()` and
`subscribe()` give the same state synchronously (the React hooks use them).

**Errors.** Every failure is an `AuthError` (a `LumiError`): `code` is the
server's code (`INVALID_CREDENTIALS`, `INVALID_CODE`, `RATE_LIMITED`, …) or
one of the client's own (`NETWORK_ERROR`, `NO_SESSION`,
`WEBAUTHN_UNSUPPORTED`, `WEBAUTHN_CANCELLED`, `SOCIAL_STATE_MISMATCH`,
`MAGIC_LINK_MISSING`, `INVALID_RESPONSE`); `status` is `0` when no answer came.

## Quickstart: Next.js

The session lives in one httpOnly cookie on your app's domain; client
JavaScript never sees the refresh token. About 30 lines of integration code
for password sign-in (the full example, which compiles in CI, is
`packages/sdk/examples/nextjs-password/`):

```ts
// middleware.ts (or proxy.ts)
import { createAuthMiddleware } from '@lumibase/sdk/next'
export default createAuthMiddleware({
  url: process.env.LUMIBASE_URL!, siteId: process.env.LUMIBASE_SITE_ID!,
  isProtected: (req) => req.nextUrl.pathname.startsWith('/account'), // others pass through
})
export const config = { matcher: ['/((?!_next/|favicon.ico).*)'] }
```

```ts
// app/sign-in/actions.ts
'use server'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { createServerAuthClient, safeNextPath } from '@lumibase/sdk/next'

export async function signIn(form: FormData) {
  const jar = await cookies()
  const auth = createServerAuthClient({ url: process.env.LUMIBASE_URL!, siteId: process.env.LUMIBASE_SITE_ID!, cookies: jar })
  const result = await auth.signIn
    .password({ email: String(form.get('email')), password: String(form.get('password')) })
    .catch(() => null)
  if (!result) redirect('/sign-in?error=credentials')
  if (result.status === 'mfa_required') {
    jar.set('lumibase-mfa', result.challenge.challengeToken, { httpOnly: true, secure: true, sameSite: 'lax', path: '/sign-in', maxAge: result.challenge.expiresIn })
    redirect('/sign-in/mfa')
  }
  redirect(safeNextPath(form.get('next'), '/account'))
}
```

```tsx
// app/account/page.tsx
import { getUser } from '@lumibase/sdk/next'
export default async function Account() {
  const user = await getUser({ url: process.env.LUMIBASE_URL!, siteId: process.env.LUMIBASE_SITE_ID! })
  return <p>Signed in as {user?.email}</p>
}
```

- The middleware refreshes an expiring session and writes the new cookie on
  both the response and the current request, so server components in the same
  request see it. Parallel requests carrying the same refresh token share one
  refresh — per server instance. Keep the `matcher` to page requests.
- `next` comes from the query string, so redirect only through
  `safeNextPath(next, fallback)`: it keeps paths on your app and refuses
  absolute and protocol-relative URLs (an open redirect otherwise). The MFA
  challenge goes in a short-lived httpOnly cookie, not in the URL.
- `getUser` never refreshes (server components cannot write cookies). Without
  `verify` it asks the CMS (`GET /api/v1/auth/me`); with
  `verify: { issuer, audience, jwksUrl }` it checks the token locally.
- Google sign-in works the same way from a route handler
  (`auth.signIn.social.start({ provider: 'google', redirectUri, redirect: false })`,
  then `redirect(authorizationUrl)`; `callback(request.url)` on the return
  route). It is covered by unit tests against a mocked CMS only and has **not
  been verified against Google** (that needs real OAuth credentials).
  Passkeys run in the browser, not in a server action.

## React

```tsx
import { AuthProvider, useAuth } from '@lumibase/sdk/react'

<AuthProvider client={auth}><App /></AuthProvider>

function Header() {
  const { status, user, auth } = useAuth() // 'loading' | 'signed_in' | 'signed_out'
  if (status !== 'signed_in') return <a href="/sign-in">Sign in</a>
  return <button onClick={() => auth.signOut()}>{user?.email}</button>
}
```

`useSession()` and `useUser()` are shortcuts. The hooks hold no auth logic;
they read the client with `useSyncExternalStore`, so every component and every
tab sees the same session. On the server they render `loading`.

Prebuilt, unstyled components (`<SignIn/>`, `<SignUp/>`, `<UserButton/>`,
`<OrganizationSwitcher/>`) work with this client in `mode="embedded"` and with
the OIDC client by default: see [Hosted login](./oidc.md#components).

## Verifying tokens on your server

```ts
import { verifyAccessToken, TokenVerificationError } from '@lumibase/sdk/server'

const claims = await verifyAccessToken(token, {
  issuer: 'https://cms.example.com',            // the CMS's LUMIBASE_PUBLIC_URL origin
  audience: 'frontend',                          // end users; 'studio' for staff
  jwksUrl: 'https://cms.example.com/.well-known/jwks.json',
})
// claims.userId, claims.siteId, claims.roles, claims.sid, claims.amr …
```

- WebCrypto only — no Node built-ins — so it runs in Node, Workers and Edge.
- The algorithm is pinned (default `ES256`, what the CMS signs). `none` and
  every `HS*` are refused, even if you list them, so a public key can never be
  used as an HMAC secret.
- Keys are cached per JWKS URL by `kid` (bounded: 8 URLs, 16 keys each). An
  unknown `kid` refetches the set once, at most every 30 s, so tokens with
  random `kid`s cannot flood the CMS.
- `iss`, `aud`, `exp` (required), `nbf` and `iat` are checked with 30 s of
  clock skew by default, capped at 5 minutes. Failures throw
  `TokenVerificationError` with a `code` (`TOKEN_EXPIRED`,
  `TOKEN_AUDIENCE_INVALID`, `TOKEN_KID_UNKNOWN`, …).
- A token without a `kid` is refused (`TOKEN_MALFORMED`): the CMS always
  names the signing key.
- Local verification proves who signed the token and that it has not
  expired; it cannot see a sign-out, a password change or a revoked session
  until the token's `exp`. End-user access tokens live `FRONTEND_SESSION_TTL`,
  **30 days by default** — shorten it on the CMS (the client's refresh keeps
  users signed in), or ask the CMS (`GET /api/v1/auth/me`), which checks the
  session on every call, wherever a signed-out user must lose access at once.

The CMS publishes keys only when ES256 session signing is on:
`TOKEN_SIGNING_KEY_<id>` (an EC P-256 JWK) and `TOKEN_SIGNING_ACTIVE_KEY_ID`,
with `LUMIBASE_PUBLIC_URL` as the issuer. Until then sessions are HS256,
`/.well-known/jwks.json` answers 404 (`JWKS_UNAVAILABLE`), and the way to check
a token is to ask the CMS (`GET /api/v1/auth/me`).

## Mobile apps (OIDC + PKCE)

With an OIDC provider, use `createOidcClient` and the system auth session:
see [Quickstart: React Native / Expo](./oidc.md#quickstart-react-native--expo).
Against the CMS's own sign-in routes, a native app uses the same API:

- Use `createAuthClient` with a storage adapter over the platform's secure
  store (Keychain / Keystore, e.g. Expo SecureStore) — never plain
  `AsyncStorage` for the refresh token — and `crossTab: false`.
- Social sign-in follows RFC 8252: open `authorizationUrl` in the system
  browser (`ASWebAuthenticationSession` on iOS, Custom Tabs on Android), never
  an embedded WebView; use a claimed HTTPS link (universal / app link) as
  `redirectUri` and add it to the provider's allow-list; pass the URL the app
  is opened with to `auth.signIn.social.callback(url)`. PKCE and `state` are
  handled by the SDK.
- Passkeys: pass a `webauthn` adapter that calls the platform passkey API and
  returns the JSON forms.
- Keep one client per session: `createAuthClient` and `createOidcClient`
  keep separate sessions under separate storage keys.

## Not served by the CMS yet

The SDK only calls routes that exist. Not available today:

- hosted login for end users (an OIDC authorization / token endpoint pair) —
  planned, not in this release. Until then `createOidcClient` signs users in
  through an external OIDC provider ([Hosted login](./oidc.md));
- enrolling email codes as a per-user factor: email codes are a site policy
  (`auth.frontendMfa.emailOtp`), not something a user turns on;
- changing the account's email address.

## The older `auth()` plugin

`createLumiClient(…).with(auth())` (see
[JavaScript SDK](./javascript.md#end-user-sign-in-via-auth)) is still there
and unchanged: it adds the raw calls and leaves storage and refresh to you.
Use one or the other for a session — two refreshers holding the same rotating
refresh token would race, and the CMS revokes the session on the loser's
attempt.
