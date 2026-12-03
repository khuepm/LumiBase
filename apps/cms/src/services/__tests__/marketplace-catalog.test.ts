import { describe, expect, it } from 'vitest';
import {
  SEMVER_RE,
  compareSemver,
  groupListings,
  isHttpsUrl,
  isListable,
  isPrerelease,
  pickLatestVersion,
  publicManifest,
  toCatalogExtension,
  type ExtensionRow,
} from '../marketplace-catalog';

describe('marketplace SemVer (#644)', () => {
  it('orders by SemVer precedence, prereleases below their release', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.10.0',
      '2.0.0',
    ];
    for (let i = 1; i < ordered.length; i++) {
      expect(compareSemver(ordered[i]!, ordered[i - 1]!), `${ordered[i]} > ${ordered[i - 1]}`).toBe(1);
      expect(compareSemver(ordered[i - 1]!, ordered[i]!)).toBe(-1);
    }
    expect(compareSemver('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
  });

  it('the old split(".") compare treated 1.1.0-rc.1 as 1.1.0 — no longer', () => {
    expect(compareSemver('1.1.0-rc.1', '1.1.0')).toBe(-1);
    expect(isPrerelease('1.1.0-rc.1')).toBe(true);
    expect(isPrerelease('1.1.0')).toBe(false);
    expect(isPrerelease('1.1.0+build')).toBe(false);
  });

  it('validates SemVer strictly', () => {
    for (const ok of ['0.0.1', '1.2.3-rc.1', '1.2.3+sha.abc', '10.20.30-alpha.1+b']) expect(SEMVER_RE.test(ok), ok).toBe(true);
    for (const bad of ['1.0', 'v1.0.0', '01.0.0', '1.0.0-', '1.0.0-01']) expect(SEMVER_RE.test(bad), bad).toBe(false);
  });

  it('pickLatestVersion: highest stable wins over a higher prerelease; prerelease only when alone', () => {
    const v = (version: string) => ({ version });
    expect(pickLatestVersion([v('1.0.0'), v('2.0.0-rc.1'), v('1.0.1')])!.version).toBe('1.0.1');
    expect(pickLatestVersion([v('2.0.0'), v('1.0.1')])!.version).toBe('2.0.0');
    expect(pickLatestVersion([v('0.1.0-alpha.2'), v('0.1.0-alpha.10')])!.version).toBe('0.1.0-alpha.10');
    expect(pickLatestVersion([])).toBeUndefined();
  });
});

const at = new Date('2026-06-01T00:00:00.000Z');

function row(overrides: Partial<ExtensionRow>): ExtensionRow {
  return {
    id: 'ext',
    siteId: null,
    key: null,
    name: 'Pkg',
    version: '1.0.0',
    type: 'hook',
    enabled: false,
    bundleUrl: 'https://cdn.example.com/pkg.js',
    manifest: {},
    capabilities: [],
    installedBy: null,
    installedAt: at,
    signature: null,
    signatureAlg: null,
    publisherKeyId: null,
    publisher: 'Acme',
    marketplaceSlug: 'pkg',
    publishedAt: at,
    bundleSha256: null,
    downloadCount: 0,
    submissionStatus: null,
    submittedBy: null,
    isOfficial: false,
    autoInstall: false,
    enabledByDefault: false,
    verifiedAt: null,
    yankedAt: null,
    yankedReason: null,
    unpublishedAt: null,
    deprecated: null,
    integrityFailedAt: null,
    ...overrides,
  };
}

describe('catalog projection', () => {
  it('groups versions per slug, newest first, and sums downloads across versions', () => {
    const [listing] = groupListings([
      row({ id: 'a', version: '1.0.0', downloadCount: 3 }),
      row({ id: 'c', version: '1.1.0-rc.1', downloadCount: 1 }),
      row({ id: 'b', version: '1.0.1', downloadCount: 2, publishedAt: new Date('2026-07-01T00:00:00.000Z') }),
    ]);
    const ext = toCatalogExtension(listing!);
    expect(ext.latestVersion).toBe('1.0.1');
    expect(ext.id).toBe('b');
    expect(ext.versions.map((v) => v.version)).toEqual(['1.1.0-rc.1', '1.0.1', '1.0.0']);
    expect(ext.totalDownloads).toBe(6);
  });

  it('never carries internal columns', () => {
    const [listing] = groupListings([row({ submittedBy: 'user_secret', installedBy: 'user_x', capabilities: ['db:write'] })]);
    const ext = toCatalogExtension(listing!) as Record<string, unknown>;
    for (const key of ['submittedBy', 'installedBy', 'siteId', 'submissionStatus', 'capabilities', 'hasVoted']) {
      expect(ext, key).not.toHaveProperty(key);
    }
    expect(JSON.stringify(ext)).not.toContain('user_secret');
  });

  it('isListable: only global, published, non-pending/rejected rows', () => {
    expect(isListable(row({}))).toBe(true);
    expect(isListable(row({ submissionStatus: 'approved' }))).toBe(true);
    expect(isListable(row({ submissionStatus: 'pending' }))).toBe(false);
    expect(isListable(row({ submissionStatus: 'rejected' }))).toBe(false);
    expect(isListable(row({ publishedAt: null }))).toBe(false);
    expect(isListable(row({ siteId: 'site_a' }))).toBe(false);
  });
});

