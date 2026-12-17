import { describe, expect, it, vi } from 'vitest';
import { DomainCreateSchema } from '@lumibase/contracts/schemas';
import { siteDomains, type Database } from '@lumibase/database';
import { createMiniDb } from '../../../test-utils/mini-drizzle-db';
import { lookupActiveDomainSite } from '../host-lookup';
import { isPlatformHost, isPlausibleHostname } from '../platform-hosts';

const env = { LUMIBASE_PUBLIC_URL: 'https://cms.acme.com', LUMIBASE_STUDIO_URL: 'https://studio.acme.com/admin' };

describe('platform hosts', () => {
  it.each(['api.lumibase.dev', 'STUDIO.lumibase.dev', 'docs.lumibase.dev', 'lumibase.dev', 'www.lumibase.dev.', 'cms.acme.com', 'studio.acme.com'])(
    '%s is a platform host',
    (host) => expect(isPlatformHost(host, env)).toBe(true),
  );

  it.each(['wordai.lumibase.dev', 'api.wordai.lumibase.dev', 'blog.acme.com', 'apilumibase.dev'])('%s is not', (host) => {
    expect(isPlatformHost(host, env)).toBe(false);
  });

  it('follows a custom free suffix', () => {
    expect(isPlatformHost('api.sites.example.org', { LUMIBASE_FREE_DOMAIN_SUFFIX: 'sites.example.org' })).toBe(true);
    expect(isPlatformHost('acme.sites.example.org', { LUMIBASE_FREE_DOMAIN_SUFFIX: 'sites.example.org' })).toBe(false);
  });

  it('only hostnames are plausible', () => {
    expect(isPlausibleHostname('wordai.lumibase.dev')).toBe(true);
    expect(isPlausibleHostname('localhost')).toBe(false);
    expect(isPlausibleHostname('a b.com')).toBe(false);
    expect(isPlausibleHostname(`${'a'.repeat(250)}.com`)).toBe(false);
  });

  it('a reserved label cannot be claimed as a free subdomain', () => {
    expect(DomainCreateSchema.safeParse({ kind: 'subdomain', hostname: 'api' }).success).toBe(false);
    expect(DomainCreateSchema.safeParse({ kind: 'subdomain', hostname: 'Studio' }).success).toBe(false);
    expect(DomainCreateSchema.safeParse({ kind: 'subdomain', hostname: 'wordai' }).success).toBe(true);
  });

  it('the domain lookup never answers for a platform host or a non-hostname', async () => {
    const mini = createMiniDb();
    mini.seed(siteDomains, [
      { siteId: 'old', hostname: 'api.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: false, verification: {} },
      { siteId: 'wordai', hostname: 'wordai.lumibase.dev', kind: 'subdomain', status: 'active', isPrimary: true, verification: {} },
    ]);
    const db = mini.db as Database;
    const select = vi.spyOn(db, 'select');
    expect(await lookupActiveDomainSite(db, 'api.lumibase.dev')).toBeNull();
    expect(await lookupActiveDomainSite(db, 'not a host')).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(await lookupActiveDomainSite(db, 'WordAI.lumibase.dev')).toBe('wordai');
  });
});
