import { orgsRouter } from './routes/orgs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AppEnv } from './env';
import { resolveCorsOrigin } from './config/cors';
import { adminPathGuard } from './middleware/admin-path-guard';
import { withAuditContext } from './middleware/audit-context';
import { withForwardedClientIp } from './modules/login-guard/forwarded-ip';
import { withJsonBodyLimit } from './middleware/body-limit';
import { withAuth } from './middleware/auth';
import { withDb, withSystemDb } from './middleware/db';
import { withLogger } from './middleware/logger';
import { withRateLimit } from './middleware/rate-limit';
import { withDeployWebhookRateLimit } from './middleware/deploy-webhook-rate-limit';
import { withChatAgentRateLimit } from './middleware/chat-agent-rate-limit';
import { withDeliverRateLimit } from './middleware/deliver-rate-limit';
import { withEnvironmentNoindex } from './middleware/environment-noindex';
import { withAiIpRateLimit } from './middleware/ai-ip-rate-limit';
import { withRls } from './middleware/rls';
import { withRuntime } from './middleware/runtime';
import { requireSetupComplete } from './middleware/setup-required';
import { withSiteMembership } from './middleware/site-membership';
import { withStudioAccess } from './middleware/studio-access';
import { withAdminChangeAudit } from './middleware/admin-change-audit';
import { mountImpersonationGuard } from './middleware/impersonation-guard';
import { withControlPlaneAccessGuard } from './middleware/control-plane-access-guard';
import { withFileUploadPolicy } from './middleware/file-upload-policy';
import { apiSurface, withEntitlement, withEntitlementWarnings } from './middleware/entitlement';
import { withUsage } from './middleware/usage';
import { withSecurityHeaders } from './middleware/security-headers';
import { withTenant } from './middleware/tenant';
import { withTenantExists } from './middleware/tenant-exists';
import {
  hostSiteId,
  pathParamSiteId,
  readOrWriteByMethod,
  withDeliveryTenantState,
  withPublicTenantState,
  withTenantState,
} from './middleware/tenant-state';
import { withTracing } from './middleware/tracing';
import { activityRouter } from './routes/activity';
import { accessRouter } from './routes/access';
import { accessGrantsRouter } from './routes/access-grants';
import { adminRouter } from './routes/admin';
import { configRouter } from './routes/config';
import { backendTemplatesRouter } from './routes/backend-templates';
import { authRouter, meRouter } from './routes/auth';
import { tfaAuthRouter, tfaMeRouter } from './routes/tfa';
import { securityHistoryRouter } from './modules/security-history/routes';
import { passkeyAuthRouter, passkeyMeRouter } from './routes/passkeys';
import { frontendOtpAuthRouter } from './routes/frontend-otp';
import { accountDeletionRouter } from './routes/account-deletion';
import { adminSecurityRouter } from './routes/admin-security';
import { adminAccountExistenceRouter } from './routes/admin-account-existence';
import { adminEmailIdentityRouter } from './routes/admin-email-identity';
import { adminPasswordPolicyRouter } from './routes/admin-password-policy';
import { adminIdentityPoolsRouter } from './routes/admin-identity-pools';
import { adminAuthIssuersRouter } from './routes/admin-auth-issuers';
import { adminSocialProvidersRouter, socialAuthRouter, socialIdentitiesRouter } from './modules/social-auth/routes';
import { anonymousAuthRouter, anonymousMeRouter } from './modules/anonymous-auth/routes';
import { withAnonymousAccountGuard } from './modules/anonymous-auth/guard';
import { adminEncryptionRouter } from './routes/admin-encryption';
import { editorialRouter } from './routes/editorial';
import { adminErasureRouter } from './routes/admin-erasure';
import { adminFieldAccessRouter } from './routes/admin-field-access';
import { adminSarRouter } from './routes/admin-sar';
import { apiKeysRouter } from './routes/api-keys';
import { collectionsRouter } from './routes/collections';
import { automatedDecisionsRouter } from './routes/automated-decisions';
import { consentRouter } from './routes/consent';
import { dataExportRouter } from './routes/data-export';
import { restrictionRouter } from './routes/restriction';
import { retentionRouter } from './routes/retention';
import { personalisationRouter } from './modules/personalisation/routes';
import { commerceRouter } from './modules/commerce/routes';
import { commerceWebhookRouter } from './modules/commerce/webhook';
import { experimentsRouter } from './modules/experiments/routes';
import { experimentEventsPublicRouter } from './modules/experiments/beacon';
import { figmaRouter } from './modules/figma/routes';
import { emailPublicRouter } from './routes/email-public';
import { deliverRouter } from './routes/deliver';
import { deploymentsRouter, deploymentsWebhookRouter } from './routes/deployments';
import { videoPublicRouter } from './routes/video-public';
import { extensionsRouter } from './routes/extensions';
import { filesRouter } from './routes/files';
import { TUS_EXPOSE_HEADERS, TUS_REQUEST_HEADERS } from './services/files/tus/protocol';
import { flowsRouter } from './routes/flows';
import { itemsRouter } from './routes/items';
import { importsRouter } from './routes/imports';
import { handleGraphQL } from './graphql';
import { permissionsRouter } from './routes/permissions';
import { policiesRouter } from './routes/policies';
import { presetsRouter } from './routes/presets';
import { dashboardLayoutRouter } from './routes/dashboard-layout';
import { pushRouter } from './routes/push';
import { realtimeRouter } from './routes/realtime';
import { coeditRouter } from './routes/coedit';
import { relationsRouter } from './routes/relations';
import { gitopsAutoExport } from './modules/git-integration/auto-export';
import { releasesRouter } from './routes/releases';
import { rolesRouter } from './routes/roles';
import { healthRouter } from './routes/health';
import { insightsRouter } from './routes/insights';
import { activationRouter } from './modules/activation/routes';
import { apiKeySiteId, deliverPathSiteId, withDeliveryMilestone } from './modules/activation/delivery-mark';
import { mediaRouter } from './routes/media';
import { transformPresetsRouter } from './routes/transform-presets';
import { uploadsRouter } from './routes/uploads';
import { marketplaceRouter } from './routes/marketplace';
import { materializeRouter } from './routes/materialize';
import { metricsRouter, withMetrics } from './routes/metrics';
import { searchRouter } from './routes/search';
import { instanceRouter } from './modules/instance/routes';
import { scimRouter } from './routes/scim';
import { scimAdminRouter } from './routes/scim-admin';
import { settingsRouter } from './routes/settings';
import { languagesRouter } from './routes/languages';
import { domainsRouter } from './routes/domains';
import { hostedAuthRouter } from './routes/hosted-auth';
import { siteRouter } from './routes/site';
import { systemRouter } from './routes/system';
import { systemFeaturesRouter } from './routes/system-features';
import { shareAdminRouter, sharePublicRouter } from './routes/shares';
import { previewAdminRouter } from './routes/preview';
import { previewDeliveryRouter } from './routes/preview-delivery';
import { teamsRouter } from './routes/teams';
import { translationsRouter } from './routes/translations';
import { tmRouter } from './routes/translation-memory';
import { localeGenerationRouter } from './routes/locale-generation';
import { environmentsRouter } from './routes/environments';
import { typegenRouter } from './routes/typegen';
import { openApiRouter } from './routes/openapi';
import { usersRouter } from './routes/users';
import { utilsRouter, cacheUtilsRouter } from './routes/utils';
import { pagesRouter } from './routes/pages';
import { webhooksRouter } from './routes/webhooks';
import { chatAgentPublicRouter, chatAgentRouter } from './modules/chat-agent';
import { testAuthRouter } from './routes/test-auth';
import { aiRouter } from './routes/ai';
import { aiReviewRouter } from './routes/ai-review';
import { aiAutomationRouter } from './routes/ai-automation';
import { agentRouter } from './routes/agent';
import { intentsRouter } from './routes/intents';
import { siteSkillsRouter } from './routes/site-skills';
import { mcpRouter } from './routes/mcp';
import { protectedResourceRouter } from './routes/oauth-protected-resource';
import { jwksRouter } from './routes/jwks';
import { withMcpAuthChallenge } from './middleware/mcp-oauth';
import { emailRouter } from './modules/email/routes';
import { membersRouter } from './modules/members/routes';
import { portalRouter } from './modules/members/portal-routes';
import { formsRouter } from './modules/forms/routes';
import { getPublicForm, postSubmission } from './modules/forms/public-routes';
import { commentsAdminRouter, portalCommentsRouter } from './modules/comments/routes';
import { activityPubAdminRouter, activityPubPublicRouter, webfingerRouter } from './modules/activitypub/routes';
import { memberEmailPublicRouter } from './modules/members/email-public-routes';
import { sendingDomainsRouter } from './modules/members/sending-domain-routes';
import { setupRouter } from './modules/setup/routes';
import { recoveryRouter } from './modules/recovery/routes';
import { auditRouter } from './modules/audit/routes';
import { contentIntegrityRouter } from './modules/content-integrity/routes';
import { cdcRouter } from './modules/cdc';
import { releaseFlagsRouter } from './modules/release-flags';
import { siteDoctorRouter } from './modules/site-doctor';
import { featureCatalogRouter } from './modules/feature-catalog';
import { upgradeRouter } from './modules/upgrade';
import { cdcFeedRouter } from './modules/cdc/change-feed/routes';
import { lumibaseFirebaseSyncRouter } from './modules/lumibase-firebase-sync';
import { pageviewsRouter, pageviewsPublicRouter } from './modules/pageviews/routes';
import {
  gitRouter,
  gitPublicRouter,
} from './modules/git-integration/routes';
import { appErrorHandler } from './lib/app-error-handler';
import { opsRouter } from './modules/ops/routes';
import { ENTITLEMENT_DIMENSIONS } from '@lumibase/contracts/platform';

