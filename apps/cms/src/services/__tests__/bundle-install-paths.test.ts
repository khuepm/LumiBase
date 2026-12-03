import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '@lumibase/database';
import type { AppEnv, Bindings } from '../../env';
import { marketplaceRouter } from '../../routes/marketplace';
import { ExtensionVerifierService, type VerifyByMetadataResult } from '../extension-verifier';
import { ExtensionsService } from '../extensions-service';
import { PermissionService } from '../permission-service';
import { reconcileOfficialExtensions } from '../official-extension-reconciler';
import type { MagicContext } from '../permission-dsl';

/**
 * #647 — every install-time path re-verifies the bundle and refuses on a
 * bundle-level failure (download refused, digest ≠ published) regardless of
 * the signature policy; a digest mismatch stamps the published listing.
 */

afterEach(() => vi.restoreAllMocks());

const SITE = 'site-647';
const at = new Date('2026-11-01T00:00:00.000Z');
const source = {
  id: 'listing-1', siteId: null, key: null, name: 'acme-hits', version: '1.0.0', type: 'hook', enabled: false,
  bundleUrl: 'https://cdn.example.com/acme-hits/1.0.0.js', manifest: {}, capabilities: [], installedBy: null, installedAt: at,
  signature: 'c2ln', signatureAlg: 'ed25519', publisherKeyId: 'acme-1', publisher: 'Acme', marketplaceSlug: 'acme-hits',
  publishedAt: at, bundleSha256: 'a'.repeat(64), downloadCount: 0, submissionStatus: null, submittedBy: null,
  isOfficial: false, autoInstall: false, enabledByDefault: false, verifiedAt: at, integrityFailedAt: null,
};

const DIGEST: VerifyByMetadataResult = {
  ok: false, reason: 'hash-mismatch', isOfficial: false, code: 'BUNDLE_DIGEST_MISMATCH', status: 409,
  detail: 'The bundle served at bundleUrl is not the bundle that was published (SHA-256 differs).',
};
const DOWN: VerifyByMetadataResult = {
  ok: false, reason: 'fetch-failed', isOfficial: false, code: 'BUNDLE_UNREACHABLE', status: 502, detail: 'Bundle host could not be reached.',
};
const TOO_BIG: VerifyByMetadataResult = {
  ok: false, reason: 'fetch-failed', isOfficial: false, code: 'BUNDLE_TOO_LARGE', status: 413, detail: 'Bundle is larger than 5242880 bytes.',
};

function allow() {
  return vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (collection, action) => ({
    collection, action, rule: null, fields: ['*'], presets: {}, validation: {}, sources: [],
  }));
}

/** Records inserts and update `.set()` payloads; selects answer with `rows`. */
function recordingDb(rows: unknown[]) {
  const inserts: unknown[] = [];
  const sets: unknown[] = [];
  const where = () => Object.assign(Promise.resolve(rows), { limit: async () => rows });
  const db = {
    select: () => ({ from: () => ({ where }) }),
    insert: () => ({
      values: (v: unknown) => {
        inserts.push(v);
        const r = [{ id: 'installed-1', ...(v as object) }];
        return Object.assign(Promise.resolve(r), { returning: async () => r });
      },
    }),
    update: () => ({
      set: (v: unknown) => {
        sets.push(v);
        return { where: () => Object.assign(Promise.resolve([]), { returning: async () => [] }) };
      },
    }),
  } as unknown as Database;
  return { db, inserts, sets };
}

function app(db: Database, env: Partial<Bindings> = {}) {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('db', db);
    c.set('siteId', SITE);
    c.set('requestId', 'req_647');
    c.set('runtime', { cache: undefined } as never);
    c.set('auth', { userId: 'admin-1', roles: [] } as never);
    await next();
  });
  a.route('/api/v1/marketplace', marketplaceRouter);
  return (path: string) => a.request(path, { method: 'POST' }, env as Bindings);
}

