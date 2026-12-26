import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Background work always uses the primary (#930, ADR-872).
 *
 * A worker that read from a replica would act on old rows: publish twice, miss
 * an erasure, skip an event. The types already keep `ReadDatabase` out of code
 * that takes a `Database`; this scan covers the other way in, a file that asks
 * for the read connection itself.
 */
const SRC = join(__dirname, '..');
const REPLICA = /\breadDb\b|getReadConnection|readReplicaSql|HYPERDRIVE_READ\b|toReadDatabase/;

/** Every non-test file that may name the replica. Adding one needs a reason. */
const ALLOWED: Record<string, string> = {
  'env.ts': 'declares the bindings and the request variable',
  'middleware/db.ts': 'builds the replica db of a request',
  'middleware/rls.ts': 'asserts its site scope',
  'modules/ops/diagnostics.ts': 'reports it to the operator',
  'services/read-database.ts': 'the select-only type',
  'services/read-routing.ts': 'decides per request whether the replica may serve an item read',
  'services/item-service.ts': 'selects the item rows of list and detail from it',
  'routes/items.ts': 'passes it from the routing to the two read handlers',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== '__tests__' && entry !== 'test-utils') walk(full, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

const sources = walk(SRC).map((file) => ({
  rel: relative(SRC, file).split(sep).join('/'),
  code: readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''),
}));

/** Process, queue and cron entry points: each builds the db its jobs run on. */
const entryPoints = sources.filter(
  (s) =>
    /^(serve|node|node-autostart|cloudflare[\w-]*)\.ts$/.test(s.rel) ||
    s.rel === 'platform/database.ts' ||
    /(worker|scheduler|sweep|cron|-job|dispatcher|rotator)[\w-]*\.ts$/.test(s.rel),
);

describe('background work resolves the primary (#930)', () => {
  it('finds the entry points, so the checks below are not vacuous', () => {
    const names = entryPoints.map((s) => s.rel);
    for (const known of ['serve.ts', 'cloudflare.ts', 'cloudflare-queue.ts', 'cloudflare-system-db.ts', 'platform/database.ts']) {
      expect(names).toContain(known);
    }
    expect(names.length).toBeGreaterThan(20);
  });

  it('no worker, cron or queue file names the read replica', () => {
    expect(entryPoints.filter((s) => REPLICA.test(s.code)).map((s) => s.rel)).toEqual([]);
  });

  it('only the listed files name it at all', () => {
    expect(sources.filter((s) => REPLICA.test(s.code)).map((s) => s.rel).sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  it('the db of Node workers and of Workers queue and cron handlers is the system connection', () => {
    const code = (rel: string) => sources.find((s) => s.rel === rel)!.code;
    expect(code('serve.ts')).toMatch(/const rotatorDb = drizzle\(runtime\.database\.getSystemConnection\(\)/);
    expect(code('cloudflare-system-db.ts')).toMatch(/HYPERDRIVE_SYSTEM/);
  });

  it('a route handler uses the replica only for a GET (#928)', () => {
    let uses = 0;
    for (const { rel, code } of sources) {
      for (const match of code.matchAll(/\bserveItemRead\(/g)) {
        if (rel === 'services/read-routing.ts') continue;
        uses += 1;
        const handlers = [...code.slice(0, match.index).matchAll(/\w+\.(get|post|put|patch|delete|all|on|use)\(\s*['"`]/g)];
        expect(handlers.at(-1)?.[1], `${rel}: serveItemRead() outside a GET handler`).toBe('get');
      }
    }
    expect(uses).toBe(2);
  });
});
