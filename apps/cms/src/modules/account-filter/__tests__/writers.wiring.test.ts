import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A membership written without telling the account filter reads as "no account"
 * until the hourly sweep (#1183). This lists every file that creates one and
 * where its request path calls `noteRequestMembers`; a new writer fails here
 * until it is wired up and added.
 */
const SRC = resolve(__dirname, '../../..');

const WRITERS: Record<string, string[] | 'new-site'> = {
  'modules/email-identity/invite.ts': ['routes/users.ts', 'routes/mcp.ts', 'routes/ai.ts'],
  'modules/email-identity/scim-provision.ts': ['routes/scim.ts'],
  'modules/members/portal.ts': ['modules/members/portal-routes.ts'],
  'modules/social-auth/identity-service.ts': ['modules/social-auth/routes.ts'],
  'modules/anonymous-auth/service.ts': ['modules/anonymous-auth/routes.ts'],
  'services/site-membership-removal.ts': ['modules/external-auth/adapter.ts', 'modules/social-auth/routes.ts'],
  'routes/auth.ts': ['routes/auth.ts'],
  // Identity service (#1241): a host provisions an end user of the site's pool.
  'platform/identity/index.ts': ['platform/identity/index.ts'],
  // Role assignment, access import and SCIM Groups only touch existing
  // members: joining a site needs the owner's consent (GHSA-hvhg-5rfv-j5f5).
  // A site being created has no filter yet; its first build reads these rows.
  'modules/setup/service.ts': 'new-site',
  'services/site-provisioning.ts': 'new-site',
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('account filter writers', () => {
  it('covers every file that inserts into user_sites', () => {
    const found = sources(SRC)
      .filter((path) => /\.insert\(\s*(schema\.)?userSites\s*\)|INSERT INTO (\$\{userSites\}|lumibase_user_sites)/i.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path))
      .sort();
    expect(found).toEqual(Object.keys(WRITERS).sort());
  });

  it.each(Object.entries(WRITERS).filter((entry): entry is [string, string[]] => entry[1] !== 'new-site'))(
    '%s reports new members',
    (_writer, callers) => {
      for (const caller of callers) expect(readFileSync(join(SRC, caller), 'utf8')).toMatch(/noteRequestMembers\(c,/);
    },
  );
});