const app = new Hono<AppEnv>();

// Global middleware. Order matters: logger first so it captures everything;
// CORS before auth so preflight requests succeed. Runtime must be available
// before tenant resolution (which may use the cache).
app.use('*', withLogger());
app.use('*', withTracing());
app.use('*', withSecurityHeaders());
app.use('*', withMetrics());
app.use('*', withRuntime());
// Usage emitter seam: a pass-through unless a deployment registered an emitter.
// Wraps everything below, so delivery and the authenticated chain are both
// reported from this one point, after the response.
app.use('*', withUsage());
// Trusted client-IP forwarding (#1250): before anything reads the client IP,
// so every per-IP brake keys on the end user behind an authenticated gateway.
app.use('*', withForwardedClientIp());
const corsMiddleware = cors({
  origin: (origin, c) => resolveCorsOrigin(origin, c.env),
  credentials: true,
  // `If-Match` / `ETag`: optimistic concurrency on item writes
  // (content-environments Phase A). Studio and the Tauri shell are
  // cross-origin, so both must be listed or the browser hides them.
  // `Prefer`: the Copilot asks `POST /ai/chat` for `respond-async`.
  allowHeaders: ['Authorization', 'Content-Type', 'X-Lumi-Site', 'X-Lumi-Client', 'X-Request-Id', 'X-Lumi-Share-Password', 'X-LumiBase-Refresh', 'X-Confirm-Delete', 'If-Match', 'Prefer', 'X-Lumi-Realtime-Session', ...TUS_REQUEST_HEADERS],
  // TUS (#704): resumable-upload clients read Location / Upload-Offset, and
  // Studio reads X-Lumi-File-Id from the completing PATCH.
  exposeHeaders: ['X-Request-Id', 'Retry-After', 'ETag', ...TUS_EXPOSE_HEADERS, 'X-Lumi-File-Id', 'X-LumiBase-Next-Cursor'],
});
app.use('*', (c, next) => {
  // `cors()` answers every OPTIONS as a preflight. A TUS discovery request
  // (OPTIONS without `Access-Control-Request-Method`) is not one: let it
  // reach the files route, which advertises Tus-Version / Tus-Max-Size (#704).
  if (c.req.method === 'OPTIONS' && !c.req.header('access-control-request-method') && c.req.path === '/api/v1/files/tus') {
    return next();
  }
  return corsMiddleware(c, next);
});

