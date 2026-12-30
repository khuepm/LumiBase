---
version: 64
lastUpdated: 2026-12-30T22:18:32.753Z
sourceLang: en
contentHash: ca05aef3273f1223
codeVerified: 2026-12-30T22:18:32.753Z
codeVerifiedHash: ca05aef3273f1223
codeVerifiedClaims: 216
---

# Environment Variables Reference

<!-- verify-code-refs: planned LUMIBASE_REALTIME_ENABLED -->

> **For AI agents:** All required variables must be set before starting the CMS API. Missing required variables will cause startup to fail with an explicit error message.

This page documents every environment variable and Cloudflare binding used by LumiBase.

---

## Core runtime

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LUMIBASE_ENV` | ✓ | — | Environment label: `development`, `staging`, `production` |
| `LUMIBASE_RUNTIME` | Docker only | `cloudflare` | `docker` for Node.js/Docker; Cloudflare Workers infers from bindings |
| `CORS_ALLOWED_ORIGINS` | ✓ in production | — | Comma-separated browser origins allowed to call the API; `*` is rejected in production. On Docker, when unset, the image entrypoint uses this deployment's own origin (`LUMIBASE_PUBLIC_URL`, then the platform's public URL) — the Studio is served from that origin. A value with no host, such as `https://`, counts as unset |
| `LUMIBASE_PUBLIC_URL` | ✗ | — | Public origin of this deployment, e.g. `https://cms.example.com`. Read by the image entrypoint to default `CORS_ALLOWED_ORIGINS` and to print the setup wizard URL. Without it the entrypoint uses `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN` or `FLY_APP_NAME` when the platform sets them. See [One-click deploys](./one-click.md). The server also uses it to build the MCP OAuth resource URI (`<origin>/api/v1/mcp…`) that a token's `aud` must match. Without it that origin comes from the request (upgraded to `https` by `X-Forwarded-Proto`), so **set it behind a TLS-terminating proxy** when you use the [remote MCP connector](../agent-setup/oauth-connector.md). Password-reset links for accounts that reach beyond one site point here unless `LUMIBASE_STUDIO_URL` is set; without either, those accounts get no reset email ([details](../security/user-management.md#who-carries-the-reset-link)) |
| `LUMIBASE_STUDIO_URL` | ✗ | — | Public origin of Studio, e.g. `https://studio.example.com`. Set it when Studio is served from a different origin than the API (for example Studio on Cloudflare Pages, the API on a Worker). Password-reset links for accounts that reach beyond one site point to `<origin>/reset-password`; it takes precedence over `LUMIBASE_PUBLIC_URL` for those links only. Leave `LUMIBASE_PUBLIC_URL` on the API origin, because member email links, Git webhooks and the MCP resource URI are built from it The "forgot admin path" email links to `<origin><admin path>/login` the same way. |
| `JWT_SECRET` | ✓ | — | Secret for signing/verifying application JWTs. Min 32 chars: on Node/Docker a production start (`NODE_ENV` or `LUMIBASE_ENV` is `production`) fails when it is shorter, and the Docker entrypoint stops before migrations run. Cloudflare Workers has no startup check, so verify the length yourself. **For Cloudflare production, set with `wrangler secret put JWT_SECRET --env production`; never commit or place in `[env.production.vars]`.** |
| `TOKEN_SIGNING_KEY_<id>` | ✗ | — | EC P-256 key as a JWK JSON string; `<id>` is its `kid`. Published (public part only) at `/.well-known/jwks.json`. **Set as a secret.** Also read from `TOKEN_SIGNING_KEY_<id>_FILE` on Docker. See [Token signing keys](../operations/token-signing-keys.md) |
| `TOKEN_SIGNING_ACTIVE_KEY_ID` | ✗ | — | Which `TOKEN_SIGNING_KEY_<id>` signs session tokens (ES256). Unset: they are signed with HS256 over `JWT_SECRET` |
| `SESSION_TOKEN_HS256` | ✗ | `accept` | `reject` stops HS256 session tokens from verifying, closing the migration to ES256. Needs `TOKEN_SIGNING_ACTIVE_KEY_ID` |
| `LUMIBASE_DEV_AUTH` | Local dev only | `false` | Set to `true` to accept unsigned `Bearer dev:<email>:<role>` tokens in local dev, skipping sign-in. **Never enable in production; `pnpm release:check` fails if production resolves to `true`.** |
| `LUMIBASE_ALLOW_ORG_SIGNUP` | Optional | unset | Set to `true` to allow authenticated Studio users to create organizations. Bootstrap instance operators may create organizations without this flag. Site creation and deletion use the organization API; the legacy admin site-management routes and their test-only flag have been removed. |
| `LUMIBASE_MCP_ORG_TOOLS` | Optional | `on` | Set to `off` to disable organization MCP globally, regardless of `contentOs.mcp.allowOrganizationTools`. Any other value leaves the per-organization setting authoritative; that setting defaults to `false`. This does not disable site MCP. |
| `LUMIBASE_REALTIME_ENABLED` | ✗ | — | **Not implemented.** Nothing reads this yet; setting it has no effect. Tracked as the "explicit enablement" goal in [realtime implementation](../architecture/realtime-websocket-implementation.md). |
| `VITE_LUMIBASE_ALLOW_ADMIN_PATH_REDIRECT` | Setup/debug only | `false` | Client-side opt-in that allows convenience redirects to the private admin path. Keep unset in production except for a temporary controlled setup/debug window. |

The admin path is **not** configured by an environment variable. It is chosen during
the Setup Wizard and stored in the database, so it can be rotated without a
redeploy — and so it never sits in a build artifact.

It is private operational state. Do not expose it through `VITE_*` environment
variables or client build metadata, and do not automatically redirect
public/setup routes to it in production. See
[Private admin path](./private-admin-path.md).

---

