import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import type { CloudflareSendEmailBinding } from './services/email/transport';

/**
 * Cloudflare Worker bindings. Configure in `wrangler.toml`.
 *
 * - HYPERDRIVE: pooled Postgres connection string via Cloudflare Hyperdrive.
 * - CONFIG_CACHE: KV namespace for config + permission caches (Strict Rule #4).
 * - MEDIA: R2 bucket for asset storage.
 */
export interface Bindings {
  /** Producer for governed asynchronous agent runs. */
  AGENT_RUNS_QUEUE?: Queue;
  /** Producer for manual flow runs and async AI chat (logical `flow-runs`, B118). */
  FLOW_RUNS_QUEUE?: Queue;
  /** Producer for event and schedule flow runs (logical `flow-events`, B118). */
  FLOW_EVENTS_QUEUE?: Queue;
  /** Producer for search index/remove jobs (logical `content-indexing`, B131). */
  CONTENT_INDEXING_QUEUE?: Queue;
  /** Producer for ISR revalidation dispatch jobs (logical `revalidation-dispatch`, B131). */
  REVALIDATION_QUEUE?: Queue;
  /** Producer for envelope-encryption migration continuations (logical `encryption-envelope-migration`, B131). */
  ENVELOPE_MIGRATION_QUEUE?: Queue;
  /** Meilisearch endpoint for the search provider. Unset: search is disabled. */
  MEILISEARCH_HOST?: string;
  MEILISEARCH_API_KEY?: string;
  HYPERDRIVE?: Hyperdrive;
  /**
   * Optional second Hyperdrive config for the system role (BYPASSRLS), used by
   * scheduled/queue handlers and system routes when `LUMIBASE_DB_RLS=enforce`
   * (B130). Unset: system paths use `HYPERDRIVE`.
   */
  HYPERDRIVE_SYSTEM?: Hyperdrive;
  /**
   * Request-path RLS scope (B130): `off` (default) or `enforce`. With
   * `enforce` every request statement runs in its own transaction with
   * `app.site_id` set. Any other value fails closed.
   */
  LUMIBASE_DB_RLS?: string;
  /**
   * Connection string for the system role (BYPASSRLS) in Docker mode. Required
   * when `LUMIBASE_DB_RLS=enforce`; unset means system paths use `DATABASE_URL`.
   */
  DATABASE_SYSTEM_URL?: string;
  /** @deprecated Use `c.get('runtime').cache` (CacheProvider) instead of accessing KV directly. */
  CONFIG_CACHE?: KVNamespace;
  /** @deprecated Use `c.get('runtime').storage` (StorageProvider) instead of accessing R2 directly. */
  MEDIA?: R2Bucket;
  /** SiteRoom Durable Object namespace — one DO instance per siteId. */
  SITE_ROOM?: DurableObjectNamespace;
  LUMIBASE_ENV: string;
  /** Semver package/application version for the deployed LumiBase build. */
  LUMIBASE_VERSION?: string;
  /** Opt in to anonymous usage telemetry (`true`). Default off. See docs `operations/usage-telemetry.md`. */
  LUMIBASE_TELEMETRY_ENABLED?: string;
  /** Hard off switch for telemetry (`true`). Wins over `LUMIBASE_TELEMETRY_ENABLED`. */
  LUMIBASE_TELEMETRY_DISABLED?: string;
  /** Where telemetry events are POSTed. Unset by default — nothing is sent without it. */
  LUMIBASE_TELEMETRY_ENDPOINT?: string;
  /** Honoured as a telemetry off switch when truthy. */
  DO_NOT_TRACK?: string;
  /** Source-control revision used for this build. */
  LUMIBASE_GIT_SHA?: string;
  /** ISO-8601 timestamp for when this build artifact was produced. */
  LUMIBASE_BUILD_TIME?: string;
  /** Release track for the artifact, e.g. development, staging, production. */
  LUMIBASE_RELEASE_CHANNEL?: string;
  // ── Release flags (#869, modules/release-flags) ─────────────────────────
  /**
   * Operator override of the release gate: `key=on,other=off`. Wins over the
   * signed manifest — the operator's kill switch. Unknown keys are ignored.
   */
  LUMIBASE_RELEASE_FLAGS?: string;
  /** JSON `{ keyId: pem }` of Ed25519 keys trusted to sign release manifests. */
  LUMIBASE_RELEASE_PUBLIC_KEYS?: string;
  /** Opt-in pull channel: https URL serving the signed manifest envelope. */
  LUMIBASE_RELEASE_MANIFEST_URL?: string;
  /** Pull interval in seconds (default 300, minimum 60). */
  LUMIBASE_RELEASE_MANIFEST_REFRESH_S?: string;
  /** This deployment's id, matched against a manifest's `audience` list. */
  LUMIBASE_INSTANCE_ID?: string;
  /** Runtime mode: `'cloudflare'` or `'docker'`. Defaults to `'docker'`. */
  LUMIBASE_RUNTIME?: string;
  // ── Email service (services/email/*) ────────────────────────────────────
  /** SMTP connection string (nodemailer format) for the Docker/Node runtime. */
  LUMIBASE_SMTP_URL?: string;
  /** Default envelope sender for all outbound mail. Falls back to no-reply@lumibase.local. */
  LUMIBASE_MAIL_FROM?: string;
  /** Optional default Reply-To applied to outbound mail. */
  LUMIBASE_MAIL_REPLY_TO?: string;
  /** Operator kill switch: set to `"false"` to disable all email sending. */
  LUMIBASE_MAIL_ENABLED?: string;
  /** Comma-separated cc list for security notifications (legacy name kept). */
  LUMIBASE_SECURITY_RECIPIENTS?: string;
  /**
   * Cloudflare Email Sending binding (`[[send_email]] name = "EMAIL"`). When
   * present on the Workers runtime, all mail goes through it instead of
   * MailChannels; `LUMIBASE_MAIL_FROM` must use a domain onboarded to Email
   * Sending.
   */
  EMAIL?: CloudflareSendEmailBinding;
  /**
   * Public origin of Studio (e.g. `https://studio.example.com`), where links to
   * Studio pages in email point (instance password reset). Set it when Studio
   * is served from a different origin than the API; otherwise
   * `LUMIBASE_PUBLIC_URL` is used.
   */
  LUMIBASE_STUDIO_URL?: string;
  // ── Web Push / VAPID (push-noti feature) ────────────────────────────────
  /** VAPID application server public key (base64url, raw 65-byte P-256 point). */
  VAPID_PUBLIC_KEY?: string;
  /** VAPID application server private scalar `d` (base64url, 32 bytes). */
  VAPID_PRIVATE_KEY?: string;
  /** VAPID contact `sub` claim — a `mailto:` or `https:` URI. */
  VAPID_SUBJECT?: string;
  /**
   * Max concurrent audience (public-plane) realtime sessions per subject on the
   * Node WebSocket hub. `0`/unset disables the cap. (realtime-audience-channels)
   */
  LUMIBASE_REALTIME_MAX_CONNECTIONS_PER_SUBJECT?: string;
  /** Direct Postgres connection string (used in local development). */
  DATABASE_URL?: string;
  /** Cloudflare Access Certificates URL (JWKS format) */
  CF_ACCESS_CERTS_URL?: string;
  /** Cloudflare Access Application Audience (AUD) */
  CF_ACCESS_AUDIENCE?: string;
  /** Secret key for signing internal Custom JWTs (for frontend users) */
  JWT_SECRET?: string;
  /**
   * Id of the `TOKEN_SIGNING_KEY_<id>` (EC P-256 private JWK) that signs session
   * tokens as ES256. Unset: session tokens are HS256 with `JWT_SECRET`, and any
   * configured signing key is only published at `/.well-known/jwks.json`. Read
   * through `runtime.signingKeys`, never directly.
   */
  TOKEN_SIGNING_ACTIVE_KEY_ID?: string;
  /**
   * `accept` (default): HS256 session tokens still verify, for the migration
   * to ES256. `reject`: only ES256 sessions verify; needs an active signing key.
   */
  SESSION_TOKEN_HS256?: string;
  /**
   * Session-token TTL for the `studio` realm (staff/CMS). Accepts a
   * compact duration (`12h`, `30m`, `7d`) or a number of seconds.
   * Defaults to `12h`. Invalid values fall back to the default.
   */
  STUDIO_SESSION_TTL?: string;
  /**
   * Access-token TTL for the `frontend` realm (subscribers). Accepts a
   * compact duration (`15m`, `1h`) or a number of seconds, from `60` to
   * `30d`. Defaults to `15m` (`30d` up to v2.5). The Node server refuses
   * to start on an invalid value; Workers log it and use the default. The
   * refresh token (`FRONTEND_REFRESH_TTL`) is what keeps a user signed in.
   */
  FRONTEND_SESSION_TTL?: string;
  /**
   * Frontend (subscriber) refresh grace window, whole seconds `0`..`60`
   * (default `10`, `0` = off):
   * a refresh token rotated less than this long ago, presented again by the
   * same client, returns the same successor instead of revoking the session
   * as reuse. Once per rotation.
   */
  FRONTEND_REFRESH_REUSE_GRACE_SECONDS?: string;
  /**
   * The same grace window for the staff (`studio`) realm, `0`..`60`, default
   * `0` (off): staff refresh tokens keep strict reuse detection unless an
   * operator opts in here. `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` is the frontend one.
   */
  STUDIO_REFRESH_REUSE_GRACE_SECONDS?: string;
  /**
   * Refresh-token TTL for the `studio` realm — the "stay logged in"
   * horizon over which a short access token is silently renewed. Defaults
   * to `30d`. Invalid values fall back to the default.
   */
  STUDIO_REFRESH_TTL?: string;
  /** Refresh-token TTL for the `frontend` realm. Defaults to `90d`. */
  FRONTEND_REFRESH_TTL?: string;
  /**
   * Refresh cookie `SameSite`: `Lax` (default) | `Strict` | `None`. Use
   * `None` when the frontend is on a different site/domain than the API
   * (cross-site) — browsers then also require `Secure`, which is forced.
   */
  REFRESH_COOKIE_SAMESITE?: string;
  /** Refresh cookie `Domain`, e.g. `.example.com` to share across subdomains. */
  REFRESH_COOKIE_DOMAIN?: string;
  /** `"false"` allows the refresh cookie over plain http (local dev only). */
  REFRESH_COOKIE_SECURE?: string;
  /** When set to `"true"`, withAuth allows dev tokens (skip JWKS verify). */
  LUMIBASE_DEV_AUTH?: string;
  /** Explicitly allow Studio users to create organizations (default off). */
  LUMIBASE_ALLOW_ORG_SIGNUP?: string;
  LUMIBASE_MCP_ORG_TOOLS?: string;
  /** Secret key for AES-GCM per-field encryption (base64 encoded). */
  ENCRYPTION_KEY?: string;
  /** Comma-separated trusted origins for executable extension bundles. */
  EXTENSION_BUNDLE_ORIGINS?: string;
  /** JSON map `{ keyId: pem }` of publisher public keys (merged with the DB registry). */
  MARKETPLACE_PUBLIC_KEYS?: string;
  /** Signature enforcement for third-party extensions: `'require'` (default) | `'warn'`. */
  LUMIBASE_EXT_SIGNATURE_POLICY?: string;
  /** Comma-separated frontend origins allowed by CORS. */
  CORS_ALLOWED_ORIGINS?: string;
  /**
   * Passkeys (#735): WebAuthn RP ID — the registrable domain passkeys are
   * bound to. Defaults to the host of the Studio origin. Changing it orphans
   * every passkey registered under the old value.
   */
  WEBAUTHN_RP_ID?: string;
  /** Passkeys: RP display name shown by the browser. Default `LumiBase`. */
  WEBAUTHN_RP_NAME?: string;
  /**
   * Passkeys: comma-separated Studio origins allowed to run ceremonies. When
   * unset, a request `Origin` that is already trusted (same origin as the API,
   * `LUMIBASE_PUBLIC_URL`, or `CORS_ALLOWED_ORIGINS`) is used.
   */
  WEBAUTHN_ORIGINS?: string;
  /** Data-retention horizon (days) for the `activity` log. 0/unset = disabled. */
  LUMIBASE_ACTIVITY_RETENTION_DAYS?: string;
  /** Data-retention horizon (days) for read/archived `notifications`. 0/unset = disabled. */
  LUMIBASE_NOTIFICATION_RETENTION_DAYS?: string;
  /** Maximum bytes accepted by the file upload policy. Defaults to 10 MiB. */
  FILE_UPLOAD_MAX_BYTES?: string;
  /** Comma-separated MIME allowlist accepted by the file upload policy. */
  FILE_UPLOAD_ALLOWED_MIME_TYPES?: string;
  /** Bearer token required to read Prometheus metrics in production. */
  METRICS_TOKEN?: string;
  /**
   * Static bearer secret for the read-only ops diagnostics plane
   * (`/api/v1/ops/*`, `.kiro/specs/ops-diagnostics`). Unset (or < 32 chars)
   * → the plane answers 404 everywhere.
   */
  LUMIBASE_OPS_TOKEN?: string;
  /**
   * Instance-plane credential (#1108, ADR-013 §6): static bearer secret
   * (≥ 32 chars) that may create an organization with its first site through
   * `POST /api/v1/instance/organizations` — creation only. Unset or shorter
   * → the plane answers 404 everywhere.
   */
  LUMIBASE_INSTANCE_TOKEN?: string;
  /** Requests/min/IP on the instance plane (default 30; the limiter cannot be turned off). */
  LUMIBASE_INSTANCE_RATE_LIMIT?: string;
  /** Delivery API shared-cache lifetime in seconds (`0` disables public caching). Default 60. */
  LUMIBASE_DELIVER_SMAXAGE?: string;
  /** Delivery API stale-while-revalidate window in seconds. Default 300. */
  LUMIBASE_DELIVER_SWR?: string;
  /** Negative-cache (tombstone) TTL in seconds before ±20% jitter. Default 30; `0` = off. */
  LUMIBASE_NEGATIVE_CACHE_TTL?: string;
  /** Delivery API IP rate limit (req/min). Default 1200; `0` = off. */
  LUMIBASE_DELIVER_RATE_LIMIT?: string;
  /** Public form submissions per minute and client IP, over all forms. Default 20; `0` = off. */
  LUMIBASE_FORMS_RATE_LIMIT?: string;
  /** Submissions per minute and form, from everyone together. Default 300; `0` = off. */
  LUMIBASE_FORMS_FORM_RATE_LIMIT?: string;
  /** Submissions stored per site and day; one IP may use a tenth. Default 5000; `0` = off. */
  LUMIBASE_FORMS_SITE_DAILY_LIMIT?: string;
  /** Largest submission body in bytes. Default 65536; kept between 1024 and 262144. */
  LUMIBASE_FORMS_MAX_BODY_BYTES?: string;
  /** Notification emails per form and hour; later submissions stay in the inbox without one. Default 60; `0` = off. */
  LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT?: string;
  /** Reads of a public form definition per minute and client IP. Default 120; `0` = off. */
  LUMIBASE_FORMS_READ_RATE_LIMIT?: string;
  /** Recipients the form notifications of one site may reach per UTC day (0–1000000, default 500; `0` sends none). */
  FORMS_NOTIFY_MAILS_PER_DAY?: string;
  /** Human check for forms that require it: `turnstile` or `hcaptcha`, with its site key and secret. */
  LUMIBASE_FORMS_CHALLENGE_PROVIDER?: string;
  LUMIBASE_FORMS_CHALLENGE_SITE_KEY?: string;
  LUMIBASE_FORMS_CHALLENGE_SECRET?: string;
  /** Inbound deployment webhook IP rate limit (req/min). Default 600; `0` = off. */
  LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT?: string;
  /** Public chat-agent routes (Slack / signed webhook) IP rate limit (req/min). Default 600; `0` = off. */
  LUMIBASE_CHAT_AGENT_RATE_LIMIT?: string;
  /** Aggregation window (s) for chat-agent signature-rejection audit rows. Default 300; `0` = a row per rejection. */
  LUMIBASE_CHAT_AGENT_AUDIT_WINDOW_SECONDS?: string;
  /** Authenticated API rate limit (req/min per principal). Default 600; `0` = off. */
  LUMIBASE_API_RATE_LIMIT?: string;
  /** AI generation quota (F3): admitted generation calls per site per clock hour. Default 300; `0` admits none. */
  AI_SITE_REQUESTS_PER_HOUR?: string;
  /** AI generation quota (F3): generation calls in flight per site. Default 4; minimum 1. */
  AI_SITE_MAX_CONCURRENT?: string;
  /** AI generation quota (F3): estimated input+output tokens per site per UTC day. Default 5000000; `0` admits none. */
  AI_SITE_TOKENS_PER_DAY?: string;
  /** AI generation quota (F3): generation calls per user / API key per site per clock hour. Default 120; `0` admits none. */
  AI_PRINCIPAL_REQUESTS_PER_HOUR?: string;
  /** Machine-translation budget (DeepL, `services/mt-quota.ts`): provider calls per site per clock hour. Default 1000; `0` admits none. A site may only tighten it (`machineTranslation.requestsPerHour`). */
  MT_SITE_REQUESTS_PER_HOUR?: string;
  /** Machine-translation budget: source characters per site per UTC day. Default 1000000; `0` admits none (`machineTranslation.charsPerDay`). */
  MT_SITE_CHARS_PER_DAY?: string;
  /** Machine-translation budget: provider calls per user / API key per site per clock hour. Default 300; `0` admits none (`machineTranslation.principalRequestsPerHour`). */
  MT_PRINCIPAL_REQUESTS_PER_HOUR?: string;
  /** Machine-translation budget: percent of the site's daily characters one user / API key may use per UTC day. Default 50, 0–100; `0` admits none, `100` = no per-principal share (`machineTranslation.principalCharsPercent`). */
  MT_PRINCIPAL_CHARS_PERCENT?: string;
  /** Most translation-memory rows per site (default 50000, 0–10000000). POST /tm answers 409 TM_FULL at the cap. Provider translations are never stored in translation memory (they go to the TTL-bounded paid-result cache), so they do not count toward it. */
  TM_MAX_ENTRIES_PER_SITE?: string;
  /** Agent write ceiling per scope (intent, or the run's goal), writes/min. Default 600, 1–10000. A run's `maxWritesPerMinute` may only lower it; missing/invalid = this value. */
  AGENT_MAX_WRITES_PER_MINUTE?: string;
  /** Agent write ceiling per site across all agent runs, writes/min. Default 1200, 1–100000. */
  AGENT_SITE_MAX_WRITES_PER_MINUTE?: string;
  /** Unattended flow runs (event, schedule, webhook) of one flow per clock minute (`services/flow-run-quota.ts`). Default 60; `0` admits none. */
  FLOW_RUNS_PER_MINUTE?: string;
  /** Unattended flow runs per site per clock hour. Default 3000; `0` admits none. */
  FLOW_SITE_RUNS_PER_HOUR?: string;
  /** Scheduled flow runs per site per clock hour, counted apart from event/webhook runs so they cannot starve schedules. Default 1000; `0` admits none. */
  FLOW_SITE_SCHEDULED_RUNS_PER_HOUR?: string;
  /** How many times a refused event/scheduled flow run is re-enqueued before it is recorded as `skipped`. Default 10, 0–100. */
  FLOW_RUN_MAX_DEFERRALS?: string;
  /** Longest delay of one flow-run re-enqueue, seconds. Default 3600, 60–43200. */
  FLOW_RUN_MAX_DEFER_SECONDS?: string;
  /** Active-execution budget of one flow run, ms; time in `sleep` nodes does not count. Default 300000, 1000–3600000. */
  FLOW_RUN_MAX_ACTIVE_MS?: string;
  /** Recipients the `mail` steps of one site may address per UTC day (0–1000000, default 500). */
  FLOW_MAIL_SITE_RECIPIENTS_PER_DAY?: string;
  /** Recipients the `mail` steps of one flow may address per clock hour (0–100000, default 60). */
  FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR?: string;
  /** Internal destinations outbound calls may reach although private/reserved: comma- or space-separated hostnames, `*.domain`, IPs and CIDRs. Default empty. Docker/Node only, read at startup; an invalid entry fails startup; cloud metadata addresses stay refused. */
  OUTBOUND_ALLOW_PRIVATE_HOSTS?: string;
  /** /api/v1/ai/* rate limit per client IP per site, req/min (default 300; `0` = off). Runs before auth (#564). */
  LUMIBASE_AI_IP_RATE_LIMIT?: string;
  /** ActivityPub inbox (`POST /api/ap/inbox`) rate limit per client IP, req/min (default 300; `0` = off). */
  LUMIBASE_AP_INBOX_RATE_LIMIT?: string;
  /** Outbound ActivityPub actor/key fetches per remote host per minute, a politeness ceiling (default 300; `0` = no cap). */
  LUMIBASE_AP_FETCH_PER_HOST?: string;
  /** Outbound ActivityPub fetches for unverified inbox requests, whole deployment, per minute (default 1000; `0` = no cap). */
  LUMIBASE_AP_FETCH_GLOBAL?: string;
  /** ActivityPub followers per site (default 20000; `0` = no cap). */
  LUMIBASE_AP_MAX_FOLLOWERS?: string;
  /** ActivityPub followers per site from one domain, subdomains included (default 1000; `0` = no cap). */
  LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST?: string;
  /** Member magic links per email address per UTC day (default 10; `0` = no cap). */
  LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY?: string;
  /** Member magic links per site per hour (default 500; `0` = no cap). */
  LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY?: string;
  /** Debounce window (seconds) for API-key `lastUsedAt` writes. Default 60; `0` = touch every request. */
  LUMIBASE_APIKEY_TOUCH_INTERVAL?: string;
  /** Max JSON request body in bytes for the app-level guard. Default 1 MiB. */
  LUMIBASE_MAX_JSON_BODY?: string;
  /** Sync flow run ceiling in ms when no queue worker (default 30000). */
  LUMIBASE_FLOW_SYNC_TIMEOUT?: string;
  /** `true` keeps a Bloom filter of each site's account emails for bulk existence checks (#1183). Default off. */
  LUMIBASE_ACCOUNT_FILTER?: string;
  /** Most members one site's account filter is sized for (default 10000000; about 12 MB at 1%). */
  LUMIBASE_ACCOUNT_FILTER_CAPACITY?: string;
  /** Target false-positive rate of the account filter, between 0 and 1 (default 0.01). */
  LUMIBASE_ACCOUNT_FILTER_ERROR_RATE?: string;
  /** Hours between full rebuilds of a site's account filter (default 24). */
  LUMIBASE_ACCOUNT_FILTER_REBUILD_HOURS?: string;
  /** Max items per bulk() batch (default 500). */
  LUMIBASE_BULK_MAX?: string;
  /** Set to 'true' to disable the general API rate limiter (CWE-400). */
  LUMIBASE_RATE_LIMIT_DISABLED?: string;
  /** Max requests per window for the general API rate limiter (default 300). */
  LUMIBASE_RATE_LIMIT_MAX?: string;
  /** Window length in seconds for the general API rate limiter (default 60). */
  LUMIBASE_RATE_LIMIT_WINDOW_S?: string;
  /**
   * Set to 'true' to make the general API rate limiter fail CLOSED (503) when
   * the runtime cache is missing or errors, instead of the default fail-open
   * behaviour. Use in hardened deployments where the throttle is load-bearing.
   */
  LUMIBASE_RATE_LIMIT_FAIL_CLOSED?: string;
  /** `frame-src` ceiling for Studio HTML (live preview pane, #667). Default: `https: http://localhost:* http://127.0.0.1:*`. */
  LUMIBASE_STUDIO_FRAME_SRC?: string;
  /** Max static cost accepted per GraphQL operation (default 1000). */
  LUMIBASE_GQL_MAX_COST?: string;
  /** Max static cost for an anonymous (public-realm) GraphQL operation (default 300, #356). */
  LUMIBASE_GQL_PUBLIC_MAX_COST?: string;
  /** Max field depth for an anonymous (public-realm) GraphQL operation (default 8, #356). */
  LUMIBASE_GQL_PUBLIC_MAX_DEPTH?: string;
  /** List multiplier for GraphQL list fields lacking a literal pagination arg (default 20). */
  LUMIBASE_GQL_DEFAULT_LIST_SIZE?: string;
  /** Upper clamp on a GraphQL list field's cost multiplier (default 100). */
  LUMIBASE_GQL_MAX_LIST_MULTIPLIER?: string;
  /**
   * Sentry DSN for the Cloudflare Workers build. When unset, `withSentry`
   * in `cloudflare.ts` initializes with an empty DSN and Sentry becomes a
   * no-op — so local dev / Docker / tests stay clean. Set per environment
   * with `wrangler secret put SENTRY_DSN --env <environment>`.
   */
  SENTRY_DSN?: string;
  /**
   * Trace sampling ratio (0–1) for Sentry on the Workers build. Defaults
   * to 1.0 (capture every transaction) when unset or unparseable.
   */
  SENTRY_TRACES_SAMPLE_RATE?: string;
  // ── LLM Provider (POST-GA Task #1) ──────────────────────────────────────
  /**
   * `'openai'` | `'anthropic'` | `'claude'` | `'gemini'` | `'nvidia'`
   * | `'vertex'` | `'workers-ai'` | `'echo'` (default).
   */
  LLM_PROVIDER?: string;
  /** Provider-specific model override. */
  LLM_MODEL?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  /** NVIDIA hosted inference (build.nvidia.com / NIM) API key. */
  NVIDIA_API_KEY?: string;
  /** Optional NVIDIA endpoint override (e.g. a self-hosted NIM container). */
  NVIDIA_BASE_URL?: string;
  /** OAuth 2.0 bearer for Vertex AI (e.g. `gcloud auth print-access-token`). Billed to GCP, not AWS. */
  VERTEX_ACCESS_TOKEN?: string;
  /** Google Cloud project id that owns the Vertex AI models. */
  VERTEX_PROJECT_ID?: string;
  /** Vertex AI region. Defaults to `us-central1`. */
  VERTEX_LOCATION?: string;
  WORKERS_AI_ACCOUNT_ID?: string;
  WORKERS_AI_API_TOKEN?: string;
  /** Optional Workers AI gateway URL override. */
  WORKERS_AI_GATEWAY?: string;
  // ── Decision Provider (services/decision-provider.ts) ──────────────────
  /** `'typesafe'` | `'openrouter'` | `'llm'`. Unset disables `/ai/decisions`. */
  DECISION_PROVIDER?: string;
  /** Decision model override (default `jev-latest` / `~typesafe/jev-latest`). */
  DECISION_MODEL?: string;
  /** TypeSafe API key for Jev (System One API). */
  TYPESAFE_API_KEY?: string;
  /** Optional TypeSafe endpoint override. Defaults to `https://api.typesafe.ai/v1`. */
  TYPESAFE_BASE_URL?: string;
  /** OpenRouter API key, used when DECISION_PROVIDER = 'openrouter'. */
  OPENROUTER_API_KEY?: string;
  /** Total decision deadline in ms, retries included (default 20000, 1000–120000). */
  DECISION_TIMEOUT_MS?: string;
  /** Timeout of one upstream attempt in ms (default 8000, 500–120000). */
  DECISION_ATTEMPT_TIMEOUT_MS?: string;
  /** Retries after the first attempt (default 2, 0–5). */
  DECISION_MAX_RETRIES?: string;
  /** UTF-8 byte cap on serialized state + questions (default 131072). */
  DECISION_MAX_INPUT_BYTES?: string;
  /** Estimated token budget on the same payload (default 24000). */
  DECISION_MAX_INPUT_TOKENS?: string;
  /** `llm` only: cap on the estimated answer size in tokens (default 4096, 256–32768). */
  DECISION_LLM_MAX_OUTPUT_TOKENS?: string;
  /** `llm` + Gemini/Vertex only: thinking headroom added to the sent cap (default 1024, 0–32768). */
  DECISION_LLM_THINKING_TOKENS?: string;
  /** Platform ceiling: admitted decisions per site per hour (default 600). A site may only tighten it. */
  DECISION_SITE_REQUESTS_PER_HOUR?: string;
  /** Platform ceiling: decisions in flight per site (default 4). */
  DECISION_SITE_MAX_CONCURRENT?: string;
  /** Platform ceiling: estimated tokens per site per UTC day, retries included (default 2,000,000). */
  DECISION_SITE_TOKENS_PER_DAY?: string;
  /**
   * Platform ceiling: retrieval document-embedding provider calls per site per
   * clock hour (default 2000, `0` admits none). A site may only tighten it
   * (`aiEmbedding.requestsPerHour`). See `services/embedding-quota.ts`.
   */
  AI_SITE_EMBEDDING_REQUESTS_PER_HOUR?: string;
  /**
   * Platform ceiling: estimated document-embedding input tokens per site per
   * UTC day (default 5,000,000, `0` admits none). A site may only tighten it
   * (`aiEmbedding.budgetPerDay`).
   */
  AI_SITE_EMBEDDING_TOKENS_PER_DAY?: string;
  /**
   * Platform ceiling: rerank provider calls per site per clock hour (default
   * 1000, `0` turns reranking off). A site may only tighten it
   * (`aiRerank.requestsPerHour`). See `services/rerank-quota.ts`.
   */
  AI_SITE_RERANK_REQUESTS_PER_HOUR?: string;
  /**
   * Platform ceiling: estimated billed rerank tokens (query × documents +
   * documents) per site per UTC day (default 5,000,000, `0` admits none). A
   * site may only tighten it (`aiRerank.budgetPerDay`).
   */
  AI_SITE_RERANK_TOKENS_PER_DAY?: string;
  /** Dedup window (s) for refused-decision audit rows (default 300; `0` = one row per refusal) (#564). */
  DECISION_REFUSAL_AUDIT_WINDOW_SECONDS?: string;
  /** Days a draft review run (and its feedback) is kept before the hourly purge (default 180). */
  DECISION_REVIEW_RETENTION_DAYS?: string;
  // ── Content Environments (services/environments/limits.ts, #853) ────────
  // Platform ceilings. A site may lower `maxPerSite` / `maxItemsPerFork` in its
  // own settings (`environments.*`), never raise them. Invalid → default.
  /** Non-archived environments per origin site (default 3, 1–100). */
  ENVIRONMENTS_MAX_PER_SITE?: string;
  /** Non-archived environments across all sites of one organization (default 20, 1–10000). */
  ENVIRONMENTS_MAX_PER_ORGANIZATION?: string;
  /** Items one fork may copy (default 50000, 1–1000000). */
  ENVIRONMENTS_MAX_ITEMS_PER_FORK?: string;
  /** File metadata rows one fork copies, whatever its content scope (default 100000, 1–10000000). */
  ENVIRONMENTS_MAX_FILES_PER_FORK?: string;
  /** Schema, access, config and folder rows one fork copies (default 20000, 1–1000000). */
  ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK?: string;
  /** Environments a site may create per hour, deleted ones included (default 10, 1–1000). */
  ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR?: string;
  /** Promote / merge dry runs in flight per origin site (default 2, 1–100). */
  ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS?: string;
  /** Merge runs per environment that keep their undo data (default 20, 1–10000). */
  ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS?: string;
  /** Days a merge run keeps its undo data (default 30, 1–3650). */
  ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS?: string;
  /** Days a promote / merge / undo run row is kept at all (default 365, 1–36500). */
  ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS?: string;
  // ── Custom domains / Cloudflare for SaaS (services/domains/*) ───────────
  /** API token with `SSL and Certificates: Edit` on the SaaS zone. */
  CLOUDFLARE_API_TOKEN?: string;
  /** Zone id that owns the Custom Hostnames + fallback origin. */
  CLOUDFLARE_ZONE_ID?: string;
  /** Hostname operators CNAME to (proxied fallback origin), e.g. `cname.lumibase.dev`. */
  LUMIBASE_SAAS_FALLBACK?: string;
  /** Reserved suffix offered for free subdomains. Defaults to `lumibase.dev`. */
  LUMIBASE_FREE_DOMAIN_SUFFIX?: string;
  /**
   * Absolute URL of Studio → Settings → Security for this deployment (e.g.
   * `https://cms.example.com/settings/security#active-sessions`). Linked from
   * the new-device sign-in email sent to staff (#739). Optional: without it
   * the email names the page instead of linking it. Members get the site URL.
   */
  LUMIBASE_SECURITY_SETTINGS_URL?: string;
  // ── Git integration (modules/git-integration) ───────────────────────────
  /** Public origin used to build operator-facing webhook URLs (e.g. https://api.example.com). */
  LUMIBASE_PUBLIC_URL?: string;
  /** GitHub OAuth app client id (for PAT/OAuth connect flow). */
  GITHUB_CLIENT_ID?: string;
  /** GitHub OAuth app client secret. */
  GITHUB_CLIENT_SECRET?: string;
  /** GitHub App id (for installation-token minting). */
  GITHUB_APP_ID?: string;
  /** GitHub App private key, PKCS#8 PEM. */
  GITHUB_APP_PRIVATE_KEY?: string;
  /** GitLab OAuth application id. */
  GITLAB_CLIENT_ID?: string;
  /** GitLab OAuth application secret. */
  GITLAB_CLIENT_SECRET?: string;
}