// Audit-context middleware (admin-setup-wizard task 11.2; Req 15.1,
// 15.2; design §6.2). Slots in between `withLogger` (which sets
// `requestId`) and `adminPathGuard`, matching design §6.2's ordering:
// it resolves and stashes `ip` + `userAgent` onto the context so the
// guard, every route below, and every `AuditLogger.write` caller read
// the same audit dimensions uniformly. Placed after the
// `withRuntime`/`cors` block (which §6.2 doesn't enumerate) and just
// before the guard so the three audit dimensions are present for the
// entire downstream chain.
// App-level JSON body-size cap (high-load-cache-readiness Req 6.2).
// Defense-in-depth for deployments without the Caddy body limit; only
// guards JSON POST/PUT/PATCH via Content-Length, so it's a cheap no-op
// for reads and file uploads (which have their own policy).
app.use('*', withJsonBodyLimit());

app.use('*', withAuditContext());

// Admin Path Guard (admin-setup-wizard Req 5.1, 5.2, 5.4, 5.6, 5.7;
// design §6.2 + §7.2).
//
// Mounted *after* the global request-id/runtime stack so the guard
// can resolve a per-request DB via `c.get('runtime')`, and *before*
// any route mount so a probing bot hitting `/admin`, `/studio`, etc.
// gets the indistinguishable 404 envelope without ever touching a
// route handler. The guard internally bypasses `/api/*`, `/health`,
// `/metrics`, `/scim/*`, `/setup`, `/.well-known/*` (so the wizard
// surface, ops endpoints, and SCIM provisioning keep working) and
// fails open while `system_state.state !== 'initialized'` so a fresh
// instance can still reach the Setup Wizard at `/setup`.
//
// The `audit-context` middleware (task 11.2) now slots in just above
// this guard (see `app.use('*', withAuditContext())` directly above),
// so `ip` / `userAgent` / `requestId` are all populated before the
// guard and every downstream handler run — matching design §6.2.
app.use('*', adminPathGuard());

// Public utility endpoints (no tenant, no auth).
app.route('/api/v1/utils', utilsRouter);
app.route('/api/v1/system', systemRouter);
// Prometheus metrics endpoint (public, no auth).
app.route('/metrics', metricsRouter);
// Read-only ops diagnostics plane (`.kiro/specs/ops-diagnostics`). Gated by the
// static `LUMIBASE_OPS_TOKEN` inside the router (unset → 404); not a tenant
// route, so it is mounted outside `api` (no withTenant/withAuth).
app.route('/api/v1/ops', opsRouter);
// Instance plane (#1108, ADR-013 §6): idempotent creation of an organization
// with its first site. Gated by the static `LUMIBASE_INSTANCE_TOKEN` inside the
// router (unset → 404), rate-limited before any database statement, and
// creation-only — every other method or path under the prefix is 404. Not a
// tenant route; the router opens the system connection itself, after the gate.
app.route('/api/v1/instance', instanceRouter);
// Comprehensive health check — tests DB, cache, search, storage, queue connectivity.
app.route('/health', healthRouter);
// Serves interactive auth testing page
app.route('/test-auth', testAuthRouter);

// Setup wizard surface (`/api/v1/setup/*`). Public — does not pass through
// `withTenant`/`withAuth` because no user exists during first-time setup.
// `withRuntime` already ran globally so the per-request `withSystemDb()` inside
// the router (system connection, no site scope — B130) resolves the connection through the runtime's DatabaseProvider.
app.route('/api/v1/setup', setupRouter);

// Public recovery surface (admin-setup-wizard task 10.7; Req 14.4, 14.5,
// 14.8; design §4.7, §4.8). PUBLIC / pre-auth on purpose: the operator
// is locked out and CANNOT authenticate, so `/admin/security/recover`
// and `/admin/security/forgot-path` must NOT pass through `withAuth` or
// the `admin` role gate. The router applies only `withSystemDb()` internally
// (like `setupRouter`).
//
// Mounted at `/api/v1/admin/security` *before* `app.route('/api/v1', api)`
// below — where the AUTHENTICATED `adminSecurityRouter` lives. Hono
// flattens sub-apps and matches by METHOD + exact leaf path, and the
// recovery router only registers `/recover` + `/forgot-path`. Those leaf
// paths are DISJOINT from the authenticated `/unlock-user` + `/unblock-ip`,
// so this public mount can NOT shadow them: a request to `/unlock-user`
// never matches a handler here and falls through to the authenticated
// `api` mount, still gated by `withAuth` + the admin check. Same
// coexistence mechanism the public `setupRouter` already relies on. See
// the header doc in `modules/recovery/routes.ts` for the full rationale.
app.route('/api/v1/admin/security', recoveryRouter);

// SCIM 2.0 provisioning. Auth happens inside the router using SCIM_TOKEN.
// Cross-site user provisioning with no site scope, so it runs on the system
// connection (B130).
app.use('/scim/v2/*', withSystemDb());
app.route('/scim/v2', scimRouter);

