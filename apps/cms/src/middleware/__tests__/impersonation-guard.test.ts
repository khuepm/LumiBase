import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { AppEnv, AuthPrincipal } from '../../env';
import {
  IMPERSONATION_FORBIDDEN,
  IMPERSONATION_REFUSED_ROUTES,
  isImpersonated,
  mountImpersonationGuard,
} from '../impersonation-guard';

/**
 * Impersonation guard (#1250, item 24). A token that carries an RFC 8693
 * `act` claim is someone acting AS the account; the account's own credentials,
 * sessions, consents and data are its owner's alone.
 */

function appWithGuard() {
  const api = new Hono<AppEnv>();
  // Stand-in for `withAuth`: the principal's raw claims come from a header.
  api.use('*', async (c, next) => {
    const claims = c.req.header('x-test-claims');
    const principal: AuthPrincipal = { userId: 'u1', raw: claims ? (JSON.parse(claims) as Record<string, unknown>) : {} };
    c.set('auth', principal);
    await next();
  });
  mountImpersonationGuard(api);
  // The handlers the guard stands in front of.
  for (const route of IMPERSONATION_REFUSED_ROUTES) {
    api.on(route.method, route.path, (c) => c.json({ data: 'reached' }));
  }
  api.get('/me/sessions', (c) => c.json({ data: 'reached' }));
  api.patch('/me/preferences', (c) => c.json({ data: 'reached' }));
  api.post('/auth/logout', (c) => c.json({ data: 'reached' }));
  return api;
}

const concrete = (path: string) => path.replace(/:[a-zA-Z]+/g, 'x1');
const ACT = JSON.stringify({ act: { sub: 'support-agent-7' } });

describe('impersonation guard', () => {
  it('covers every sensitive self-service action the issue names', () => {
    const actions = new Set(IMPERSONATION_REFUSED_ROUTES.map((r) => r.action));
    expect([...actions].sort()).toEqual(
      ['account_deletion', 'api_keys', 'consents', 'data_export', 'linked_identities', 'mfa', 'password', 'sessions'].sort(),
    );
  });

  it.each(IMPERSONATION_REFUSED_ROUTES.map((r) => [r.method, r.path, r.action] as const))(
    'refuses %s %s (%s) to an impersonation token',
    async (method, path) => {
      const res = await appWithGuard().request(concrete(path), { method, headers: { 'x-test-claims': ACT } });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; action: string }> };
      expect(body.errors[0]?.code).toBe(IMPERSONATION_FORBIDDEN);
    },
  );

  it.each(IMPERSONATION_REFUSED_ROUTES.map((r) => [r.method, r.path] as const))(
    'lets the account itself through on %s %s',
    async (method, path) => {
      const res = await appWithGuard().request(concrete(path), { method });
      expect(res.status).toBe(200);
    },
  );

  it('names the refused action in the error body', async () => {
    const res = await appWithGuard().request('/me/change-password', { method: 'POST', headers: { 'x-test-claims': ACT } });
    expect(await res.json()).toEqual({
      errors: [{ code: 'IMPERSONATION_FORBIDDEN', message: expect.any(String), action: 'password' }],
    });
  });

  it('leaves reads and non-sensitive actions to an impersonator', async () => {
    const app = appWithGuard();
    for (const [method, path] of [['GET', '/me/sessions'], ['PATCH', '/me/preferences'], ['POST', '/auth/logout']] as const) {
      const res = await app.request(path, { method, headers: { 'x-test-claims': ACT } });
      expect(res.status, `${method} ${path}`).toBe(200);
    }
  });

  it('reads any non-null act claim as impersonation (fails closed on odd shapes)', () => {
    const p = (raw: Record<string, unknown>): AuthPrincipal => ({ raw });
    expect(isImpersonated(p({ act: { sub: 'a' } }))).toBe(true);
    expect(isImpersonated(p({ act: { sub: 'a', act: { sub: 'b' } } }))).toBe(true);
    expect(isImpersonated(p({ act: 'support' }))).toBe(true);
    expect(isImpersonated(p({ act: null }))).toBe(false);
    expect(isImpersonated(p({}))).toBe(false);
    expect(isImpersonated(undefined)).toBe(false);
  });
});

