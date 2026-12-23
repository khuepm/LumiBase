import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every `AISecureHarness` the CMS builds is given the deployment env
 * (security hardening, agent write budgets).
 *
 * The harness reads its write ceilings (`AGENT_MAX_WRITES_PER_MINUTE`,
 * `AGENT_SITE_MAX_WRITES_PER_MINUTE`) from `config.env` and falls back to
 * `process.env`. On Cloudflare Workers the bindings are not in `process.env`,
 * so a construction without `env` silently ignores an operator's lowered
 * ceiling and runs at the default. Static on purpose: a new construction site
 * that forgets `env` fails here, not in production.
 */
const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

/** The argument text of the call whose `(` is at `open`, by paren balance. */
function callArguments(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return source.slice(open + 1);
}

/** Top-level `key: value` entries of an object literal argument (nested objects skipped). */
function topLevelEntries(args: string): Array<{ key: string; value: string }> {
  const body = args
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .trim()
    .replace(/^\{/, '')
    .replace(/\}$/, '');
  const keys: string[] = [];
  let depth = 0;
  let token = '';
  for (const ch of body) {
    if ('({['.includes(ch)) depth += 1;
    if (')}]'.includes(ch)) depth -= 1;
    if (depth === 0 && ch === ',') {
      keys.push(token);
      token = '';
    } else {
      token += ch;
    }
  }
  keys.push(token);
  return keys
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (/^\.\.\./.test(entry)) return { key: entry, value: entry };
      const colon = entry.indexOf(':');
      // Shorthand (`env`) is its own value.
      if (colon < 0) return { key: entry, value: entry };
      return { key: entry.slice(0, colon).trim(), value: entry.slice(colon + 1).trim() };
    });
}

/**
 * Why an `env` value is not a real env record, or null when it is. `env:
 * undefined` satisfies a key check but hands the harness nothing; so does a
 * bare read of the flow run's optional `processEnv`, which is absent whenever
 * a caller of the flow runner omits it (the webhook trigger, `runFlow`
 * skill). Such a read needs a fallback.
 */
function unrealEnv(value: string): string | null {
  const bare = value.replace(/\s+as\s+[^]*$/, '').trim();
  if (/^(undefined|void\s+0|null)$/.test(bare)) return `literal ${bare}`;
  if (/(\[\s*['"]processEnv['"]\s*\]|\.processEnv\b)/.test(value) && !value.includes('??')) {
    return 'optional processEnv read without a fallback';
  }
  return null;
}

describe('AISecureHarness construction passes the deployment env', () => {
  const sites = sourceFiles(SRC).flatMap((file) => {
    const source = readFileSync(file, 'utf8');
    const found: Array<{ where: string; keys: string[]; env: string | undefined }> = [];
    const pattern = /new AISecureHarness\(/g;
    for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
      const open = match.index + match[0].length - 1;
      const line = source.slice(0, match.index).split('\n').length;
      const entries = topLevelEntries(callArguments(source, open));
      found.push({
        where: `${relative(SRC, file)}:${line}`,
        keys: entries.map((entry) => entry.key),
        env: entries.find((entry) => entry.key === 'env')?.value,
      });
    }
    return found;
  });

  it('finds the construction sites (the scan itself works)', () => {
    expect(sites.length).toBeGreaterThanOrEqual(8);
    expect(sites.map((s) => s.where.split(':')[0])).toEqual(expect.arrayContaining([
      'routes/ai.ts', 'routes/mcp.ts', 'services/agent-run-worker.ts',
      'services/ai-chat-run-worker.ts', 'services/ai-automation-ops.ts',
    ]));
  });

  it('every `new AISecureHarness({...})` has an `env` key', () => {
    const missing = sites.filter((site) => !site.keys.includes('env')).map((site) => site.where);
    expect(missing).toEqual([]);
  });

  it('the `env` value is a real record, not `undefined` or a bare optional read', () => {
    const unreal = sites
      .map((site) => ({ where: site.where, why: site.env === undefined ? null : unrealEnv(site.env) }))
      .filter((site) => site.why !== null)
      .map((site) => `${site.where} (${site.why})`);
    expect(unreal).toEqual([]);
  });

  it('the value check rejects the shapes it is meant to', () => {
    expect(unrealEnv('undefined')).not.toBeNull();
    expect(unrealEnv('void 0')).not.toBeNull();
    expect(unrealEnv("env['processEnv'] as Record<string, unknown> | undefined")).not.toBeNull();
    expect(unrealEnv('ctx.env.processEnv')).not.toBeNull();
    expect(unrealEnv('c.env as unknown as Record<string, unknown>')).toBeNull();
    expect(unrealEnv('env')).toBeNull();
  });
});
