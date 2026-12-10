---
version: 8
lastUpdated: 2026-12-10T16:31:35.389Z
sourceLang: en
contentHash: aeba5d9377ba02f8
codeVerified: 2026-12-10T16:31:35.389Z
codeVerifiedHash: aeba5d9377ba02f8
codeVerifiedClaims: 50
---

# Release Flags

Release flags let a feature be merged to `main` and deployed while it stays
**dark**: the code ships, but nothing runs until LumiBase releases it with a
signed manifest, or an operator forces it on. Once released, a site admin can
choose whether their site uses it.

This is the first part of [#869](https://github.com/khuepm/LumiBase/issues/869).
The in-app **Upgrade** button, the second part, is described in
[Upgrades](../operations/upgrades.md).

## How a flag is decided

Every flag is declared once, in `apps/cms/src/modules/release-flags/registry.ts`,
with a stage, an owner issue and a removal date. Its state is computed in two
layers.

**1. Release gate (whole deployment).** The first source that has a value wins:

| Order | Source | Set by |
|---|---|---|
| 1 | `LUMIBASE_RELEASE_FLAGS` | The operator (env). The kill switch. |
| 2 | The accepted signed manifest | LumiBase |
| 3 | The flag's stage | The code: `ga` is released, `dark` and `beta` are not |

**2. Site choice.** Only for released flags declared `siteToggle`. The first
source that has a value wins:

| Order | Source | Set by |
|---|---|---|
| 1 | The site's choice | A site admin (`PUT /api/v1/release-flags/site`) |
| 2 | The organization default | An owner or admin of the organization that owns the site (`PUT /api/v1/orgs/{orgId}/release-flags`) |
| 3 | The flag's `siteDefault` | The code |

A site can never turn on a feature the release gate keeps off, and neither can
its organization. The organization default only fills in for sites that never
chose: it never overrides a site admin's choice. An organization owner or
admin already administers every site of the organization
([ADR-013](../architecture/decisions/adr-013-organization-plane.md)), so a
choice that must hold on one particular site is made on that site.

Organization defaults apply only to flags whose site choice is stored under
`release.flags`. The switches that predate the registry (see
[Existing switches](#existing-switches)) keep their choice in each site's own
settings and take no organization default: their feature readers treat "never
chose" as off, and an organization default must not be able to turn on, for
example, `/api/v1/mcp` on sites whose admins never opted in.

The resolver is `apps/cms/src/modules/release-flags/resolver.ts`.

## Releasing a feature (LumiBase side)

A manifest lists the flags to release and is signed with Ed25519. Use
`scripts/release-flags/manifest.mjs`:

```bash
# once: create the key pair; keep the private key out of the repository
node scripts/release-flags/manifest.mjs keygen --out ./keys --key-id lumibase-release-v1

# each release: sign the full set of flags you want released
node scripts/release-flags/manifest.mjs sign \
  --key ./keys/lumibase-release-v1.private.pem --key-id lumibase-release-v1 \
  --flags content-environments=on --out manifest.json
```

A manifest replaces the previous one as a whole. Include every flag you want
released, not only the one that changed. `sign` refuses a manifest with no
flags, because it would withdraw every released feature; pass `--allow-empty`
if that is what you mean.

An instance accepts a manifest only when all of these hold:

- the key id is in `LUMIBASE_RELEASE_PUBLIC_KEYS` and the signature is valid;
- `issuedAt` is not more than 5 minutes in the future;
- `notAfter`, when present, has not passed;
- `audience` is `"*"` or contains `LUMIBASE_INSTANCE_ID`;
- `issuedAt` is later than the manifest already accepted. Sending the same
  manifest again is a no-op.

The last rule stops an old manifest from being replayed to roll flags back. To
turn a feature off, sign a newer manifest with the flag set to `off`.

### Hybrid (post-quantum) signing keys

`keygen --hybrid` creates an Ed25519 + ML-DSA-65 key pair. `sign` reads the
scheme from the key and adds `"alg": "ed25519+ml-dsa-65"` to the envelope; the
signature is valid only when both parts are. Hybrid keys need Node 24.7 or
newer.

```bash
node scripts/release-flags/manifest.mjs keygen --out ./keys --key-id lumibase-release-v2 --hybrid
```

An instance accepts only hybrid envelopes under a hybrid key, so removing
`alg` or sending only the Ed25519 part is refused as a bad signature. An
instance older than this feature refuses a hybrid envelope, and swapping the
PEM behind an existing key id withdraws what that key signed. Introduce a
hybrid key as a rotation to a **new key id** (below), after the instances on
the channel have upgraded. Format and rationale:
[Cryptography inventory](../security/cryptography-inventory.md).

## Delivering the manifest to an instance

There are two channels. Both go through the same verification.

- **Push.** The bootstrap admin sends the envelope to
  `PUT /api/v1/release-flags/manifest`. This works without outbound network
  access.
- **Pull (opt-in).** Set `LUMIBASE_RELEASE_MANIFEST_URL` to an `https://` URL
  that serves the envelope. The instance fetches it in the background, at most
  every `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` seconds (default 300, minimum 60).
  The bootstrap admin can trigger a fetch with
  `POST /api/v1/release-flags/manifest/pull`.

  The pull does not wait for traffic: the instance also pulls once at start
  and from a one-minute schedule (`node-cron` in the Docker worker process,
  the Cron Trigger `scheduled` handler on Workers). A scheduled pull runs only
  when `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` has passed since the last attempt
  by any replica, so several replicas still pull about once per interval.

If a fetch fails or a manifest is rejected, the instance keeps the manifest it
already accepted. Losing contact with LumiBase never turns a released feature
off. The pull does not follow redirects.

Every accepted or rejected manifest, from either channel, is written to the
audit log at instance scope (no site), as `release_flags.manifest_accepted` or
`release_flags.manifest_rejected`.

**Revoking a key.** A stored manifest counts only while the key that signed it
is still in `LUMIBASE_RELEASE_PUBLIC_KEYS` with the same PEM. Removing a key, for
example after a leak, withdraws every manifest it signed: flags fall back to
their stage default until a manifest signed by a trusted key arrives.

## Operating the release channel (LumiBase side)

This is how LumiBase runs the issuing side. Self-hosted operators only need the
public key and, if they opt in, the pull URL.

**Key custody.** The release private key exists in two places only: the
`LUMIBASE_RELEASE_SIGNING_KEY` secret of the GitHub environment
`release-manifest`, and an offline backup held by the maintainers. It is never
committed, never written to a CI log or disk, and never stored on an instance —
instances hold public keys only. The environment requires reviewer approval
and only allows the `main` branch, so a manifest is issued by one person and
approved by another.

**Issuing.** Run the **Release manifest** workflow
(`.github/workflows/release-manifest.yml`, manual dispatch) with a channel and
the full list of released flags. It shows the manifest currently published on
that channel, signs a new one with `manifest.mjs sign --key-env` (the key is
read from the environment, not a file), verifies it with `manifest.mjs verify`
against the published public keys and the channel's audience, uploads it to
`<bucket>/flags/<channel>.json`, and keeps the envelope as a run artifact. It
needs these settings on the `release-manifest` environment:

| Name | Kind | Value |
|---|---|---|
| `LUMIBASE_RELEASE_SIGNING_KEY` | secret | Private key (PEM): Ed25519, or the two blocks of a hybrid key |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | secret | R2 write access to the manifest bucket |
| `LUMIBASE_RELEASE_KEY_ID` | variable | Key id of the signing key, e.g. `lumibase-release-v1` |
| `LUMIBASE_RELEASE_PUBLIC_KEYS` | variable | The same JSON instances use |
| `LUMIBASE_RELEASE_MANIFEST_BUCKET` | variable | R2 bucket that serves the manifests |
| `LUMIBASE_RELEASE_MANIFEST_BASE_URL` | variable | Public `https://` URL of that bucket |

**Audiences.** Each LumiBase-operated environment has its own channel and
instance id, set in `apps/cms/wrangler.toml`: `lumibase-staging`,
`lumibase-production`, `lumibase-demo`, `lumibase-dev`. A manifest issued for
one of them carries that id as its `audience`, so it cannot be replayed on
another environment. Point each environment's `LUMIBASE_RELEASE_MANIFEST_URL`
at `<base>/flags/<instance id>.json`. The `public` channel is signed with
audience `"*"` for self-hosted instances that opted in to the pull.

**Rotating the key.**

1. `manifest.mjs keygen --key-id lumibase-release-v2` on an offline machine.
2. Add the new public key next to the old one in `LUMIBASE_RELEASE_PUBLIC_KEYS`
   everywhere (instances and the workflow variable) and deploy. Both keys are
   now trusted.
3. Replace `LUMIBASE_RELEASE_SIGNING_KEY` and `LUMIBASE_RELEASE_KEY_ID` with the
   new key and issue a new manifest on every channel.
4. After every instance reports the new manifest (`acceptedIssuedAt` in
   `/health`), remove the old public key everywhere. Manifests it signed stop
   counting from then on.
5. For a leaked key, skip the overlap: remove the old key first (flags fall
   back to their stage defaults) and issue with the new one.

**Monitoring.** With observability access (`/metrics` credentials),
`GET /health` adds `releaseManifest`: `pull` (`not-configured`, `pending`, `ok`
or `failing`), `lastAttemptAt`, `lastSuccessAt`, `acceptedIssuedAt`,
`consecutiveFailures` and `lastError`. The history is shared by every replica
through the runtime cache. A failing pull never degrades the health status,
because the accepted manifest stays in force. `/metrics` exposes
`lumibase_release_manifest_pulls_total{outcome}`,
`lumibase_release_manifest_consecutive_failures` and
`lumibase_release_manifest_last_success_timestamp_seconds`.

## Configuration

| Variable | Purpose |
|---|---|
| `LUMIBASE_RELEASE_PUBLIC_KEYS` | JSON `{ "keyId": "<PEM>" }` of trusted signing keys. Several keys allow rotation. A hybrid key is one string with both `PUBLIC KEY` blocks. Without it, every manifest is refused. |
| `LUMIBASE_RELEASE_FLAGS` | Operator override, e.g. `content-environments=on,other=off`. Unknown keys are ignored and logged. |
| `LUMIBASE_RELEASE_MANIFEST_URL` | Opt-in pull URL. Plain `http` is allowed only for loopback. |
| `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` | Pull interval in seconds. |
| `LUMIBASE_INSTANCE_ID` | This deployment's id, matched against a manifest's `audience`. |

## API

| Method and path | Who | Purpose |
|---|---|---|
| `GET /api/v1/release-flags` | Any member | Members get `{ key, enabled }` for released flags only, so unreleased keys stay hidden; site admins get every flag with stage, source, owner and removal date. |
| `PUT /api/v1/release-flags/site` | Site admin | `{ "flags": { "<key>": true \| false \| null } }`. `null` clears the choice. |
| `GET /api/v1/orgs/{orgId}/release-flags` | Organization member (`org:read`), including an `lbo_` key | The flags an organization can default, with the deployment's release state, `siteDefault` and the organization's `organizationValue`. Roles without `org:settings:write` see released flags only. |
| `PUT /api/v1/orgs/{orgId}/release-flags` | Organization owner or admin (`org:settings:write`), as a person | `{ "flags": { "<key>": true \| false \| null } }`. `null` clears the default. Refuses `UNKNOWN_FLAG`, `NOT_SITE_TOGGLE` and `NOT_ORGANIZATION_DEFAULT` (a switch that predates the registry). Organization keys get `403`, like other organization settings. |
| `GET /api/v1/release-flags/manifest` | Bootstrap admin | Accepted manifest (with `trusted`: whether its key is still trusted), trusted key ids, last pull result. |
| `PUT /api/v1/release-flags/manifest` | Bootstrap admin | Submit a signed envelope. |
| `POST /api/v1/release-flags/manifest/pull` | Bootstrap admin | Fetch from the configured URL now. |

The manifest endpoints refuse API keys. A rejected manifest answers
`MANIFEST_REJECTED` with a `reason`: `422` for a bad signature, unknown key,
expired, not yet valid, wrong audience or malformed payload; `409` for `STALE`
(older than the accepted one) or when no trusted key is configured.

The organization defaults are stored in `lumibase_organizations.settings`
under `releaseFlags`. `PATCH /api/v1/orgs/{orgId}` can also write that object;
only booleans for flags that take an organization default are read from it,
so any other value there is ignored. Each change through
`PUT /api/v1/orgs/{orgId}/release-flags` is audited as
`release_flags.organization_updated` at instance scope, in addition to the
generic `organization_mutation` entry.

## Studio

**Settings → System → Release flags** lists the flags for the active site.

- Site admins see every declared flag: description, stage, whether this
  deployment released it and why (the operator, the LumiBase manifest or the
  stage default), whether it is on for this site and why (follows the release,
  chosen for this site, organization default, or site default), owner and
  removal date.
- A released flag declared `siteToggle` has a switch for the site, and a
  **Use default** button clears the site's choice (`null`). When the
  organization set a default, the button reads **Use organization default**. The switch is
  disabled with an explanation while the deployment has not released the flag.
- Members see only the released flags and whether each is on, read-only.
- Managing the signed manifest stays an API for the bootstrap admin; Studio
  has no page for it.

**Organization → Release flags** lists the flags an organization can default.
Owners and admins switch the default on or off for the organization's sites,
or clear it with **Clear default**; other roles see it read-only.

Other Studio screens hide the UI of a feature whose flag is off with
`useReleaseFlag(key)` or `<ReleaseFlagGate flag="…">` from
`apps/studio/src/lib/release-flags.tsx`. The list is read once per session and
site; a read error keeps the feature hidden. Hiding is a convenience — the
server still answers `404` on a gated route.

## Gating code (developers)

```ts
import { requireReleaseFlag, isReleaseFlagEnabled } from '../modules/release-flags';

// A whole route: answers 404 NOT_FOUND, like an unknown route, while off.
router.post('/environments', requireReleaseFlag('content-environments'), handler);

// A branch inside a handler.
if (await isReleaseFlagEnabled(c, 'content-environments')) { /* ... */ }
```

Keys are typed: a key that is not declared in the registry does not compile.
The states are evaluated once per request and kept on the request context.

Rules for a new flag:

1. Declare it in `registry.ts` with `stage: 'dark'`, an `owner` issue and a
   `removeBy` date. A test fails once `removeBy` has passed.
2. **A flag gates code, not schema.** Migrations run whether the flag is on or
   off, so every migration behind a flag must be additive and safe while the
   feature is off.
3. When the feature is generally available, delete the flag and its checks.

## Existing switches

Before the registry, several features had their own per-site switch in
`lumibase_settings`. Each one is either a **release gate** (it decides whether
a rolled-out feature runs at all) or a **configuration value** (it tunes how a
feature that is already available behaves). Only release gates belong in the
registry ([#896](https://github.com/khuepm/LumiBase/issues/896)).

Release gates are declared in the registry with `stage: 'ga'`, `siteToggle`
and `siteDefault: false`, and keep their original storage through
`siteSetting`. No stored value moved:

| Flag | Stored in | Reader |
|---|---|---|
| `content-os.reconciler` | `contentOs.reconciler` | `getContentOsFlags` |
| `content-os.veto-window` | `contentOs.vetoWindow` | `getContentOsFlags` |
| `content-os.agent-review` | `contentOs.agentReview` | `getContentOsFlags` |
| `content-os.mcp` | `contentOs.mcp` | `getContentOsFlags` |
| `ai-decisions.flows` | `aiDecisions.flows` | `readDecisionSettings` |
| `ai-decisions.drift` | `aiDecisions.drift` | `readDecisionSettings` |

What this changes, and what it does not:

- With no manifest and no `LUMIBASE_RELEASE_FLAGS`, every site behaves as
  before: `ga` is released, so the stored value decides.
- A manifest or `LUMIBASE_RELEASE_FLAGS` can now **withdraw** one of these
  features on a whole deployment, e.g. `content-os.mcp=off`. It can never turn
  a feature on for a site that has not chosen it.
- `PUT /api/v1/release-flags/site` writes the choice to the original object
  (`contentOs`, `aiDecisions`), so the feature's reader and the existing
  settings screens see the same value.
- `ai-decisions.flows` and `ai-decisions.drift` also need the site's AI
  decisions opt-in (`aiDecisions.enabled`); the flag alone does not send
  content to a provider.
- Code that runs outside a request (reconciler cycles, queue consumers) reads
  the release gate with `resolveStoredSiteFlags` from
  `modules/release-flags/gate.ts`. If the manifest cannot be read, the last
  manifest the process read still applies, so a read error never switches a
  withdrawn feature back on.

Configuration values stay where they are, read by their own endpoints:

| Settings key | Why it is configuration |
|---|---|
| `aiDecisions` (`enabled`, limits, `review`) | `enabled` is the site's consent to send content to a provider and its kill switch; `review` is a per-collection pilot. |
| `files.dam` | Delete policy, version retention, metadata and malware scanning options. |
| `openapi` | Whether the live OpenAPI document is exposed and to which callers. |
| `encryption.envelope` | Security mode with a background migration, changed with step-up auth. |
| `deployment.environments` | Mapping of deploy targets to environments and approval gates. |
| `cdc_feed`, `erasureDualControl`, `media.signedTransform`, `upload_policy`, `password_policy`, `login_security_policy`, `preview`, `locales`, `revalidation.targets`, `retention.policies` | Operational settings, not feature switches. |

## Limits

- **Not a security or licensing boundary on self-hosted instances.** The code
  and the repository are open, and the operator can set
  `LUMIBASE_RELEASE_FLAGS`. Use flags to stage releases, not to restrict paid
  features.
- **The pull channel contacts a LumiBase server.** It is off unless
  `LUMIBASE_RELEASE_MANIFEST_URL` is set.
- **Propagation is not instant across replicas.** The replica that accepts a
  manifest uses it immediately; other replicas read it within 30 seconds. A site
  choice made through the API is visible on the next request. A write through
  the generic settings endpoint to `release.flags`, `contentOs` or
  `aiDecisions` drops the cached copy, so it is visible on the next request
  too; a change made directly in the database can take up to 60 seconds.
  An organization default written through either organization endpoint is
  visible on the next request; one written directly in the database can take
  up to 60 seconds, and a site moved to another organization picks up the new
  organization's defaults within 10 minutes (the site → organization cache).

## Multi-tenancy

| Resource | Scope | Why |
|---|---|---|
| Accepted manifest (`lumibase_release_manifests`, one row) | Deployment-wide | It records what the deployment released. It holds no tenant data. |
| `LUMIBASE_RELEASE_FLAGS`, trusted keys, pull URL | Deployment-wide | Operator configuration. |
| Site choices (`lumibase_settings`, key `release.flags`, and `contentOs` / `aiDecisions` for existing switches) | Per site | Under the existing `site_isolation` RLS policy. |
| Cache entry `release-flags:site:v2:{siteId}` | Per site | The key contains the site id. |
| Organization defaults (`lumibase_organizations.settings.releaseFlags`) | Per organization | Read for a site through the site's own `organization_id`; written only through organization routes guarded by membership of that organization. |
| Cache entry `release-flags:org:v1:{organizationId}` | Per organization | The key contains the organization id. |

Verified by `apps/cms/src/modules/release-flags/__tests__/release-flags.db.integration.test.ts`
, `legacy-switches.db.integration.test.ts` and `routes.db.integration.test.ts`
in the same folder: a choice on one site does
not change another site, and a gated route opens only on the site that chose it.
`organization-defaults.db.integration.test.ts` checks that an organization
default reaches only that organization's sites and that other organizations,
site keys and organization keys cannot change it.
