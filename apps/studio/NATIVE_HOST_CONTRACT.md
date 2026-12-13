# Studio native-host contract

The Studio SPA can run inside a **native host**: a Tauri 2 webview wrapper that
ships it as a desktop or mobile app. The host is built and distributed outside
this repository; it embeds the output of `pnpm -F @lumibase/studio build` and
runs those bundled assets. A host may offer an opt-in hosted Studio (only
`https://`, only on a 2xx answer); the bundled SPA with onboarding is the
supported default, because a remote page loses the host's IPC unless its
capabilities allow that origin.

A host is a thin wrapper, so it depends on a handful of Studio/CMS contracts. A
change here can break the desktop/mobile app **without breaking the browser
build**, and nothing in this repository compiles the host. Before changing any
of the items below, keep them working (see the "Native host impact" step in
`.kiro/steering/definition-of-done.md`, §2d).

## What the Studio expects from a host

| Surface | Shape | Consumer |
|---|---|---|
| Detection | `window.__TAURI_INTERNALS__` (or `window.isTauri`) is present | `src/lib/shell.ts` → `isDesktopShell()` |
| Origin | `tauri://localhost` (`https://tauri.localhost` on Windows) in bundled mode | CMS CORS, WebAuthn RP resolution |
| Secure storage (optional) | IPC commands `secure_get(key)`, `secure_set(key, value)`, `secure_delete(key)` | `src/lib/token-store.ts` |
| Deep links | event `shell://deep-link` carrying `string[]` of opened URLs | `src/lib/intents/shell-deep-link.ts` |

When the secure-storage commands are missing or fail (mobile, or a Linux box
with no Secret Service daemon), the token store falls back to `localStorage`.

## Contracts future work must not break

| # | Contract | Where | Break it and… |
|---|----------|-------|---------------|
| C1 | Session tokens go through `token-store.ts` / the `api.ts` accessors — **never** `localStorage.setItem('lumibase.dev.token', …)` directly. | `src/lib/token-store.ts`, `api.ts` | tokens bypass the OS keychain in the host and are lost on next launch / left in plaintext. |
| C2 | The CMS origin is always resolved via `getApiBaseUrl()` — never hardcode `/api` same-origin or read `import.meta.env.VITE_API_URL` directly. | `src/lib/api-base.ts` | the runtime server override + cross-origin bundled mode stop working. |
| C3 | Studio builds to `apps/studio/dist` with a root Vite `base`. | `vite.config.ts` | a host that embeds the build fails to bundle, or assets 404 under `tauri://localhost`. |
| C4 | Studio dev server runs on port **2026**. | `vite.config.ts` | a host started in dev mode loads a blank window. |
| C5 | New browser APIs must degrade gracefully — hosts run WKWebView (macOS/iOS), WebView2 (Windows), WebKitGTK (Linux). | Studio features | a feature works in Chrome but throws in the host. |
| C6 | Cross-origin auth: in bundled mode the SPA calls the CMS from `tauri://localhost`. Auth flows must work with the token-in-body path (not only same-origin cookies), and new SPA-called endpoints must be CORS-reachable (`CORS_ALLOWED_ORIGINS`). | CMS auth/CORS, `@lumibase/sdk` refresh | login/refresh fails only in the bundled host. |
| C7 | Onboarding probes `GET {origin}/health` (public, no auth, JSON `{ status: 'healthy' \| 'degraded' }`) and `GET {origin}/api/v1/setup/state` (public). | `src/components/server-connection.tsx`, `src/lib/shell-server.ts` ↔ CMS `/health`, `/api/v1/setup/state` | onboarding can never validate a server, or never knows whether to ask for the admin path. |
| C8 | Deep links arrive as the `shell://deep-link` event; auth callbacks should consume it rather than assume a browser redirect. | `src/lib/intents/shell-deep-link.ts` | OAuth/magic-link callbacks silently drop on desktop/mobile. |
| C10 | `GET /api/v1/me/admin-path` returns the instance's admin path to a signed-in user; `/` stays "Not found" in production. | CMS `routes/auth.ts` ↔ `src/modules/auth/admin-login-page.tsx`, `src/modules/setup/setup-environment.ts` (`resolveAutoAdminPath`) | a mistyped admin path from onboarding is never corrected, or the app opens on "Not found". |

C3 and C4 are the two a host hardcodes in its own build configuration. Changing
either is a breaking change for hosts: call it out in the changelog. C9 (bumping
the host's own version files at release) left with the host; the number is not
reused.

## Onboarding

Bundled mode has no co-located backend, so on first run inside a host the Studio
shows an onboarding flow (`src/components/server-connection.tsx`):

1. **Welcome** — what the app needs (skipped once a server has been used).
2. **Server** — the CMS address, with recently used servers one click away.
   It must be `https://`; plain `http://` is refused except for loopback
   (`localhost`, `127.0.0.0/8`, `::1`), since the password, TOTP code and
   bearer token would otherwise cross the network in clear text. A plain-http
   server saved by an older build is dropped and onboarding reopens. Finishing
   onboarding clears any stored session, so a token issued by another server
   is never sent to the new one. The address is validated against
   `GET {server}/health` (C7), with specific errors: unreachable (with the host
   origin to add to `CORS_ALLOWED_ORIGINS`), timeout, behind an access gateway
   (401/403/redirect), not a LumiBase CMS, or a server error. Then
   `GET {server}/api/v1/setup/state` decides the next step.
3. **Admin path** — only for an initialized server, whose Studio lives under
   the private admin path chosen in setup (`/` is a deliberate "Not found").
   It is remembered per server (`lumibase.shell.adminPaths`) and corrected
   after sign-in from `GET /api/v1/me/admin-path` (C10). A server that has not
   run setup skips this step and opens the setup wizard.
4. **Summary** — nothing is persisted until the user confirms. The server is
   then stored as the runtime API-base override (`src/lib/api-base.ts`).

The sign-in page (and the root "Not found" page) show the connected server with
a **Change server** action, which clears the session and reopens onboarding.
Self-hosted CMS servers must allow the host origin (`tauri://localhost`,
`https://tauri.localhost` / `http://tauri.localhost` on Windows/Android) via
`CORS_ALLOWED_ORIGINS`.

**Offline.** Onboarding says the device is offline (instead of blaming the
server or CORS) and re-checks the same address on the `online` event. An app
that was already connected shows "You're offline" on its start screen and
retries once when the network is back. **Change server** is disabled while
offline, so a dropped connection never wipes the saved server or the session.

Inside a host, `src/lib/shell-fetch.ts` routes root-relative
`fetch('/api/…')` calls to the chosen server, because several Studio call sites
still build same-origin URLs. The same shim runs in a browser when the CMS is on
another origin than the page (the standalone Studio built with `VITE_API_URL`). New code must still use `getApiBaseUrl()` (C2);
the shim is a safety net.

## Not available inside a host

- **Passkeys (WebAuthn).** The Studio hides every passkey control (C5): the
  webviews either lack WebAuthn or run it under `tauri://localhost`, which no
  server RP ID can match. See `docs/en/security/passkeys.md` §6.