## First-run setup

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LUMIBASE_REQUIRE_SETUP_TOKEN` | ✗ | **on in production**, off elsewhere | Makes `POST /api/v1/setup/complete` demand a one-time setup token. `true` / `1` / `yes` turns it on, `false` / `0` / `no` turns it off on purpose (automated provisioning). Unset, it is on when `LUMIBASE_ENV` or `NODE_ENV` is `production` (#992) or when `LUMIBASE_SETUP_TOKEN` is set — otherwise whoever reaches the port first creates the admin account. Node/Docker mints the token at startup and prints it once as `[lumibase-cms] SETUP_TOKEN=…`. |
| `LUMIBASE_ADMIN_REQUIRE_MFA` | ✗ | **on in production** with an encryption key, off elsewhere | Whether the setup wizard binds an `enforceTfa` "Administrator MFA" policy to the Administrator role (#987), so the first admin enrols a second factor before using the Studio. `true` / `1` / `yes` on (passkeys work without an encryption key), `false` / `0` / `no` off. Read once, at setup. |
| `EXTENSION_RUNTIME` | ✗ (Node/Docker) | **`process` in production**, `in-process` elsewhere | Where server extensions run (#990, ADR-015). `process`: each extension in its own child process with an empty environment and Node's permission model; its `ctx` calls are checked by the CMS. `in-process`: inside the CMS process. Ignored on Cloudflare Workers (always in process). |
| `LUMIBASE_EGRESS_RESTRICTED` | ✗ | off | Set it to `true` once the CMS's outbound traffic cannot reach cloud metadata or private networks (#1009, ADR-015). The Helm chart sets it with `networkPolicy.egress.restrict`; elsewhere set it after adding firewall, Docker network or egress-proxy rules. Without it, production with `EXTENSION_BUNDLE_ORIGINS` logs a startup warning and `lumibase doctor --security` reports `extension-egress-unrestricted`. It only records the fact; it restricts nothing itself. |
| `PASSWORD_HASH_SCHEME` | ✗ | **`scrypt` on Node/Docker**, `pbkdf2` on Workers | Scheme for new password hashes (B230): `scrypt` (memory-hard, N=2^15 r=8 p=3) or `pbkdf2`. A login re-hashes a password stored with another scheme or a lower cost. Every stored hash verifies on every runtime; on Workers scrypt runs in JavaScript (~300 ms of CPU per login), so set `scrypt` there only on a plan whose CPU limit allows it. |
| `PASSWORD_PBKDF2_ITERATIONS` | ✗ | `100000` | PBKDF2 work factor for new hashes when the scheme is `pbkdf2`, 100,000–2,000,000; logins re-hash older passwords up to it (#994). New PBKDF2 hashes on Cloudflare Workers stay at 100,000 (Web Crypto's limit), but Workers verify higher-iteration hashes in JavaScript, so moving a database there locks nobody out (B230). |
| `API_KEY_DEFAULT_TTL_DAYS` | ✗ | `90` | Lifetime of an API key created without `expiresAt` (#994). `0` restores the old never-expires default; an explicit `"expiresAt": null` always creates a non-expiring key. |
| `FILE_UPLOAD_ALLOW_UNCATALOGUED_MIME` | ✗ | off | `true` lets `FILE_UPLOAD_ALLOWED_MIME_TYPES` admit types outside the upload catalogue, which are accepted without content sniffing (#993). Reported by `lumibase doctor --security`. |
| `LUMIBASE_SETUP_TOKEN` | ✗ (secret) | — | Your own setup token, at least 24 characters (`openssl rand -base64 32`); a shorter value is ignored. Required to complete setup on **Cloudflare Workers** in production (`wrangler secret put LUMIBASE_SETUP_TOKEN`), which have no startup step to mint one. On Node/Docker it replaces the minted token. Remove it once setup is done. |

With the flag on, every process that serves HTTP (`LUMIBASE_PROCESS_ROLE` `web` or
`all`) mints the token as it starts, before it accepts requests, and prints it once:

```text
[lumibase-cms] SETUP_TOKEN=<token>
```

Paste it into the setup wizard, or send it as `setupToken` to `/setup/complete`. Only
its SHA-256 hash is stored, and the hash is cleared when setup completes.

A restart does **not** print a new token: the stored hash is kept so a token you already
have stays valid, and the startup log says so instead. If you lost the line, clear the
hash and restart — the next start prints a fresh token:

```sql
UPDATE lumibase_system_state SET setup_token_hash = NULL WHERE id = 'singleton';
```

Several replicas starting at once print exactly one token between them, so read it
from whichever replica printed it.

**Cloudflare Workers:** not supported. A Worker has no process start to mint the token
in, so with the flag on `/setup/complete` answers `503 SETUP_TOKEN_NOT_ISSUED` with an
explanation instead of accepting a token. Leave the flag unset there and complete setup
right after deploying.

---

## Encryption

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENCRYPTION_KEY` | Before first use | — | Base64 of 32 random bytes (`openssl rand -base64 32`). Wraps encrypted item fields and TOTP two-factor seeds. Resolved as key version `v0`. Production requires standard, padded base64 of 16, 24 or 32 bytes; the value is used exactly as supplied (CDC derives its key from the string), so never re-encode an existing key. **Set as a secret** (`wrangler secret put ENCRYPTION_KEY --env production`); never commit it or place it in `[env.production.vars]` |
| `ENCRYPTION_KEY_<id>` | ✗ | — | Versioned key material, e.g. `ENCRYPTION_KEY_v1`, used for rotation |
| `ENCRYPTION_ACTIVE_KEY_ID` | ✗ | only configured key, else `v0` | Which key version encrypts new data |
| `ENCRYPTION_KEY[_<id>]_FILE` | ✗ | — | Path to read the key from instead of the variable (Docker secrets). The direct variable wins |

"Before first use" means before anyone enrolls in 2FA or writes an encrypted
field — not before boot. Without a key, enrollment fails closed with a `500`
rather than a typed error.

> **Once seeds exist, a key can never be removed.** TOTP seeds pin the key
> version that wrapped them and are **not** re-wrapped by the envelope
> migration, so retiring an old key locks those users out of their second
> factor. Rotation is also not a remedy for a leaked key. See
> [Encryption key operations](../operations/encryption-keys.md).

---

## Authentication (Cloudflare Access)