describe('POST /marketplace/extensions/:slug/install', () => {
  it('bundle swapped after publish → 409 BUNDLE_DIGEST_MISMATCH, no install row, listing stamped', async () => {
    allow();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue(DIGEST);
    const { db, inserts, sets } = recordingDb([source]);
    const res = await app(db)('/api/v1/marketplace/extensions/acme-hits/install');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('BUNDLE_DIGEST_MISMATCH');
    expect(inserts).toEqual([]);
    expect(sets).toEqual([{ integrityFailedAt: expect.any(Date) }]);
  });

  it('host down → 502 BUNDLE_UNREACHABLE, no install row, listing NOT stamped — even under policy=warn', async () => {
    allow();
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue(DOWN);
    const { db, inserts, sets } = recordingDb([source]);
    const res = await app(db, { LUMIBASE_EXT_SIGNATURE_POLICY: 'warn' })('/api/v1/marketplace/extensions/acme-hits/install');
    expect(res.status).toBe(502);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('BUNDLE_UNREACHABLE');
    expect(inserts).toEqual([]);
    expect(sets).toEqual([]);
  });

  it('oversized bundle → 413 BUNDLE_TOO_LARGE', async () => {
    allow();
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue(TOO_BIG);
    const { db, inserts } = recordingDb([source]);
    const res = await app(db)('/api/v1/marketplace/extensions/acme-hits/install');
    expect(res.status).toBe(413);
    expect(inserts).toEqual([]);
  });

  it('a verified bundle installs (201)', async () => {
    allow();
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue({ ok: true, reason: 'ok', isOfficial: false });
    const { db, inserts, sets } = recordingDb([source]);
    const res = await app(db)('/api/v1/marketplace/extensions/acme-hits/install');
    expect(res.status).toBe(201);
    expect(inserts).toHaveLength(1);
    expect(sets).toEqual([]);
  });
});

describe('enable (enabled=true) re-verifies the installed bundle', () => {
  const ctx: MagicContext = { siteId: SITE, userId: 'admin-1', roleId: null, user: null, ip: null, headers: {}, apiKey: null };
  const installed = { ...source, id: 'ext-a', siteId: SITE, enabled: false, capabilities: [] };

  it('refuses to enable when the bundle no longer matches its digest — under every policy', async () => {
    for (const policy of ['require', 'warn']) {
      allow();
      const verify = vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue(DIGEST);
      const { db, sets } = recordingDb([installed]);
      const service = new ExtensionsService({ db, siteId: SITE, permissionCtx: ctx, env: { LUMIBASE_ENV: 'production', LUMIBASE_EXT_SIGNATURE_POLICY: policy } as Bindings });
      await expect(service.updateExtension('ext-a', { enabled: true })).rejects.toMatchObject({ code: 'BUNDLE_DIGEST_MISMATCH', status: 409 });
      expect(verify).toHaveBeenCalledWith('acme-hits', expect.objectContaining({ bundleUrl: installed.bundleUrl, bundleSha256: installed.bundleSha256 }));
      expect(sets).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('refuses to enable on a bad signature under the default policy', async () => {
    allow();
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue({ ok: false, reason: 'revoked-key', isOfficial: false });
    const { db, sets } = recordingDb([installed]);
    const service = new ExtensionsService({ db, siteId: SITE, permissionCtx: ctx });
    await expect(service.updateExtension('ext-a', { enabled: true })).rejects.toMatchObject({ code: 'SIGNATURE_REQUIRED' });
    expect(sets).toEqual([]);
  });

  it('enables a verified bundle and refreshes verifiedAt', async () => {
    allow();
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue({ ok: true, reason: 'ok', isOfficial: false });
    const { db, sets } = recordingDb([installed]);
    const service = new ExtensionsService({ db, siteId: SITE, permissionCtx: ctx });
    await service.updateExtension('ext-a', { enabled: true }).catch(() => undefined);
    expect(sets[0]).toMatchObject({ enabled: true, verifiedAt: expect.any(Date) });
  });

  it('disabling does not download anything', async () => {
    allow();
    const verify = vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata');
    const { db } = recordingDb([{ ...installed, enabled: true }]);
    const service = new ExtensionsService({ db, siteId: SITE, permissionCtx: ctx });
    await service.updateExtension('ext-a', { enabled: false }).catch(() => undefined);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('official auto-install reconciler', () => {
  it('skips and stamps a listing whose bundle no longer matches its digest', async () => {
    vi.spyOn(ExtensionVerifierService.prototype, 'verifyByMetadata').mockResolvedValue(DIGEST);
    const official = { ...source, id: 'listing-official', name: 'lumibase-pageview-counter', marketplaceSlug: 'lumibase-pageview-counter' };
    let call = 0;
    const inserts: unknown[] = [];
    const sets: unknown[] = [];
    const db = {
      // 1st select: "already installed?" → none; 2nd: the published source rows.
      select: () => ({
        from: () => ({
          where: () => {
            call += 1;
            const rows = call === 1 ? [] : [official];
            return Object.assign(Promise.resolve(rows), { limit: async () => rows });
          },
        }),
      }),
      insert: () => ({ values: (v: unknown) => { inserts.push(v); return Promise.resolve(); } }),
      update: () => ({ set: (v: unknown) => { sets.push(v); return { where: async () => [] }; } }),
    } as unknown as Database;
    const log = { log: vi.fn(), error: vi.fn() };
    const result = await reconcileOfficialExtensions(db, {} as Bindings, SITE, log);
    expect(result.installed).toBe(0);
    expect(inserts).toEqual([]);
    expect(sets).toEqual([{ integrityFailedAt: expect.any(Date) }]);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('BUNDLE_DIGEST_MISMATCH'));
  });
});
