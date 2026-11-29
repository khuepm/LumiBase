import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { CacheProvider } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { withTenant } from '../tenant';
import { withAuth } from '../auth';
import { ALLOWED_ORIGINS_METADATA_KEY } from '../../services/api-key-publishable';
import { createPlaintextToken } from '../../services/api-key-token';

/**
 * App connect: a client app sends only `Host` + a publishable `lbk_pub_` key,
 * no `X-Lumi-Site`. These tests run the real `withTenant` → `withAuth` chain to
 * pin that:
 *
 * - the site is resolved from the host (`site-host:<fqdn>`),
 * - the key's origin allowlist is enforced on that request, and
 * - a key that belongs to a different site than the host resolves to is
 *   rejected (`site_mismatch`), and the denial is audited under the key's
 *   owner site.
 */

const HOST = 'api.acme.test';
const HOST_SITE = 'site_acme';

function makeCache(seed: Record<string, string>): CacheProvider {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    get: async <T = string>(key: string) => (store.get(key) ?? null) as T | null,
    getEntry: async <T>(key: string) => {
      const raw = store.get(key);
      if (raw === undefined) return { state: 'miss' as const };
      return { state: 'hit' as const, value: raw as T };
    },
    set: async (key, value) => void store.set(key, value),
    setNegative: async () => undefined,
    delete: async (key) => void store.delete(key),
    invalidateByTag: async () => undefined,
    increment: async () => 1,
  };
}

interface KeyFixture {
  siteId: string;
  prefix: string;
  tokenHash: string;
  allowedOrigins?: string[];
}

function makeDb(key: KeyFixture, audit: Array<Record<string, unknown>>): Database {
  const metadata: Record<string, unknown> = {};
  if (key.allowedOrigins) metadata[ALLOWED_ORIGINS_METADATA_KEY] = key.allowedOrigins;
  const fluent = {
    from: () => fluent,
    where: () => fluent,
    limit: () =>
      Promise.resolve([
        {
          id: 'key_1',
          siteId: key.siteId,
          scope: 'site',
          organizationId: null,
          name: 'Web app',
          description: null,
          prefix: key.prefix,
          tokenHash: key.tokenHash,
          createdBy: null,
          rotatedAt: null,
          rotatedBy: null,
          expiresAt: null,
          revokedAt: null,
          revokedBy: null,
          lastUsedAt: new Date(),
          lastUsedIp: null,
          lastUsedUserAgent: null,
          metadata,
          createdAt: new Date(),
        },
      ]),
  };
  return {
    select: () => fluent,
    insert: () => ({
      values: (val: Record<string, unknown>) => {
        audit.push(val);
        return Promise.resolve([]);
      },
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve(undefined) }) }),
  } as unknown as Database;
}

async function connect(opts: {
  keySiteId: string;
  allowedOrigins?: string[];
  headers?: Record<string, string>;
}): Promise<{ res: Response; audit: Array<Record<string, unknown>> }> {
  const token = await createPlaintextToken({ publishable: true });
  const audit: Array<Record<string, unknown>> = [];
  const db = makeDb(
    {
      siteId: opts.keySiteId,
      prefix: token.prefix,
      tokenHash: token.tokenHash,
      allowedOrigins: opts.allowedOrigins,
    },
    audit,
  );

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', { cache: makeCache({ [`site-host:${HOST}`]: HOST_SITE }) } as never);
    c.set('db', db);
    await next();
  });
  app.use('*', withTenant());
  app.use('*', withAuth());
  app.get('/api/v1/items/articles', (c) => c.json({ siteId: c.get('siteId'), auth: c.get('auth') }));

  const res = await app.request(
    '/api/v1/items/articles',
    { headers: { host: HOST, authorization: `Bearer ${token.token}`, ...(opts.headers ?? {}) } },
    {},
  );
  return { res, audit };
}

describe('app connect: host + publishable key, no X-Lumi-Site', () => {
  it('resolves the site from the host and accepts a key of that site', async () => {
    const { res } = await connect({ keySiteId: HOST_SITE });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      siteId: HOST_SITE,
      auth: { type: 'api_key', apiKeyId: 'key_1' },
    });
  });

  it('enforces the key origin allowlist on a host-resolved request', async () => {
    const allowed = await connect({
      keySiteId: HOST_SITE,
      allowedOrigins: ['https://www.acme.test'],
      headers: { origin: 'https://www.acme.test' },
    });
    expect(allowed.res.status).toBe(200);

    const denied = await connect({
      keySiteId: HOST_SITE,
      allowedOrigins: ['https://www.acme.test'],
      headers: { origin: 'https://evil.test' },
    });
    expect(denied.res.status).toBe(403);
    await expect(denied.res.json()).resolves.toMatchObject({ errors: [{ code: 'ORIGIN_NOT_ALLOWED' }] });
  });

  it('accepts a native caller with no Origin (origin is not identity)', async () => {
    const { res } = await connect({ keySiteId: HOST_SITE, allowedOrigins: ['https://www.acme.test'] });
    expect(res.status).toBe(200);
  });

  it('rejects a key that belongs to another site than the host resolves to', async () => {
    const { res, audit } = await connect({ keySiteId: 'site_other' });
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid bearer token.' }],
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      siteId: 'site_other',
      event: 'api_key_use_denied',
      metadata: { siteId: 'site_other', requestedSiteId: HOST_SITE, reason: 'site_mismatch' },
    });
  });

  it('rejects the mismatched key even when its own origin allowlist matches', async () => {
    const { res } = await connect({
      keySiteId: 'site_other',
      allowedOrigins: ['https://www.acme.test'],
      headers: { origin: 'https://www.acme.test' },
    });
    expect(res.status).toBe(401);
  });
});
