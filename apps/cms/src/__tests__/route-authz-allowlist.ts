/**
 * Routes that answer a caller who was given nothing, each with the reason.
 * Kept true by `route-authz-sweep.db.integration.test.ts`: a new open route and
 * a line that no longer holds both fail it. "Answers" includes 400 and 404, so a
 * route that checks the caller after it validates the request is listed too.
 */

export type Principal = 'member' | 'end user' | 'API key' | 'organization key' | 'connector token';
export const ALL: readonly Principal[] = ['member', 'end user', 'API key', 'organization key', 'connector token'];
/** Callers that belong to the site; a foreign organization key and a connector token are refused. */
export const SITE_CALLERS: readonly Principal[] = ['member', 'end user', 'API key'];

export interface OpenRoutes {
  reason: string;
  /** Who is answered; everyone when absent. The others are refused. */
  who?: readonly Principal[];
  /** `METHOD /route/pattern`, as mounted. */
  routes: readonly string[];
}

export const OPEN_ROUTES: readonly OpenRoutes[] = [
  {
    reason:
      'Public: liveness, metrics, version and documentation. Details need the observability token or are not configured here.',
    routes: [
      'POST /api/v1/instance/organizations',
      'GET /api/v1/ops/diagnostics',
      'GET /api/v1/ops/errors',
      'GET /api/v1/ops/errors/:requestId',
      'GET /api/v1/ops/sites/:siteId/probe',
      'GET /api/v1/setup/capabilities',
      'POST /api/v1/setup/complete',
      'GET /api/v1/setup/state',
      'GET /api/v1/system/version',
      'GET /api/v1/utils/health',
      'GET /api/v1/utils/version',
      'GET /health',
      'GET /health/live',
      'GET /health/ready',
      'GET /metrics',
      'GET /test-auth',
    ],
  },
  {
    reason:
      'Public: liveness, metrics, version and documentation. Details need the observability token or are not configured here.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/openapi.json',
      'GET /api/v1/system/features',
    ],
  },
  {
    reason:
      'Public by protocol: discovery documents and federation.',
    routes: [
      'GET /.well-known/jwks.json',
      'GET /.well-known/oauth-protected-resource',
      'GET /.well-known/oauth-protected-resource/api/v1/mcp',
      'GET /.well-known/oauth-protected-resource/api/v1/mcp/sites/:siteId',
      'GET /.well-known/webfinger',
      'GET /api/ap/actor',
      'GET /api/ap/followers',
      'POST /api/ap/inbox',
      'GET /api/ap/objects/:collection/:id',
      'GET /api/ap/outbox',
    ],
  },
  {
    reason:
      'Sign-in, registration, invitations and recovery: the request carries its own proof.',
    routes: [
      'POST /api/v1/admin/security/forgot-path',
      'POST /api/v1/admin/security/recover',
      'POST /api/v1/admin/security/reset-password',
      'POST /api/v1/auth/accept-invite',
      'POST /api/v1/auth/anonymous',
      'POST /api/v1/auth/email-otp/send',
      'POST /api/v1/auth/forgot-password',
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/logout',
      'POST /api/v1/auth/magic-link/request',
      'POST /api/v1/auth/magic-link/verify',
      'POST /api/v1/auth/otp/request',
      'POST /api/v1/auth/otp/verify',
      'POST /api/v1/auth/passkey/options',
      'POST /api/v1/auth/passkey/verify',
      'GET /api/v1/auth/password-policy',
      'POST /api/v1/auth/register',
      'POST /api/v1/auth/resend-verification',
      'POST /api/v1/auth/reset-password',
      'POST /api/v1/auth/social/:provider/start',
      'GET /api/v1/auth/social/callback/:siteId/:provider',
      'POST /api/v1/auth/social/callback/:siteId/:provider',
      'POST /api/v1/auth/social/exchange',
      'GET /api/v1/auth/social/providers',
      'POST /api/v1/auth/verify-email',
      'POST /api/v1/auth/verify-email-otp',
      'POST /api/v1/auth/verify-totp',
      'GET /api/v1/hosted-auth/hosted-auth.js',
      'GET /api/v1/hosted-auth/reset-password',
      'GET /api/v1/hosted-auth/verify-email',
    ],
  },
  {
    reason:
      'Sign-in, registration, invitations and recovery: the request carries its own proof.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/auth/me',
      'POST /api/v1/auth/site-invite',
    ],
  },
  {
    reason:
      'Webhooks and callbacks from another service: checked by its signature or state.',
    routes: [
      'POST /api/v1/chat-agent/slack/:siteId/:integrationId/commands',
      'POST /api/v1/chat-agent/slack/:siteId/:integrationId/events',
      'POST /api/v1/chat-agent/slack/:siteId/:integrationId/interactions',
      'POST /api/v1/chat-agent/webhook/:siteId/:integrationId/approvals/:approvalId/decide',
      'POST /api/v1/chat-agent/webhook/:siteId/:integrationId/messages',
      'POST /api/v1/commerce-webhooks/:site_id/:provider',
      'POST /api/v1/deployments/webhook/:provider',
      'POST /api/v1/deployments/webhook/:provider/:siteId',
      'GET /api/v1/integrations/git/oauth/:provider/callback',
      'POST /api/v1/integrations/git/webhook/:provider/:siteId/:integrationId',
      'POST /api/v1/video/webhook/:provider',
    ],
  },
  {
    reason:
      'Public delivery: published content, beacons, unsubscribe links and links whose token is the credential.',
    routes: [
      'GET /api/v1/deliver/llms.txt/:site_id',
      'GET /api/v1/deliver/page/:site_id/:slug',
      'GET /api/v1/email/unsubscribe',
      'POST /api/v1/email/unsubscribe',
      'POST /api/v1/experiment-events/:site_id',
      'PUT /api/v1/files/upload/:key',
      'GET /api/v1/forms/:formId/public',
      'POST /api/v1/forms/:formId/submissions',
      'POST /api/v1/pageviews/:site_id/hit',
      'GET /api/v1/portal/config',
      'GET /api/v1/portal/email/c',
      'GET /api/v1/portal/email/o',
      'GET /api/v1/portal/email/unsubscribe',
      'POST /api/v1/portal/email/unsubscribe',
      'POST /api/v1/portal/magic-link',
      'POST /api/v1/portal/magic-link/verify',
      'GET /api/v1/portal/signup-card',
      'GET /api/v1/shares/:token',
      'GET /api/v1/video/source/:token',
    ],
  },
  {
    reason:
      'Public delivery: published content, beacons, unsubscribe links and links whose token is the credential.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/portal/comments',
      'POST /api/v1/portal/comments',
    ],
  },
  {
    reason:
      'The caller’s own account or membership.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/me/admin-path',
      'GET /api/v1/me/automated-decisions',
      'GET /api/v1/me/consents',
      'PUT /api/v1/me/consents/:type',
      'GET /api/v1/me/data-export',
      'GET /api/v1/me/restriction',
      'PUT /api/v1/me/restriction',
    ],
  },
  {
    reason:
      'The caller’s own account or membership.',
    who: ['member', 'end user'],
    routes: [
      'GET /api/v1/me/anonymous',
      'POST /api/v1/me/anonymous/upgrade/email',
      'POST /api/v1/me/anonymous/upgrade/email/verify',
      'POST /api/v1/me/change-password',
      'GET /api/v1/me/delete',
      'POST /api/v1/me/delete',
      'POST /api/v1/me/delete/passkey-options',
      'GET /api/v1/me/identities',
      'DELETE /api/v1/me/identities/:id',
      'POST /api/v1/me/identities/:provider/link',
      'POST /api/v1/me/identities/complete',
      'POST /api/v1/me/identities/passkey-options',
      'GET /api/v1/me/metadata',
      'GET /api/v1/me/passkeys',
      'POST /api/v1/me/passkeys',
      'DELETE /api/v1/me/passkeys/:id',
      'PATCH /api/v1/me/passkeys/:id',
      'POST /api/v1/me/passkeys/recovery-codes',
      'POST /api/v1/me/passkeys/registration-options',
      'GET /api/v1/me/preferences',
      'PATCH /api/v1/me/preferences',
      'GET /api/v1/me/security-history',
      'GET /api/v1/me/security-history/export',
      'DELETE /api/v1/me/sessions',
      'GET /api/v1/me/sessions',
      'DELETE /api/v1/me/sessions/:id',
      'DELETE /api/v1/me/tfa',
      'GET /api/v1/me/tfa',
      'POST /api/v1/me/tfa/confirm',
      'POST /api/v1/me/tfa/recovery-codes',
      'POST /api/v1/me/tfa/setup',
      'DELETE /api/v1/portal/me',
      'GET /api/v1/portal/me',
      'PATCH /api/v1/portal/me',
      'POST /api/v1/portal/me/tier',
    ],
  },
  {
    reason:
      'The caller’s own account or membership.',
    who: ['member', 'organization key'],
    routes: [
      'GET /api/v1/orgs',
      'POST /api/v1/orgs',
    ],
  },
  {
    reason:
      'The caller’s own account or membership.',
    who: ['member'],
    routes: [
      'GET /api/v1/permissions/me',
    ],
  },
  {
    reason:
      'The caller’s own rows: conversations, imports, layout, presets, preview tokens, subscriptions, votes. A site admin sees more.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/ai/conversations',
      'DELETE /api/v1/ai/conversations/:id',
      'GET /api/v1/ai/conversations/:id/messages',
      'GET /api/v1/imports',
      'POST /api/v1/imports',
      'GET /api/v1/imports/:id',
      'POST /api/v1/imports/:id/cancel',
      'GET /api/v1/imports/:id/errors',
    ],
  },
  {
    reason:
      'The caller’s own rows: conversations, imports, layout, presets, preview tokens, subscriptions, votes. A site admin sees more.',
    who: ['member', 'end user'],
    routes: [
      'DELETE /api/v1/marketplace/extensions/:slug/vote',
      'POST /api/v1/marketplace/extensions/:slug/vote',
      'GET /api/v1/preview/tokens',
      'POST /api/v1/preview/tokens/:id/revoke',
    ],
  },
  {
    reason:
      'The caller’s own rows: conversations, imports, layout, presets, preview tokens, subscriptions, votes. A site admin sees more.',
    who: ['member'],
    routes: [
      'GET /api/v1/agent/questions/:id',
      'POST /api/v1/agent/questions/:id/answer',
      'DELETE /api/v1/dashboard/layout',
      'GET /api/v1/dashboard/layout',
      'PUT /api/v1/dashboard/layout',
      'GET /api/v1/presets',
      'POST /api/v1/presets',
      'DELETE /api/v1/presets/:id',
      'GET /api/v1/presets/:id',
      'PATCH /api/v1/presets/:id',
      'GET /api/v1/presets/bookmarks',
      'GET /api/v1/presets/effective',
      'GET /api/v1/push/status',
      'DELETE /api/v1/push/subscriptions',
      'POST /api/v1/push/subscriptions',
      'GET /api/v1/push/vapid-public-key',
    ],
  },
  {
    reason:
      'Organization routes: 404 to people who are not in the organization, so that its existence is not told.',
    who: ['member', 'organization key'],
    routes: [
      'DELETE /api/v1/orgs/:orgId',
      'GET /api/v1/orgs/:orgId',
      'PATCH /api/v1/orgs/:orgId',
      'GET /api/v1/orgs/:orgId/approvals',
      'GET /api/v1/orgs/:orgId/approvals/:approvalId',
      'POST /api/v1/orgs/:orgId/approvals/:approvalId/decide',
      'GET /api/v1/orgs/:orgId/keys',
      'POST /api/v1/orgs/:orgId/keys',
      'DELETE /api/v1/orgs/:orgId/keys/:keyId',
      'POST /api/v1/orgs/:orgId/keys/:keyId/rotate',
      'GET /api/v1/orgs/:orgId/members',
      'POST /api/v1/orgs/:orgId/members',
      'DELETE /api/v1/orgs/:orgId/members/:userId',
      'PATCH /api/v1/orgs/:orgId/members/:userId',
      'GET /api/v1/orgs/:orgId/release-flags',
      'PUT /api/v1/orgs/:orgId/release-flags',
      'GET /api/v1/orgs/:orgId/sites',
      'POST /api/v1/orgs/:orgId/sites',
      'DELETE /api/v1/orgs/:orgId/sites/:siteId',
      'POST /api/v1/orgs/:orgId/sites/:siteId/transfer',
    ],
  },
  {
    reason:
      'Item routes decide per collection and item (`ItemService`), after they read the request; an unknown collection is a 404.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/items/:collection',
      'POST /api/v1/items/:collection',
      'PATCH /api/v1/items/:collection/:id',
      'PUT /api/v1/items/:collection/:id',
      'POST /api/v1/items/:collection/:id/move',
      'GET /api/v1/items/:collection/:id/pins',
      'DELETE /api/v1/items/:collection/:id/pins/:field',
      'POST /api/v1/items/:collection/:id/reorder',
      'POST /api/v1/items/:collection/:id/resolve-dependents',
      'POST /api/v1/items/:collection/:id/revert/:revisionId',
      'GET /api/v1/items/:collection/:id/revisions',
      'POST /api/v1/items/:collection/:id/revisions/:revisionId/restore',
      'GET /api/v1/items/:collection/:id/revisions/compare',
      'GET /api/v1/items/:collection/:id/translation-status',
      'PATCH /api/v1/items/:collection/:id/translation-status',
      'GET /api/v1/items/:collection/:id/versions',
      'POST /api/v1/items/:collection/:id/versions',
      'POST /api/v1/items/:collection/bulk',
      'GET /api/v1/items/:collection/export',
      'GET /api/v1/search',
    ],
  },
  {
    reason:
      'Item routes decide per collection and item (`ItemService`), after they read the request; an unknown collection is a 404.',
    who: ['member'],
    routes: [
      'POST /api/v1/coedit/checkpoint',
      'POST /api/v1/coedit/reset',
      'GET /api/v1/coedit/state',
      'POST /api/v1/coedit/updates',
    ],
  },
  {
    reason:
      'Reviews and releases show only what the caller may read, and ask for item permissions (`content-workflow-caller.ts`).',
    who: SITE_CALLERS,
    routes: [
      'POST /api/v1/releases',
    ],
  },
  {
    reason:
      'Reviews and releases show only what the caller may read, and ask for item permissions (`content-workflow-caller.ts`).',
    who: ['member', 'API key'],
    routes: [
      'GET /api/v1/editorial/reviews',
      'GET /api/v1/releases',
      'DELETE /api/v1/releases/:id',
      'GET /api/v1/releases/:id',
      'PATCH /api/v1/releases/:id',
      'POST /api/v1/releases/:id/publish',
      'GET /api/v1/releases/:id/validate',
    ],
  },
  {
    reason:
      'Site configuration that Studio and site front ends read; it holds no secret. Writing it is refused.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/languages',
      'GET /api/v1/languages/catalog',
      'GET /api/v1/marketplace/extensions',
      'GET /api/v1/marketplace/extensions/:slug',
      'GET /api/v1/marketplace/extensions/:slug/download',
      'GET /api/v1/marketplace/updates',
      'GET /api/v1/release-flags',
      'GET /api/v1/site',
      'GET /api/v1/uploads/config',
    ],
  },
  {
    reason:
      'Site configuration that Studio and site front ends read; it holds no secret. Writing it is refused.',
    who: ['member', 'end user'],
    routes: [
      'GET /api/v1/preview/settings',
    ],
  },
  {
    reason:
      'Site configuration that Studio and site front ends read; it holds no secret. Writing it is refused.',
    who: ['member'],
    routes: [
      'GET /api/v1/pages/blocks',
      'GET /api/v1/translations',
      'GET /api/v1/translations/:id',
      'GET /api/v1/translations/export',
      'GET /api/v1/typegen/schema',
    ],
  },
  {
    reason:
      'Dashboards: definitions are readable on the site; writes need Studio access and panel data needs `read` (`insights.ts`), after the row is found.',
    who: SITE_CALLERS,
    routes: [
      'GET /api/v1/dashboards',
      'GET /api/v1/dashboards/:id',
      'GET /api/v1/dashboards/:id/panels',
      'POST /api/v1/dashboards/:id/panels/:panelId/data',
      'POST /api/v1/dashboards/:id/panels/preview',
    ],
  },
  {
    reason:
      'Dashboards: definitions are readable on the site; writes need Studio access and panel data needs `read` (`insights.ts`), after the row is found.',
    who: ['member', 'end user'],
    routes: [
      'POST /api/v1/dashboards',
      'DELETE /api/v1/dashboards/:id',
      'PATCH /api/v1/dashboards/:id',
      'POST /api/v1/dashboards/:id/panels',
      'DELETE /api/v1/dashboards/:id/panels/:panelId',
      'PATCH /api/v1/dashboards/:id/panels/:panelId',
    ],
  },
  {
    reason:
      'Switched off on this site: the module answers 404 before it looks at the caller.',
    who: ['member'],
    routes: [
      'GET /api/v1/forms',
      'POST /api/v1/forms',
      'DELETE /api/v1/forms/:id',
      'GET /api/v1/forms/:id',
      'PATCH /api/v1/forms/:id',
      'GET /api/v1/forms/:id/submissions',
      'DELETE /api/v1/forms/:id/submissions/:submissionId',
      'PATCH /api/v1/forms/:id/submissions/:submissionId',
      'GET /api/v1/forms/:id/submissions/export',
      'POST /api/v1/forms/block/install',
      'GET /api/v1/forms/status',
    ],
  },
  {
    reason:
      'Asks for its permission after it validates the request: `ShareService`, `preview.ts`, `files.ts` (tus), the MCP transport, `realtime.ts` (a ticket holds the caller’s own rights).',
    who: SITE_CALLERS,
    routes: [
      'OPTIONS /api/v1/files/tus',
      'PATCH /api/v1/files/tus/:id',
    ],
  },
  {
    reason:
      'Asks for its permission after it validates the request: `ShareService`, `preview.ts`, `files.ts` (tus), the MCP transport, `realtime.ts` (a ticket holds the caller’s own rights).',
    who: ['member', 'end user', 'API key', 'connector token'],
    routes: [
      'GET /api/v1/mcp',
      'POST /api/v1/mcp',
    ],
  },
  {
    reason:
      'Asks for its permission after it validates the request: `ShareService`, `preview.ts`, `files.ts` (tus), the MCP transport, `realtime.ts` (a ticket holds the caller’s own rights).',
    routes: [
      'GET /api/v1/mcp/sites/:siteId',
      'POST /api/v1/mcp/sites/:siteId',
    ],
  },
  {
    reason:
      'Asks for its permission after it validates the request: `ShareService`, `preview.ts`, `files.ts` (tus), the MCP transport, `realtime.ts` (a ticket holds the caller’s own rights).',
    who: ['member', 'end user'],
    routes: [
      'POST /api/v1/shares/:id/revoke',
    ],
  },
  {
    reason:
      'Asks for its permission after it validates the request: `ShareService`, `preview.ts`, `files.ts` (tus), the MCP transport, `realtime.ts` (a ticket holds the caller’s own rights).',
    who: ['member'],
    routes: [
      'POST /api/v1/realtime/ticket',
    ],
  },
  {
    reason:
      'Harmless for any signed-in caller: renders the text it was sent, or submits an extension for review.',
    who: SITE_CALLERS,
    routes: [
      'POST /api/v1/utils/render-template',
    ],
  },
  {
    reason:
      'Harmless for any signed-in caller: renders the text it was sent, or submits an extension for review.',
    who: ['member', 'end user'],
    routes: [
      'POST /api/v1/marketplace/submit',
    ],
  },
];