/**
 * Authenticated principal resolved by `withAuth`.
 */
export interface AuthPrincipal {
  /** Principal kind. Defaults to `user` when omitted for legacy callers. */
  type?: 'user' | 'api_key' | 'anonymous';
  /** Users.external_id (resolved from CF Access or OAuth). */
  externalId?: string;
  /** Internal users.id in PostgreSQL database. */
  userId?: string;
  /**
   * Role bound directly to the principal rather than through a membership.
   * Set for `anonymous` principals, which resolve to the site's `public`
   * role — `PermissionService` reads it as `ctx.roleId`.
   */
  roleId?: string;
  /** Internal api_keys.id for API-key principals. */
  apiKeyId?: string;
  /** Audit-safe API key metadata; never contains plaintext token or token hash. */
  apiKey?: Record<string, unknown>;
  email?: string;
  roles?: string[];
  /** Flag to identify if this principal is a frontend end-user (authenticated via Custom JWT) */
  isFrontendUser?: boolean;
  /**
   * The signed-in account is an anonymous (guest) account (`users.is_anonymous`),
   * read from the row on every request. Sensitive actions are refused to it
   * (`modules/anonymous-auth/guard.ts`).
   */
  isAnonymousAccount?: boolean;
  /**
   * Present when the principal is an OAuth access token presented to the MCP
   * resource (#346): an external-issuer JWT whose `aud` includes the MCP
   * resource URI. `scopes` narrow — never widen — the RBAC capability set.
   */
  oauth?: {
    issuer: string;
    resource: string;
    scopes: string[];
    /** OAuth client that obtained the token (`azp` / `client_id`), for audit. */
    clientId?: string;
  };
  /**
   * Set when another system asserted this identity and the user did not
   * authenticate to LumiBase for this request (chat webhook). The principal
   * keeps the user's capabilities but is not a human decider: see
   * `approvalDeciderFromAuth`.
   */
  delegatedBy?: string;
  /**
   * The issuer, when the session is a trusted external issuer's JWT rather than
   * a LumiBase login. Nothing tells an interactive SSO session from a machine
   * token of the same issuer, so such a principal may not release human-only
   * approvals or autonomy promotions: see `isLocalHumanDecider`.
   */
  externalIssuer?: string;
  raw: Record<string, unknown>;
}

