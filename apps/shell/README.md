# @lumibase/shell

Unified **Tauri 2** desktop + mobile shell for **LumiBase Studio**.

The shell is a thin native wrapper: it does not reimplement any UI. Desktop builds
add signed auto-update; mobile builds are distributed through the app stores.

## Frontend delivery — bundled, with onboarding

The compiled `apps/studio/dist` assets are **bundled** into the app and are what
it runs — instantly, and offline-capable. `tauri dev` uses the Vite dev server
on port 2026 instead. On first launch the app shows an onboarding flow (see
[Onboarding](#onboarding)) rather than a web page.

Earlier builds navigated the webview to the hosted Studio
(`https://studio.lumibase.dev`) whenever it answered. That was wrong for most
users: a hosted Studio is bound to its own CMS, can sit behind an access
gateway, and keeps its private admin path off `/` (which answers "Not found" by
design), so the app skipped onboarding and stranded the user. It is now
**opt-in** at build time:

```bash
# Prefer a hosted Studio when it answers 2xx (release builds only):
export LUMIBASE_STUDIO_URL="https://studio.example.com"

# Default (unset or empty): always use the bundled SPA + onboarding.
```

Only `https://` is accepted. A 401/403, a redirect (to a login page) or a timeout keeps the bundled SPA.
Note that a remote page loses the shell's IPC (keychain, deep links) unless the
capabilities allow that origin, so the bundled default is the supported mode.

The API base URL the SPA talks to is a separate concern (see the Studio
`VITE_API_URL` handling), tracked independently from asset delivery.

```
apps/shell/
  package.json            # @lumibase/shell — tauri dev/build scripts
  tsconfig.json
  src-tauri/
    Cargo.toml            # Rust crate `lumibase-shell` (lib `lumibase_shell_lib`)
    build.rs
    tauri.conf.json       # dev/build wiring + updater endpoint & pubkey
    capabilities/
      default.json        # core + process + dialog + updater permissions
    icons/                # generated from icons/app-icon.svg via `tauri icon`
    src/
      main.rs             # desktop binary entry
      lib.rs              # shared entry: plugins + background update check
```

## Prerequisites

- Node ≥ 20 and `pnpm` (repo uses `pnpm@9`).
- Rust (stable) + the [Tauri 2 system prerequisites](https://v2.tauri.app/start/prerequisites/)
  for your OS. On Linux desktop that includes `webkit2gtk-4.1`, `libgtk-3`, and
  `libayatana-appindicator3`.
- Mobile: Android SDK/NDK for Android; Xcode for iOS.

## Develop

```bash
# From the repo root — starts the Studio dev server (port 2026) then the webview.
pnpm -F @lumibase/shell dev
```

`beforeDevCommand` launches `@lumibase/studio dev`, and the webview loads
`http://localhost:2026`. API calls are proxied by Studio's Vite config to a local
CMS (`http://127.0.0.1:1989`), so run the CMS separately for full functionality:

```bash
pnpm cms:dev
```

## Build (desktop)

```bash
pnpm -F @lumibase/shell build
```

`beforeBuildCommand` builds `@lumibase/studio`; the resulting `apps/studio/dist` is
embedded and bundled into platform installers (`bundle.targets: "all"`).

## Build (mobile)

```bash
pnpm -F @lumibase/shell android:init   # one-time, generates src-tauri/gen/android
pnpm -F @lumibase/shell android:dev

pnpm -F @lumibase/shell ios:init       # one-time, generates src-tauri/gen/apple
pnpm -F @lumibase/shell ios:dev
```

The generated `src-tauri/gen/` projects are not committed (see `.gitignore`).

## Icons

All platform icons are generated from a single source:

```bash
pnpm -F @lumibase/shell exec tauri icon src-tauri/icons/app-icon.png
```

Edit `src-tauri/icons/app-icon.svg`, re-render to `app-icon.png` (1024×1024), then
re-run the command above to regenerate every size/format.

## Releasing

Pushing a `v*.*.*` tag runs `.github/workflows/release-apps.yml`, which builds
the shell on macOS/Linux/Windows runners (plus Android, and iOS when Apple
secrets are present) and uploads the signed bundles and `latest.json` to the
GitHub Release. Required/optional secrets are documented at the top of that
workflow. The desktop `.deb`/`.rpm`/`.AppImage`/`.msi`/`.dmg` build was verified
locally end-to-end (`.deb` + `.rpm` produced from a signed release build).

- **Updater key is mandatory.** Every desktop job stops at "Check updater
  signing key" when `TAURI_SIGNING_PRIVATE_KEY` is unset or is not the verbatim
  `.key` file contents (see [Auto-update](#auto-update-desktop)).
- **Apple signing is optional.** Without `APPLE_CERTIFICATE` the macOS bundle is
  built unsigned by Apple (a warning is emitted); the updater signature still
  applies.
- **Pre-release tags skip the MSI.** WiX rejects `1.0.0-rc.3`-style versions, so
  Windows pre-releases ship the NSIS installer only; stable tags ship both.
- **npm and Rust Tauri versions move together.** `tauri build` refuses an
  `@tauri-apps/*` package and its crate on different major/minor releases, and
  Dependabot only bumps the npm side. `pnpm tauri:check` (part of
  `pnpm check:all`) catches the drift on the PR; fix it with
  `cargo update -p <crate>` in `src-tauri/`.

## Onboarding

The bundled app is served from `tauri://localhost` with no co-located backend,
so on first run Studio shows an onboarding flow
(`apps/studio/src/components/server-connection.tsx`):

1. **Welcome** — what the app needs (skipped once a server has been used).
2. **Server** — the CMS address, with recently used servers one click away.
   It must be `https://` — plain `http://` is refused except for loopback
   (`localhost`, `127.0.0.0/8`, `::1`), since the password, TOTP code and
   bearer token would otherwise cross the network in clear text; a plain-http
   server saved by an older build is dropped and onboarding reopens.
   Finishing onboarding clears any stored session, so a token issued by
   another server is never sent to the new one.
   It is validated against `GET {server}/health`, which must answer with a
   LumiBase health document. Errors are specific: unreachable (with the
   shell origin to add to `CORS_ALLOWED_ORIGINS`), timeout, **behind an
   access gateway** (401/403/redirect), **not a LumiBase CMS** (e.g. the Studio
   web address was entered instead of the API), or a server error. Then
   `GET {server}/api/v1/setup/state` decides the next step.
3. **Admin path** — only for an initialized server. Its Studio lives under the
   private admin path chosen in setup and `/` is a deliberate "Not found", so
   the app asks once (a pasted admin URL works) and remembers it **per server**
   (`lumibase.shell.adminPaths`). It cannot be checked before sign-in; after
   sign-in the login page reads the real path from `GET /api/v1/me/admin-path`
   and corrects it. A server that has not run setup skips this step and opens
   the setup wizard, whose chosen path is remembered the same way.
4. **Summary** — nothing is persisted until the user confirms. The server is
   then stored as the runtime API-base override (`lib/api-base.ts`).

The sign-in page (and the root "Not found" page) show the connected server
with a **Change server** action, which clears the session and reopens
onboarding. Self-hosted CMS servers must allow the shell origin
(`tauri://localhost`, `https://tauri.localhost` / `http://tauri.localhost` on
Windows/Android) via `CORS_ALLOWED_ORIGINS`.

**Offline.** The bundled app opens without a network. Onboarding says the
device is offline (instead of blaming the server or CORS) and re-checks the
same address when the `online` event fires. An app that was already
connected shows "You're offline" on its start screen and retries once when
the network is back; it does not poll a down server. **Change server** is
disabled while offline, so a dropped connection never wipes the saved server
or the session. Mid-session drops keep using the existing "Can't reach the
server" dialog (#694). The desktop updater and the opt-in remote Studio both
fall back silently when offline.

Inside the shell only, `lib/shell-fetch.ts` routes root-relative
`fetch('/api/…')` calls to the chosen server, because several Studio call sites
(sign-in, MFA, recovery, some settings pages) still build same-origin URLs.
New code must still use `getApiBaseUrl()` (C2); the shim is a safety net.

## Deep links

The `lumibase://` scheme (desktop) and `studio.lumibase.dev` universal links
(mobile) are registered via `tauri-plugin-deep-link`. Opened URLs are forwarded
to the SPA as a `shell://deep-link` event (`src/lib.rs`) for auth callbacks.
`tauri-plugin-single-instance` ensures a deep-link launch focuses the running
window instead of opening a duplicate.

Studio consumes the event for **intent links** (#759): `lumibase://intent/edit?collection=…&id=…`
(and `https://studio.lumibase.dev/intent/…` once `/intent` is added to the mobile
`pathPrefix`) opens the same `/intent/{action}` route as the browser
(`apps/studio/src/lib/intents/shell-deep-link.ts`). Other URLs are ignored there
and stay with their own consumer. See `docs/en/features/studio-intent-links.md`.

## Auto-update (desktop)

Desktop builds check for updates in the background on launch (`src/lib.rs`) via
`tauri-plugin-updater`, then prompt "Update ready — restart now?" and relaunch on
confirmation. Updates are verified against the minisign public key in
`tauri.conf.json → plugins.updater.pubkey`.

The release pipeline must:

1. Build with `createUpdaterArtifacts: true` (already set) to emit `*.sig` files.
2. Sign artifacts with the **private** key. Provide it to the build via env vars —
   **never commit the private key**:

   ```bash
   export TAURI_SIGNING_PRIVATE_KEY="<contents of the .key file>"
   export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="<password, empty if none>"
   ```

   In CI these are GitHub Actions secrets.
3. Publish a `latest.json` manifest plus the signed bundles to the GitHub Releases
   `latest` tag, matching `plugins.updater.endpoints`.

To rotate keys, regenerate and replace the committed `pubkey`:

```bash
pnpm -F @lumibase/shell exec tauri signer generate -w lumibase-shell-updater.key
```

## Secure token storage

In the desktop shell the Studio session tokens are kept in the **OS keychain**
(macOS Keychain, Windows Credential Manager, Linux Secret Service) via the
`secure_get` / `secure_set` / `secure_delete` commands (`src/lib.rs`,
`keyring` crate) rather than plaintext webview `localStorage`. The frontend
side (`apps/studio/src/lib/token-store.ts`) keeps the public token accessors
synchronous by caching in memory and hydrating from the keychain once at
startup; it migrates any pre-existing localStorage tokens into the keychain on
first run.

If the keychain is unavailable (a Linux box with no Secret Service daemon, or
mobile — where the commands are not registered) it transparently falls back to
`localStorage`, which on iOS/Android is already app-sandboxed. In the browser,
behavior is unchanged (localStorage).

## Contracts future work must not break

The shell is a thin wrapper, so it depends on a handful of Studio/CMS contracts.
A change elsewhere in the monorepo can silently break the desktop/mobile app
without breaking the browser build. **Before changing any of these, keep the
shell working** (see the "Shell impact" step in
`.kiro/steering/definition-of-done.md`).

| # | Contract | Where | Break it and… |
|---|----------|-------|---------------|
| C1 | Session tokens go through `token-store.ts` / the `api.ts` accessors — **never** `localStorage.setItem('lumibase.dev.token', …)` directly. | `apps/studio/src/lib/token-store.ts`, `api.ts` | tokens bypass the OS keychain in the shell and are lost on next launch / left in plaintext. |
| C2 | The CMS origin is always resolved via `getApiBaseUrl()` — never hardcode `/api` same-origin or read `import.meta.env.VITE_API_URL` directly. | `apps/studio/src/lib/api-base.ts` | the shell's runtime server override + cross-origin bundled mode stop working. |
| C3 | Studio builds to `apps/studio/dist` with a root Vite `base`. | `apps/studio/vite.config.ts` ↔ `frontendDist` in `tauri.conf.json` | bundling fails, or assets 404 under `tauri://localhost`. |
| C4 | Studio dev server runs on port **2026**. | `apps/studio/vite.config.ts` ↔ `beforeDevCommand`/`devUrl` in `tauri.conf.json` | `pnpm -F @lumibase/shell dev` loads a blank window. |
| C5 | New browser APIs must degrade gracefully — the shell runs WKWebView (macOS/iOS), WebView2 (Windows), WebKitGTK (Linux). | Studio features | a feature works in Chrome but throws in the shell. |
| C6 | Cross-origin auth: in bundled mode the SPA calls the CMS from `tauri://localhost`. Auth flows must work with the token-in-body path (not only same-origin cookies), and new SPA-called endpoints must be CORS-reachable (`CORS_ALLOWED_ORIGINS`). | CMS auth/CORS, `@lumibase/sdk` refresh | login/refresh fails only in the bundled shell. |
| C7 | Onboarding probes `GET {origin}/health` (public, no auth, JSON `{ status: 'healthy' \| 'degraded' }`) and `GET {origin}/api/v1/setup/state` (public). | `apps/studio/src/components/server-connection.tsx`, `lib/shell-server.ts` ↔ CMS `/health`, `/api/v1/setup/state` | onboarding can never validate a server, or never knows whether to ask for the admin path. |
| C10 | `GET /api/v1/me/admin-path` returns the instance's admin path to a signed-in user; `/` stays "Not found" in production. | CMS `routes/auth.ts` ↔ `admin-login-page.tsx`, `setup-environment.ts` (`resolveAutoAdminPath`) | a mistyped admin path from onboarding is never corrected, or the app opens on "Not found". |
| C8 | Deep links arrive as the `shell://deep-link` event; auth callbacks should consume it rather than assume a browser redirect. | `src/lib.rs` | OAuth/magic-link callbacks silently drop on desktop/mobile. |
| C9 | Release bumps `apps/shell/package.json` **and** `src-tauri/Cargo.toml` + `tauri.conf.json` together (package.json is in `sync-version.mjs`; the Rust/Tauri versions are not — bump them by hand). | `/release` flow | updater version math / store version is wrong. |

## Roadmap / not yet implemented

- **Passkeys (WebAuthn) in the webview.** The Studio hides every passkey
  control inside the shell (C5): the webviews either lack WebAuthn or run it
  under `tauri://localhost`, which no server RP ID can match. Password, TOTP and
  recovery codes work; see `docs/en/security/passkeys.md` §6. Native support
  would need a platform authenticator plugin plus associated-domain setup.

- **iOS/Android store submission** (Fastlane lanes, provisioning) beyond the CI
  build jobs.
- **Mobile keystore/Keychain** for tokens (currently sandboxed webview storage
  on mobile; desktop uses the OS keychain as above).