describe('impersonation guard — wiring', () => {
  const index = readFileSync(resolve(__dirname, '../../index.ts'), 'utf8');

  it('is mounted on the authenticated api before the /me routers', () => {
    const mount = index.indexOf('mountImpersonationGuard(api)');
    expect(mount, 'index.ts must call mountImpersonationGuard(api)').toBeGreaterThan(-1);
    expect(mount).toBeLessThan(index.indexOf("api.route('/me', meRouter)"));
    expect(mount).toBeLessThan(index.indexOf("api.route('/me/consents'"));
    expect(mount).toBeGreaterThan(index.indexOf("api.use('*', withTenant()"));
  });

  it('lists routes that exist (a renamed route would silently lose its guard)', () => {
    const sources = [
      'routes/auth.ts',
      'routes/tfa.ts',
      'routes/passkeys.ts',
      'modules/social-auth/routes.ts',
      'routes/consent.ts',
      'routes/account-deletion.ts',
      'routes/data-export.ts',
      'routes/restriction.ts',
      'modules/security-history/routes.ts',
      'modules/members/portal-routes.ts',
      'routes/api-keys.ts',
    ].map((rel) => readFileSync(resolve(__dirname, '../..', rel), 'utf8')).join('\n');
    const mounts: Record<string, string> = {
      '/me/consents': 'consentRouter',
      '/me/delete': 'accountDeletionRouter',
      '/me/data-export': 'dataExportRouter',
      '/me/restriction': 'restrictionRouter',
      '/me/security-history': 'securityHistoryRouter',
      '/me/identities': 'socialIdentitiesRouter',
      '/portal': 'portalRouter',
      '/api-keys': 'apiKeysRouter',
    };
    for (const route of IMPERSONATION_REFUSED_ROUTES) {
      const prefix = Object.keys(mounts).find((p) => route.path === p || route.path.startsWith(`${p}/`));
      const router = prefix ? mounts[prefix]! : '(?:meRouter|tfaMeRouter|passkeyMeRouter)';
      const rest = prefix ? route.path.slice(prefix.length) || '/' : route.path.slice('/me'.length);
      const re = new RegExp(`${router}\\.${route.method.toLowerCase()}\\(\\s*'${rest.replace(/[/:]/g, (ch) => `\\${ch}`)}'`);
      expect(re.test(sources), `${route.method} ${route.path}`).toBe(true);
    }
  });

  it('core mints no impersonation token of its own: the mock endpoint is gone (item 21)', () => {
    const users = readFileSync(resolve(__dirname, '../../routes/users.ts'), 'utf8');
    expect(users).not.toMatch(/impersonate/);
    const sdk = readFileSync(resolve(__dirname, '../../../../../packages/sdk/src/rest/legacy.ts'), 'utf8');
    expect(sdk).not.toMatch(/\/impersonate/);
  });
});

describe('impersonation guard — in front of the real routers', () => {
  it('refuses every listed route before its handler runs, mounted as index.ts mounts them', async () => {
    const { meRouter } = await import('../../routes/auth');
    const { tfaMeRouter } = await import('../../routes/tfa');
    const { passkeyMeRouter } = await import('../../routes/passkeys');
    const { socialIdentitiesRouter } = await import('../../modules/social-auth/routes');
    const { accountDeletionRouter } = await import('../../routes/account-deletion');
    const { consentRouter } = await import('../../routes/consent');
    const { securityHistoryRouter } = await import('../../modules/security-history/routes');
    const { dataExportRouter } = await import('../../routes/data-export');
    const { restrictionRouter } = await import('../../routes/restriction');
    const { portalRouter } = await import('../../modules/members/portal-routes');
    const { apiKeysRouter } = await import('../../routes/api-keys');

    const api = new Hono<AppEnv>();
    api.use('*', async (c, next) => {
      c.set('auth', { userId: 'u1', raw: { act: { sub: 'support-agent-7' } } });
      await next();
    });
    mountImpersonationGuard(api);
    const me = new Hono<AppEnv>();
    me.route('/', meRouter);
    me.route('/', tfaMeRouter);
    me.route('/', passkeyMeRouter);
    me.route('/identities', socialIdentitiesRouter);
    me.route('/delete', accountDeletionRouter);
    api.route('/me', me);
    api.route('/me/consents', consentRouter);
    api.route('/me/security-history', securityHistoryRouter);
    api.route('/me/data-export', dataExportRouter);
    api.route('/me/restriction', restrictionRouter);
    api.route('/portal', portalRouter);
    api.route('/api-keys', apiKeysRouter);

    for (const route of IMPERSONATION_REFUSED_ROUTES) {
      const res = await api.request(concrete(route.path), {
        method: route.method,
        headers: { 'content-type': 'application/json' },
        ...(route.method === 'GET' ? {} : { body: '{}' }),
      });
      expect(res.status, `${route.method} ${route.path}`).toBe(403);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]?.code).toBe(IMPERSONATION_FORBIDDEN);
    }
  });
});


