---
version: 11
lastUpdated: 2026-12-25T07:19:03.385Z
sourceLang: en
contentHash: a06700693964fd10
codeVerified: 2026-12-25T08:02:42.984Z
codeVerifiedHash: a06700693964fd10
codeVerifiedClaims: 34
---

# Route guards — the `/api/v1` security chain

Every authenticated API request passes through a fixed middleware chain
mounted in `apps/cms/src/index.ts`:

```
withTenant → withDb → withAuth → withSiteMembership → requireSetupComplete
  → withStudioAccess → withControlPlaneAccessGuard → withFileUploadPolicy → withRls
```

Each layer answers one question, in order:

| Layer | Question | Failure |
| --- | --- | --- |
| `withTenant` | Which site is this request for? (`X-Lumi-Site`) | 400 |
| `withAuth` | Who is calling? (CF Access / custom JWT / API key / dev token) | 401 `UNAUTHENTICATED` |
| `withSiteMembership` | Is this principal allowed on **that** site? (`user_sites` membership; API keys already site-matched by `withAuth`) | 403 `TENANT_FORBIDDEN` |
| `withTenantState` | Is the site accepting this request? Mounted directly after `withSiteMembership`, before `withRateLimit`, so only a member is told the mode and its `reasonCode`; anyone else gets a suspended site as `404 TENANT_NOT_FOUND`. A pass-through unless a deployment registered a tenant state guard; see [Platform extension points](../architecture/platform-extension-points.md#tenant-state-guard). | 403 `TENANT_READ_ONLY` / `TENANT_SUSPENDED`, or 404 `TENANT_NOT_FOUND` |
| `withStudioAccess` | May this principal use the Studio surface? (`appAccess`, TFA) | 403 `APP_ACCESS_DENIED` / `TFA_REQUIRED` |
| `withControlPlaneAccessGuard` | Is this a system-administration path? Then require an admin principal even if the route forgets its own check. An admin principal is a role literally named `admin`/`administrator`, or a signed-in **user** whose role grants admin access in the active site (`access.admin`); API keys, anonymous and `frontend`-audience sessions never qualify through the bundle. One exception: `GET /api/v1/permissions/me` passes for any authenticated principal, because it only returns the caller's own permission bundle. | 403 `CONTROL_PLANE_FORBIDDEN` |
| `withRls` | Assertion behind the Postgres RLS backstop: with `LUMIBASE_DB_RLS=enforce` it answers `503 RLS_UNAVAILABLE` when the request db is not scoped to the request site. The scope itself is applied by `withDb` (B130). | — |
| `withSystemDb` | System-role db (BYPASSRLS, unscoped) for routers with no site scope: setup, recovery, `/scim/v2`, git OAuth callback (B130). | — |

## Rules when adding or changing routes

1. **New `/api/v1` surface → classify it first.** Content plane (per-item
   permissions), Studio management plane (`STUDIO_ACCESS_PATH_PREFIXES` in
   `middleware/studio-access.ts`), or control plane (`CONTROL_PLANE_PATHS` in
   `middleware/control-plane-access-guard.ts`). Control-plane prefixes MUST be
   added to the guard list — per-route `adminOnly` alone is not enough,
   because a later refactor can drop it (that is exactly how the extensions
   regression happened).
2. **Never add a path to a bypass/public list without a test.** The bypass
   lists live in `middleware/auth.ts` (authentication), and the
   `PUBLIC_AUTH_PATHS` sets in `middleware/site-membership.ts` and
   `middleware/studio-access.ts`. A path that skips `withAuth` reaches its
   handler with **no principal at all** — the handler must not read
   `c.get('auth')` without handling `undefined`.
3. **Per-route guards compose with, never replace, the chain.** `adminOnly`,
   `requireSiteAdmin`, `requireSchemaPermission`, HITL approval checks etc.
   run *inside* routes; the chain above is the backstop.
4. **Dynamic dispatch surfaces (extensions, agent harness, flows) are
   control-plane.** Anything that loads and executes stored code or mutates
   agent state requires an admin principal before the handler runs.
   One closed exception (#1116): an agent-scoped API key passes both outer
   guards for the routes in `AGENT_SCOPED_ROUTES`
   (`services/agent-scoped-credential.ts`), matched on method and full path,
   while its flag is on. `agentRouter` asks the same question again. A new route
   under `/api/v1/agent` must be listed there as open or in
   `AGENT_SCOPE_DENIED_ROUTES` as closed; `agent-scoped-route-matrix` fails
   otherwise. See [agent run contract](../features/agent-run-contract.md).
5. **Admin-plane changes are audited by prefix (#988).** Every successful
   POST / PUT / PATCH / DELETE under a prefix in `ADMIN_CHANGE_AUDIT_PREFIXES`
   (`middleware/admin-change-audit.ts`) writes one `admin_change` audit row:
   actor, IP, User-Agent, request id, method, path, resource, first id
   segment, status, and the **names** of the top-level JSON fields sent —
   never values, never the query string. A new control-plane or Studio
   management prefix must be added there or to
   `ADMIN_CHANGE_AUDIT_EXCLUSIONS` with a reason; agent-executed control-plane
   skills record the same event with `via: 'agent'` and the run id. Filter
   the Studio security audit tab by `admin_change` to review them.
6. **A surface that publishes needs a permission, not just Studio access.**
   `/api/v1/pages` writes rows the deliver API serves publicly, so it checks
   `lumibase_pages::<action>` (#986) instead of trusting `appAccess`.
7. **A new route answers nobody by default.** The test
   `route-authz-sweep.db.integration.test.ts` calls every mounted route as a
   member without permissions, as an end user and as an API key without a policy.
   A route that answers one of them must be listed in `route-authz-allowlist.ts`
   with the reason. Add the check first; list a route only when it is open on
   purpose. A line that no longer holds also fails the test.
8. **A check that depends on the row belongs in the service.** Editorial reviews
   and releases ask `content-workflow-caller.ts` for the caller's rights on each
   item, so a scheduler, an agent and a route get the same answer.

## Tripwire tests

`apps/cms/src/__tests__/security-guards.wiring.test.ts` asserts, at source
level, that the chain stays mounted in order, that `/api/v1/auth/register` is
not on any bypass list, that the dynamic extension dispatch keeps `adminOnly`,
and that the control-plane path list covers the known admin prefixes. If one
of these assertions fails your build, you have either reintroduced a fixed
vulnerability or restructured a guard — in the latter case update the
assertion together with behavioural tests for the new shape.

Behavioural companions:

- `middleware/__tests__/site-membership.test.ts` — cross-tenant denial,
  dev/CF-Access carve-outs.
- `middleware/__tests__/control-plane-access-guard.test.ts` — admin backstop +
  audit events.
- `routes/extensions.test.ts` — admin gate on management and dynamic dispatch.
- `routes/__tests__/auth-register.test.ts` — register fails closed without a
  principal; binds the seeded member role id (never a literal role key).
- `middleware/__tests__/admin-change-audit.test.ts` — every prefix in
  `CONTROL_PLANE_PATHS` and `STUDIO_ACCESS_PATH_PREFIXES` is audited or
  excluded with a reason; no field value or query string reaches the trail.
- `middleware/__tests__/studio-access-session-tfa.test.ts` — `enforceTfa`
  holds on content, file, flow, AI and MCP routes for any client (#987).
- `routes/__tests__/pages-access.test.ts` — `lumibase_pages` grants and
  row-rule scoping on the page builder (#986).
- `platform/__tests__/tenant-state.test.ts` — mode, method and surface matrix
  of `withTenantState`; a suspended site answers public delivery, the other
  public surfaces and callers who are not members exactly like an unknown one.

## Incident history (why these rules exist)

| Fix | Vulnerability |
| --- | --- |
| #986 / #987 / #988 | Hardening after FBI FLASH CC-111626-MW (credential-led content injection on WordPress). `/api/v1/pages` accepted writes from any Studio user, though pages are served publicly; `enforceTfa` was checked only on Studio-identified requests, so a non-Studio client skipped it; and `/auth/refresh` dropped `tfaVerified`, so enforcing it refused enrolled users after the first renewal. Admin-plane changes (extensions, flows, webhooks, settings, …) left no audit row. |
| PR #495 | The backstop also covered `GET /api/v1/permissions/me`, the caller's own permission bundle. Every user without the literal `admin` role got 403, so Studio showed "no read permission" on collections their role could read. The exemption is GET-only and requires a principal; the rest of `/permissions` stays admin-only. |
| PR #495 (B101) | The backstop recognised admins by role **name** only. Invited users carry their role **id**, so a user holding the Administrator role was refused by every control-plane route that `requireSiteAdmin` would have allowed. The backstop now also admits a signed-in user whose site permission bundle has `admin`; API keys are excluded pending #472. |
| PR #184 (ported) | No membership check between `withAuth` and handlers: any authenticated principal could pick an arbitrary `X-Lumi-Site` and operate on another tenant. |
| PR #152 (ported) | Refactor dropped `adminOnly` from `extensionsRouter.all('/:name/*')` — non-admins could execute endpoint bundles with host bindings. |
| PR #153/#154 | `/api/v1/agent` missing from `CONTROL_PLANE_PATHS` — low-privilege tokens could read/mutate Agent Harness state. |
| PR #150 | MCP server concatenated unvalidated `collection`/`id` into API paths — path traversal to sibling `/api/v1/*` endpoints with the operator token. |
| PR #130 (original bug, now superseded) | `/auth/register` had first crashed (handler read a principal on a `withAuth`-bypassed path) and bound users with a literal `'member'` role id. PR #190 locked it to admin-only as a stopgap; PR #130 replaces that with the intended **public self-service** design — safe because the role is resolved server-side to a zero-privilege `subscriber` and the account starts `invited` until email verification. Register is public again, but the security net is now the server-side role + verification, asserted by the tripwires above. |
