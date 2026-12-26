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

/**
 * Answers the route's selects in order: catalog rows, then rows of the site.
 * `conflict` plays the unique index refusing the insert: no row comes back.
 */
function makeApp(catalog: Row[], installed: Row[], conflict = false) {
  const answers = [catalog, installed];
  const inserted: Row[] = [];
  const db = {
    select: () => ({ from: () => ({ where: () => Promise.resolve(answers.shift() ?? []) }) }),
    insert: () => ({
      values: (row: Row) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            if (conflict) return Promise.resolve([]);
            inserted.push(row);
            return Promise.resolve([row]);
          },
        }),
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

  it('answers 409 when a concurrent install wins the unique index', async () => {
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue({ ok: true, reason: 'ok', isOfficial: false });
    // The early check saw no row; the insert then conflicts.
    const { install, inserted } = makeApp([listing('1.0.0')], [], true);
    const res = await install();
    expect(res.status).toBe(409);
    expect(res.body.errors?.[0]?.code).toBe('ALREADY_INSTALLED');
    expect(inserted).toEqual([]);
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

describe('marketplace publish: slug ownership', () => {
  const body = {
    extensionId: 'ext_new',
    marketplaceSlug: 'qa-tool',
    publisher: 'Someone',
    signature: 'sig',
    signatureAlg: 'ed25519',
    publisherKeyId: 'key_new',
    bundleSha256: 'a'.repeat(64),
  };
  const target: Row = { ...listing('2.0.0'), id: 'ext_new', publishedAt: null, submissionStatus: 'approved', submittedBy: 'user_2' };
  const holder = (over: Row): Row => ({ ...listing('1.0.0'), id: 'ext_old', submittedBy: 'user_1', ...over });
  type Key = { publicKeyPem: string; publisher: string; official: boolean; revoked: boolean };
  const key = (publisher: string, revoked = false): Key => ({ publicKeyPem: 'pem', publisher, official: false, revoked });
  /** A key that exists only in MARKETPLACE_PUBLIC_KEYS: `resolveKey` names it after its id. */
  const envKeys: Record<string, Key> = { key_old: key('key_old'), key_new: key('key_new') };

  /** Selects in order: target row, rows holding the slug, installed copies. */
  function makePublishApp(answers: Row[][], verified: boolean, keys: Record<string, Key> = envKeys, request: Row = body) {
    const verify = vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue(
      verified ? { ok: true, reason: 'ok', isOfficial: false } : { ok: false, reason: 'bad-signature', isOfficial: false },
    );
    vi.spyOn(ExtensionVerifierService.prototype, 'resolveKey').mockImplementation(async (id) => keys[id] ?? null);
    const updates: Row[] = [];
    const locks: unknown[] = [];
    const db = {
      select: () => ({ from: () => ({ where: () => Promise.resolve(answers.shift() ?? []) }) }),
      execute: (query: unknown) => {
        locks.push(query);
        return Promise.resolve([]);
      },
      transaction: (run: (tx: unknown) => unknown) => run(db),
      update: () => ({
        set: (patch: Row) => ({
          where: () => ({
            returning: () => {
              updates.push(patch);
              return Promise.resolve([{ ...target, ...patch }]);
            },
          }),
        }),
      }),
    } as unknown as Database;
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('siteId', 'site_1');
      c.set('db', db);
      c.set('runtime', { cache: undefined } as never);
      c.set('auth', { userId: 'user_2' } as never);
      await next();
    });
    app.route('/marketplace', marketplaceRouter);
    const publish = async () => {
      const res = await app.request(
        '/marketplace/publish',
        { method: 'POST', body: JSON.stringify(request), headers: { 'Content-Type': 'application/json' } },
        // `warn`: an unverified signature does not stop the publish on its own.
        { LUMIBASE_EXT_SIGNATURE_POLICY: 'warn' },
      );
      return { status: res.status, body: (await res.json()) as { errors?: Array<{ code: string }> } };
    };
    return { publish, updates, locks, verify };
  }

  const verifiedAt = new Date('2026-12-01T00:00:00.000Z');

  it('publishes a slug nobody holds, under a lock on the slug', async () => {
    const { publish, updates, locks } = makePublishApp([[target], []], true);
    expect((await publish()).status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(locks).toHaveLength(1);
  });

  it('refuses a slug other than the one the row was submitted under', async () => {
    const { publish, updates, verify } = makePublishApp([[{ ...target, marketplaceSlug: 'something-else' }]], true);
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.errors?.[0]?.code).toBe('SLUG_MISMATCH');
    expect(verify).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('holds a reserved slug to an official signature, whatever the name', async () => {
    const { publish, updates } = makePublishApp(
      [[{ ...target, marketplaceSlug: null }]],
      true,
      envKeys,
      { ...body, marketplaceSlug: 'lumibase-pageview-counter' },
    );
    const res = await publish();
    expect(res.status).toBe(400);
    expect(res.body.errors?.[0]?.code).toBe('RESERVED_NAMESPACE');
    expect(updates).toEqual([]);
  });

  it('refuses a slug held by another publisher key', async () => {
    const { publish, updates } = makePublishApp([[target], [holder({ verifiedAt, publisherKeyId: 'key_old' })]], true);
    const res = await publish();
    expect(res.status).toBe(409);
    expect(res.body.errors?.[0]?.code).toBe('SLUG_TAKEN');
    expect(updates).toEqual([]);
  });

  it('refuses the holder key when the signature did not verify', async () => {
    const { publish, updates } = makePublishApp([[target], [holder({ verifiedAt, publisherKeyId: 'key_new' })]], false);
    expect((await publish()).status).toBe(409);
    expect(updates).toEqual([]);
  });

  it('publishes a new version signed with the holder key', async () => {
    const { publish, updates } = makePublishApp([[target], [holder({ verifiedAt, publisherKeyId: 'key_new' })]], true);
    expect((await publish()).status).toBe(200);
    expect(updates).toHaveLength(1);
  });

  it('accepts a rotated key that exists only in the env map, from the account that holds the slug', async () => {
    const mine = holder({ verifiedAt, publisherKeyId: 'key_old', submittedBy: 'user_2' });
    expect((await makePublishApp([[target], [mine]], true).publish()).status).toBe(200);
    // The same rotation without a signature that verifies proves nothing.
    expect((await makePublishApp([[target], [mine]], false).publish()).status).toBe(409);
  });

  it('accepts a rotated key registered under the same publisher', async () => {
    const keys = { key_old: key('Acme', true), key_new: key('Acme') };
    const { publish } = makePublishApp([[target], [holder({ verifiedAt, publisherKeyId: 'key_old' })]], true, keys);
    expect((await publish()).status).toBe(200);
  });

  it.each([
    ['another publisher', { key_old: key('Acme'), key_new: key('Mallory') }],
    ['a revoked key', { key_old: key('Acme'), key_new: key('Acme', true) }],
    ['no known key', { key_old: key('Acme') }],
  ])('refuses a key registered under %s', async (_label, keys) => {
    const { publish, updates } = makePublishApp([[target], [holder({ verifiedAt, publisherKeyId: 'key_old' })]], true, keys);
    expect((await publish()).status).toBe(409);
    expect(updates).toEqual([]);
  });

  it('falls back to the submitter when the holder was never verified', async () => {
    const other = makePublishApp([[target], [holder({ verifiedAt: null, publisherKeyId: 'key_new', submittedBy: 'user_1' })]], true);
    expect((await other.publish()).status).toBe(409);
    expect(other.updates).toEqual([]);

    const same = makePublishApp([[target], [holder({ verifiedAt: null, publisherKeyId: null, submittedBy: 'user_2' })]], false);
    expect((await same.publish()).status).toBe(200);
  });

  it('does not treat two rows without a submitter as the same publisher', async () => {
    const { publish, updates } = makePublishApp(
      [[{ ...target, submittedBy: null }], [holder({ verifiedAt: null, publisherKeyId: null, submittedBy: null })]],
      false,
    );
    expect((await publish()).status).toBe(409);
    expect(updates).toEqual([]);
  });
});
