---
version: 3
lastUpdated: 2026-12-27T17:33:48.919Z
sourceLang: vi
translatedFrom: vi
sourceHash: 6605246548bd6f24
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-27T17:33:48.919Z
codeVerifiedHash: 6605246548bd6f24
codeVerifiedClaims: 12
---

# User Management

## 1. The model

- Identity: LumiBase's own `users` table; no external IdP is required. `users.externalId` holds the subject when the account comes from an external OIDC issuer or SCIM.
- Membership: `user_sites` (role per site) + `user_policies` (override).
- Team/Group: `teams` + `team_members`, to make it easy to assign a policy per group (a policy can carry `appliesToTeams: [...]`).

## 2. Features

- **Invite user** by email (Resend), single-use token, pick the default role + policy.
- **SSO**: Cloudflare Access for Studio, or an external OIDC issuer the site trusts ([External JWT authentication](../security/external-jwt-auth.md)); with JIT provisioning on, the first valid token creates the `users` row and a membership with the mapped role.
- **Bulk import**: CSV / SCIM (Phase 2).
- **Impersonate**: not in core. A host mints its own token with an RFC 8693 `act` claim; such a token is refused the owner-only self-service actions (`403 IMPERSONATION_FORBIDDEN`, #1250).
- **Session manager**: list active sessions (the CMS's own refresh-token sessions), revoke them individually.
- **Device list**: by `userAgent` + IP + lastSeen.
- **TFA**: built in (TOTP with recovery codes, passkeys/WebAuthn).
- **Password reset**: built in, through a single-use emailed link.
- **Suspend / reactivate**: sets `users.status`.

## 3. Profile

- Avatar (uploaded to R2), name, language, theme (light/dark/system), preferred timezone, default presets per collection.

## 4. Activity & audit

- An "Activity" tab in the user detail: filter by action and collection.
- A "Permissions" tab: preview the user's computed permission matrix — calls `/permissions/me?as=<userId>` (admin).

## 5. API

- `GET /users` (filter, paginate)
- `POST /users/invite`
- `PATCH /users/:id`
- `POST /users/:id/suspend` / `/activate`
- `GET /users/:id/sessions` / `DELETE /sessions/:id`

## 6. UI

- The **Users** module:
  - List: search, filter by status/role, bulk actions (assign role, suspend).
  - Detail: tabs *Profile*, *Roles & Policies*, *Sessions & Devices*, *Activity*, *Notifications*.
- The **Teams** module: list + drag-and-drop a user into a team.

## 7. Tasks: Phase MVP-D.

## 8. Compliance & user rights

User accounts carry personal data subject to GDPR / CCPA / PDPD and app-store
policy. For the legal rights users are entitled to (erasure, access, portability,
consent, account deletion) and how they map to current user-management features,
see [Compliance & User Rights](../compliance/README.md) — in particular the
[gap-analysis](../compliance/gap-analysis.md).