The CMS signs users in itself (password, passkey, magic link, social login, TOTP), so sign-in
needs only `JWT_SECRET` from [Core runtime](#core-runtime). Trusted external OIDC issuers are
configured per site through `/api/v1/admin/auth/issuers`, not here: see
[External JWT authentication](../security/external-jwt-auth.md). The variables below matter only
when Studio sits behind Cloudflare Access.

| Variable | Required | Description |
|----------|----------|-------------|
| `CF_ACCESS_CERTS_URL` | CF Access only | Cloudflare Access JWKS URL for admin tunnel auth |
| `CF_ACCESS_AUDIENCE` | CF Access only | Cloudflare Access application audience tag |

---

## Database

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Docker only | PostgreSQL connection string (e.g., `postgres://user:pass@host:5432/lumibase`) |
| `DATABASE_POOL_MIN` | ✗ | Minimum DB pool connections (default: `2`) |
| `DATABASE_POOL_MAX` | ✗ | Maximum DB pool connections (default: `10`) |
| `DATABASE_SSL` | ✗ | `true` to require SSL for DB connection |
| `LUMIBASE_DB_RLS` | ✗ | Request-path RLS scope: `off` (default) or `enforce`. Any other value fails closed (startup error on Docker, `503 RLS_MISCONFIGURED` on Workers). See [Request-path RLS scope](../features/rls-request-scope.md) |
| `LUMIBASE_OPS_TOKEN` | ✗ | Static bearer secret (≥ 32 chars) for the read-only ops diagnostics plane `/api/v1/ops/*` and error capture lookup. Unset or shorter: the plane answers 404 everywhere. See [Ops diagnostics](../features/ops-diagnostics.md) |
| `LUMIBASE_INSTANCE_TOKEN` | ✗ | Static bearer secret (≥ 32 chars) of the instance operator. Authorizes one operation: `POST /api/v1/instance/organizations` (create an organization with its first site; creation only). Unset or shorter: the instance plane answers 404 everywhere. See [ADR-013 §6](../architecture/decisions/adr-013-organization-plane.md) |
| `LUMIBASE_INSTANCE_RATE_LIMIT` | ✗ | Requests per minute per IP on the instance plane (default: `30`). `0` or an invalid value falls back to the default; this limiter cannot be turned off, and it answers `503` when the rate limiter is unavailable. The client IP comes from `CF-Connecting-IP`. Without it (for example on Docker with no Cloudflare in front) the IP is unknown: callers holding the instance credential then share one bucket and everyone else shares another, so anonymous traffic cannot use up the operator's budget |
| `DATABASE_SYSTEM_URL` | With `LUMIBASE_DB_RLS=enforce` (Docker) | Connection string of the system role (`BYPASSRLS`) used by workers, cron and system routes. Unset: those paths use `DATABASE_URL`. Also read from `DATABASE_SYSTEM_URL_FILE` |

For Cloudflare Workers, use the `HYPERDRIVE` binding (see [Cloudflare Bindings](#cloudflare-bindings)).

---

## Cache

| Variable | Required | Description |
|----------|----------|-------------|
| `REDIS_URL` | Docker only | Redis connection string (e.g., `redis://localhost:6379`) |
| `LUMIBASE_REALTIME_TRANSPORT` | ✗ | Docker only. How realtime events reach the other replicas: `auto` (default: Redis pub/sub when `REDIS_URL` is set, else Postgres `LISTEN/NOTIFY`, else in-process), `redis`, `postgres`, or `memory` (in-process, single replica). See [Multiple Docker replicas](../features/websockets-realtime.md#multiple-docker-replicas). |
| `LUMIBASE_REALTIME_CHANNEL_PREFIX` | ✗ | Docker only. Channel prefix of the realtime transport (default: `lumi:realtime:site:`). Set a distinct one when two deployments share one Redis or one database. |
| `LUMIBASE_REALTIME_DATABASE_URL` | ✗ | Docker only, Postgres realtime transport. A direct connection string for `LISTEN/NOTIFY` (it does not work through a transaction-mode pooler). Default: `DATABASE_SYSTEM_URL`, then `DATABASE_URL`. |
| `CACHE_TTL_SCHEMA` | ✗ | Schema cache TTL in seconds (default: `60`) |
| `CACHE_TTL_PERMISSIONS` | ✗ | Permission cache TTL in seconds (default: `300`) |
| `CACHE_TTL_SETTINGS` | ✗ | Settings cache TTL in seconds (default: `60`) |
| `LUMIBASE_ACCOUNT_FILTER` | ✗ | `true` keeps a per-site [account filter](../features/caching.md#account-filter) for bulk existence checks (default: off). Docker needs Redis 8 or Redis Stack |
| `LUMIBASE_ACCOUNT_FILTER_CAPACITY` | ✗ | Most members one site's filter is sized for (default: `10000000`, about 12 MB at 1%) |
| `LUMIBASE_ACCOUNT_FILTER_ERROR_RATE` | ✗ | Target false-positive rate, between 0 and 1 (default: `0.01`) |
| `LUMIBASE_ACCOUNT_FILTER_REBUILD_HOURS` | ✗ | Hours between full rebuilds of a site's filter (default: `24`) |

---

## Object storage

| Variable | Required | Description |
|----------|----------|-------------|
| `S3_ENDPOINT` | Docker/S3 only | S3-compatible endpoint URL (e.g., RustFS: `http://localhost:9000`) |
| `S3_ACCESS_KEY` | Docker/S3 only | S3 access key |
| `S3_SECRET_KEY` | Docker/S3 only | S3 secret key |
| `S3_BUCKET` | Docker/S3 only | Storage bucket name (default: `lumibase-media`) |
| `S3_BACKUP_BUCKET` | Docker only | Bucket `rustfs-init` creates for `docker/scripts/backup.sh` (default: `lumibase-backups`) |
| `S3_REGION` | ✗ | Region used to sign requests (SigV4); also passed to imgproxy as `IMGPROXY_S3_REGION` by the compose files (default: `us-east-1`) |
| `S3_FORCE_PATH_STYLE` | ✗ | Path-style addressing (`endpoint/bucket/key`); `false`, `0`, `no` or `off` switches to virtual-hosted style (default: `true`) |

The default region works for MinIO and Cloudflare R2. Providers that check the
signing region reject requests signed for the wrong one: for **OCI Object
Storage** set `S3_ENDPOINT=https://<namespace>.compat.objectstorage.<oci-region>.oraclecloud.com`
and `S3_REGION=<oci-region>` (e.g. `us-phoenix-1`); for **AWS S3** set the
bucket's region.

---

## Search (MeiliSearch)

| Variable | Required | Description |
|----------|----------|-------------|
| `MEILISEARCH_HOST` | If search enabled | MeiliSearch instance URL, e.g. `http://meilisearch:7700` |
| `MEILISEARCH_API_KEY` | If search enabled | MeiliSearch master or search API key |

---

## AI Copilot

| Variable | Required | Description |
|----------|----------|-------------|
| `LLM_PROVIDER` | ✗ | LLM provider: `openai`, `anthropic`, `claude`, `gemini`, `nvidia`, `vertex`, `workers-ai`, `echo` (default: `echo`, a stub that calls no model). An unknown name, or a provider without its credentials, makes each model call fail with `503 LLM_NOT_CONFIGURED` naming what is missing |
| `OPENAI_API_KEY` | If `openai` provider | OpenAI API key |
| `ANTHROPIC_API_KEY` | If `anthropic` / `claude` provider | Anthropic API key |
| `GEMINI_API_KEY` | If `gemini` provider | Google Gemini API key |
| `NVIDIA_API_KEY` | If `nvidia` provider | NVIDIA hosted-inference key (build.nvidia.com / NIM). Billed by NVIDIA. |
| `NVIDIA_BASE_URL` | ✗ | Override the NVIDIA endpoint — e.g. a self-hosted NIM container (`http://nim:8000/v1`). Defaults to `https://integrate.api.nvidia.com/v1`. |
| `VERTEX_ACCESS_TOKEN` | If `vertex` provider | Google Cloud OAuth 2.0 bearer (`gcloud auth print-access-token`). Tokens expire (~1h). **Billed to Google Cloud, not AWS.** |
| `VERTEX_PROJECT_ID` | If `vertex` provider | Google Cloud project id that owns the Vertex AI models. |
| `VERTEX_LOCATION` | ✗ | Vertex AI region (default: `us-central1`). |
| `LLM_MODEL` | ✗ | Model name override (e.g., `gpt-4.1-nano`, `claude-3-5-haiku-latest`, `gemini-3.5-flash`, `meta/llama-3.1-8b-instruct`) |
| `WORKERS_AI_GATEWAY` | Workers AI only | CF Workers AI gateway URL |

> **Provider ↔ billing:** `nvidia` and `vertex` call *external* clouds — NVIDIA
> and Google Cloud respectively — so their usage is **not** covered by AWS
> credit. `nvidia` (or a self-hosted NIM via `NVIDIA_BASE_URL`) and MeiliSearch
> are the pieces that pair naturally with AWS-hosted infrastructure.

### Generation quota

Every paid generation call outside the decision model is charged to a per-site quota **before** the provider is called: the Copilot turn (`POST /api/v1/ai/chat`, synchronous and `respond-async`), the generation skills (`aiContentAssist`, `aiSuggestField`, `describeImage`, `generateSeedData`, `repairTranslation`, … from the Copilot, MCP and agent runs), intent compile, and the constitution compiler and LLM judge. Decisions keep their own quota (`DECISION_SITE_*`) and are not charged here. With no provider configured (`echo`) nothing is charged or refused.

| Variable | Required | Description |
|----------|----------|-------------|
| `AI_SITE_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on admitted generation calls per site per clock hour (default `300`, range 0–1000000; `0` admits none). Over it → `429 AI_GENERATION_QUOTA_EXCEEDED` with `Retry-After`. |
| `AI_SITE_MAX_CONCURRENT` | ✗ | Platform ceiling on generation calls in flight per site (default `4`, range 1–1000). Over it → `429 AI_GENERATION_CONCURRENCY_LIMITED` with `Retry-After: 1`. |
| `AI_SITE_TOKENS_PER_DAY` | ✗ | Platform ceiling on estimated input + output tokens per site per UTC day (default `5000000`, range 0–1000000000; `0` admits none). A Copilot turn is about 8,000 tokens because of the tool catalogue, so the default is roughly 600 turns a day. Each call reserves an estimate and is settled with the provider-reported usage. Over it → `429 AI_GENERATION_BUDGET_EXCEEDED`. |
| `AI_PRINCIPAL_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on generation calls per user or API key per site per clock hour (default `120`, range 0–1000000; `0` admits none), so one member cannot use the whole site budget. Background work with no principal (reconciler agent runs) counts against the site limits only. Over it → `429 AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED`. |

Invalid values fall back to the default with a warning; the ranges and the meaning of `0` match the `DECISION_SITE_*` variables. A site can tighten these ceilings, never raise them, through its `aiGeneration` setting (`requestsPerHour`, `maxConcurrent`, `budgetPerDay`, `principalRequestsPerHour`). Each field of a site setting (`aiGeneration`, `aiEmbedding`, `aiRerank`) is read on its own: one that is present but not a whole number at or above its minimum reads as that minimum (`0`, or `1` for `maxConcurrent`), never as "no site limit"; the settings API refuses such a value, or an unknown field, with `400 SETTING_INVALID`. Counters live in the runtime cache (Redis on Docker, the per-site Durable Object counter on Workers). The quota **fails closed**: if the counters cannot be read or updated, the call is refused with `503 AI_GENERATION_QUOTA_UNAVAILABLE` and the provider is not called. It does not depend on the request rate limiter below.

> **Upgrading:** these limits apply to existing deployments as soon as the new
> version runs. A site that made more than 300 generation calls an hour, or a
> member that made more than 120, now gets `429`. Raise the platform ceilings in
> the environment if that is expected traffic.

### Machine translation budget

DeepL (`DEEPL_API_KEY`) is an instance credential shared by every site. Every DeepL call — `POST /api/v1/tm/translate`, `POST /api/v1/tm/translate-item`, locale generation jobs and the `translate` Flow operation — is charged to a per-site budget **before** DeepL is called. The site's language model, when it translates, is charged to the generation quota above instead. A translation-memory hit is free.

| Variable | Required | Description |
|----------|----------|-------------|
| `MT_SITE_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on DeepL calls per site per clock hour (default `1000`, range 0–1000000; `0` admits none). Over it → `429 MT_QUOTA_EXCEEDED` with `Retry-After`. |
| `MT_SITE_CHARS_PER_DAY` | ✗ | Platform ceiling on source characters sent to DeepL per site per UTC day (default `1000000`, range 0–1000000000; `0` admits none). Over it → `429 MT_BUDGET_EXCEEDED`. |
| `MT_PRINCIPAL_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on DeepL calls per user or API key per site per clock hour (default `300`, range 0–1000000; `0` admits none). Background work (locale jobs, the `translate` Flow operation) counts against the site limits only. Over it → `429 MT_PRINCIPAL_QUOTA_EXCEEDED`. |
| `MT_PRINCIPAL_CHARS_PERCENT` | ✗ | Share of the site's daily characters one user or API key may use per UTC day, in percent (default `50`, range 0–100; `0` admits none, `100` means no per-principal share). A job that fits the share but not what is left of it today → `429 MT_PRINCIPAL_QUOTA_EXCEEDED` with `Retry-After` (the next UTC day). A single job larger than the whole share → `429 MT_PRINCIPAL_QUOTA_EXCEEDED` without `Retry-After`, since waiting never helps: split it, or raise the share. |
| `TM_MAX_ENTRIES_PER_SITE` | ✗ | The most translation-memory entries one site may hold (default `50000`, range 0–10000000). At the limit `POST /api/v1/tm` answers `409 TM_FULL` (Studio says so when it cannot learn an edited translation). Provider translations are not stored in translation memory and do not count. |

A site can tighten these ceilings, never raise them, through its `machineTranslation` setting (`requestsPerHour`, `charsPerDay`, `principalRequestsPerHour`, `principalCharsPercent`). Each field must be a non-negative integer; an invalid value is refused when the setting is written, and one already stored reads as `0` (switched off). The budget **fails closed**: without a working runtime counter the call is refused with `503 MT_QUOTA_UNAVAILABLE` and DeepL is not called. A locale generation job that meets a refusal pauses with its progress kept and resumes when the window resets. Translation memory and machine translation (`/api/v1/tm`) refuse publishable API keys and frontend (subscriber) sessions with `403`, and every other caller needs permissions: `lumibase_translation_memory` (read: list and lookup; create, update, delete: entries) and `lumibase_machine_translation` `create` (run a paid translation; also needs memory read). Site admins bypass. One text is at most 20,000 characters, and one item translation at most 500 texts and 100,000 characters (`413 MT_REQUEST_TOO_LARGE`). An item translation is sized and reserved against the budget **before** its first DeepL call: one that does not fit what is left of the window is refused with `Retry-After` and nothing is charged; one that fits a user's or API key's daily share but not what is left of it is refused with `Retry-After`; one larger than that whole share, or needing more characters than the site's whole daily budget (for background work, its half), or more calls than an hourly limit allows, is refused without `Retry-After`. Texts are batched per DeepL request; one empty answer fails only that text (reported as `failed`), not the batch. Every paid translation is kept for 24 hours in an exact-match cache in the runtime cache (keyed by site, provider and its model, language pair, the text, the glossary and the style guide; never used for fuzzy matching, never part of translation memory), so a retry or a repeat within that time does not pay again (`cached` in the result). Background work (locale jobs, Flows) may use at most half of a site's hourly calls and daily characters, which keeps the rest for editors (at least 1 while the site limit is above 0). Lookup thresholds below 50 are raised to 50. Fuzzy matching loads each text's candidates closest in length first (lengths in code points), at most 5,000 per text and fewer when one request carries many texts (they share one scan budget), ranks them by a cheap bound and compares the best first, within a per-request work budget. Within those limits the answer is the one a full scan of the memory finds. Above them it is a cut-off, not a similarity search: when more entries than the limit are closer in length than a text's near match, that match is missed. On short UI strings this starts above about 5,000 entries; in the project's measurements a single lookup found the full-scan match for about half of the texts at 20,000 entries and about one in seven at 50,000 (the default `TM_MAX_ENTRIES_PER_SITE`), and fewer when one request carries many texts. A lookup that may have missed a match always says so (`meta.limited` on `/tm/lookup` and `/tm/translate`, `memory.limited` on `translate-item`); a miss is never silent. An indexed similarity search (PostgreSQL `pg_trgm`) is the planned follow-up. Entries with origin `mt` (unreviewed provider output) are matched exactly only, never fuzzily; a locale-generation suggestion approved on its own is stored as `human` (quality 90, or 100 when edited) and does match fuzzily, while one approved in bulk (`decide-bulk`, by filter, without its text being shown) stays `mt`.

> **When upgrading:** `/api/v1/tm` now checks permissions. Migration 0093 grants translation-memory read, create and update plus machine translation to every policy that may update content in a collection, and translation-memory delete to every policy that may delete content; it takes effect within a minute (cached permissions) or at restart. Policies without content update (read-only members and keys, keys without policies) keep no access; grant it in the Translation group of the permission editor in Studio. Each user or API key may now use at most 50% of a site's daily DeepL characters (`MT_PRINCIPAL_CHARS_PERCENT`; `100` restores the previous behaviour). Entries with origin `mt` no longer serve fuzzy matches. Locale-generation suggestions approved unedited before this version were stored as `mt` and stay exact-only; set their origin to `human` in Settings → Translation memory (or `PATCH /api/v1/tm/:id` `{ "source": "human" }`) to make them fuzzy candidates. An existing `machineTranslation` setting with a string, negative or fractional field now reads as `0` (that limit switched off) until it is corrected; policies created after migration 0093, or whose only `update` is on a pseudo-collection, need the grant from the Translation group of the Access screen.

### Unattended flow runs

Event, schedule and webhook flow runs start without a person, and a flow can trigger itself (an `http` step that writes an item through the public API, or calls its own trigger URL). These hard caps bound how often that can turn. They are taken when a run starts, so they bound execution, not the length of the queue. A refused event or scheduled run is not dropped: it is re-enqueued with a delay to a later window (at most `FLOW_RUN_MAX_DEFERRALS` times, each delay at most `FLOW_RUN_MAX_DEFER_SECONDS`). A run that still cannot run is recorded in the flow's run history as one `skipped` row per flow, clock hour and refusal code (`output.skipped` counts the runs, `output.code` says why) and in the metric `lumibase_flow_run_refusals_total`. A refused webhook call answers `429 FLOW_RUN_RATE_LIMITED` with `Retry-After`. When the counter is unavailable, a queued run is retried by the queue. If it is still unavailable on the queue's last delivery (the third: BullMQ `attempts: 3`, Workers `max_retries = 2`), the run is recorded as a `skipped` row with code `FLOW_RUN_QUOTA_UNAVAILABLE` instead of ending in the failed set or dead-letter queue. A webhook call answers `503 FLOW_RUN_QUOTA_UNAVAILABLE`.

| Variable | Required | Description |
|----------|----------|-------------|
| `FLOW_RUNS_PER_MINUTE` | ✗ | Runs of one flow per clock minute (default `60`, range 0–100000; `0` admits none). |
| `FLOW_SITE_RUNS_PER_HOUR` | ✗ | Event and webhook flow runs per site per clock hour (default `3000`, range 0–10000000; `0` admits none). |
| `FLOW_SITE_SCHEDULED_RUNS_PER_HOUR` | ✗ | Scheduled flow runs per site per clock hour, counted separately so event runs cannot starve schedules (default `1000`, range 0–10000000; `0` admits none). |
| `FLOW_RUN_MAX_DEFERRALS` | ✗ | How many times one refused run is re-enqueued before it is recorded as skipped (default `10`, range 0–100). |
| `FLOW_RUN_MAX_DEFER_SECONDS` | ✗ | Longest delay of one re-enqueue, in seconds (default `3600`, range 60–43200). |
| `FLOW_RUN_MAX_ACTIVE_MS` | ✗ | Active-execution budget of one run, in ms; time in `sleep` nodes does not count (default `300000`, range 1000–3600000). |
| `FLOW_MAIL_SITE_RECIPIENTS_PER_DAY` | ✗ | Recipients the Flows `mail` step may write to per site per UTC day (default `500`, range 0–1000000; `0` sends none). A site can set a lower value in `flowsMail`. |
| `FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR` | ✗ | The same per flow per clock hour (default `60`, range 0–100000; `0` sends none). |

Counters live in the runtime cache and fail closed. A graph has at most 200 nodes and a `sleep` node waits at most 60 s. The `http` step reads at most 1 MiB of a response. It follows up to 5 redirects and checks every hop. A cross-origin hop drops `Authorization`, `Cookie` and `Proxy-Authorization`, exactly as `fetch` does; other headers (an HMAC signature, an API-key header) follow. Any change of scheme, host or port is cross-origin, including `http` to `https` and `example.com` to `www.example.com`.

### Outbound requests (SSRF guard)

| Variable | Required | Description |
|----------|----------|-------------|
| `OUTBOUND_ALLOW_PRIVATE_HOSTS` | ✗ | Internal destinations that outbound calls may reach although they are private or reserved: comma- or space-separated hostnames (`n8n`), `*.domain` (`*.svc.cluster.local`), IPs and CIDRs (`100.64.0.0/10`, `fd00::/8`). Default empty. Docker/Node only, read at startup; an invalid entry fails startup: a malformed IP (`1.2.3`, `999.1.1.1`), an IPv4 octet with a leading zero (`010.0.0.1`, which URLs read as octal), a prefix length with a leading zero (`/08`), an IPv6 zone id (`fe80::1%eth0`), a CIDR with host bits set (`10.0.0.1/8`), a wildcard over a top-level domain (`*.com`; a wildcard needs at least two labels after `*.`. This counts labels and is not a public-suffix check, so `*.co.uk` is accepted), or a cloud metadata address or host, which could never take effect. Cloud metadata addresses (`169.254.169.254`, `169.254.170.2` (ECS), `169.254.170.23` and `fd00:ec2::23` (EKS Pod Identity), `168.63.129.16` (Azure wireserver), `100.100.100.200` (Alibaba), `192.0.0.192` (Oracle), `fd00:ec2::254` (AWS), `fd20:ce::254` (GCP), in any spelling, and `metadata.google.internal`) and their IPv4-mapped, IPv4-compatible, NAT64 (`64:ff9b::/96` and local-use `64:ff9b:1::/48`), 6to4 and Teredo forms are refused even inside a listed range, `::/0` included. |

On Docker/Node every outbound URL (flows, webhooks, CDC, revalidation, commerce, federation, extensions) is resolved. Every address is checked, the request connects only to the addresses that were checked (DNS-rebinding defence), and a name that does not resolve is refused. Cloudflare Workers has no DNS API and no way to choose the connect address, so there only the literal URL checks apply. A public hostname that resolves to a private address is not detected on Workers. On Docker/Node the request itself is Node's `fetch` (undici) over a connection pool of its own that may only connect to the checked addresses, so default headers, response decoding and timeouts (10 s connect, 300 s for headers, 300 s between body chunks) are those of `fetch`.

> **When upgrading (Docker):** outbound calls now refuse CGNAT/Tailscale `100.64.0.0/10` and other reserved ranges, and flow `http` steps, extension bundle verification and extension `ctx.fetch` now resolve hostnames, so an internal service reached by name (`http://n8n:5678`) or over Tailscale is refused. List it in `OUTBOUND_ALLOW_PRIVATE_HOSTS`. CDC webhooks, revalidation, commerce and federation already refused hostnames that resolve to RFC 1918 addresses. `168.63.129.16` (Azure wireserver) is now refused, and allowlist entries such as `1.2.3`, `*.com` or `10.0.0.1/8` now fail startup.

### Agent write budget

Agent runs (reconciler goals, `POST /api/v1/agent/goals`, the Copilot) count every write-capable tool call on the runtime's shared counter, per scope (the intent, or the run's goal) and per site. A run's `budget.maxWritesPerMinute` may only lower these ceilings; a missing, zero, negative or non-numeric value means the ceiling, never unlimited. An exhausted budget defers the call with `write_budget_exceeded`.

| Variable | Required | Description |
|----------|----------|-------------|
| `AGENT_MAX_WRITES_PER_MINUTE` | ✗ | Writes per minute per scope (default `600`, range 1–10000). |
| `AGENT_SITE_MAX_WRITES_PER_MINUTE` | ✗ | Writes per minute per site across all agent runs (default `1200`, range 1–100000). |

Invalid values fall back to the default with a warning.

**The shared counter is required for agent writes.** Agent, Copilot and MCP write tool calls are counted on Redis (`REDIS_URL`, Docker/Node) or the `PAGEVIEW_COUNTER` Durable Object binding (Cloudflare Workers). The check fails closed: without the counter, or while it errors, every agent write is deferred with `write_budget_exceeded` and counted in `lumibase_agent_write_budget_unavailable_total{reason}`. Reconciler goals keep retrying at most hourly and resume on their own when the counter returns.

> **When upgrading:** a `maxWritesPerMinute` already stored on an intent (or sent in a run budget) above `AGENT_MAX_WRITES_PER_MINUTE` is no longer applied as written: it is clamped to the ceiling. Raise the ceiling if an intent needs more.

### Decision model (TypeSafe Jev)

Backs `POST /api/v1/ai/decisions`: typed `noul` / `choice` / `score` answers with probabilities instead of generated text. Independent of `LLM_PROVIDER`; unset means the endpoint answers `503 DECISION_NOT_CONFIGURED`.

| Variable | Required | Description |
|----------|----------|-------------|
| `DECISION_PROVIDER` | ✗ | `typesafe` (TypeSafe Jev, direct), `openrouter` (same System One API via OpenRouter, billed to OpenRouter), or `llm` (reuses `LLM_PROVIDER` in structured decision mode, no tools; answers are flagged `calibrated: false`). A configured choice, not an automatic failover. Unset = disabled. |
| `DECISION_MODEL` | ✗ | Model override. Defaults to `jev-latest` (`typesafe`) or `~typesafe/jev-latest` (`openrouter`). |
| `TYPESAFE_API_KEY` | If `typesafe` provider | TypeSafe API key. |
| `TYPESAFE_BASE_URL` | ✗ | TypeSafe endpoint override. Defaults to `https://api.typesafe.ai/v1`. |
| `OPENROUTER_API_KEY` | If `openrouter` provider | OpenRouter API key. |
| `DECISION_TIMEOUT_MS` | ✗ | Total deadline per decision in ms, retries and backoff included (default `20000`, range 1000–120000). |
| `DECISION_ATTEMPT_TIMEOUT_MS` | ✗ | Timeout of one upstream attempt in ms (default `8000`, range 500–120000), capped by what remains of the deadline. |
| `DECISION_MAX_RETRIES` | ✗ | Retries after the first attempt for 429/503/529, network errors and attempt timeouts (default `2`, range 0–5). |
| `DECISION_MAX_INPUT_BYTES` | ✗ | UTF-8 byte cap on the serialized state + questions (default `131072`). Over the cap → `413 DECISION_INPUT_TOO_LARGE` before any provider call. |
| `DECISION_MAX_INPUT_TOKENS` | ✗ | Estimated token budget for the same payload (default `24000`). The estimate counts ~4 ASCII chars or 1 non-ASCII code point per token; it is not the provider's tokenizer. |
| `DECISION_LLM_MAX_OUTPUT_TOKENS` | ✗ | `llm` only: cap on the estimated size of the complete answer (default `4096`, range 256–32768), the same on every provider. Over it → `413 DECISION_INPUT_TOO_LARGE` before the call. The cap sent upstream is that estimate, at least 256 tokens. |
| `DECISION_LLM_THINKING_TOKENS` | ✗ | `llm` on Gemini/Vertex only: thinking headroom added to the cap sent upstream, not part of the 413 check (default `1024`, range 0–32768). Raise it when `DECISION_PARSE_FAILED` repeats on Gemini/Vertex; keep the sum of both variables below the model's output limit (an upstream `400` is `422 DECISION_VALIDATION`). Headroom is 0 for OpenAI/NVIDIA/Anthropic/Workers AI, whose default models do not reason; a reasoning `LLM_MODEL` shares the same cap and may fail with `DECISION_PARSE_FAILED` — not supported in this version. |
| `DECISION_SITE_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on admitted decisions per site per clock hour (default `600`, range 0–1000000). Over it → `429 DECISION_QUOTA_EXCEEDED`. |
| `DECISION_SITE_MAX_CONCURRENT` | ✗ | Platform ceiling on decisions in flight per site (default `4`, range 1–1000). Over it → `429 DECISION_CONCURRENCY_LIMITED`. |
| `DECISION_SITE_TOKENS_PER_DAY` | ✗ | Platform ceiling on estimated tokens per site per UTC day, every attempt included (default `2000000`, range 0–1000000000). |
| `DECISION_REVIEW_RETENTION_DAYS` | ✗ | Days a draft review run and its feedback are kept before the hourly purge deletes them (default `180`, range 1–3650; empty or invalid → default). Review profiles are kept. |
| `DECISION_REFUSAL_AUDIT_WINDOW_SECONDS` | ✗ | Window for aggregating refused (`403 FORBIDDEN`) decision requests in the audit log (#564): one `ai_decision` event per site, caller and reason per window, then at counts 10, 100, 1000 … (default `300`, range 0–86400; `0` = one event per refusal). The exact total is in `lumibase_ai_decision_refusals_total`. See [Hono API spec — AI decisions](../api/hono-api-spec.md). |

Invalid values in these variables are ignored with a warning and the default applies. A site can tighten the three `DECISION_SITE_*` ceilings, never raise them, through its `aiDecisions` setting. Decisions are also off for a site until a site admin opts in there (see [API spec → Governance](../api/hono-api-spec.md)).

### Embeddings, reranking and governed retrieval (ADR-016)

Configured separately from `LLM_PROVIDER`. Every model call — generation, decisions, embedding, reranking — resolves through one path (`apps/cms/src/services/ai-provider-resolution.ts`); a deployment can register an `aiProviders` resolver to choose provider, model and credential per site. See [Governed retrieval](../features/governed-retrieval.md).

| Variable | Required | Description |
|----------|----------|-------------|
| `EMBEDDING_PROVIDER` | ✗ | `voyage`, `openai`, `workers-ai`, `echo` (development/test only) or `none` (disabled). Once set it never falls back to another provider; a missing credential is an error. Unset keeps the earlier selection from `LLM_PROVIDER`. |
| `EMBEDDING_MODEL` | ✗ | Embedding model, e.g. `voyage-4-lite` (Voyage default). |
| `EMBEDDING_DIMENSIONS` | ✗ | Output size for Voyage: `256`, `512`, `1024` (default) or `2048`. |
| `VOYAGE_API_KEY` | If `voyage` embedding or rerank | Voyage AI API key. |
| `VOYAGE_API_BASE_URL` | No | Voyage endpoint for embeddings and rerank. Default `https://api.voyageai.com/v1`. A key issued by MongoDB Atlas (AI Model APIs) works only at `https://ai.mongodb.com/v1`, so set that value for such a key. Any other host is refused at configuration, so the key and content never go to an endpoint outside these two. With the Atlas endpoint the egress destination is `mongodb-atlas`, not `voyage`: a site needs a transfer grant naming `mongodb-atlas`. |
| `RERANK_PROVIDER` | ✗ | `voyage` or `none` (default). |
| `RERANK_MODEL` | ✗ | Rerank model, e.g. `rerank-3-lite` (Voyage default). |
| `LUMIBASE_RETRIEVAL_INDEX` | ✗ | `true` turns on the retrieval chunk index, kept by the `content-indexing` consumer, and relevance-based samples in `aiContentAssist`. Needs MeiliSearch. Default off. |
| `LUMIBASE_RETRIEVAL_ENGINE` | ✗ | `meili` (default) or `pgvector`. `pgvector` stores chunks in PostgreSQL (needs the `vector` extension and migration 0076) and does not need MeiliSearch. |
| `RETRIEVAL_INDEX_DESTINATION` | ✗ | Destination id of the search engine when it is hosted outside the deployment. Indexing then also needs a `transfer` grant to that destination. |
| `AI_SITE_EMBEDDING_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on document-embedding provider calls per site per clock hour (default `2000`, range 0–1000000). The retrieval indexer charges every call before it is sent; over it the items are indexed without vectors and deferred (logged `AI_EMBEDDING_QUOTA_EXCEEDED`, re-queued for the next hour); query embedding falls back to lexical search. `0` turns embedding off. A site may only tighten it with `aiEmbedding.requestsPerHour`. |
| `AI_SITE_EMBEDDING_TOKENS_PER_DAY` | ✗ | Platform ceiling on estimated document-embedding input tokens per site per UTC day (default `5000000`, range 0–1000000000). Over it → `AI_EMBEDDING_BUDGET_EXCEEDED`, items deferred to the next UTC day. A site may only tighten it with `aiEmbedding.budgetPerDay`. Counters live in the runtime cache; if it is unavailable, embedding is refused (`AI_EMBEDDING_QUOTA_UNAVAILABLE`). |
| `AI_SITE_RERANK_REQUESTS_PER_HOUR` | ✗ | Platform ceiling on rerank provider calls per site per clock hour (default `1000`, range 0–1000000). Retrieval charges every rerank call before it is sent; over it no call is made and the items are returned in the engine's order with `degraded: rerank-quota` (`AI_RERANK_QUOTA_EXCEEDED`). `0` turns reranking off. A site may only tighten it with `aiRerank.requestsPerHour`. |
| `AI_SITE_RERANK_TOKENS_PER_DAY` | ✗ | Platform ceiling on estimated billed rerank tokens per site per UTC day (default `5000000`, range 0–1000000000), counted as the reranker bills them: query tokens × documents + document tokens. Over it → `AI_RERANK_BUDGET_EXCEEDED`, same un-reranked answer. A site may only tighten it with `aiRerank.budgetPerDay`. If the runtime cache is unavailable, reranking is refused (`AI_RERANK_QUOTA_UNAVAILABLE`). |

What content may be indexed or sent to a provider is a per-site policy (setting `aiRetrieval`), not an environment variable. Without it, `none` and `internal` fields are indexed and nothing is sent to an external provider.

---

## Email

| Variable | Required | Description |
|----------|----------|-------------|
| `LUMIBASE_SMTP_URL` | Docker: if email enabled | Nodemailer-style SMTP connection string, e.g. `smtps://user:pass@smtp.example.com:465` |
| `EMAIL` (binding) | Workers: if email enabled | Cloudflare Email Sending `send_email` binding (`[[send_email]]`, `name = "EMAIL"`). Without it the Worker falls back to MailChannels, which refuses unauthenticated sends |
| `LUMIBASE_MAIL_FROM` | Recommended | Sender address (e.g., `noreply@mail.yourdomain.com`). On Workers its domain must be onboarded to Email Sending |
| `LUMIBASE_MAIL_REPLY_TO` | ✗ | Default Reply-To |
| `LUMIBASE_MAIL_ENABLED` | ✗ | Set to `false` to disable all email sending |

Full guide: [Email service](../features/email-service.md).

---

## SCIM provisioning

| Variable | Required | Description |
|----------|----------|-------------|
| `SCIM_TOKEN` | If SCIM enabled | Bearer token for `/scim/v2/` endpoint authentication |

---

## Pressure limiter (Docker / Node.js)

The Docker CMS process includes an overload guard for the Node.js event loop. When enabled and the process is saturated, API requests fail fast with HTTP `503`, a `SERVICE_UNAVAILABLE` JSON envelope, `Retry-After`, and `X-Lumi-Overload` instead of queueing until the container becomes unresponsive. The guard bypasses `/health` and `/metrics` by default so operators can still inspect the instance.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LUMIBASE_PRESSURE_LIMITER_ENABLED` | Docker only | `true` | Enables the Node.js overload guard. Set `false` only as a temporary mitigation while you scale or optimize the overloaded path. |
| `LUMIBASE_PRESSURE_LIMITER_SAMPLE_INTERVAL` | ✗ | `250` | Sampling interval in milliseconds for event-loop pressure checks. |
| `LUMIBASE_PRESSURE_LIMITER_MAX_EVENT_LOOP_DELAY` | ✗ | `1000` | Maximum observed event-loop delay in milliseconds before API traffic receives `503`. Set `false` to disable this threshold. |
| `LUMIBASE_PRESSURE_LIMITER_MAX_EVENT_LOOP_UTILIZATION` | ✗ | `false` | Optional utilization threshold such as `0.99`. Disabled by default because sustained useful CPU work can otherwise produce noisy rejections. |
| `LUMIBASE_PRESSURE_LIMITER_RETRY_AFTER` | ✗ | `5` | Seconds advertised in the `Retry-After` response header. |
| `LUMIBASE_PRESSURE_LIMITER_EXCLUDED_PATHS` | ✗ | `/health,/metrics` | Comma-separated path prefixes that should keep serving during overload checks. |

---

## Rate limiting

A fixed-window throttle guards the authenticated API. It keys per principal (user → API key → IP) and is scoped per site. When exceeded it returns HTTP `429` with a `RATE_LIMITED` envelope plus `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After`. It fails open if the cache is unavailable, so it is defence-in-depth rather than a hard quota.

**Fail-open default.** Every request limiter (`LUMIBASE_RATE_LIMIT_*`, `LUMIBASE_AI_IP_RATE_LIMIT`, the public webhook limiters) lets requests through when its store is unavailable, unless `LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true`. On Cloudflare without a counter binding, or while the counter fails, the limiter also falls back to a per-isolate memory window, which is close to no limit across many isolates; it warns once and counts each such check in the metric `lumibase_rate_limiter_memory_fallback_total` (non-zero means limits are not shared). Paid model spend does not depend on these limiters: the generation quota and the decision quota use the counter directly and fail closed. For production, bind a shared counter (Redis on Docker, the counter Durable Object on Workers), alert on `lumibase_rate_limiter_memory_fallback_total`, and set `LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true` if a limiter outage should refuse traffic rather than admit it.

Large imports can trip the default budget. Raise `LUMIBASE_RATE_LIMIT_MAX` and prefer the bulk endpoint — see [Data import](../features/data-import.md).

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LUMIBASE_RATE_LIMIT_MAX` | ✗ | `300` | Max requests per window per principal, per site. |
| `LUMIBASE_RATE_LIMIT_WINDOW_S` | ✗ | `60` | Window length in seconds. |
| `LUMIBASE_RATE_LIMIT_DISABLED` | ✗ | (unset) | Set to `true` to disable the throttle entirely. |
| `LUMIBASE_RATE_LIMIT_FAIL_CLOSED` | ✗ | (unset) | `true` → a request limiter whose store is unavailable answers `503 RATE_LIMIT_UNAVAILABLE` instead of letting the request through. Default is fail-open, so a limiter outage is not an API outage. Does not affect the AI generation and decision quotas, which always fail closed. |
| `LUMIBASE_DELIVER_RATE_LIMIT` | ✗ | `1200` | Max requests per minute per client IP on the public Delivery API (`/api/v1/deliver/*`). `0` disables. See [Caching — penetration](../features/caching.md). |
| `LUMIBASE_CHAT_AGENT_RATE_LIMIT` | ✗ | `600` | Max requests per minute per client IP on the public chat-agent routes (`/api/v1/chat-agent/slack/*`, `/api/v1/chat-agent/webhook/*`), checked before the integration is loaded or its signing secret decrypted. Keyed by IP only, so cycling site or integration ids shares one budget. Over it → `429 RATE_LIMITED` with `Retry-After`. `0` disables. Store failure follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. Slack sends from shared addresses and retries unacknowledged deliveries; keep it generous. Skipped when the client IP is unknown (no shared bucket for unresolved clients); behind a reverse proxy the limit is per proxy address unless the proxy is trusted. See [Chat agent](../features/chat-agent.md). |
| `LUMIBASE_CHAT_AGENT_AUDIT_WINDOW_SECONDS` | ✗ | `300` | Window for aggregating `chat_agent_signature_rejected` audit rows per integration and reason: the first rejection, then the 10th, 100th, … write a row with a count. `0` writes a row for every rejection. Range `0`–`86400`; invalid values fall back to the default. |
| `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT` | ✗ | `600` | Max requests per minute per client IP on the public deployment webhook (`/api/v1/deployments/webhook/*`), checked before the site's webhook secret is read (#867). Keyed by IP only, so cycling site ids shares one budget. Over it → `429 RATE_LIMITED` with `Retry-After`. `0` disables. Store failure follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. See [Deployment integrations](../features/deployment-integrations.md). |
| `LUMIBASE_AI_IP_RATE_LIMIT` | ✗ | `300` | Max requests per minute per client IP per site on `/api/v1/ai/*`, checked before authentication (#564). Over it → `429 RATE_LIMITED` with `Retry-After`. `0` disables; skipped when the client IP is unknown. Store failure follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. |
| `LUMIBASE_TRUSTED_PROXIES` | ✗ | (unset) | Comma-separated IPs and CIDR blocks (`10.0.0.0/8, 2001:db8::/32`) of reverse proxies in front of the Docker/Node CMS. Only when the TCP peer is in this list does the CMS read `X-Forwarded-For`, walking it right to left: listed proxies are skipped and the first other entry is the client (if that entry is not an IP, the socket peer is used). Otherwise it uses the socket peer, so a client cannot choose its own rate-limit bucket. `CF-Connecting-IP` is never trusted on Docker/Node. An IPv4 entry also matches an IPv4-mapped peer (`::ffff:a.b.c.d`). Malformed entries are ignored and a `/0` entry trusts every client; both log a warning. Behind a proxy, leaving it unset puts every client in the proxy's bucket. `docker/docker-compose.tls.yml` defaults it to Docker's private ranges. Not used on Cloudflare Workers, which always take `CF-Connecting-IP`. See [Docker deployment](./docker.md). |
| `LUMIBASE_AP_INBOX_RATE_LIMIT` | ✗ | `300` | Max requests per minute per client IP on the ActivityPub inbox (`POST /api/ap/inbox`). Keyed by IP only, so cycling sites shares one budget. Over it → `429 RATE_LIMITED` with `Retry-After`. `0` disables; skipped when the client IP is unknown. Store failure follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. See [Memberships — Fediverse](../features/memberships.md). |
| `LUMIBASE_FORMS_RATE_LIMIT` | ✗ | `20` | Max form submissions per minute per client IP (`POST /api/v1/forms/:formId/submissions`). Over it → `429 RATE_LIMITED` with `Retry-After`. `0` disables. See [Forms](../features/forms.md). |
| `LUMIBASE_FORMS_FORM_RATE_LIMIT` | ✗ | `300` | Max submissions per minute for one form, from all clients together. `0` disables. |
| `LUMIBASE_FORMS_SITE_DAILY_LIMIT` | ✗ | `5000` | Max submissions stored per site and day; one client IP can use a tenth. `0` disables both. This and the two limits above answer `503 RATE_LIMIT_UNAVAILABLE` when the rate limiter cannot be reached. |
| `LUMIBASE_FORMS_MAX_BODY_BYTES` | ✗ | `65536` | Largest submission body. Kept between `1024` and `262144`. Over it → `413 PAYLOAD_TOO_LARGE`. |
| `LUMIBASE_FORMS_READ_RATE_LIMIT` | ✗ | `120` | Max reads of a public form per minute per client IP (`GET /api/v1/forms/:formId/public`). `0` disables. |
| `LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT` | ✗ | `60` | Max notification emails per form and hour. Answers above it still reach the inbox. `0` disables. |
| `FORMS_NOTIFY_MAILS_PER_DAY` | ✗ | `500` | Max recipients the form notification emails of one site reach per UTC day (`0`–`1000000`). `0` sends none. Nothing is sent when the count is unavailable. A site can lower it with the setting `formsMail` (`{ "recipientsPerDay": n }`), never raise it. |
| `LUMIBASE_FORMS_CHALLENGE_PROVIDER` | ✗ | (unset) | Human check for forms that ask for it: `turnstile` or `hcaptcha`. Needs the two variables below; without them such a form cannot be opened. |
| `LUMIBASE_FORMS_CHALLENGE_SITE_KEY` | ✗ | (unset) | Public site key of the provider, sent to the browser. |
| `LUMIBASE_FORMS_CHALLENGE_SECRET` | ✗ | (unset) | Secret key of the provider. Keep it out of the repository. |
| `LUMIBASE_AP_FETCH_PER_HOST` | ✗ | `300` | Outbound ActivityPub actor/key fetches per minute for inbox requests not yet verified, per pair of site and remote host. It is charged after the client-IP budget (30 per IP, IPv6 per /64; skipped when the client IP is unknown) and the per-site budget (120). Over any budget, or on a transient key-fetch failure, a `Follow`, `Undo` or `Delete` gets `503` with `Retry-After`. `0` = no cap. Requests signed with a follower's stored key id use separate budgets. |
| `LUMIBASE_AP_FETCH_GLOBAL` | ✗ | `1000` | Outbound ActivityPub fetches for unverified inbox requests per minute across the whole deployment, the bound that holds when the client IP is unknown. A site's first 20 fetches a minute are admitted even when it is spent. `0` = no cap. Store failure follows `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. |
| `LUMIBASE_AP_MAX_FOLLOWERS` | ✗ | `20000` | ActivityPub followers per site; a new `Follow` over it gets `429 FOLLOWER_LIMIT` with `Retry-After` (retryable). `0` = no cap. |
| `LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST` | ✗ | `1000` | ActivityPub followers per site from one domain, subdomains included (the registrable domain by the Public Suffix List, e.g. `example.co.uk`, `alice.github.io`). The default for every site; a site admin may set its own cap or exempt domains in the ActivityPub settings. `0` = no cap. |
| `LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY` | ✗ | `10` | Member magic links per email address per UTC day (on top of 5 per 15 minutes); past it, one more per clock hour. Over it the request still answers `202` but no mail is sent. `0` = no cap. |
| `LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY` | ✗ | `500` | Member magic links per site per hour, counted separately for existing members' sign-ins and for sign-ups; a member's first sign-in link of the UTC day comes from a separate budget of 20 times this value, so repeat requests cannot use up other members' sign-in. Over it the request still answers `202` but no mail is sent. `0` = no cap. |
| `LUMIBASE_NEGATIVE_CACHE_TTL` | ✗ | `30` | Tombstone TTL (seconds) for confirmed absences on public read paths, before ±20% jitter. `0` disables. |

---

## Imports

Background collection imports (`POST /api/v1/imports`, see [Data import](../features/data-import.md#background-import-jobs)). The same values apply on Workers (bindings) and Docker (environment).

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `IMPORT_TIMEOUT` | ✗ | `3600` | Seconds a job may run, from its first step. Past it the job ends as `timed_out`; rows already written stay. |
| `IMPORT_MAX_CONCURRENCY` | ✗ | `20` | Jobs running at once per site. Further jobs stay `queued` until one finishes. |
| `IMPORT_MAX_BYTES` | ✗ | `52428800` | Largest accepted upload, in bytes (50 MiB). Larger files get `413 PAYLOAD_TOO_LARGE`. |
| `IMPORT_CHUNK_SIZE` | ✗ | `500` | Rows written per step (max `5000`). Smaller steps react faster to cancel; larger ones finish sooner. |
| `IMPORT_MAX_PENDING_JOBS` | ✗ | `100` | Jobs a site may have `queued` or `running` at once. Further uploads get `429 LIMIT_EXCEEDED`. |
| `IMPORT_MAX_PENDING_BYTES` | ✗ | `209715200` | Bytes of uploaded files a site may have `queued` or `running` at once (200 MiB). Never below `IMPORT_MAX_BYTES`. Further uploads get `429 LIMIT_EXCEEDED`. |

---

## Content Environments

Platform ceilings for [Content Environments](../features/content-environments.md) (`/api/v1/environments`). A site admin may lower `maxPerSite` and `maxItemsPerFork` for their own site with the settings `environments.maxPerSite` and `environments.maxItemsPerFork` (`{ "value": n }`), never raise them: a value above the ceiling is refused with `400 SETTING_LIMIT_EXCEEDS_PLATFORM` (and skipped by config import and backup restore, which also never write or delete the platform-owned `environment.*` keys). Invalid values are ignored with a warning and the default applies. The same values apply on Workers (bindings) and Docker (environment).

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENVIRONMENTS_MAX_PER_SITE` | ✗ | `3` | Environments (not archived) per origin site, range 1–100. Over it → `409 ENVIRONMENT_LIMIT_REACHED`. |
| `ENVIRONMENTS_MAX_PER_ORGANIZATION` | ✗ | `20` | Environments across every site of one organization (each fork provisions a site there), range 1–10000. Over it → `409 ENVIRONMENT_ORGANIZATION_LIMIT_REACHED`. |
| `ENVIRONMENTS_MAX_ITEMS_PER_FORK` | ✗ | `50000` | Items one fork may copy, range 1–1000000. Over it → `409 ENVIRONMENT_TOO_LARGE`. |
| `ENVIRONMENTS_MAX_FILES_PER_FORK` | ✗ | `100000` | File metadata rows one fork copies (all of them, whatever the content scope), range 1–10000000. Over it → `409 ENVIRONMENT_TOO_LARGE`. A site with more files cannot create an environment until the operator raises this value. |
| `ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK` | ✗ | `20000` | Collections, fields, relations, roles, policies, permissions, settings, webhooks, flows, operations and folders one fork copies, range 1–1000000. Over it → `409 ENVIRONMENT_TOO_LARGE`. |
| `ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR` | ✗ | `10` | Environments a site may create per hour, deleted ones included, range 1–1000. Over it → `429 ENVIRONMENT_RATE_LIMITED` with `Retry-After`; also refused when the runtime has no rate limiter (fails closed). |
| `ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR` | ✗ | `30` | Environments the sites of one organization may create together per hour, deleted ones included, range 1–10000. Checked after the per-site rate; over it → `429 ENVIRONMENT_RATE_LIMITED` (`details.scope: "organization"`) with `Retry-After`. |
| `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` | ✗ | `100` | Writes a content promote or merge applies inside the request, range 0–2000. Above it the apply answers `202` and the minute tick finishes it in the background (`0`: every apply runs in the background). |
| `ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS` | ✗ | `2` | Promote and merge dry runs in flight per origin site, range 1–100. Over it → `429 ENVIRONMENT_DRY_RUN_BUSY`. |
| `ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS` | ✗ | `20` | Merge runs per environment that keep their undo data, range 1–10000. Older runs can no longer be undone (`409 NOT_REVERTIBLE`). |
| `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS` | ✗ | `30` | Days a merge run keeps its undo data, range 1–3650. The minute tick prunes it, merged again or not. |
| `ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS` | ✗ | `365` | Days a promote, merge or undo run stays in the history at all, range 1–36500; never shorter than `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS` (raised to it). Older rows are deleted by the minute tick in batches; a run left `running` for 24 hours is first marked `failed`. Revisions keep naming the run in `sources`; the audit log keeps its metadata. |

---

## GraphQL

Every GraphQL operation is validated before it runs against a depth limit and a static cost limit, rejecting abusively deep or wide queries at parse time (CWE-770). Depth is a compile-time constant (12); cost is tunable. Raise `LUMIBASE_GQL_MAX_COST` if a legitimate query is rejected. See [`graphql-api-spec.md`](../api/graphql-api-spec.md#abuse-guards).

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LUMIBASE_GQL_MAX_COST` | ✗ | `1000` | Max static cost accepted per operation. |
| `LUMIBASE_GQL_DEFAULT_LIST_SIZE` | ✗ | `20` | Cost multiplier for a list field with no literal pagination argument (or a variable one). |
| `LUMIBASE_GQL_MAX_LIST_MULTIPLIER` | ✗ | `100` | Upper clamp on any single list field's cost multiplier. |
| `LUMIBASE_GQL_PUBLIC_MAX_COST` | ✗ | `300` | Max static cost for an anonymous (public-realm) operation. |
| `LUMIBASE_GQL_PUBLIC_MAX_DEPTH` | ✗ | `8` | Max field depth for an anonymous (public-realm) operation. |

---

## Observability

| Variable | Required | Description |
|----------|----------|-------------|
| `PROMETHEUS_ENABLED` | Docker only | `true` to expose `/metrics` endpoint |
| `LOG_LEVEL` | ✗ | Log level: `debug`, `info`, `warn`, `error` (default: `info`) |
| `LOG_FORMAT` | ✗ | `json` (default) or `pretty` (local dev) |

### Usage telemetry

Anonymous usage telemetry is off by default and has no built-in endpoint. See [Activation milestones and usage telemetry](../operations/usage-telemetry.md) for exactly what is sent.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `LUMIBASE_TELEMETRY_ENABLED` | ✗ | (unset) | Set `true` to opt in. Nothing is sent unless `LUMIBASE_TELEMETRY_ENDPOINT` is also set. |
| `LUMIBASE_TELEMETRY_ENDPOINT` | ✗ | (unset) | URL that receives the events. `https:` only, or `http:` to `localhost`. |
| `LUMIBASE_TELEMETRY_DISABLED` | ✗ | (unset) | Set `true` to turn telemetry off. Wins over `LUMIBASE_TELEMETRY_ENABLED`. |
| `DO_NOT_TRACK` | ✗ | (unset) | `1` turns telemetry off, same as `LUMIBASE_TELEMETRY_DISABLED`. |

---

## Cloudflare Bindings

Configure these in `apps/cms/wrangler.toml` (not environment variables):

| Binding | Type | Purpose |
|---------|------|---------|
| `HYPERDRIVE` | Hyperdrive | Pooled PostgreSQL connections |
| `HYPERDRIVE_SYSTEM` | Hyperdrive (optional) | System role (`BYPASSRLS`) for scheduled/queue handlers and system routes; required with `LUMIBASE_DB_RLS=enforce` |
| `CONFIG_CACHE` | KV Namespace | Schema, permission, and settings cache |
| `MEDIA` | R2 Bucket | Media/file object storage |
| `SITE_ROOM` | Durable Object | Per-site WebSocket coordination (realtime) |
| `MEMBERSHIP_FILTER` | Durable Object (optional) | Bits of the account filter; idle unless `LUMIBASE_ACCOUNT_FILTER=true` |
| `AI` | Workers AI | Workers AI binding for `workers-ai` LLM provider |

```toml
# wrangler.toml excerpt
[[hyperdrive]]
binding = "HYPERDRIVE"
id = "<your-hyperdrive-id>"

[[kv_namespaces]]
binding = "CONFIG_CACHE"
id = "<your-kv-namespace-id>"

[[r2_buckets]]
binding = "MEDIA"
bucket_name = "lumibase-media"

[durable_objects]
bindings = [{ name = "SITE_ROOM", class_name = "SiteRoom" }]
```

---

## Security checklist

Before deploying to production, verify:

- [ ] `JWT_SECRET` is at least 32 characters and stored as a Wrangler Secret or Docker secret
- [ ] `LUMIBASE_DEV_AUTH` is NOT set to `true`
- [ ] `LUMIBASE_ALLOW_ORG_SIGNUP` is enabled only when organization signup is intended
- [ ] Database credentials are stored as secrets, not in `.env` files committed to git
- [ ] `S3_SECRET_KEY` is stored as a secret
- [ ] `RESEND_API_KEY` is stored as a secret
- [ ] CORS is configured to allow only your Studio and consumer domains
- [ ] With a paid `LLM_PROVIDER`, the `AI_SITE_*` / `AI_PRINCIPAL_REQUESTS_PER_HOUR` ceilings match the spend you accept, and the rate limiters use a shared counter (`lumibase_rate_limiter_memory_fallback_total` stays at `0`)