describe('lifecycle visibility (#646)', () => {
  it('isListable hides yanked versions and unpublished listings', () => {
    expect(isListable(row({}))).toBe(true);
    expect(isListable(row({ yankedAt: at }))).toBe(false);
    expect(isListable(row({ unpublishedAt: at }))).toBe(false);
  });

  it('latest is recomputed from the remaining versions after a yank', () => {
    const rows = [row({ id: 'a', version: '1.0.0' }), row({ id: 'b', version: '2.0.0', yankedAt: at })];
    expect(pickLatestVersion(rows.filter(isListable))!.version).toBe('1.0.0');
    expect(pickLatestVersion([rows[1]!].filter(isListable))).toBeUndefined();
  });

  it('projects the deprecation notice (column over manifest, malformed ignored)', () => {
    const dep = { since: '2026-01-01T00:00:00.000Z', message: 'Use other', replacedBy: 'other' };
    const [l] = groupListings([row({ deprecated: dep })]);
    expect(toCatalogExtension(l!).deprecated).toEqual(dep);
    const [m] = groupListings([row({ manifest: { marketplace: { deprecated: { since: 's', message: 'm' } } } })]);
    expect(toCatalogExtension(m!).deprecated).toEqual({ since: 's', message: 'm' });
    const [bad] = groupListings([row({ deprecated: { message: '' } })]);
    expect(toCatalogExtension(bad!).deprecated).toBeNull();
  });
});

describe('catalog trust + exposure (#644/#645 review)', () => {
  it('verified only from verifiedAt or isOfficial — signature fields alone are not proof', () => {
    const signedOnly = { signature: 'sig', publisherKeyId: 'k', bundleSha256: 'a'.repeat(64) };
    const project = (o: Partial<ExtensionRow>) => toCatalogExtension(groupListings([row(o)])[0]!);
    expect(project({ ...signedOnly, verifiedAt: null, isOfficial: false }).verified).toBe(false);
    expect(project({ ...signedOnly, verifiedAt: new Date() }).verified).toBe(true);
    expect(project({ isOfficial: true }).verified).toBe(true);
  });

  it('publicManifest keeps allowlisted string fields only', () => {
    expect(
      publicManifest({
        name: 'X',
        version: 1,
        capabilities: ['db:write'],
        extra: { nested: true },
        marketplace: { description: 'd', tags: ['a', 3, ' b '], readme: 'r', pricing: { p: 1 }, other: 'o' },
      }),
    ).toEqual({ name: 'X', marketplace: { description: 'd', tags: ['a', 'b'] } });
    expect(publicManifest(null)).toEqual({});
    expect(publicManifest(['x'])).toEqual({});
  });

  it('the authenticated projection keeps the full manifest; the public one does not', () => {
    const manifest = { capabilities: ['db:write'], marketplace: { description: 'd' } };
    const [listing] = groupListings([row({ manifest })]);
    expect(toCatalogExtension(listing!).manifest).toEqual(manifest);
    expect(toCatalogExtension(listing!, { manifest: 'public' }).manifest).toEqual({ marketplace: { description: 'd' } });
  });

  it('isHttpsUrl accepts https only', () => {
    expect(isHttpsUrl('https://cdn.example.com/a.js')).toBe(true);
    for (const bad of ['http://cdn.example.com/a.js', 'javascript:alert(1)', 'file:///etc/passwd', 'data:,x', 'not a url', '']) {
      expect(isHttpsUrl(bad), bad).toBe(false);
    }
  });
});