describe('impersonation guard — completeness', () => {
  /**
   * Every state-changing self-service route (and every data export) must be
   * either refused to an impersonation token or listed here with the reason
   * it is harmless. A new `/me` route then cannot ship unguarded by accident.
   */
  const ALLOWED_TO_IMPERSONATOR: Record<string, string> = {
    'PATCH /me/preferences': 'UI preferences',
    'PATCH /portal/me': 'display name and newsletter subscriptions',
    'POST /portal/me/tier': 'membership tier switch (no credential, session or data copy)',
  };

  it('every mutating /me and /portal/me route is refused or explicitly allowed', async () => {
    const { meRouter } = await import('../../routes/auth');
    const { tfaMeRouter } = await import('../../routes/tfa');
    const { passkeyMeRouter } = await import('../../routes/passkeys');
    const { socialIdentitiesRouter } = await import('../../modules/social-auth/routes');
    const { accountDeletionRouter } = await import('../../routes/account-deletion');
    const { consentRouter } = await import('../../routes/consent');
    const { securityHistoryRouter } = await import('../../modules/security-history/routes');
    const { dataExportRouter } = await import('../../routes/data-export');
    const { restrictionRouter } = await import('../../routes/restriction');
    const { automatedDecisionsRouter } = await import('../../routes/automated-decisions');
    const { portalRouter } = await import('../../modules/members/portal-routes');

    const api = new Hono<AppEnv>();
    const me = new Hono<AppEnv>();
    me.route('/', meRouter);
    me.route('/', tfaMeRouter);
    me.route('/', passkeyMeRouter);
    me.route('/identities', socialIdentitiesRouter);
    me.route('/delete', accountDeletionRouter);
    api.route('/me', me);
    api.route('/me/consents', consentRouter);
    api.route('/me/security-history', securityHistoryRouter);
    api.route('/me/data-export', dataExportRouter);
    api.route('/me/restriction', restrictionRouter);
    api.route('/me/automated-decisions', automatedDecisionsRouter);
    api.route('/portal', portalRouter);

    const refused = new Set(IMPERSONATION_REFUSED_ROUTES.map((r) => `${r.method} ${r.path}`));
    const selfService = (path: string) => /^\/(me|portal\/me)(\/|$)/.test(path);
    const sensitive = api.routes
      .filter((r) => selfService(r.path))
      .filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) || /export/.test(r.path))
      .map((r) => `${r.method} ${r.path}`);
    const uncovered = [...new Set(sensitive)].filter((k) => !refused.has(k) && !(k in ALLOWED_TO_IMPERSONATOR));
    expect(uncovered).toEqual([]);
  });
});

describe('impersonation guard — API keys', () => {
  it('refuses minting or rotating an API key: a key is a credential without `act` that outlives the impersonation', async () => {
    const { apiKeysRouter } = await import('../../routes/api-keys');
    const api = new Hono<AppEnv>();
    api.use('*', async (c, next) => {
      c.set('auth', { userId: 'u1', raw: { act: { sub: 'support-agent-7' } } });
      await next();
    });
    mountImpersonationGuard(api);
    api.route('/api-keys', apiKeysRouter);
    for (const path of ['/api-keys', '/api-keys/k1/rotate']) {
      const res = await api.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status, path).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; action: string }> };
      expect(body.errors[0]).toMatchObject({ code: IMPERSONATION_FORBIDDEN, action: 'api_keys' });
    }
  });
});
