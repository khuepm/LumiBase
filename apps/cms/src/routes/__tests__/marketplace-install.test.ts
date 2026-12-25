import type { Database } from '@lumibase/database';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../env';
import { ExtensionVerifierService } from '../../services/extension-verifier';
import { PermissionService } from '../../services/permission-service';
import { marketplaceRouter } from '../marketplace';

type Row = Record<string, unknown>;

const listing = (version: string): Row => ({
  id: `ext_${version}`,
  siteId: null,
  name: 'QA Tool',
  version,
  type: 'operation',
  marketplaceSlug: 'qa-tool',
  bundleUrl: `https://cdn.example/qa-${version}.js`,
  publishedAt: new Date('2026-12-01T00:00:00.000Z'),
});

/** Answers the route's selects in order: catalog rows, then rows of the site. */
function makeApp(catalog: Row[], installed: Row[]) {
  const answers = [catalog, installed];
  const inserted: Row[] = [];
  const db = {
    select: () => ({ from: () => ({ where: () => Promise.resolve(answers.shift() ?? []) }) }),
    insert: () => ({
      values: (row: Row) => ({
        returning: () => {
          inserted.push(row);
          return Promise.resolve([row]);
        },
      }),
    }),
  } as unknown as Database;
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('siteId', 'site_1');
    c.set('db', db);
    c.set('runtime', { cache: undefined } as never);
    c.set('auth', { userId: 'user_1' } as never);
    await next();
  });
  app.route('/marketplace', marketplaceRouter);
  const install = async () => {
    const res = await app.request('/marketplace/extensions/qa-tool/install', { method: 'POST' }, {});
    return { status: res.status, body: (await res.json()) as { data?: Row; errors?: Array<{ code: string }> } };
  };
  return { install, inserted };
}

beforeEach(() => {
  vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(true as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('marketplace install', () => {
  it('installs the newest published version', async () => {
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue({ ok: true, reason: 'ok', isOfficial: false });
    const { install, inserted } = makeApp([listing('1.0.0'), listing('1.10.0'), listing('1.9.0')], []);
    expect((await install()).status).toBe(201);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ siteId: 'site_1', version: '1.10.0' });
  });

  it('refuses a second install on the same site', async () => {
    const verify = vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata');
    const { install, inserted } = makeApp([listing('1.0.0')], [{ id: 'installed_1' }]);
    const res = await install();
    expect(res.status).toBe(409);
    expect(res.body.errors?.[0]?.code).toBe('ALREADY_INSTALLED');
    expect(inserted).toEqual([]);
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    ['bundle-unavailable', 'BUNDLE_UNAVAILABLE'],
    ['bad-signature', 'SIGNATURE_INVALID'],
  ] as const)('reports %s as %s and installs nothing', async (reason, code) => {
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue({ ok: false, reason, isOfficial: false });
    const { install, inserted } = makeApp([listing('1.0.0')], []);
    const res = await install();
    expect(res.status).toBe(400);
    expect(res.body.errors?.[0]?.code).toBe(code);
    expect(inserted).toEqual([]);
  });
});