// Inbound deployment status webhook. PUBLIC / pre-auth on purpose: the
// provider (Vercel/Netlify) authenticates via request signature, not a bearer
// token. `/:provider/:siteId` carries the tenant in the path so webhooks work
// on the shared API host (`api.lumibase.dev`) where providers cannot send
// custom headers (`X-Lumi-Site`); `/:provider` remains supported via
// `withTenant` for per-site host mappings or callers that send `X-Lumi-Site`.
// Both routes scope their DB handle with `scopedDbFor(c, siteId)` (#569, B130).
// Every request reads the site's secret before the signature can be checked,
// so a per-IP limiter runs first (#867).
app.use('/api/v1/deployments/webhook/*', withDb(), withDeployWebhookRateLimit());
app.route('/api/v1/deployments/webhook', deploymentsWebhookRouter);

// Git integration public surface — OAuth callback + signature-verified webhook
// receiver. PUBLIC on purpose: providers and OAuth redirects cannot carry a
// session. The router applies `withSystemDb()` to the OAuth callback and
// `withDb()` to the webhook, which scopes itself per site (B130).
// Mounted BEFORE the authenticated `api` so its leaf paths
// (`/oauth/:provider/callback`, `/webhook/:provider/:siteId/:integrationId`)
// win; all other `/integrations/git/*` paths fall through to the authenticated
// `gitRouter` below.
// Tenant state: a signed push syncs content into the site (`write`). The OAuth
// callback carries no site in its path and stays ungated (documented).
app.use('/api/v1/integrations/git/webhook/:provider/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), 'write'));
app.route('/api/v1/integrations/git', gitPublicRouter);

// Video pipeline public surface (#871). PUBLIC on purpose: the provider signs
// its webhooks and pulls sources with a short-lived signed token; neither can
// carry a session. The tenant comes from the verified payload and both routes
// scope their db with `scopedDbFor(c, siteId)` (B130).
app.use('/api/v1/video/*', withDb());
app.route('/api/v1/video', videoPublicRouter);
// Chat agent (#711) public surface — Slack events / commands / interactions and
// the generic signed webhook. PUBLIC on purpose: Slack and chat bots cannot
// carry a session; the per-integration request signature is the gate, and the
// router scopes every query to the site in the path (`scopedDbFor`). Each chat
// message then runs as the LINKED LumiBase user. Leaf paths are disjoint from
// the authenticated `/chat-agent/integrations*` admin surface below. A per-IP
// limiter runs before the integration is loaded or its secret decrypted.
app.use('/api/v1/chat-agent/slack/*', withDb(), withChatAgentRateLimit());
app.use('/api/v1/chat-agent/webhook/*', withDb(), withChatAgentRateLimit());
// Tenant state (platform extension point): a chat turn or an approval decision
// changes the site, so it is a `write` surface — refused while read_only, and a
// suspended site reads as unknown. A pass-through with no guard registered.
app.use('/api/v1/chat-agent/slack/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), 'write'));
app.use('/api/v1/chat-agent/webhook/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), 'write'));
app.route('/api/v1/chat-agent', chatAgentPublicRouter);

// Authenticated + tenant-scoped surface.
const api = new Hono<AppEnv>();
// `withAiIpRateLimit` (#564) sits after `withTenantExists` (only real sites get
// counters) and before `withAuth` (a blocked /api/v1/ai/* request costs no JWT
// or API-key work, no quota reservation, no provider call and no audit write).
// It is a no-op outside /api/v1/ai.
// `withTenantState` (platform extension point) sits directly after
// `withSiteMembership`: only a real site is put to the guard, the caller is
// known — so the mode and its reasonCode are told to members only, and a
// suspended site reads as unknown to anyone else — and a request its mode
// refuses costs no rate limit counter and no audit row. A pass-through unless a
// deployment entry registered a guard (see platform/registry.ts).
// RFC 9728 discovery challenge on MCP 401s (#346). Registered BEFORE the
// authenticated chain so it wraps the 401s `withAuth` itself returns.
api.use('/mcp', withMcpAuthChallenge());
api.use('/mcp/*', withMcpAuthChallenge());
api.use('*', withTenant(), withDb(), withTenantExists(), withAiIpRateLimit(), withAuth(), withSiteMembership(), withTenantState(), withRateLimit(), requireSetupComplete(), withStudioAccess(), withControlPlaneAccessGuard(), withFileUploadPolicy(), withRls());
// Platform extension point: per-request entitlement check. A pass-through
// unless a deployment entry registered a resolver (see platform/registry.ts).
// Its own mount, after the guard chain: the principal is known, a request the
// guards reject is never put to the resolver, and the chain line above stays
// exactly as the security-guards wiring test pins it.
api.use('*', withEntitlement({ dimension: ENTITLEMENT_DIMENSIONS.apiRequests, surface: apiSurface }));
// Soft-limit warnings of count dimensions (sites, seats, hostnames, storage,
// agent runs) checked by the handlers below (#1113). A pass-through with no
// resolver registered.
api.use('*', withEntitlementWarnings());

// Guest (anonymous) accounts may not use sensitive actions (credentials,
// second factors, API keys, organizations, data export). Its own mount, after
// the guard chain, for the same reason as the entitlement check above.
api.use('*', withAnonymousAccountGuard());
// Admin-plane change audit (#988): one `admin_change` audit row per successful
// mutation under an admin prefix (extensions, pages, flows, webhooks, settings,
// schema, access, users, domains, keys, …). After the guard chain, so denied
// requests never reach it (the guards audit those themselves).
api.use('*', withAdminChangeAudit());
// Impersonation guard (#1250, item 24): a token with an RFC 8693 `act` claim
// never changes the account's credentials, sessions, consents, existence or
// exports its data. Before the `/me` routers: Hono runs handlers in order.
mountImpersonationGuard(api);
// Sub-routers must be attached to their parent BEFORE the parent is mounted
// on `api`: Hono's `route()` copies the child's routes at call time, so
// anything registered on `authRouter`/`meRouter` afterwards is invisible to
// the composed app and answers 404.
authRouter.route('/', tfaAuthRouter);
authRouter.route('/', passkeyAuthRouter);
// Frontend email codes, sign-in links and the email second factor (#145).
authRouter.route('/', frontendOtpAuthRouter);
// Social login (#736): public start / provider callback / code exchange.
authRouter.route('/social', socialAuthRouter);
// Anonymous (guest) accounts: opt-in per site (`auth.anonymous`), public sign-up.
authRouter.route('/anonymous', anonymousAuthRouter);
api.route('/orgs', orgsRouter);
api.route('/auth', authRouter);
// `/me/*` — current-user endpoints kept outside `/auth` to honour the
// URL contract from admin-setup-wizard design §7.3 (`GET /api/v1/me/admin-path`).
// Mounted on the authenticated `api` Hono so `withAuth` already enforces
// that the caller has a valid session before the handler runs.
meRouter.route('/', tfaMeRouter);
meRouter.route('/', passkeyMeRouter);
// Linked social identities (#736): list / link / unlink.
meRouter.route('/identities', socialIdentitiesRouter);
// Guest account status and in-place upgrade (email code, optional password).
meRouter.route('/anonymous', anonymousMeRouter);
// Self-service account deletion (#1049): preflight, passkey step-up, delete.
meRouter.route('/delete', accountDeletionRouter);
api.route('/me', meRouter);
// `/me/consents` — self-service consent management (GDPR Art. 7, PDPD).
// Separate router from `meRouter`; mounted under the same authenticated `api`
// chain so the caller can only read/write their own consent.
api.route('/me/consents', consentRouter);
// `/me/security-history` — the caller's own security timeline + export (#739).
api.route('/me/security-history', securityHistoryRouter);
// `/me/data-export` — self-service "download my data" (GDPR Art. 15/20).
api.route('/me/data-export', dataExportRouter);
// `/me/restriction` — self-service restriction of processing (GDPR Art. 18).
api.route('/me/restriction', restrictionRouter);
// `/me/automated-decisions` — transparency over agent processing (GDPR Art. 22).
api.route('/me/automated-decisions', automatedDecisionsRouter);
// `/retention` — admin general data-retention pruning (site-admin only).
api.route('/retention', retentionRouter);
// Audience rules + content variants (#762), site admin.
api.route('/personalisation', personalisationRouter);
// Commerce adapters (#764): Medusa / Shopify connection + sync, site admin.
api.route('/integrations/commerce', commerceRouter);
// A/B experiments + Insights report (#763), site admin.
api.route('/experiments', experimentsRouter);
// Opt-in GitOps write-back after a schema change (#349): no-op unless an
// integration sets sync_config.autoExport and git-sync holds git:pr ≥ L1.
api.use('/collections/*', gitopsAutoExport());
api.use('/relations/*', gitopsAutoExport());
api.route('/collections', collectionsRouter);
api.route('/relations', relationsRouter);
api.route('/pages', pagesRouter);
// Activation: an API-key content read marks the site's `delivery_request`
// milestone (first hit only; see modules/activation/delivery-mark.ts).
api.use('/items/*', withDeliveryMilestone(apiKeySiteId));
api.route('/items', itemsRouter);
// Background collection imports (#726).
api.route('/imports', importsRouter);
api.route('/releases', releasesRouter);
api.route('/editorial', editorialRouter);
// GraphQL surface (Yoga). Mounted inside the authenticated `api` sub-app so
// it inherits the full tenant → db → auth → RLS chain; `all` covers POST
// (operations) and GET (GraphiQL / introspection in non-prod).
api.all('/graphql', (c) => handleGraphQL(c));
api.route('/typegen', typegenRouter);
// Live OpenAPI document + its admin switch (#745). Config-gated: 404 until a
// site admin enables it for the caller's realm.
api.route('/', openApiRouter);
api.route('/roles', rolesRouter);
api.route('/policies', policiesRouter);
api.route('/permissions', permissionsRouter);
// Non-staff permission picker (`/api/v1/access/grants/*`). Mounted BEFORE
// `accessRouter` so its `/grants*` leaf paths win; every other `/access/*`
// path falls through to the import/export router, whose leaf paths
// (`/export`, `/import`, `/conflicts/check`) are disjoint from these.
api.route('/access', accessGrantsRouter);
api.route('/access', accessRouter);
api.route('/config', configRouter);
// Backend template catalog (#902, epic #900): site-admin only, site-scoped.
api.route('/backend-templates', backendTemplatesRouter);
api.route('/api-keys', apiKeysRouter);
api.route('/search', searchRouter);
api.route('/media', mediaRouter);
api.route('/transform-presets', transformPresetsRouter);
// Upload policy config (effective allowlist/size for the picker; admin edits).
api.route('/uploads', uploadsRouter);
// Future routers: presets, translations, ...
api.route('/presets', presetsRouter);
// Studio home dashboard layouts (#691): per user + site default.
api.route('/dashboard', dashboardLayoutRouter);
api.route('/translations', translationsRouter);
api.route('/settings', settingsRouter);
api.route('/languages', languagesRouter);
api.route('/site', siteRouter);
api.route('/domains', domainsRouter);
api.route('/shares', shareAdminRouter);
// Preview tokens (epic #667, V01): mint / list / revoke / rotate + settings.
api.route('/preview', previewAdminRouter);
api.route('/users', usersRouter);
api.route('/teams', teamsRouter);
api.route('/files', filesRouter);
api.route('/webhooks', webhooksRouter);
api.route('/deployments', deploymentsRouter);
// Custom sending domains (epic #672 N06) inherit the email module's
// `requireSiteAdmin()`; attached before `emailRouter` is mounted (Hono copies
// routes at mount time).
emailRouter.route('/sending-domains', sendingDomainsRouter);
api.route('/email', emailRouter);
// Members, tiers, segments, newsletters, sequences (epic #672) — Studio
// plane, site-admin only (prefix listed in STUDIO_ACCESS_PATH_PREFIXES).
api.route('/members', membersRouter);
// Member Portal (epic #672 N01/N02): public sign-up / magic link + the
// member's own profile under a `frontend` session. Public leaf paths are
// exact-matched in `isPortalPublicPath` (withAuth bypass).
// Reader comments (#725): reads open to the `public` role, anonymous posting
// only on sites with `access = 'open'` (see `isPortalCommentAnonymousPost`).
api.route('/portal/comments', portalCommentsRouter);
api.route('/portal', portalRouter);
api.route('/comments', commentsAdminRouter);
// Forms (#870), staff plane: definitions and the submission inbox.
api.route('/forms', formsRouter);
api.route('/activitypub', activityPubAdminRouter);
api.route('/activity', activityRouter);
api.route('/realtime', realtimeRouter);
// Field co-editing (#854): behind the `co-editing` release flag (dark, site opt-in).
api.route('/coedit', coeditRouter);
api.route('/push', pushRouter);
api.route('/extensions', extensionsRouter);
api.route('/pageviews', pageviewsRouter);
api.route('/admin', adminRouter);
// Admin Security surface (admin-setup-wizard task 6.4; Req 7.6, 7.7,
// 8.7, 8.8, 8.9; design §4.5, §4.6). Mounted *under* `withAuth` so the
// admin-role gate inside the router can rely on `c.get('auth').roles`
// being populated. Sibling to `/admin` rather than nested so future
// recovery routes (task 10.7) can mount alongside without reshuffling.
api.route('/admin/security', adminSecurityRouter);
// Email identity policy (#794): instance mode (bootstrap admin) + per-site strict.
api.route('/admin/email-identity', adminEmailIdentityRouter);
// Bulk account-existence check (#1183): bootstrap admin only.
api.route('/admin/account-existence', adminAccountExistenceRouter);
api.route('/admin/password-policy', adminPasswordPolicyRouter);
// Identity pools (#1202): bootstrap admin only (instance-level, like users).
api.route('/admin/identity-pools', adminIdentityPoolsRouter);
// Admin Encryption surface (regulated-content-readiness task 3.4; Req 3.5).
// Sibling to `/admin/security`, also under `withAuth` with an in-router
// admin-role gate. Handles key-rotation metadata + key listing.
api.route('/admin/encryption', adminEncryptionRouter);
// Admin Erasure surface (regulated-content-readiness task 9.4; Req 11).
api.route('/admin/erasure', adminErasureRouter);
// Field Access Log query (regulated-content-readiness task 5.3; Req 6.3).
api.route('/admin/field-access-log', adminFieldAccessRouter);
// Subject Access Request export (regulated-content-readiness task 10.3; Req 13).
api.route('/admin/sar', adminSarRouter);
// Trusted external JWT issuers (external-jwt-auth §5). Admin-only CRUD.
api.route('/admin/auth/issuers', adminAuthIssuersRouter);
// Per-site social login providers (#736), site-admin only.
api.route('/admin/social-providers', adminSocialProvidersRouter);
// Audit-log QUERY + EXPORT surface (admin-setup-wizard task 12.3; Req
// 15.4, 15.6; design §4.9, §4.10, §10.3, §10.4). SIBLING mount alongside
// `adminSecurityRouter` above, both under `withAuth`. The admin-role gate
// is enforced INSIDE `auditRouter` via its own `requireAdmin(c)` check
// (mirroring `adminSecurityRouter`), returning 403 FORBIDDEN when
// `c.get('auth').roles` lacks `'admin'`.
//
// Safe + non-shadowing: Hono flattens `app.route(...)` sub-apps and
// matches by METHOD + exact leaf path, and this router's leaf paths
// (`/audit-log`, `/audit-log/export`) are DISJOINT from
// adminSecurityRouter's (`/unlock-user`, `/unblock-ip`). So
// `/api/v1/admin/security/audit-log` resolves to `auditRouter` while
// `/unlock-user` still resolves to `adminSecurityRouter`, both behind
// `withAuth`. Same disjoint-leaf-path coexistence the recovery router
// relies on.
api.route('/admin/security', auditRouter);
// "What went live" digest (#989); disjoint leaf path, admin-gated inside.
api.route('/admin/security', contentIntegrityRouter);
api.route('/tm', tmRouter);
// One-shot translation generator for a new locale (#714) — control plane.
api.route('/locale-generation', localeGenerationRouter);
// Content Environments (#853) — control plane, release flag `content-environments`.
api.route('/environments', environmentsRouter);
api.route('/flows', flowsRouter);
api.route('/marketplace', marketplaceRouter);
api.route('/materialize', materializeRouter);
api.route('/utils/cache', cacheUtilsRouter);
api.route('/dashboards', insightsRouter);
api.route('/activation', activationRouter);
api.route('/scim-tokens', scimAdminRouter);
api.route('/ai', aiRouter);
// Draft review profiles, runs and feedback (Jev J05, #512). Disjoint leaf paths.
api.route('/ai', aiReviewRouter);
// Jev metadata automation (J11, #518): control plane, admin-only. Disjoint leaf paths.
api.route('/ai', aiAutomationRouter);
api.route('/agent/intents', intentsRouter);
// Site Skills (#712): playbooks for agents. Under /agent, so control-plane guarded.
api.route('/agent/skills', siteSkillsRouter);
api.route('/agent', agentRouter);
// MCP server (content-os task 4; Req 4.1). Same authenticated chain as the
// Agent API — the MCP adapter passes the token's roles to the harness, so
// both surfaces share one decision codepath (Property 14).
api.route('/mcp', mcpRouter);

// Release flags (#869). Not control-plane as a whole: members read the
// effective flags of their site so clients can hide dark features. Writes are
// gated in-router — `PUT /site` by `requireSiteAdmin`, the instance manifest
// endpoints by the bootstrap admin (never an API key) plus the Ed25519
// signature on the manifest itself.
api.route('/release-flags', releaseFlagsRouter);

// Feature discovery (platform extension point): which additional features a
// deployment provides for the current site, so a client can leave out UI for
// modules that are not installed. Empty unless a deployment entry registered a
// feature gate. `/api/v1/system/version` stays on the public `systemRouter`
// mounted above; `/features` does not match it and reaches this chain.
api.route('/system', systemFeaturesRouter);
// In-app upgrade (#898). Control-plane, and every route is further limited to
// the bootstrap admin as a person (never an API key): the request asks the
// operator's deploy hook to replace the code for every site.
api.route('/system/upgrade', upgradeRouter);
// Feature catalog (feature-lifecycle): what features the CMS has, their state on
// this site, and changing them with checks, history and rollback. Control-plane
// and site-admin only. Unrelated to `/system/features` above.
api.route('/system/feature-catalog', featureCatalogRouter);
// Site doctor: is this site healthy, what is missing, who can fix it. Site admins only.
api.route('/site-doctor', siteDoctorRouter);

// ClickHouse CDC control-plane surface (`/api/v1/cdc/*`) — clickhouse-cdc
// task 12.2; Req 1.1; design "CDC API Routes" §7. Mounted on the
// AUTHENTICATED `api` Hono (NOT the public top-level `app`) so the upstream
// `withTenant` + `withAuth` + `withDb` + `withRls` chain runs before any CDC
// handler: a missing principal is already a 401, and `siteId` / `db` are
// populated before the router's own admin-role + site-context gate runs (see
// the SECURITY note in `modules/cdc/routes.ts`). Because `api` is mounted at
// `/api/v1` below, mounting `cdcRouter` at `/cdc` yields the intended
// `/api/v1/cdc/*` prefix — matching how every sibling module above is wired.
// Change Feed (spec cdc-extension-integration) shares the `/cdc` prefix but
// carries its own guards (capability for reads, site-admin for management).
// It MUST be mounted BEFORE `cdcRouter`: the control-plane router registers a
// blanket `use('*')` admin gate, and Hono composes matched handlers in
// registration order — feed handlers respond first, everything else falls
// through to the control-plane chain.
api.route('/cdc', cdcFeedRouter);
api.route('/cdc', cdcRouter);

// LumiBase Firebase Sync — outbound content mirroring to Firestore/RTDB.
// Same auth posture as CDC: upstream tenant/auth/db/rls + the router's own
// site-scoped admin gate. Yields `/api/v1/firebase-sync/*`.
api.route('/firebase-sync', lumibaseFirebaseSyncRouter);

// Git integration (GitHub / GitLab) authenticated surface — `/api/v1/integrations/git/*`.
// Same posture as CDC: upstream tenant/auth/db/rls + the router's own
// `requireSiteAdmin()` gate. The public OAuth-callback + webhook routes are
// mounted above on the top-level `app` and win for their disjoint leaf paths.
api.route('/integrations/git', gitRouter);
// Figma → block template import (#758), site admin.
api.route('/integrations/figma', figmaRouter);

// Chat agent admin surface (#711): install Slack / webhook integrations and
// link chat users — `/api/v1/chat-agent/integrations*`, site admins only.
api.route('/chat-agent', chatAgentRouter);

// Share links are public. The opaque token resolves the site and share role.
app.use('/api/v1/shares/*', withDb());
app.route('/api/v1/shares', sharePublicRouter);

// Email unsubscribe is public (CAN-SPAM one-click). The signed token resolves
// the site, so no session/tenant header is required. Registered before the
// authenticated `api` mount so `/email/unsubscribe` wins; all other `/email/*`
// paths fall through to the authenticated `emailRouter`.
app.use('/api/v1/email/unsubscribe', withDb());
app.route('/api/v1/email', emailPublicRouter);

// Member mail links (epic #672 N03): one-click unsubscribe (RFC 8058), open
// pixel, click redirect. Public for the same reason as the CAN-SPAM route
// above: the signed token names the site and each handler scopes its DB
// handle with `scopedDbFor` (B130). Registered before the `api` mount so these
// leaf paths win over `/api/v1/portal/*` of the authenticated chain.
app.use('/api/v1/portal/email/*', withDb());
app.route('/api/v1/portal/email', memberEmailPublicRouter);

// Hosted auth pages (`auth.hostedPages`): email-verification and
// password-reset pages for sites without a web frontend (desktop apps). Public:
// the person comes from an email link without a session. The page resolves
// its site from the host (a site domain) or `?site=` and its script calls the
// public `/auth/*` endpoints, so no rule of those endpoints is bypassed.
// Registered before the `api` mount so these leaf paths win.
app.use('/api/v1/hosted-auth/*', withDb());
app.route('/api/v1/hosted-auth', hostedAuthRouter);

// Delivery (public) routes — tenancy is encoded in the URL. MUST be mounted
// BEFORE `app.route('/api/v1', api)`: the authenticated sub-app's `use('*')`
// chain flattens to `/api/v1/*`, so any handler registered after that mount
// runs the tenant/auth middleware first and an anonymous read is rejected
// with 400/401 before it can reach the handler. Registering the public
// handlers first makes them win for their disjoint paths (same mechanism as
// the shares/email mounts above).
app.use('/api/v1/deliver/*', withDb(), withDeliverRateLimit());
// Platform extension point: tenant state. After `withDb` (it reads the site)
// and the limiter, before anything is counted or served for the site. A
// pass-through unless a guard is registered; with one, a suspended site
// answers exactly like an unknown one.
app.use('/api/v1/deliver/*', withDeliveryTenantState(deliverPathSiteId));
// Platform extension point, after the limiter: pass-through unless a resolver
// is registered. Separate mount for the same reason as the one below.
app.use('/api/v1/deliver/*', withEntitlement({
  dimension: ENTITLEMENT_DIMENSIONS.deliveryRequests, surface: 'delivery', siteId: deliverPathSiteId,
}));
// Separate mount so the rate-limit wiring line above stays exactly as the
// security-guards wiring test pins it. Runs after the limiter.
app.use('/api/v1/deliver/*', withDeliveryMilestone(deliverPathSiteId));
// Content Environments (#853): an environment's delivery is never indexed.
app.use('/api/v1/deliver/*', withEnvironmentNoindex(deliverPathSiteId));
// Preview reads (epic #667): same public mount + limiter as delivery, site in
// the path, token in the `x-lumibase-preview` header. Registered before
// `deliverRouter` so its `/preview/*` leaf paths win.
app.route('/api/v1/deliver/preview', previewDeliveryRouter);
app.route('/api/v1/deliver', deliverRouter);

// Public pageview beacon — tenancy in the URL, unauthenticated. `withRuntime`
// ran globally; add `withDb` + the general rate limiter (keyed by IP since no
// principal exists) so a single client can't flood the ingest endpoint.
// Middleware is scoped to the beacon leaf so the authenticated
// `/api/v1/pageviews/stats` (mounted on `api` below) doesn't run it twice.
app.use('/api/v1/pageviews/:site_id/hit', withDb(), withRateLimit());
// Tenant state: beacons record visits to pages that are being served (`read`).
app.use('/api/v1/pageviews/:site_id/hit', withPublicTenantState(pathParamSiteId('site_id'), 'read'));
app.route('/api/v1/pageviews', pageviewsPublicRouter);

// Commerce provider webhooks (#764) — signed, unauthenticated, site in the URL.
app.use('/api/v1/commerce-webhooks/:site_id/:provider', withDb(), withRateLimit());
// Tenant state: a commerce webhook syncs catalogue data into the site (`write`).
app.use('/api/v1/commerce-webhooks/:site_id/:provider', withPublicTenantState(pathParamSiteId('site_id'), 'write'));
app.route('/api/v1/commerce-webhooks', commerceWebhookRouter);
// Public experiment beacon (#763) — exposures / conversions, same shape and
// guards as the pageview beacon (site in the URL, unauthenticated).
app.use('/api/v1/experiment-events/:site_id', withDb(), withRateLimit());
// Tenant state: experiment exposure beacons (`read`, like pageviews).
app.use('/api/v1/experiment-events/:site_id', withPublicTenantState(pathParamSiteId('site_id'), 'read'));
app.route('/api/v1/experiment-events', experimentEventsPublicRouter);

// RFC 9728 Protected Resource Metadata for the MCP endpoint (#346). Public
// (discovery precedes the token) but tenant-resolved: the issuer list is per site.
// ActivityPub (#724): PUBLIC on purpose — Fediverse servers carry no session.
// The tenant comes from the Host (the site's own domain); everything answers
// 404 until the site enables ActivityPub, and the inbox only acts on requests
// whose HTTP Signature verifies against the signing actor's key.
app.use('/.well-known/webfinger', withTenant(), withDb(), withTenantExists());
app.use('/.well-known/webfinger/*', withTenant(), withDb(), withTenantExists());
// Tenant state: WebFinger only describes the site's actor (`read`); a
// suspended site reads as unknown. A pass-through with no guard registered.
app.use('/.well-known/webfinger', withPublicTenantState(hostSiteId, 'read'));
app.use('/.well-known/webfinger/*', withPublicTenantState(hostSiteId, 'read'));
app.route('/.well-known/webfinger', webfingerRouter);
app.use('/api/ap/*', withTenant(), withDb(), withTenantExists());
// Tenant state: actor, outbox and followers are read with GET (`read`); the
// inbox takes POST and changes the site's followers (`write`).
app.use('/api/ap/*', withPublicTenantState(hostSiteId, readOrWriteByMethod));
app.route('/api/ap', activityPubPublicRouter);
app.use('/.well-known/oauth-protected-resource', withTenant(), withDb(), withTenantExists());
app.use('/.well-known/oauth-protected-resource/*', withTenant(), withDb(), withTenantExists());
app.route('/.well-known/oauth-protected-resource', protectedResourceRouter);
// Public keys for verifying session tokens. Instance-level and read from the
// runtime only: no tenant, no database. 404 until a signing key is configured.
app.route('/.well-known/jwks.json', jwksRouter);

// Forms (#870), public plane: the two paths a website visitor uses. Exact paths
// and methods, registered BEFORE the authenticated tree so no session is ever
// read here; everything else under `/api/v1/forms` needs staff rights. Tenant
// state (#1106): reading the form is a `read` surface, sending an answer a `write`.
app.get('/api/v1/forms/:formId/public', withTenant(), withDb(), withTenantExists(), withPublicTenantState((c) => c.get('siteId'), 'read'), getPublicForm);
app.post('/api/v1/forms/:formId/submissions', withTenant(), withDb(), withTenantExists(), withPublicTenantState((c) => c.get('siteId'), 'write'), postSubmission);

app.route('/api/v1', api);

app.notFound((c) =>
  c.json({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] }, 404),
);
app.onError(appErrorHandler);

export default app;

// Durable Object exports are only relevant for the Cloudflare Workers build.
// Wrangler resolves `SiteRoom` via class_name in wrangler.toml during `wrangler deploy`.
// Do NOT import site-room.ts here — it imports `cloudflare:workers` which crashes
// the Node.js / Docker build (serve.ts → dist/serve.js).
// See: apps/cms/src/realtime/site-room.ts
