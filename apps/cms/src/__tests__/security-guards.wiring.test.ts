import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isControlPlanePath, isRequesterQuestionRoute } from '../middleware/control-plane-access-guard';
import { isStudioAccessPath } from '../middleware/studio-access';
import { AGENT_SCOPED_ROUTES } from '../services/agent-scoped-credential';

/**
 * Security-guard wiring tripwires.
 *
 * Each assertion here encodes an invariant whose silent removal has already
 * caused (or would cause) a real vulnerability. They are source-level checks
 * on purpose — booting the full app from `index.ts` needs live Postgres/Redis,
 * and a refactor that drops a guard from the middleware chain would pass every
 * unit test of the guard itself while leaving it unmounted.
 *
 * Incident history behind each block:
 *  - PR #152: a refactor dropped `adminOnly` from the dynamic extension
 *    dispatch route, letting non-admin principals execute endpoint bundles.
 *  - PR #153/#154: `/api/v1/agent` was missing from the control-plane guard,
 *    exposing Agent Harness data to low-privilege tokens.
 *  - PR #184: no tenant-membership check existed between `withAuth` and the
 *    route handlers, so any authenticated principal could select an arbitrary
 *    `X-Lumi-Site`.
 *  - PR #130: `/api/v1/auth/register` was on the `withAuth` bypass list while
 *    its handler read the principal, crashing the route (and the handler bound
 *    users with a non-existent literal role id).
 *
 * If a change legitimately restructures one of these areas, update the
 * assertion together with the behavioural tests for the new shape — do not
 * delete it wholesale.
 */

const read = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8');