/**
 * Per-request variables hung off Hono's context.
 */
export interface Variables {
  organizationAccessAudited?: boolean;
  organization?: { id: string; role: import('@lumibase/contracts').OrgRole };
  siteAdminVia?: 'role' | 'bootstrap' | 'organization' | null;
  db: Database;
  /**
   * Memoised system-role db (BYPASSRLS, unscoped). Set by `withSystemDb()` /
   * `systemDbFor(c)` in `middleware/db.ts`; only for system routes and writes
   * that legitimately cross sites (B130).
   */
  systemDb?: Database;
  /** Active site id (Strict Rule #2). Set by `withTenant`. */
  siteId: string;
  /** Authenticated principal. Set by `withAuth`. */
  auth: AuthPrincipal;
  /** Correlation id for log lines. */
  requestId: string;
  /** Set once this request's 5xx was handed to the ops error capture (`modules/ops/capture.ts`). */
  opsErrorCaptured?: boolean;
  /**
   * Resolved client IP for the current request (admin-setup-wizard
   * task 11.2; Req 15.1, 15.2; design §6.2). Populated by the
   * `audit-context` middleware (`withAuditContext`) via
   * {@link import('./modules/login-guard/ip-extract').extractClientIp}
   * so every downstream handler — and the AuditLogger callers — read
   * the SAME canonical IP form the LoginGuard writes into
   * `login_attempts.ip`. Optional: the middleware sets it on the global
   * chain, but a unit-test Hono app that doesn't mount the middleware
   * leaves it unset.
   */
  ip?: string;
  /**
   * End-user client IP forwarded by an authenticated internal caller
   * (#1250): set only by `withForwardedClientIp` (in-process registration or
   * a valid signature). `extractClientIp` prefers it over every other signal.
   */
  forwardedClientIp?: string;
  /**
   * Raw `User-Agent` header for the current request (admin-setup-wizard
   * task 11.2; Req 15.2). Populated by the `audit-context` middleware
   * alongside {@link Variables.ip} so audit entries can carry the UA
   * without each handler re-reading the header. `undefined` when the
   * header is absent or the middleware isn't mounted.
   */
  userAgent?: string;
  /** Runtime context providing cache, storage, database, search, queue, and media adapters. */
  runtime: RuntimeContext;
  /**
   * Memoised tenant of this request, with its owning organization. Set lazily
   * by `tenantRefFor(c)` in `platform/request.ts` — read it through that
   * helper, never directly: it is unset until something asks.
   */
  tenantRef?: {
    siteId: string;
    ref: Promise<import('@lumibase/contracts/platform').TenantRef>;
  };
  /**
   * Memoised entitlement snapshot of this request. Set lazily by
   * `entitlementsFor(c)` in `platform/request.ts`; unset until something asks.
   */
  entitlements?: Promise<import('@lumibase/contracts/platform').EntitlementSnapshot>;
  /**
   * Memoised tenant state of this request. Set lazily by `tenantStateFor(c)`
   * in `platform/tenant-state.ts`; unset until something asks.
   */
  tenantState?: {
    siteId: string | null;
    state: Promise<import('@lumibase/contracts/platform').TenantState>;
  };
  /**
   * Soft-limit warnings from count-dimension checks of this request
   * (`platform/quota.ts`), sent by `withEntitlementWarnings`. Unset unless a
   * resolver answered a check with a warning.
   */
  entitlementWarnings?: import('@lumibase/contracts/platform').EntitlementWarning[];
  /**
   * Internal response-type marker for observability/log enrichment.
   * Currently used by `adminPathGuard` (admin-setup-wizard Req 5.2) to
   * tag a request as serving the Studio HTML/asset bundle vs. a regular
   * API response. Optional — most requests leave it unset.
   */
  responseType?: 'STUDIO_HTML';
  /**
   * Test-only injection seam for the public recovery routes
   * (admin-setup-wizard task 10.7; design §4.7, §4.8). When set via
   * `c.set('recoveryServiceOverride', stub)` *before* the recovery
   * router runs, `modules/recovery/routes.ts` uses the stub instead of
   * constructing a real `RecoveryService` — so the route handlers can be
   * exercised without a live Postgres or the in-memory token stores.
   *
   * Declared structurally (rather than importing `RecoveryService`) to
   * keep `env.ts` free of route/service imports and avoid an import
   * cycle. The real `RecoveryService` satisfies this shape, mirroring
   * the `setupServiceOverride` convention referenced in
   * `modules/setup/routes.ts`.
   */
  recoveryServiceOverride?: {
    recover(
      email: string,
      backupCode: string,
      ip: string,
    ): Promise<{
      readonly adminPath: string;
      readonly oneTimeUnlockToken: string;
    } | null>;
    forgotPath(email: string, ip: string): Promise<void>;
    validateUnlockToken(token: string): Promise<{ readonly userId: string } | null>;
  };
  /**
   * Test-only injection seam for the public setup routes. When set via
   * `c.set('setupServiceOverride', stub)` *before* the setup router runs,
   * `modules/setup/routes.ts` uses the stub instead of constructing a real
   * `SetupService` — so `POST /setup/complete` can be exercised without a
   * live Postgres. Declared structurally (only the `complete` method the
   * route calls) to keep `env.ts` free of route/service imports, mirroring
   * `recoveryServiceOverride`. The real `SetupService` satisfies this shape.
   */
  setupServiceOverride?: {
    complete(
      input: unknown,
      ctx: unknown,
    ): Promise<
      | { readonly ok: true; readonly value: unknown }
      | { readonly ok: false; readonly error: unknown }
    >;
  };
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: Variables;
};
