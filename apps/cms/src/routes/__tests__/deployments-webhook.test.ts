import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRateLimiter } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { withDeployWebhookRateLimit } from '../../middleware/deploy-webhook-rate-limit';
import { ConfigService } from '../../services/config-service';
import { DeploymentService } from '../../services/deployment/deployment-service';
import { hmacHex, sha256Hex } from '../../services/deployment/providers/http';
import { deploymentsWebhookRouter } from '../deployments';

/**
 * Inbound deployment webhook tenant resolution (B163, issue #569).
 *
 * Vercel and Netlify outgoing webhooks configure only a URL and a signing
 * secret, never custom headers (`X-Lumi-Site`). On the shared API host
 * (`api.lumibase.dev`), `withTenant` skips the `api` label and returns
 * `400 TENANT_REQUIRED` unless the path itself carries `:siteId`.
 */

const SECRETS_BY_SITE: Record<string, Record<string, string>> = {
  site_a: { vercel: 'secret_site_a', netlify: 'netlify_site_a' },
  site_b: { vercel: 'secret_site_b' },
  // A real site that never configured an inbound webhook secret.
  site_unconfigured: {},
};

function buildWebhookApp(
  applied: Array<{ siteId: string; providerDeploymentId: string }>,
  opts: { rateLimiter?: MemoryRateLimiter; ip?: string } = {},
) {
  const listSettings = vi.spyOn(ConfigService.prototype, 'listSettings').mockImplementation((async function (this: {
    deps?: { siteId: string };
  }) {
    const siteId = this.deps?.siteId ?? '';
    const byProvider = SECRETS_BY_SITE[siteId] ?? {};
    return Object.entries(byProvider).map(([provider, secret]) => ({
      id: `set_${siteId}_${provider}`,
      siteId,
      key: `deployment.webhook.${provider}`,
      value: { secret },
      group: 'deployment',
      isPublic: false,
      updatedBy: null,
      updatedAt: new Date(),
    }));
  }) as unknown as typeof ConfigService.prototype.listSettings);

  vi.spyOn(DeploymentService.prototype, 'applyWebhookRef').mockImplementation(async function (
    this: { deps?: { siteId: string } },
    ref,
  ) {
    const siteId = this.deps?.siteId ?? '';
    applied.push({ siteId, providerDeploymentId: ref.providerDeploymentId });
  });

  const app = new Hono<AppEnv>();
  app.use('/api/v1/deployments/webhook/*', async (c, next) => {
    c.set('db', {} as never);
    c.set('runtime', { keys: {}, rateLimiter: opts.rateLimiter, cache: undefined } as never);
    c.set('ip', opts.ip ?? '203.0.113.7');
    await next();
  });
  app.use('/api/v1/deployments/webhook/*', withDeployWebhookRateLimit());
  app.route('/api/v1/deployments/webhook', deploymentsWebhookRouter);
  return Object.assign(app, { listSettings });
}

