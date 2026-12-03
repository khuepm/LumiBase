import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * B160 / #1119 review: the client IP must come from `extractClientIp`
 * (via `c.get('ip')` or `knownClientIp`). Reading `CF-Connecting-IP` or
 * `X-Forwarded-For` directly lets a Docker/Node client write its own IP
 * into audit rows or rate-limit keys. Only the resolver may read them.
 */
const SRC = join(__dirname, '..');
const ALLOWED = new Set(['modules/login-guard/ip-extract.ts']);
const RAW = /header\(\s*['"](cf-connecting-ip|x-forwarded-for)['"]\s*\)/i;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('client IP headers are read only by the resolver', () => {
  it('no source file reads CF-Connecting-IP / X-Forwarded-For directly', () => {
    const offenders = sourceFiles(SRC)
      .map((f) => relative(SRC, f).split('\\').join('/'))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => RAW.test(readFileSync(join(SRC, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
