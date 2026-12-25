---
sourceLang: en
version: 3
lastUpdated: 2026-12-15T06:46:44.075Z
contentHash: bc308cb91c73f70d
codeVerified: 2026-12-15T06:46:44.075Z
codeVerifiedHash: bc308cb91c73f70d
codeVerifiedClaims: 14
---

# Hosted login (OIDC + PKCE) and prebuilt components

> **Package:** `@lumibase/sdk` · tracking issue [#1248](https://github.com/khuepm/LumiBase/issues/1248)
>
> `createOidcClient` signs your app's users in through the hosted login page
> of any OpenID Connect provider, with the authorization code flow and PKCE.
> `<SignIn/>`, `<SignUp/>`, `<UserButton/>` and `<OrganizationSwitcher/>` put
> that flow (or embedded forms) on screen.

| Import | What it gives you | Runs on |
|--------|-------------------|---------|
| `@lumibase/sdk/oidc` | `createOidcClient`, `OidcError`, storage adapters, `JwksCache` | browser, React Native / Expo, Node ≥ 18 (tests, scripts) |
| `@lumibase/sdk/react` | `OidcProvider`, `useOidc`, `OidcCallback`, `SignIn`, `SignUp`, `UserButton`, `OrganizationSwitcher`, `authThemeCss`, `readOrganizations` | React ≥ 18 (optional peer) |

The CMS does not serve an OIDC provider for end users yet (see
[End-user authentication](./auth.md#not-served-by-the-cms-yet)), so the issuer
is your identity provider. The embedded forms talk to the CMS through
`createAuthClient` instead. Source: `packages/sdk/src/auth/oidc.ts`,
`packages/sdk/src/react/components.ts`, `packages/sdk/src/react/oidc.ts`;
compiled examples: `packages/sdk/examples/oidc-spa.ts`,
`packages/sdk/examples/oidc-react.tsx`,
`packages/sdk/examples/oidc-react-native.ts`.

## What the client checks

- **Discovery.** Metadata comes from `<issuer>/.well-known/openid-configuration`
  (or the `metadata` option). Its `issuer` must equal yours exactly, and every
  endpoint must be `https` (`http` is allowed only to `localhost`, `127.0.0.1`
  or `[::1]`, for local development; `allowInsecureHttp` lifts that).
- **Code flow + PKCE S256 only.** No implicit or hybrid flow: a callback with
  tokens in the URL fragment is refused. A provider that lists
  `code_challenge_methods_supported` without `S256` is refused.
- **`state` and `nonce`.** Random per attempt, stored until the callback,
  single-use, and valid for 10 minutes. A callback whose `state` was not issued
  here (or was used already) fails with `OIDC_STATE_MISMATCH`.
- **`iss` in the response (RFC 9207).** Must equal the issuer when present,
  and must be present when the provider advertises
  `authorization_response_iss_parameter_supported`.
- **ID token.** Verified with the provider's JWKS through `verifyAccessToken`,
  with the same bounded, rate-limited key cache: asymmetric algorithms only
  (`none` and `HS*` are never accepted; default: what the provider lists in
  `id_token_signing_alg_values_supported`, else `RS256`; pin with
  `idTokenAlgorithms`), `iss`, `aud` contains your client id, `azp` when there
  are several audiences, `exp`/`iat`/`nbf` with 120 s of clock skew (capped at
  300 s), `nonce`, and `at_hash` when present. The token must carry a `kid`.

## Register your app at the provider

- A **public client** (single-page or native app): no client secret.
- Grant type authorization code, PKCE required.
- Redirect URI(s): e.g. `https://app.example.com/callback`, or
  `myapp://callback` for a native app. Post-logout redirect URI if you use
  `signOut()` with RP-initiated logout.
- For refresh tokens, allow `offline_access` (the client asks for it
  automatically when the provider lists it in `scopes_supported`), and turn on
  refresh-token rotation if the provider offers it. A refresh token is a
  long-lived credential in the browser: with some providers an
  `offline_access` token also outlives the provider's login session and its
  logout, and only revocation (which `signOut()` does) ends it. Pass `scope`
  without `offline_access` if you do not want one.

## Quickstart: web SPA

```ts
import { createOidcClient } from '@lumibase/sdk/oidc'

export const oidc = createOidcClient({
  issuer: 'https://login.example.com',
  clientId: 'my-spa',
  redirectUri: `${location.origin}/callback`,
  postLogoutRedirectUri: `${location.origin}/`,
  // Only these origins get the access token from oidc.fetch.
  resourceOrigins: ['https://api.example.com'],
})

// Sign-in button: to the hosted login page.
await oidc.signIn({ returnTo: location.pathname })

// On /callback: checks state, iss, PKCE and the ID token, then stores the session.
if (oidc.isRedirectCallback()) {
  const { returnTo } = await oidc.handleRedirectCallback()
  history.replaceState(null, '', returnTo ?? '/')
}

oidc.onAuthStateChange((event, session) => console.log(event, session?.claims.email))
const items = await oidc.fetch('https://api.example.com/items').then((r) => r.json())
await oidc.signOut() // drop, revoke, then the provider's logout page
```

`signUp()` is `signIn()` with `prompt=create`, sent only when the provider
lists `create` in `prompt_values_supported` (or does not list prompts at all).
The session is kept in `localStorage` by default; pass `storage` to change
that. Any script running on your origin can read it, refresh token included,
so an XSS bug hands the session over: keep a strict Content Security Policy
and no untrusted third-party scripts, or pass a memory storage (the user then
signs in again on each page load).

## Quickstart: React

```tsx
import { createOidcClient } from '@lumibase/sdk/oidc'
import {
  authThemeCss, OidcCallback, OidcProvider, OrganizationSwitcher, SignIn, SignUp, UserButton, useOidc,
} from '@lumibase/sdk/react'

const oidc = createOidcClient({ issuer, clientId, redirectUri: `${location.origin}/callback` })

function Header() {
  const { status } = useOidc()
  return status === 'signed_in'
    ? <><OrganizationSwitcher /><UserButton /></>
    : <><SignIn returnTo="/dashboard" /><SignUp /></>
}

export function App() {
  return (
    <OidcProvider client={oidc}>
      <style>{authThemeCss}</style>
      {location.pathname === '/callback' ? <OidcCallback /> : <Header />}
    </OidcProvider>
  )
}
```

`<OidcCallback/>` redeems the code once, even under React StrictMode, then
calls `onSignedIn(session, returnTo)` or, by default,
`location.replace(returnTo)` when `returnTo` is a path (or URL) on this origin,
else `/`. `onSignedIn` gets `returnTo` exactly as the app passed it to
`signIn()`; if that value can come from a query string, check it before you
navigate. On failure it shows the error and a "Try again" button.

## Quickstart: Next.js (App Router)

The session lives in the browser, so the OIDC client belongs in a client
component. Server components do not see it; call your API with `oidc.fetch`
and verify the token there.

```tsx
// app/providers.tsx
'use client'
import { useState, type ReactNode } from 'react'
import { createOidcClient } from '@lumibase/sdk/oidc'
import { OidcProvider } from '@lumibase/sdk/react'

export function Providers({ children }: { children: ReactNode }) {
  // Created once per browser tab. On the server it holds no session and does no I/O.
  const [oidc] = useState(() =>
    createOidcClient({
      issuer: process.env.NEXT_PUBLIC_OIDC_ISSUER!,
      clientId: process.env.NEXT_PUBLIC_OIDC_CLIENT_ID!,
      redirectUri: `${process.env.NEXT_PUBLIC_APP_URL}/callback`,
      postLogoutRedirectUri: `${process.env.NEXT_PUBLIC_APP_URL}/`,
    }),
  )
  return <OidcProvider client={oidc}>{children}</OidcProvider>
}

// app/callback/page.tsx
'use client'
import { useRouter } from 'next/navigation'
import { OidcCallback } from '@lumibase/sdk/react'

export default function Callback() {
  const router = useRouter()
  // returnTo is what the app passed to signIn(): keep it to a path on this app.
  const safe = (to: string | null) => (to && to.startsWith('/') && !/^\/[\/\\]/.test(to) ? to : '/')
  return <OidcCallback onSignedIn={(_session, returnTo) => router.replace(safe(returnTo))} />
}
```

Wrap `app/layout.tsx`'s body in `<Providers>` and use `<SignIn/>` and
`<UserButton/>` in any client component. On the server `useOidc()` reports
`loading`; the session appears after hydration.

In a route handler, check the access token your API receives. If the provider
issues JWT access tokens, `verifyAccessToken` from `@lumibase/sdk/server`
works with its issuer, your API's audience and its JWKS URL; opaque tokens
need the provider's introspection endpoint. For an httpOnly-cookie session
signed in against the CMS itself, use the Next.js helpers in
[End-user authentication](./auth.md#quickstart-nextjs) instead. A server-side
(confidential client) OIDC flow is not included.

## Quickstart: React Native / Expo

```ts
import * as WebBrowser from 'expo-web-browser'
import * as SecureStore from 'expo-secure-store'
import { install } from 'react-native-quick-crypto'
import { createOidcClient, type OidcOpenUrl } from '@lumibase/sdk/oidc'

install() // crypto.getRandomValues and crypto.subtle on globalThis

const openUrl: OidcOpenUrl = async (url, { kind, returnUrl }) => {
  const result = await WebBrowser.openAuthSessionAsync(url, returnUrl)
  if (kind === 'sign_out') return undefined
  // Hand the redirect URL back: the client finishes the sign-in itself.
  return result.type === 'success' && result.url ? result.url : null // null = cancelled
}

export const oidc = createOidcClient({
  issuer: 'https://login.example.com',
  clientId: 'my-app',
  redirectUri: 'myapp://callback',
  postLogoutRedirectUri: 'myapp://signed-out',
  storage: {
    getItem: (k) => SecureStore.getItemAsync(k),
    setItem: (k, v) => SecureStore.setItemAsync(k, v),
    removeItem: (k) => SecureStore.deleteItemAsync(k),
  },
  openUrl,
})

const result = await oidc.signIn() // 'signed_in' | 'cancelled'
```

- **System browser, not a WebView** (RFC 8252): `openAuthSessionAsync` uses
  `ASWebAuthenticationSession` on iOS and Custom Tabs on Android.
- **Redirect:** register the scheme (`myapp`) in `app.json` and the exact
  redirect URI at the provider. A claimed HTTPS link (universal / app link) is
  stronger than a custom scheme where your provider supports it.
- **Secure storage:** keep the session in Keychain / Keystore
  (`expo-secure-store`), never plain `AsyncStorage`. The stored session holds
  the ID token and is usually 2–4 KB; check your store's value-size limit. The
  default key `lumibase.oidc.<clientId>` uses only letters, digits, `.`, `_`
  and `-`, as SecureStore requires — keep your `clientId` in that set or pass
  `storageKey`.
- **Crypto:** the client needs `crypto.getRandomValues` and `crypto.subtle`
  (to verify the ID token). `react-native-quick-crypto` provides both and needs
  a development build (not Expo Go). The `crypto` option can supply random
  bytes and hashing separately; ID-token verification still uses
  `crypto.subtle`.
- **Refresh:** a timer refreshes ahead of expiry while the app runs (on by
  default in a browser and React Native); `getSession()` refreshes on demand
  after the app resumes. There is no cross-tab sync in a native app.

## Components

All four read the client from `<OidcProvider>` / `<AuthProvider>` or from the
`oidc` / `auth` props.

| Component | Default (OIDC client available) | `mode="embedded"` (auth client) |
|-----------|-------------------------------|---------------------------------|
| `<SignIn/>` | "Sign in" button → hosted login (`autoRedirect` to go at once; `returnTo`, `signInOptions`) | Email + password form, then a TOTP or email-code step when the account needs one |
| `<SignUp/>` | "Create account" button → hosted sign-up (`prompt=create`) | Name, email, password form; announces "check your email" |
| `<UserButton/>` | Avatar (picture or initials) and name; menu with your `menuItems` and "Sign out". Nothing when signed out | Same, from the CMS session |
| `<OrganizationSwitcher/>` | Active organization; a select when the token lists several. Switching signs in again with `organization=<id>` (`organizationParam`), or calls `onSwitch` | Same, from the CMS access token's claims, with `onSwitch` |

- **Organizations** are read from token claims by common conventions: a list
  in `organizations` or `orgs` (ids, `{ id, name }` objects, or an id → name
  map) and the active one in `org_id` / `organization_id` / `org` (with
  `org_name` / `organization_name`). Map other shapes with `getOrganizations`.
  No organization claim → nothing (or `fallback`); one organization, or no way
  to switch → plain text. It never renders an empty list.
- **Accessibility.** Every field has a `<label>`, errors are announced
  (`role="alert"`) and linked to the fields (`aria-describedby`), focus moves
  to the first field of each step, and `<UserButton/>` follows the WAI-ARIA
  menu button pattern: Enter / Space / ArrowDown open on the first item,
  ArrowUp on the last, arrows and Home / End move, Escape closes and returns
  focus, Tab closes. The DOM tests run axe-core on every state.
- **Embedded MFA.** A second-factor challenge is single-use: after a wrong
  code the form returns to the first step and says so.
- **Labels.** Pass `labels` (any subset of `AuthLabels`) to translate or
  reword the text.
- **Styling.** Unstyled by default: semantic HTML, `lb-auth-*` class names,
  a `data-lb-auth` attribute, no inline styles. `authThemeCss` is an optional
  theme driven by CSS variables (`--lb-auth-primary`, `--lb-auth-text`,
  `--lb-auth-bg`, `--lb-auth-border`, `--lb-auth-radius`, `--lb-auth-gap`, …)
  with a dark-mode variant. No UI dependency besides React.

## Sessions, refresh and sign-out

- **Refresh** behaves like `createAuthClient`: one refresh at a time; across
  tabs a Web Lock, then a storage re-read that adopts a rotation another tab
  already made; a refused refresh (`invalid_grant`) re-checks storage before
  signing out; a refresh that lands after a sign-out has its new refresh token
  revoked; failed timer refreshes back off from 2 s to 60 s. Cross-tab sync
  (BroadcastChannel, `storage`-event fallback) is on only in a browser.
- **Expiry** is judged from `expires_in` on this device's clock. Without a
  refresh token the session ends with its access token.
- A refreshed ID token is verified again and must name the same `sub`.
- **`signOut()`** takes the refresh lock, re-reads storage (another tab may
  have rotated the refresh token), drops the local session, revokes the latest
  refresh token (RFC 7009, when the provider has a `revocation_endpoint`;
  it waits at most 5 s), then, when the provider advertises
  `end_session_endpoint`, opens RP-initiated logout with
  `id_token_hint`, `client_id`, `post_logout_redirect_uri` and `state`. It
  resolves with that URL (or `null`). `revoke: false` and
  `endProviderSession: false` skip either step.
- **`getUser()`** calls the provider's UserInfo endpoint and refuses an answer
  whose `sub` is not the ID token's (`OIDC_USERINFO_MISMATCH`).
- **`getClaims()`** returns the verified ID-token claims.

## Errors

Every failure is an `OidcError` (an `AuthError`, so a `LumiError`) with a
stable `code`. The provider's own `error` / `error_description` are in
`providerError` / `providerErrorDescription`; an ID-token rejection names the
verifier's code in `reason` (`TOKEN_AUDIENCE_INVALID`, `TOKEN_EXPIRED`,
`TOKEN_ALG_NOT_ALLOWED`, `TOKEN_AT_HASH_INVALID`, …).

| `code` | When |
|--------|------|
| `OIDC_DISCOVERY_FAILED` / `OIDC_DISCOVERY_INVALID` | Discovery unreachable, or metadata unusable (insecure endpoint, no code flow, no asymmetric ID-token algorithm) |
| `OIDC_ISSUER_MISMATCH` | The discovery document names another issuer |
| `OIDC_PKCE_UNSUPPORTED` | The provider does not offer PKCE with S256 |
| `OIDC_STATE_MISMATCH` | Callback not started here, already used, or older than 10 minutes |
| `OIDC_ISS_MISMATCH` / `OIDC_ISS_MISSING` | RFC 9207 check failed |
| `OIDC_AUTHORIZATION_ERROR` | The provider answered with `error` (e.g. `access_denied`) |
| `OIDC_TOKEN_ERROR` | The token endpoint refused the code or the refresh |
| `OIDC_ID_TOKEN_INVALID` / `OIDC_NONCE_MISMATCH` | The ID token failed verification |
| `OIDC_CALLBACK_INVALID` | No code, or tokens in the fragment |
| `OIDC_CRYPTO_UNAVAILABLE` | No `crypto.getRandomValues` / `crypto.subtle` (pass `crypto`, or polyfill) |

## Limits and what has not been verified

- Tested against an in-memory OIDC provider with real ES256 and RS256 keys
  (`packages/sdk/src/auth/__tests__/fake-idp.ts`), and from a packed tarball
  installed outside the workspace. It has **not been run against a hosted
  provider** or **on a React Native device** in this release.
- An ID token without a `kid` header is refused.
- Not included: implicit and hybrid flows, a confidential (server-side)
  client, front-channel / back-channel logout, DPoP, PAR.
- The published type declarations use `Uint8Array<ArrayBuffer>`, which needs
  TypeScript ≥ 5.7 (or `skipLibCheck`).
