---
version: 5
lastUpdated: 2026-12-03T22:20:05.997Z
sourceLang: en
contentHash: f16a4977c0c3a923
codeVerified: 2026-12-03T22:20:05.997Z
codeVerifiedHash: f16a4977c0c3a923
codeVerifiedClaims: 50
---

# ADR-013: Organization plane (tenant hierarchy and scope-typed credentials)

**Date:** 2026-11-09
**Status:** Accepted
**Amended:** 2026-12-03 — §6 instance-plane provisioning (#1108)

## Context

This section records the situation before ADR-013; the decision and implementation below replace that model.


LumiBase is multi-tenant by default: every domain table carries `site_id`,
every query filters by it, and an API key (`lbk_…`) is bound to exactly one
site (`api_keys.site_id`, `packages/database/src/schema/access.ts`). Roles,
policies and memberships (`user_sites`) are all per site. The only principal
that stands above a site is the bootstrap admin (`users.is_bootstrap`), and it
is a boolean flag, not a principal with an API surface.

The model therefore has **one plane: the site**. Nothing in the schema can
answer the question "who may create a site, and whose site is it?":

- `sites` (`packages/database/src/schema/core.ts`) has no parent column — no
  `owner_id`, no `organization_id`. A site belongs to nobody.
- `/api/v1/admin/sites` (former create/delete routes)
  (`apps/cms/src/routes/admin.ts`) exist only because the test runner needs
  them. They are guarded by `requireSiteAdmin` of the *calling* site, so an
  administrator of site A can create arbitrary sites or delete site B. Tenant
  isolation is only as strong as the weakest route, and these two routes have
  no tenant to be isolated to.
- The MCP server (`packages/mcp-server`) mirrors the model exactly: one
  `LUMIBASE_SITE_ID`, one site-scoped token, therefore no `create_site`,
  `list_sites` or `switch_site` tool. That is *correct* for the credential it
  holds — a site token must never reach outside its site — but it leaves no
  credential that could.

The trigger for this ADR was a user asking the MCP server to create a new site
and discovering it cannot. The real gap is not a missing tool; it is a missing
tier above the site.

### Terminology already in use

LumiBase already uses **"control plane"** for *site-scoped administration*:
`CONTROL_PLANE_PATHS` in `apps/cms/src/middleware/control-plane-access-guard.ts`
(`/api/v1/access`, `/api/v1/admin`, `/api/v1/roles`, …), the
`controlPlaneAdmin` grant in `EffectiveCapabilityService`, and "control-plane
skills" in the MCP route. That meaning is kept unchanged. This ADR introduces a
tier *above* it and names it the **organization plane** to avoid overloading
the word. Three tiers result:

| Tier | Scope | Who | Credential | Examples |
|------|-------|-----|------------|----------|
| **Instance plane** | one deployment | self-host operator | process env, setup token, `is_bootstrap` user | first-run setup, instance-wide lockout policy, enabling org sign-up |
| **Organization plane** (new) | one tenant account, N sites | org owner / admin / billing | Studio session with org membership, or **`lbo_…` organization key** | create/delete/transfer site, org members, billing, org-level defaults |
| **Site plane** (existing) | one site | site roles | Studio session with `user_sites` row, or **`lbk_…` site key** | control plane (`/admin`, `/roles`, …) + data plane (items, collections, flows) |

### What the industry converged on

Every large platform solved the same problem with the same shape, differing
only in names:

| Platform | Container | Resource | Lesson taken |
|----------|-----------|----------|--------------|
| AWS | Organization → OU → **Account** | IAM inside the account | Creating an account is an *Organizations* API, not an IAM permission inside any account. Service-control policies cap the whole tree. |
| GCP | Organization → Folder → **Project** | IAM inside the project | `resourcemanager.projects.create` is a permission *on the parent*; IAM is inherited downward. Service accounts live inside a project (≈ `lbk_`). |
| Azure | Entra tenant → Management group → **Subscription** | ARM RBAC | Identity plane and resource plane are separate; a Global Administrator must explicitly *elevate access* (audited) to touch resources. |
| Cloudflare | **Account** → Zone | zone roles | Closest analogue (Zone ≈ Site). API tokens are typed by scope (account vs zone) and carry an explicit permission list. |
| Supabase | Organization → **Project** | anon / service keys | Two credential *kinds*: a Personal Access Token for the Management API (`create_project`, `list_organizations`) and per-project keys for data. Its MCP server runs on the PAT with `--read-only` and `--project-ref` to narrow it. |
| Kubernetes | Cluster | **Namespace** | `ClusterRole` vs `Role`; creating a namespace is a cluster-scoped verb. The cleanest semantic model. |

The common pattern, which this ADR adopts: (1) a container tier above the
resource; (2) the permission to create a resource lives on its *parent*;
(3) credentials are **typed by scope**, not ranked by power — a resource-scoped
credential can never call the container tier, however privileged it is inside
its resource; (4) the operator of the whole installation is a third, separate
tier.

## Decision

### 1. Add an `organizations` tier; a site belongs to exactly one organization

```
organizations                     ← lumibase_organizations
  id (nanoid), slug (unique), name, settings jsonb, created_at, updated_at
organization_members              ← lumibase_organization_members
  (user_id, organization_id) PK, role: owner | admin | billing | member
sites.organization_id             ← NEW, FK → organizations.id, NOT NULL after backfill
api_keys.scope                    ← NEW, 'site' | 'organization' (default 'site')
api_keys.organization_id          ← NEW, FK, set iff scope = 'organization'
api_keys.site_id                  ← becomes nullable (null iff scope = 'organization')
```

- IDs follow Strict Rule #1 (`nanoid()`); table names follow ADR-010.
- `organization_members.role` is a closed enum, not a row in `roles`. The site
  `roles`/`policies` DSL (ADR-008) models *what you can do to content*; the
  organization tier has a small fixed vocabulary and does not need the DSL.
  `owner` is the only role that can delete the organization or transfer a
  site out; at least one `owner` must always exist (same invariant style as
  `users_is_bootstrap_unique`).
- **Backfill:** every existing site is attached to a *personal organization*
  created for the bootstrap user (`slug = 'default'`, name from the
  `__default__` site). This is the Vercel "personal team" / GitHub personal
  account pattern: self-hosted single-tenant installs never see an
  organization unless they create a second one.

### 2. Organization-plane authorization is a separate check, not a bigger role

A fixed action vocabulary is evaluated against `organization_members.role`:

| Action | owner | admin | billing | member |
|--------|:-----:|:-----:|:-------:|:------:|
| `org:read` | ✓ | ✓ | ✓ | ✓ |
| `org:sites:create` | ✓ | ✓ | | |
| `org:sites:delete`, `org:sites:transfer` | ✓ | | | |
| `org:members:manage` | ✓ | ✓ | | |
| `org:keys:manage` (organization keys) | ✓ | ✓ | | |
| `org:billing:manage` | ✓ | | ✓ | |
| `org:settings:write` | ✓ | ✓ | | |
| `org:delete` | ✓ | | | |

**Inheritance into the site plane (GCP/Cloudflare model):** an organization
`owner` or `admin` is treated as a site `administrator` on every site of the
organization — `hasSiteAdminAccess` consults `organization_members` after
`user_sites`. Rationale: it prevents lockout (an owner can always recover a
site whose last admin left) and matches operator expectations. Every such
access is recorded in `audit_log` with `via: 'organization'` so provenance is
preserved. `billing` and `member` inherit nothing; they need a `user_sites`
row like anyone else.

**No upward inheritance, ever.** A site `administrator`, a site `lbk_` key,
and the `controlPlaneAdmin` grant give zero organization-plane rights. The
existing `CONTROL_PLANE_FORBIDDEN` posture stays exactly as it is for the
site tier; the organization tier gets its own `ORGANIZATION_FORBIDDEN` code.

### 3. Credentials are typed by scope; the prefix says which

| Credential | Prefix | Carries | Can call |
|------------|--------|---------|----------|
| Site key (existing) | `lbk_` | `site_id` | site plane only |
| Publishable site key (existing) | `lbk_pub_` | `site_id` | public data plane only |
| **Organization key (new)** | **`lbo_`** | `organization_id` | organization plane; **plus** any site of that organization as if it were an `administrator` there, narrowed by an optional *site pin* |
| Studio session (existing) | JWT `aud: studio` | user | both planes according to memberships |

A distinct prefix keeps secret scanners and audit queries unambiguous, the
same reason `lbk_pub_` exists (`apps/cms/src/services/api-key-publishable.ts`).
The organization key is minted and rotated through the organization plane
(`/api/v1/orgs/:orgId/keys`), never through `/api/v1/api-keys`, so a site admin
cannot mint one. `EffectiveCapabilityService` gains a third caller class
`organization_api_key`; resolving it with an `X-Lumi-Site` header checks that
the site belongs to the key's organization and then grants `administrator`
capabilities on that site.

### 4. Routing: the organization plane does not require `X-Lumi-Site`

```
GET    /api/v1/orgs                          list organizations the principal belongs to
POST   /api/v1/orgs                          create (instance plane decides who may: §6)
GET    /api/v1/orgs/:orgId
PATCH  /api/v1/orgs/:orgId
DELETE /api/v1/orgs/:orgId                   human owner only; no organization-delete MCP tool
GET    /api/v1/orgs/:orgId/sites
POST   /api/v1/orgs/:orgId/sites             replaces former test-only site creation
DELETE /api/v1/orgs/:orgId/sites/:siteId     replaces former test-only site deletion
POST   /api/v1/orgs/:orgId/sites/:siteId/transfer
GET|POST|PATCH|DELETE /api/v1/orgs/:orgId/members[/:userId]
GET|POST|DELETE       /api/v1/orgs/:orgId/keys[/:keyId]
```

- The tenant middleware (`apps/cms/src/middleware/tenant.ts`) exempts
  `/api/v1/orgs` from the `X-Lumi-Site` requirement; RLS request scope
  (`rls-request-scope` spec) is set to the organization instead.
- `/api/v1/admin/sites` (former create/delete routes) are removed
  once the test runner is moved to the new routes with an organization key.
  Their interim containment (restrict delete to the caller's own site, gate
  create behind the bootstrap user) is a separate hotfix, not part of this
  ADR.
- Site creation runs the same provisioning the setup wizard runs for a site
  (`administrator`/`member` roles, official `lumibase-*` extensions via
  `reconcileOfficialExtensions`, negative-cache purge), so a site created from
  the organization plane is indistinguishable from one created at first run.

### 5. MCP: one server, tool set decided by the credential

The MCP server stays a single package. At start-up it inspects
`LUMIBASE_TOKEN`:

| Token | `LUMIBASE_SITE_ID` | Exposed tools |
|-------|--------------------|---------------|
| `lbk_` | required (as today) | current site tool set, unchanged |
| `lbo_` + site id | pins client routing to one site | current site tool set **plus** `list_sites`, `get_organization` (read-only org tools) |
| `lbo_` without site id | — | organization tools (`get_organization`, `list_sites`, `create_site`, `delete_site`, `transfer_site`, `list_org_members`, `invite_org_member`, `create_org_key`) **plus** site tools that take a `site` argument |

Rules:

- `LUMIBASE_READ_ONLY=true` hides every mutating tool regardless of token
  (Supabase `--read-only` pattern). Recommended default in the published
  configuration snippets.
- Organization-plane mutations are **destructive by definition** and route
  through `ai_approvals` (Strict Rule #4; ADR-003) when called by an agent
  principal, independently of the `confirm=true` convention used by site
  tools. They start at autonomy **L0/L1** (propose → human approves) and are
  not eligible for veto-window or autopilot promotion in this ADR.
- The per-site `contentOs.mcp` flag keeps gating site tools. An organization
  setting `contentOs.mcp.allowOrganizationTools` (default `false`) gates the
  organization tools; the instance operator can force it off with
  `LUMIBASE_MCP_ORG_TOOLS=off`.
- The governed harness (`packages/mcp-server/src/governed.ts`) is extended to
  carry `organizationId` so run audit and kill switch cover organization-plane
  calls.

### 6. Instance plane: who may create organizations

- Self-host (Docker): by default only the `is_bootstrap` user may create
  additional organizations; `LUMIBASE_ALLOW_ORG_SIGNUP=true` opens
  `POST /api/v1/orgs` to any `studio`-audience user. No new instance role is
  introduced; the bootstrap user *is* the instance operator, as today.
- Hosted integration: enable the flag and have the staff signup flow call
  `POST /api/v1/orgs` after the first Studio login to provision a personal
  organization. This is an integration through the guarded API; public
  frontend self-service is not promoted into Studio identity. Billing belongs
  to the organization settings container; real billing is outside this ADR.
- Instance-wide settings keep living on the `__default__` site
  (`apps/cms/src/modules/setup/site-constants.ts`); this ADR does not move
  them. A later ADR may lift them to an `instance_settings` table.

#### Amendment (#1108): instance-plane provisioning of a new organization

"Organization mutations always require a human decision" keeps holding for
every existing organization. One operation is exempt, and only this one:
**creating a new organization together with its first site**.

```
POST /api/v1/instance/organizations     Authorization: Bearer <LUMIBASE_INSTANCE_TOKEN>
                                        Idempotency-Key: <8-128 chars>
```

- **Creation only.** The route creates the owner account (or links an existing
  one whose mailbox is proven), the organization, the `owner` membership, the
  first site and an optional free subdomain. The instance plane has no read,
  update or delete: every other method or path under `/api/v1/instance`
  answers `404`. Nothing that already exists can be changed through it — a
  taken slug, site id or hostname is a `409`, never an overwrite.
- **Instance-plane credential only.** The caller presents
  `LUMIBASE_INSTANCE_TOKEN`, a static secret of the deployment's operator
  (`apps/cms/src/modules/instance/token.ts`). It is not a session, not an
  `lbo_` key and not an `lbk_` key, and none of those are accepted. Unset or
  shorter than 32 characters, the plane does not exist (`404`). The comparison
  is constant-time, and a per-IP rate limit runs before it and before any
  database statement. The credential grants nothing inside the organization
  it created: follow-up changes go through the organization plane (§2–§5),
  with a human decision.
- **Audited.** The audit row (`instance_organization_provisioned`, with
  `organizationId`, the site, the owner and an 8-hex-character SHA-256 prefix
  that identifies the credential) is written in the same transaction as the
  rows it describes, so a committed provisioning always has it. The credential
  itself reaches no log line, audit row or table.
- **Atomic and idempotent.** One transaction on the system connection; a
  failure leaves nothing behind. `Idempotency-Key` is required: a replay
  returns the stored result and creates nothing, the same key with another
  payload is refused (`422`), and of several concurrent requests for one slug
  exactly one commits. A replay is bound to the key, not to the credential
  that sent it: after the operator rotates `LUMIBASE_INSTANCE_TOKEN`, the new
  credential can replay a key the old one used and gets the stored result.
  This is intended — both credentials belong to the same operator, and a
  retry must survive a rotation. The receipt still records which credential
  created it (its fingerprint).

Why this does not weaken the model: a brand-new organization has no data, no
members and no keys to protect, so the human decision that guards mutations of
an existing tenant has nothing to guard yet. The decision is made once, by the
operator, when the credential is configured. The scope-typing rule of §3 is
kept — the instance credential is a third type and can call only its own tier.

## Consequences

**Positive**

- Site creation, deletion and ownership have a home. The "who may create a
  site" question is answered by data, not by a test-only route.
- A leaked `lbk_` key — even one with an admin policy — can never create or
  delete sites. Blast radius of the most common credential is unchanged by
  this ADR and becomes *provably* bounded to its site.
- The MCP server gains organization capabilities without any site-token user
  seeing a single new tool. Agents get the capability under HITL from day one.
- Mirrors the mental model operators already have from AWS/GCP/Cloudflare;
  Studio can show an organization switcher like every comparable product.
- Billing, quotas and org-level defaults (locales, branding templates,
  allowed extensions) get a natural owner, unblocking the hosted offering.

**Negative / trade-offs**

- Two organization tables and hand-written migrations `0024_organizations`
  (schema/backfill) and `0025_organization_approvals` (real organization approval
  scope and receipts). Migration numbering was reconciled across open branches;
  rollback requires restoring a pre-upgrade backup.
- `api_keys.site_id` becomes nullable. Every reader of `api_keys` must handle
  `scope = 'organization'`; `EffectiveCapabilityService` and the key auth
  middleware are the choke points, but the audit is real work.
- Downward inheritance (org owner ⇒ site administrator) widens what an
  organization owner can read. Mitigated by audit provenance and by the fact
  that owners already hold the keys that could grant themselves access.
- Self-hosted single-tenant users gain a concept they do not need. Mitigated
  by the personal-organization backfill: Studio hides only the switcher with
  one organization. Organization Settings remains visible to owner/admin.

**Verified controls and boundaries**

- Credential scope is tested in `apps/cms/src/__tests__/auth-middleware-matrix.test.ts` and real organization API integration tests. Site credentials cannot enter the organization plane; organization keys cannot access foreign sites.
- Hotfix #628 landed on main first; Phase 2 removed the legacy test-only admin site routes in #666.
- Organization mutations always require a human decision; the only exception is creating a new organization with its first site through the instance plane (§6 amendment). Migration `0025_organization_approvals` stores an organization parent and requester; authorization is rechecked and the mutation/receipt commit atomically. A minted key's plaintext is returned once, in the approver's decide response; the stored receipt keeps only key metadata (`tokenRedacted: true`), also on read and replay. `organizationId` and run ids are present in audit metadata.
- An organization key cannot change who holds authority. Member writes, organization-key writes and `PATCH /orgs/:orgId` require a user session; a key requests them through MCP approval. Without this, the admin role would let a leaked key add its holder as a human admin, mint keys that outlive its revocation, or enable its own MCP tools.
- Transfer requires the same human owner in both organizations. Organization keys may mint site keys for owned sites, but never gain owner authority. Only owners may rename the personal organization's `default` slug; it is reusable afterward.
- Instance-plane provisioning is covered by `apps/cms/src/modules/instance/__tests__/provisioning.db.integration.test.ts` on a real database (replay, conflicting replay, two concurrent requests for one slug, full rollback) and `routes.test.ts` (unset credential → 404, rate limit before the database, creation only).
- Password login/refresh still require a live site. An organization with no sites remains accessible with a valid organization key or Studio session; fully site-free human recovery is separate instance-level work (backlog B196). Keep a recovery credential or restore a backup.

## Alternatives considered

1. **A `super_admin` flag or role above `administrator`.** Rejected: it ranks
   power instead of typing scope, so a leaked key with that role is worse,
   not safer; it has no place to record *which* sites the holder owns; and
   every vendor surveyed moved away from it (Azure's "elevate access" is the
   audited escape hatch, not the model).
2. **A second MCP package (`@lumibase/mcp-admin`).** Rejected for now: it
   doubles release and docs surface, and the credential already carries the
   information needed to choose the tool set. Revisit if the organization
   tool set grows past ~15 tools.
3. **Treat `__default__` as the "root site" and hang others under it.**
   Rejected: it conflates instance settings with a tenant, keeps `sites`
   owner-less, and would make deleting the root site catastrophic.
4. **Model organization roles with the site Policy DSL (ADR-008).** Rejected:
   the organization vocabulary is nine fixed actions; the DSL's
   collection/field/row semantics do not apply, and a fixed enum is easier to
   reason about in a security review.

## References

- `apps/cms/src/routes/admin.ts` — former `POST/DELETE /sites` (removed in #666)
- `apps/cms/src/middleware/control-plane-access-guard.ts` — existing
  site-scoped "control plane" (unchanged)
- `apps/cms/src/services/effective-capability-service.ts` — caller classes
- `apps/cms/src/services/api-key-publishable.ts` — prefix precedent (`lbk_pub_`)
- `packages/database/src/schema/{core,access}.ts` — `sites`, `users`, `api_keys`
- `packages/mcp-server/src/{client,governed}.ts` — token/site configuration
- `docs/en/security/user-management.md` §7 — prior MCP exposure assessment
- ADR-003 (HITL), ADR-008 (Policy DSL), ADR-010 (table prefix), ADR-011 (realms)
- Spec: `.kiro/specs/organizations/`
