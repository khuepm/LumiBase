import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Database resolver seam — architecture tripwires (source scans, like
 * `rls-scope.wiring.test.ts`).
 *
 * With a `database` resolver registered, the resolver is the only source of
 * tenant connections. That only holds if nothing else in `apps/cms/src` can
 * reach the runtime's own database behind its back, so:
 *
 *  - only `middleware/db.ts` and the files in RUNTIME_CONNECTION_ALLOWLIST
 *    obtain a connection from the runtime (the list may only shrink; a new
 *    entry needs a reason and review);
 *  - the background entries in that list check the seam before they open the
 *    runtime database.
 */

const CMS_SRC = resolve(__dirname, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__' || name === 'test-utils') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Source without comments, so prose that names a token does not count. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const rel = (file: string) => relative(CMS_SRC, file).split('\\').join('/');

/** Ways to obtain a connection to the runtime's own database. */
const TOKENS = [
  'getConnection(',
  'getSystemConnection(',
  'createCloudflareSystemDb(',
  'createDb(',
  '.connectionString',
  'postgres(',
] as const;
type Token = (typeof TOKENS)[number];

/** Whole-identifier match (`targetConnection(` is not `getConnection(`). */
function hasToken(src: string, token: Token): boolean {
  if (token.startsWith('.')) return src.includes(token);
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_$])${escaped}`).test(src);
}

type Kind = 'request-factory' | 'background-entry' | 'operational' | 'external-source' | 'instance-bootstrap';

const RUNTIME_CONNECTION_ALLOWLIST: Record<string, { kind: Kind; tokens: Token[]; reason: string }> = {
  'middleware/db.ts': {
    kind: 'request-factory',
    tokens: ['getConnection(', 'getSystemConnection(', '.connectionString', 'postgres('],
    reason: 'The request factory. Its runtime branch (resolveSql) refuses when a resolver is registered.',
  },
  'cloudflare-system-db.ts': {
    kind: 'background-entry',
    tokens: ['createCloudflareSystemDb(', 'createDb(', '.connectionString'],
    reason: 'Builds the Workers system db; only called after the seam check in its two callers.',
  },
  'cloudflare.ts': {
    kind: 'background-entry',
    tokens: ['createCloudflareSystemDb('],
    reason: 'scheduled(): sweeps the targets from targets() when registered, the runtime system db otherwise.',
  },
  'cloudflare-queue-common.ts': {
    kind: 'background-entry',
    tokens: ['createCloudflareSystemDb('],
    reason: 'Queue consumers: per-message routing by siteId when registered, the runtime system db otherwise.',
  },
  'serve.ts': {
    kind: 'background-entry',
    tokens: ['getSystemConnection('],
    reason:
      'Node entry. rotatorDb is built only when nothing is registered; with a resolver, workers/cron/queue ' +
      'consumers run per target / per job (node-background.ts). The setup-token startup at boot is instance ' +
      'bootstrap on the runtime system connection.',
  },
  'middleware/instance-bootstrap-db.ts': {
    kind: 'instance-bootstrap',
    tokens: ['getSystemConnection('],
    reason:
      'Setup wizard routes only (/api/v1/setup/*): instance bootstrap on the runtime system connection, the ' +
      'same database the setup-token startup in serve.ts writes. No tenant (so no route) exists during setup, ' +
      'and a tenantless route is refused under fencing. Without a resolver it is withSystemDb().',
  },
  'services/domains/host-lookup.ts': {
    kind: 'background-entry',
    tokens: ['getSystemConnection('],
    reason:
      'Host -> site read-through on a host-cache miss. Reads the runtime database only when no resolver is ' +
      'registered; with one it asks DatabaseResolver.resolveHost, or nothing.',
  },
  'config/db-rls-startup.ts': {
    kind: 'operational',
    tokens: ['getConnection(', 'getSystemConnection('],
    reason: 'Startup role/policy check of the runtime database; reads no tenant data.',
  },
  'routes/health.ts': {
    kind: 'operational',
    tokens: ['getConnection(', 'getSystemConnection('],
    reason: '`SELECT 1` connectivity probe of the runtime database.',
  },
  'modules/ops/diagnostics.ts': {
    kind: 'operational',
    tokens: ['getConnection(', 'getSystemConnection('],
    reason: 'Operator-token diagnostics of the runtime database (roles, policies, migrations).',
  },
  'modules/ops/routes.ts': {
    kind: 'operational',
    tokens: ['getSystemConnection('],
    reason: 'Reads the platform ops-error table on the runtime database.',
  },
  'modules/ops/capture.ts': {
    kind: 'operational',
    tokens: ['getSystemConnection('],
    reason: 'Writes the 5xx capture row to the platform ops-error table on the runtime database.',
  },
  'modules/cdc/connectors/debezium-kafka.ts': {
    kind: 'external-source',
    tokens: ['postgres('],
    reason: 'Connects to the operator-configured CDC source, not to the runtime database.',
  },
  'modules/cdc/connectors/materialized-engine.ts': {
    kind: 'external-source',
    tokens: ['postgres('],
    reason: 'Connects to the operator-configured CDC source, not to the runtime database.',
  },
};

describe('database seam — only allow-listed modules obtain a runtime connection', () => {
  const found = new Map<string, Set<Token>>();
  for (const file of walk(CMS_SRC)) {
    const src = code(file);
    const tokens = TOKENS.filter((t) => hasToken(src, t));
    if (tokens.length > 0) found.set(rel(file), new Set(tokens));
  }

  it('no other file in apps/cms/src obtains a connection from the runtime', () => {
    const unknown = [...found.keys()].filter((f) => !(f in RUNTIME_CONNECTION_ALLOWLIST));
    expect(
      unknown,
      'Get the db from withDb/scopedDbFor/withSystemDb/systemDbFor (request) or the database seam helpers ' +
        '(platform/database.ts); a new operational use needs an entry with a reason.',
    ).toEqual([]);
  });

  it('each allow-listed file uses only its listed tokens', () => {
    for (const [file, tokens] of found) {
      const entry = RUNTIME_CONNECTION_ALLOWLIST[file];
      if (!entry) continue;
      expect([...tokens].filter((t) => !entry.tokens.includes(t)), `${file} uses unlisted tokens`).toEqual([]);
    }
  });

  it('no stale entries (the list may only shrink)', () => {
    expect(Object.keys(RUNTIME_CONNECTION_ALLOWLIST).filter((f) => !found.has(f))).toEqual([]);
  });
});

describe('database seam — instance bootstrap db', () => {
  it('only the setup router uses withInstanceBootstrapDb', () => {
    const users = walk(CMS_SRC)
      .filter((f) => /withInstanceBootstrapDb\(/.test(code(f)))
      .map(rel)
      .filter((f) => f !== 'middleware/instance-bootstrap-db.ts');
    expect(users).toEqual(['modules/setup/routes.ts']);
  });

  it('it is withSystemDb() when nothing is registered', () => {
    const src = code(join(CMS_SRC, 'middleware/instance-bootstrap-db.ts'));
    const i = src.indexOf('if (!databaseSeamEnabled()) return unrouted(c, next)');
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(src.indexOf('getSystemConnection('));
  });
});

describe('database seam — the runtime database is reached only when nothing is registered', () => {
  const before = (src: string, a: string, b: string) => {
    const i = src.indexOf(a);
    const j = src.indexOf(b);
    expect(i, `missing: ${a}`).toBeGreaterThan(-1);
    expect(j, `missing: ${b}`).toBeGreaterThan(-1);
    expect(i, `${a} must come before ${b}`).toBeLessThan(j);
  };

  it('resolveSql refuses first when a resolver is registered', () => {
    const src = code(join(CMS_SRC, 'middleware/db.ts'));
    const body = src.slice(src.indexOf('function resolveSql('));
    before(body, 'if (databaseSeamEnabled())', 'isDevEnv(c)');
    before(body, 'if (databaseSeamEnabled())', 'runtime.database');
  });

  it('withDb / withSystemDb take the registered branch before resolveSql', () => {
    const src = code(join(CMS_SRC, 'middleware/db.ts'));
    for (const name of ['export const withDb', 'export const withSystemDb']) {
      const body = src.slice(src.indexOf(name));
      before(body, 'if (databaseSeamEnabled())', 'resolveSql(c,');
    }
  });

  it('the Workers scheduled handler sweeps targets() before it could open the runtime db', () => {
    const src = code(join(CMS_SRC, 'cloudflare.ts'));
    const body = src.slice(src.indexOf('async scheduled('));
    before(body, 'if (databaseSeamEnabled())', 'createCloudflareSystemDb(env)');
    expect(body).toMatch(/forEachSweepTarget\(/);
  });

  it('the host read-through asks the resolver before it could open the runtime db', () => {
    const src = code(join(CMS_SRC, 'services/domains/host-lookup.ts'));
    before(src, 'if (databaseSeamEnabled())', 'getSystemConnection(');
  });

  it('Workers queue resources route per message before they could open the runtime db', () => {
    const src = code(join(CMS_SRC, 'cloudflare-queue-common.ts'));
    before(src, 'if (databaseSeamEnabled())', 'createCloudflareSystemDb(env)');
    expect(src).toMatch(/siteJobDatabase\(/);
  });

  it('every Workers queue consumer takes its db per message when routed', () => {
    for (const name of ['cloudflare-agent-queue.ts', 'cloudflare-envelope-queue.ts']) {
      expect(code(join(CMS_SRC, name)), name).toMatch(/resources\.db \?\? \(await resources\.dbForSite\(/);
    }
    for (const name of ['cloudflare-flow-queue.ts', 'cloudflare-content-queue.ts']) {
      const src = code(join(CMS_SRC, name));
      expect(src, name).toMatch(/drainSiteJobs\(/);
      expect(src, name).not.toMatch(/\bconst \{[^}]*\bdb\b[^}]*\} = openWorkerQueueResources/);
    }
  });

  it('serve.ts opens rotatorDb only on the unregistered branch, and routes everything through `background`', () => {
    const src = code(join(CMS_SRC, 'serve.ts'));
    const workers = src.slice(src.indexOf('if (runWorkers) {'));
    before(src, 'databaseSeamEnabled()', 'if (runWorkers) {');
    // Registered branch first; the runtime system db is built only in `else`.
    before(workers, 'if (databaseSeam) {', 'background = routedBackgroundDatabase(runtime);');
    before(workers, 'background = routedBackgroundDatabase(runtime);', '} else {');
    before(workers, '} else {', 'const rotatorDb = drizzle(');
    expect(workers.split('getSystemConnection(').length - 1, 'one runtime system db for workers').toBe(1);
    // The "not started" branch is gone: no worker is disabled under a resolver.
    expect(src).not.toContain('runWorkers && !databaseSeam');
    // No worker or cron reaches rotatorDb except through `background`.
    expect(src.match(/\brotatorDb\b/g)).toHaveLength(2);
  });

  it('every serve.ts cron callback sweeps through `background` (per target under a resolver)', () => {
    const src = code(join(CMS_SRC, 'serve.ts'));
    const parts = src.split('leaderLockedCallback(').slice(1);
    expect(parts.length, 'found the cron registrations').toBeGreaterThanOrEqual(14);
    for (const part of parts) {
      const name = /'([^']+)'/.exec(part)?.[1];
      const body = part.slice(0, part.indexOf('lockOpts'));
      expect(body, `${name} must run its work in background.sweep(...)`).toMatch(/await background\.sweep\(async \(db\) =>/);
    }
  });

  it('every serve.ts queue consumer is registered through `background` (per job under a resolver)', () => {
    const src = code(join(CMS_SRC, 'serve.ts'));
    const registrations = [...src.matchAll(/\bregister\w+(?:Worker|Poller)\(/g)];
    expect(registrations.length, 'found the consumer registrations').toBeGreaterThanOrEqual(11);
    for (const m of registrations) {
      const head = src.slice(Math.max(0, m.index! - 160), m.index);
      expect(head, `${m[0]} must be inside background.consumeSiteJobs/consumeSweepJobs`).toMatch(
        /background\.consume(?:Site|Sweep)Jobs\([^;]*$/,
      );
    }
  });

  it('serve.ts lets the resolver release its connections on shutdown', () => {
    const src = code(join(CMS_SRC, 'serve.ts'));
    const shutdown = src.slice(src.indexOf("process.on('SIGTERM'"));
    expect(shutdown).toMatch(/closeDatabaseResolver\(\)/);
  });
});