describe('security guard wiring — /api/v1 middleware chain (index.ts)', () => {
  const source = read('index.ts');

  it('mounts the full guard chain on the authenticated api sub-app', () => {
    expect(source).toMatch(
      /api\.use\('\*',\s*withTenant\(\),\s*withDb\(\),\s*withTenantExists\(\),\s*withAiIpRateLimit\(\),\s*withAuth\(\),\s*withSiteMembership\(\),\s*withTenantState\(\),\s*withRateLimit\(\),\s*requireSetupComplete\(\),\s*withStudioAccess\(\),\s*withControlPlaneAccessGuard\(\),/,
    );
  });

  it('keeps withTenantExists between withDb and withAuth', () => {
    // `withTenant` only shape-checks `X-Lumi-Site`; it never verifies the site
    // exists. `withTenantExists` needs a DB handle (so: after `withDb`) and must
    // run before `withAuth`, the first middleware that writes an audit row
    // carrying `siteId`. With it after `withAuth`, an unknown site id reaches
    // `audit_log.site_id` and violates its FK to `sites.id` — which previously
    // surfaced as an unhandled rejection and killed the process, remotely
    // triggerable with one bad header.
    const chain = source.match(/api\.use\('\*',[^\n]*\);/)?.[0] ?? '';
    const dbIdx = chain.indexOf('withDb()');
    const existsIdx = chain.indexOf('withTenantExists()');
    const authIdx = chain.indexOf('withAuth()');
    expect(dbIdx).toBeGreaterThan(-1);
    expect(existsIdx).toBeGreaterThan(dbIdx);
    expect(authIdx).toBeGreaterThan(existsIdx);
  });

  it('keeps withAiIpRateLimit after withTenantExists and before withAuth (#564)', () => {
    // After the site check so only real sites get counters; before auth so a
    // blocked /api/v1/ai/* flood costs no JWT/API-key work, no quota, no
    // provider call and no audit write. Behaviour: ai-ip-rate-limit.test.ts.
    const chain = source.match(/api\.use\('\*',[^\n]*\);/)?.[0] ?? '';
    const existsIdx = chain.indexOf('withTenantExists()');
    const limitIdx = chain.indexOf('withAiIpRateLimit()');
    const authIdx = chain.indexOf('withAuth()');
    expect(existsIdx).toBeGreaterThan(-1);
    expect(limitIdx).toBeGreaterThan(existsIdx);
    expect(authIdx).toBeGreaterThan(limitIdx);
  });

  it('mounts a dedicated IP rate limiter on the public deliver surface', () => {
    // Req 19.10 / design §14.9 — deliver must NOT be skipped; it has its own
    // limiter keyed by IP (task 22.7). Assertion is additive — do not weaken.
    expect(source).toMatch(
      /app\.use\('\/api\/v1\/deliver\/\*',\s*withDb\(\),\s*withDeliverRateLimit\(\)\)/,
    );
  });

  it('mounts a dedicated IP rate limiter on the public deployment webhook (#867)', () => {
    // Every webhook request reads the site's secret before verifying the
    // signature, so the per-IP limiter must sit on the mount. Additive.
    expect(source).toMatch(
      /app\.use\('\/api\/v1\/deployments\/webhook\/\*',\s*withDb\(\),\s*withDeployWebhookRateLimit\(\)\)/,
    );
  });

  it('keeps withSiteMembership after withAuth (needs a resolved principal)', () => {
    const chain = source.match(/api\.use\('\*',[^\n]*\);/)?.[0] ?? '';
    const authIdx = chain.indexOf('withAuth()');
    const membershipIdx = chain.indexOf('withSiteMembership()');
    expect(authIdx).toBeGreaterThan(-1);
    expect(membershipIdx).toBeGreaterThan(authIdx);
  });
});

describe('security guard wiring — withAuth bypass list (middleware/auth.ts)', () => {
  const source = read('middleware/auth.ts');

  // `/auth/register` IS public self-service (ADR-010): it is safe not because
  // it needs a principal, but because the role is resolved server-side to a
  // zero-privilege subscriber and the account starts `invited`. Those are the
  // real invariants — asserted against routes/auth.ts below.
  it('bypasses the known public, self-authenticating auth paths', () => {
    for (const p of [
      '/api/v1/auth/login',
      '/api/v1/auth/register',
      '/api/v1/auth/verify-email',
      '/api/v1/auth/forgot-password',
      '/api/v1/auth/reset-password',
      // Invite link: sets the first password of a pending invitee (single use).
      '/api/v1/auth/accept-invite',
      // #733: read-only public rule set (no secret; needed pre-session).
      '/api/v1/auth/password-policy',
      '/api/v1/auth/refresh',
      '/api/v1/auth/logout',
    ]) {
      expect(source).toContain(`'${p}'`);
    }
  });

  it('pins the session-token audience so single-purpose tokens cannot be replayed', () => {
    expect(source).toMatch(/await verifySessionToken\(bearerToken,/);
    const verifier = read('services/auth/session-token.ts');
    expect(verifier).toMatch(
      /SESSION_AUDIENCES = \[TOKEN_AUDIENCE\.studio,\s*TOKEN_AUDIENCE\.frontend\]/,
    );
    // Every branch (ES256 by kid, HS256) pins both the audience and the algorithm.
    const calls = verifier.split('await jwtVerify(').slice(1);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const args = call.slice(0, call.indexOf('});') + 1 || undefined);
      expect(args).toMatch(/audience: SESSION_AUDIENCES/);
      expect(args).toMatch(/algorithms: \[/);
    }
  });
});

describe('security guard wiring — public register is safe by construction (routes/auth.ts)', () => {
  const source = read('routes/auth.ts');

  it('resolves the subscriber role server-side (body can never choose a role)', () => {
    expect(source).toMatch(/ensureSubscriberRole\(db, siteId\)/);
    expect(source).not.toMatch(/roleId:\s*(input|body)\./);
  });

  it('creates the account inactive until email verification', () => {
    expect(source).toMatch(/status:\s*'invited'/);
  });

  it('rate-limits registration before hashing', () => {
    // #732: the brake goes through the atomic runtime limiter when present.
    const handler = source.slice(source.indexOf("authRouter.post('/register'"));
    const brake = handler.search(/checkAuthFlowRate\(\s*c\.get\('runtime'\),\s*'reg-rate'/);
    expect(brake).toBeGreaterThan(-1);
    expect(brake).toBeLessThan(handler.indexOf('hashPassword('));
  });

  it.each([
    ['/verify-email', 'verify-rate'],
    ['/reset-password', 'reset-rate'],
  ])('rate-limits %s before any token work (#732)', (path, scope) => {
    const handler = source.slice(source.indexOf(`authRouter.post('${path}'`));
    const brake = handler.search(new RegExp(`checkAuthFlowRate\\(c\\.get\\('runtime'\\), '${scope}'`));
    expect(brake).toBeGreaterThan(-1);
    expect(brake).toBeLessThan(handler.indexOf('c.req.json('));
  });
});

describe('security guard wiring — dynamic extension dispatch (routes/extensions.ts)', () => {
  it('keeps adminOnly on the /:name/* dispatch route', () => {
    expect(read('routes/extensions.ts')).toMatch(
      /extensionsRouter\.all\('\/:name\/\*',\s*adminOnly,/,
    );
  });
});

describe('security guard wiring — control-plane path coverage', () => {
  it.each([
    '/api/v1/access',
    '/api/v1/api-keys',
    '/api/v1/admin',
    '/api/v1/agent',
    '/api/v1/ai/automation',
    '/api/v1/cdc',
    '/api/v1/domains',
    '/api/v1/flows',
    '/api/v1/integrations/git',
    '/api/v1/permissions',
    '/api/v1/policies',
    '/api/v1/roles',
    '/api/v1/site-doctor',
    '/api/v1/system/feature-catalog',
    '/api/v1/utils/cache',
  ])('classifies %s as control-plane', (path) => {
    expect(isControlPlanePath(path)).toBe(true);
    expect(isControlPlanePath(`${path}/anything`)).toBe(true);
  });

  // B207: the requester of a question reads and answers it. The matcher names
  // exactly those two routes; behaviour is in agent-question-requester.db.integration.
  it('opens only the two requester question routes under /api/v1/agent', () => {
    const base = '/api/v1/agent/questions';
    expect(isRequesterQuestionRoute('GET', `${base}/q1`)).toBe(true);
    expect(isRequesterQuestionRoute('POST', `${base}/q1/answer`)).toBe(true);
    for (const [method, path] of [
      ['GET', base],
      ['GET', `${base}/`],
      ['POST', `${base}/q1`],
      ['GET', `${base}/q1/answer`],
      ['POST', `${base}/q1/answer/x`],
      ['POST', `${base}//answer`],
      ['GET', '/api/v1/agent/approvals/q1'],
      ['POST', '/api/v1/agent/approvals/q1/answer'],
    ] as const) {
      expect(isRequesterQuestionRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it('does not classify the content surface as control-plane', () => {
    expect(isControlPlanePath('/api/v1/items/posts')).toBe(false);
    // Draft review stays content plane (ai:decide), only automation is control plane.
    expect(isControlPlanePath('/api/v1/ai/reviews')).toBe(false);
    expect(isControlPlanePath('/api/v1/ai/automationx')).toBe(false);
  });

  // #511: the decision endpoint is content plane on purpose (editors via
  // Studio + secret API keys via the SDK; publishable keys and frontend
  // sessions are refused in authorizeDecision, #562). Its gate is the `ai:decide` capability
  // (`create` on `lumibase_ai_decisions`) + site opt-in + quota inside
  // authorizeDecision / runGovernedDecision — pinned by
  // decision-governance.wiring.test.ts.
  // Pins only this path, not the /api/v1/ai prefix, so sibling routes stay
  // free to be reclassified as control plane.
  it('keeps /api/v1/ai/decisions on the content plane (capability-gated in DecisionGovernanceService)', () => {
    expect(isControlPlanePath('/api/v1/ai/decisions')).toBe(false);
    expect(isStudioAccessPath('/api/v1/ai/decisions')).toBe(false);
  });

  it('gates /api/v1/domains and /api/v1/pages behind Studio access, and /domains + PATCH /site behind requireSiteAdmin', () => {
    expect(isStudioAccessPath('/api/v1/domains')).toBe(true);
    expect(isStudioAccessPath('/api/v1/pages')).toBe(true);
    expect(read('routes/domains.ts')).toMatch(/domainsRouter\.use\('\*',\s*requireSiteAdmin\(\)\)/);
    expect(read('routes/site.ts')).toMatch(/siteRouter\.patch\('\/',\s*requireSiteAdmin\(\),/);
  });
});

/**
 * Git integration surface (spec `git-integration`). The authenticated
 * management router is admin-gated in-router AND backed by the control-plane
 * guard above. The PUBLIC webhook + OAuth-callback routes are safe by
 * construction: they never read a session principal — the webhook rejects any
 * request whose signature does not verify (before touching state), and the
 * OAuth callback is bound to a single-use cache `state`. This block pins those
 * invariants so a refactor cannot silently drop the signature check or the
 * admin gate.
 */
describe('security guard wiring — git integration surface', () => {
  it('keeps requireSiteAdmin on the authenticated git router', () => {
    expect(read('modules/git-integration/routes.ts')).toMatch(
      /gitRouter\.use\('\*',\s*requireSiteAdmin\(\)\)/,
    );
  });

  it('rejects an unverified webhook before processing (auth-independent)', () => {
    const handler = read('modules/git-integration/webhook/handler.ts');
    // The signature is verified and a 401 returned before processEvent runs.
    expect(handler).toMatch(/verifyWebhookSignature\(/);
    expect(handler).toMatch(/INVALID_SIGNATURE/);
    const verifyIdx = handler.indexOf('verifyWebhookSignature(');
    const processIdx = handler.indexOf('processEvent(');
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(processIdx).toBeGreaterThan(verifyIdx);
  });

  it('mounts the public git surface (webhook + oauth callback) before the api sub-app', () => {
    const source = read('index.ts');
    const publicIdx = source.indexOf(
      "app.route('/api/v1/integrations/git', gitPublicRouter);",
    );
    // Match the statement (with semicolon) — a comment above also mentions
    // `app.route('/api/v1', api)` in backticks without one.
    const apiMountIdx = source.indexOf("app.route('/api/v1', api);");
    expect(publicIdx).toBeGreaterThan(-1);
    expect(apiMountIdx).toBeGreaterThan(-1);
    expect(publicIdx).toBeLessThan(apiMountIdx);
  });
});

describe('security guard wiring — agent-scoped API keys (#1116)', () => {
  const ADMIT = 'if (await admitsAgentScopedRequest(c)) return next();';
  const calls = (source: string) => source.split('admitsAgentScopedRequest(c)').length - 1;

  it('asks the one admission decision once in each outer guard', () => {
    for (const rel of ['middleware/studio-access.ts', 'middleware/control-plane-access-guard.ts']) {
      const source = read(rel);
      expect(calls(source), rel).toBe(1);
      expect(source, rel).toContain(ADMIT);
      // Nothing else in a guard may look at the scope and decide for itself.
      expect(source, rel).not.toContain('agentScope');
    }
    const studio = read('middleware/studio-access.ts');
    expect(studio.indexOf('isFrontendAudience(auth?.raw?.aud)')).toBeLessThan(studio.indexOf(ADMIT));
    expect(studio.indexOf(ADMIT)).toBeLessThan(studio.indexOf('if (!auth?.userId) {'));
    const control = read('middleware/control-plane-access-guard.ts');
    expect(control.indexOf('resolveSiteAdminAccess(c)')).toBeLessThan(control.indexOf(ADMIT));
    expect(control.indexOf(ADMIT)).toBeLessThan(control.indexOf('await auditSecurityGuardDenied('));
  });

  it('gates the agent router before its first route', () => {
    const source = read('routes/agent.ts');
    const gate = source.indexOf("agentRouter.use('*'");
    expect(gate).toBeGreaterThan(-1);
    expect(source.slice(gate, gate + 400)).toContain('AGENT_SCOPE_FORBIDDEN');
    expect(gate).toBeLessThan(source.search(/agentRouter\.(get|post|put|patch|delete|all)\(/));
  });

  it('lists agent routes only, each anchored at both ends', () => {
    for (const { pattern } of AGENT_SCOPED_ROUTES) {
      expect(pattern.source).toMatch(/^\^\\\/api\\\/v1\\\/agent\\\/.*\$$/);
      expect(pattern.flags).toBe('');
    }
  });
});

describe('security guard wiring — forms release flag (#870, E07)', () => {
  const publicRoutes = read('modules/forms/public-routes.ts');
  const staffRoutes = read('modules/forms/routes.ts');

  it('both anonymous handlers carry the flag themselves, and only they are mounted', () => {
    expect(publicRoutes).toContain("const formsReleased = requireReleaseFlag('forms');");
    expect(publicRoutes).toMatch(/const refused = await formsReleased\(c, async \(\) => \{/);
    const handlers = [...publicRoutes.matchAll(/^export const (\w+): Handler<AppEnv> = (\w+)\(/gm)].map((m) => [m[1], m[2]]);
    expect(handlers).toEqual([['getPublicForm', 'released'], ['postSubmission', 'released']]);
    expect(read('index.ts')).toContain("import { getPublicForm, postSubmission } from './modules/forms/public-routes';");
  });

  it('the staff router checks the flag before every route except the status check', () => {
    const gate = staffRoutes.indexOf("formsRouter.use('*', requireReleaseFlag('forms'));");
    expect(gate).toBeGreaterThan(-1);
    const early = [...staffRoutes.slice(0, gate).matchAll(/formsRouter\.\w+\([^)]*/g)].map((m) => m[0].replace(/\s+/g, ' '));
    expect(early).toEqual([expect.stringMatching(/^formsRouter\.get\( '\/status', async \(c, next$/)]);
    expect(staffRoutes.slice(0, gate)).toMatch(/released === true\) return next\(\);[\s\S]*requireSiteAdmin\(\),/);
  });

  it('data rights do not depend on the flag (R3.5)', () => {
    for (const file of ['modules/forms/privacy.ts', 'services/erasure-service.ts', 'routes/admin-sar.ts', 'services/rewrap-worker.ts', 'services/scheduler-worker.ts']) {
      expect(read(file), file).not.toMatch(/release-flags|formsRoutingEnabled|requireReleaseFlag|forms\/flag|'\.\/flag'/);
    }
  });

  it('the sweep reads the flag from the control plane on both runtimes', () => {
    expect(read('serve.ts')).toMatch(/sweepFormRouting\(\{ tenantGate, db: pass\.db, systemDb: rotatorDb,/);
    expect(read('cloudflare-cron-parity.ts')).toMatch(/systemDb: deps\.systemDb \?\? deps\.db, db: pass\.db/);
    expect(read('cloudflare-cron-parity.ts')).toMatch(/sweepFormRouting\(\{\s*tenantGate, db, systemDb, emailService/);
  });
});