describe('POST /api/v1/deployments/webhook — tenant resolution (#569, B163)', () => {
  afterEach(() => vi.restoreAllMocks());

  const payload = JSON.stringify({
    type: 'deployment.ready',
    payload: { deployment: { id: 'dpl_shared_host_1', url: 'site-a.vercel.app' } },
  });

  it('resolves the tenant from /:provider/:siteId on the shared API host without X-Lumi-Site', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const sig = await hmacHex('secret_site_a', payload, 'SHA-1');

    const res = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/vercel/site_a',
      {
        method: 'POST',
        headers: {
          host: 'api.lumibase.dev',
          'content-type': 'application/json',
          'x-vercel-signature': sig,
        },
        body: payload,
      },
      {} as never,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: null });
    expect(applied).toEqual([{ siteId: 'site_a', providerDeploymentId: 'dpl_shared_host_1' }]);
  });

  it('isolates webhook secrets per site on /:provider/:siteId (site_b secret rejected for site_a)', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const wrongSiteSig = await hmacHex('secret_site_b', payload, 'SHA-1');

    const res = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/vercel/site_a',
      {
        method: 'POST',
        headers: {
          host: 'api.lumibase.dev',
          'content-type': 'application/json',
          'x-vercel-signature': wrongSiteSig,
        },
        body: payload,
      },
      {} as never,
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ errors: [{ code: 'INVALID_SIGNATURE' }] });
    expect(applied).toEqual([]);
  });

  it('rejects an invalid :siteId path parameter with 400 TENANT_INVALID', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const sig = await hmacHex('secret_site_a', payload, 'SHA-1');

    const res = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/vercel/bad$site!',
      {
        method: 'POST',
        headers: { 'x-vercel-signature': sig },
        body: payload,
      },
      {} as never,
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      errors: [{ code: 'TENANT_INVALID' }],
    });
    expect(applied).toEqual([]);
  });

  it('rejects a conflicting X-Lumi-Site header on /:provider/:siteId with 400 TENANT_MISMATCH', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const sig = await hmacHex('secret_site_a', payload, 'SHA-1');

    const res = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/vercel/site_a',
      {
        method: 'POST',
        headers: {
          'x-lumi-site': 'site_b',
          'x-vercel-signature': sig,
        },
        body: payload,
      },
      {} as never,
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      errors: [{ code: 'TENANT_MISMATCH' }],
    });
    expect(applied).toEqual([]);
  });

  it('keeps backward compatibility for /:provider when X-Lumi-Site is supplied', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const sig = await hmacHex('secret_site_a', payload, 'SHA-1');

    const okRes = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/vercel',
      {
        method: 'POST',
        headers: {
          host: 'api.lumibase.dev',
          'x-lumi-site': 'site_a',
          'x-vercel-signature': sig,
        },
        body: payload,
      },
      {} as never,
    );

    expect(okRes.status).toBe(200);
    expect(applied).toEqual([{ siteId: 'site_a', providerDeploymentId: 'dpl_shared_host_1' }]);

    const missingTenantRes = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/vercel',
      {
        method: 'POST',
        headers: {
          host: 'api.lumibase.dev',
          'x-vercel-signature': sig,
        },
        body: payload,
      },
      {} as never,
    );

    expect(missingTenantRes.status).toBe(400);
    expect(await missingTenantRes.json()).toMatchObject({
      errors: [{ code: 'TENANT_REQUIRED' }],
    });
  });

  it('returns 404 UNKNOWN_PROVIDER for an unsupported provider on both routes', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);

    const byPath = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/heroku/site_a',
      { method: 'POST', body: '{}' },
      {} as never,
    );
    expect(byPath.status).toBe(404);
    expect(await byPath.json()).toEqual({ errors: [{ code: 'UNKNOWN_PROVIDER' }] });

    const byHeader = await app.request(
      'https://api.lumibase.dev/api/v1/deployments/webhook/heroku',
      { method: 'POST', headers: { 'x-lumi-site': 'site_a' }, body: '{}' },
      {} as never,
    );
    expect(byHeader.status).toBe(404);
    expect(await byHeader.json()).toEqual({ errors: [{ code: 'UNKNOWN_PROVIDER' }] });
  });
});

