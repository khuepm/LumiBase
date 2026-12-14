import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `site_domains` reads must filter on the site (CLAUDE.md rule 2), except
 * where the query exists to find the site. Each exception is listed here with
 * its reason; the list may only shrink, and an entry that no longer matches a
 * read fails the scan.
 */
const CMS_SRC = resolve(__dirname, '..');

const ALLOWED: Record<string, string> = {
  'services/domains/host-lookup.ts':
    'Host → site lookup for routing: it produces the site id, so it has none to filter on. '
    + 'Reads through systemDbFor(c), returns only siteId, and skips platform hosts.',
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : files(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe('site_domains reads are site-scoped', () => {
  const reads = files(CMS_SRC).flatMap((path) => {
    const src = readFileSync(path, 'utf8');
    const out: { file: string; scoped: boolean }[] = [];
    for (const match of src.matchAll(/\.from\(siteDomains\)/g)) {
      // The statement's filter follows the `from` within a few lines.
      const tail = src.slice(match.index, match.index + 400).split(/;\s*\n/)[0] ?? '';
      out.push({ file: relative(CMS_SRC, path), scoped: /siteDomains\.siteId|scopeSite\(siteDomains/.test(tail) });
    }
    return out;
  });

  it('every unscoped read is an allowed exception', () => {
    const unscoped = reads.filter((r) => !r.scoped && !(r.file in ALLOWED)).map((r) => r.file);
    expect(unscoped).toEqual([]);
  });

  it('every allowed exception still matches an unscoped read', () => {
    for (const file of Object.keys(ALLOWED)) {
      expect(reads.some((r) => r.file === file && !r.scoped), file).toBe(true);
    }
  });
});