const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Sign `body` the way Netlify does: a compact HS256 JWS whose payload carries the body digest. */
async function netlifyJws(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ sha256: await sha256Hex(body) }));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(String.fromCharCode(...new Uint8Array(sig)))}`;
}

describe('POST /api/v1/deployments/webhook — negative paths (#867)', () => {
  afterEach(() => vi.restoreAllMocks());

  const base = 'https://api.lumibase.dev/api/v1/deployments/webhook';
  const vercelBody = JSON.stringify({
    type: 'deployment.ready',
    payload: { deployment: { id: 'dpl_neg_1', url: 'site-a.vercel.app' } },
  });
  const netlifyBody = JSON.stringify({ id: 'netlify_deploy_1', state: 'ready', branch: 'main' });

  it('401s a request with no signature header and applies nothing', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);

    for (const provider of ['vercel', 'netlify']) {
      const res = await app.request(`${base}/${provider}/site_a`, { method: 'POST', body: vercelBody }, {} as never);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ errors: [{ code: 'INVALID_SIGNATURE' }] });
    }
    expect(applied).toEqual([]);
  });

  it('answers an unconfigured site and an unknown site with the same 401 (no oracle)', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    // Signed with a secret the attacker chose: neither site has it.
    const sig = await hmacHex('attacker_secret', vercelBody, 'SHA-1');
    const send = (siteId: string) =>
      app.request(
        `${base}/vercel/${siteId}`,
        { method: 'POST', headers: { 'x-vercel-signature': sig }, body: vercelBody },
        {} as never,
      );

    const unconfigured = await send('site_unconfigured');
    const unknown = await send('site_does_not_exist');

    expect(unconfigured.status).toBe(401);
    expect(unknown.status).toBe(unconfigured.status);
    expect(await unknown.text()).toBe(await unconfigured.text());
    expect(applied).toEqual([]);
  });

  it('rejects an empty signature for a site with no secret (an empty secret never verifies)', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const emptyKeySig = await hmacHex('', vercelBody, 'SHA-1').catch(() => '');

    const res = await app.request(
      `${base}/vercel/site_unconfigured`,
      { method: 'POST', headers: { 'x-vercel-signature': emptyKeySig }, body: vercelBody },
      {} as never,
    );
    expect(res.status).toBe(401);
    expect(applied).toEqual([]);
  });

  it('accepts a Netlify JWS for the path site and applies the deploy', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const jws = await netlifyJws('netlify_site_a', netlifyBody);

    const res = await app.request(
      `${base}/netlify/site_a`,
      { method: 'POST', headers: { 'x-webhook-signature': jws }, body: netlifyBody },
      {} as never,
    );
    expect(res.status).toBe(200);
    expect(applied).toEqual([{ siteId: 'site_a', providerDeploymentId: 'netlify_deploy_1' }]);
  });

  it('401s a Netlify JWS signed with another secret, or replayed over a different body', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);

    const wrongSecret = await netlifyJws('netlify_other_site', netlifyBody);
    const res1 = await app.request(
      `${base}/netlify/site_a`,
      { method: 'POST', headers: { 'x-webhook-signature': wrongSecret }, body: netlifyBody },
      {} as never,
    );
    expect(res1.status).toBe(401);

    const captured = await netlifyJws('netlify_site_a', netlifyBody);
    const tampered = JSON.stringify({ id: 'netlify_deploy_1', state: 'error', branch: 'main' });
    const res2 = await app.request(
      `${base}/netlify/site_a`,
      { method: 'POST', headers: { 'x-webhook-signature': captured }, body: tampered },
      {} as never,
    );
    expect(res2.status).toBe(401);
    expect(applied).toEqual([]);
  });

  it('never resolves a tenant from a trailing slash or an encoded slash in :siteId', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied);
    const sig = await hmacHex('secret_site_a', vercelBody, 'SHA-1');

    for (const path of ['vercel/site_a/', 'vercel/site_a%2Fextra', 'vercel/site_b%2F..%2Fsite_a', 'vercel%2Fsite_a']) {
      const res = await app.request(
        `${base}/${path}`,
        { method: 'POST', headers: { 'x-vercel-signature': sig }, body: vercelBody },
        {} as never,
      );
      expect([400, 404], path).toContain(res.status);
    }
    expect(applied).toEqual([]);
    expect(app.listSettings).not.toHaveBeenCalled();
  });

  it('rate-limits per IP before the secret is read, across site ids (#867)', async () => {
    const applied: Array<{ siteId: string; providerDeploymentId: string }> = [];
    const app = buildWebhookApp(applied, { rateLimiter: new MemoryRateLimiter() });
    const env = { LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT: '2' } as never;

    // An IP cycling through site ids shares one budget.
    for (const siteId of ['site_a', 'site_b']) {
      const res = await app.request(`${base}/vercel/${siteId}`, { method: 'POST', body: vercelBody }, env);
      expect(res.status).toBe(401);
    }
    const blocked = await app.request(`${base}/vercel/site_unconfigured`, { method: 'POST', body: vercelBody }, env);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBeTruthy();
    expect(blocked.headers.get('Cache-Control')).toBe('no-store');
    expect(await blocked.json()).toMatchObject({ errors: [{ code: 'RATE_LIMITED' }] });
    // Two settings reads, none for the blocked request.
    expect(app.listSettings).toHaveBeenCalledTimes(2);
  });

  it('gives each IP its own budget, and LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT=0 turns the limiter off', async () => {
    const rateLimiter = new MemoryRateLimiter();
    const limited = { LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT: '1' } as never;
    const first = buildWebhookApp([], { rateLimiter, ip: '198.51.100.1' });
    expect((await first.request(`${base}/vercel/site_a`, { method: 'POST', body: vercelBody }, limited)).status).toBe(401);
    expect((await first.request(`${base}/vercel/site_a`, { method: 'POST', body: vercelBody }, limited)).status).toBe(429);
    vi.restoreAllMocks();

    const other = buildWebhookApp([], { rateLimiter, ip: '198.51.100.2' });
    expect((await other.request(`${base}/vercel/site_a`, { method: 'POST', body: vercelBody }, limited)).status).toBe(401);
    vi.restoreAllMocks();

    const off = buildWebhookApp([], { rateLimiter, ip: '198.51.100.1' });
    const offEnv = { LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT: '0' } as never;
    for (let i = 0; i < 3; i += 1) {
      expect((await off.request(`${base}/vercel/site_a`, { method: 'POST', body: vercelBody }, offEnv)).status).toBe(401);
    }
  });
});
