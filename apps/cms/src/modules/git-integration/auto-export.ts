/**
 * Opt-in auto-export after a schema change (#349).
 *
 * Mounted in front of the schema write routers (`/collections`, `/relations`).
 * After a successful write it schedules — detached from the response — an
 * export for every connected integration of the site whose `sync_config`
 * sets `autoExport: true`, provided the `git-sync` role's grant for `git:pr`
 * is at least L1 (PROPOSE). The export opens a *draft* PR (or updates the open
 * sync PR); it never pushes to the default branch, and the merge stays a human
 * decision. Failures are logged and audited, never surfaced to the schema
 * write that triggered them.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { and, eq } from 'drizzle-orm';
import { gitIntegrations, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { runDetached } from '../../lib/detached';
import { AuditLogger } from '../audit/logger';
import { gitSyncMayOpenPullRequest } from './autonomy';
import { getGitConfig } from './config';
import { runGitOpsExport } from './gitops-export-runner';
import { getProvider } from './providers/factory';
import type { GitHubAppConfig } from './providers/app-token';
import type { GitProvider } from './providers/types';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOCK_TTL_SECONDS = 60;

export function gitopsAutoExport(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    if (READ_METHODS.has(c.req.method)) return;
    // `POST /collections/diff` is a read (dry run), not a schema change.
    if (c.req.path.endsWith('/diff')) return;
    if (c.res.status < 200 || c.res.status >= 300) return;
    const siteId = c.get('siteId');
    if (!siteId) return;
    runDetached(
      c,
      autoExportForSite(depsFromContext(c, siteId)).catch((err: unknown) => {
        console.warn('[gitops-auto-export] failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      }),
    );
  };
}

export interface AutoExportDeps {
  db: Database;
  cache: CacheProvider;
  siteId: string;
  encryptionKey: string | undefined;
  githubApp?: GitHubAppConfig;
  requestId?: string | null;
  /** Injected in tests; defaults to the real provider factory. */
  resolveProvider?: (row: typeof gitIntegrations.$inferSelect) => Promise<GitProvider>;
}

function depsFromContext(c: Context<AppEnv>, siteId: string): AutoExportDeps {
  const cfg = getGitConfig(c);
  return {
    db: c.get('db'),
    cache: c.get('runtime').cache,
    siteId,
    encryptionKey: cfg.encryptionKey,
    githubApp: cfg.githubApp,
    requestId: c.get('requestId') ?? null,
  };
}

/** Returns how many integrations were exported (0 when gated off). */
export async function autoExportForSite(deps: AutoExportDeps): Promise<number> {
  const { db, cache, siteId, encryptionKey } = deps;
  if (!encryptionKey) return 0;
  const rows = await db
    .select()
    .from(gitIntegrations)
    .where(and(eq(gitIntegrations.siteId, siteId), eq(gitIntegrations.status, 'connected')));
  const targets = rows.filter(
    (r) => (r.syncConfig as Record<string, unknown> | null)?.['autoExport'] === true,
  );
  if (targets.length === 0) return 0;
  if (!(await gitSyncMayOpenPullRequest(db, siteId))) return 0;

  const resolveProvider =
    deps.resolveProvider ??
    ((row: typeof gitIntegrations.$inferSelect) =>
      getProvider(row, { encryptionKey, cache, githubApp: deps.githubApp }));
  let exported = 0;
  for (const row of targets) {
    const lockKey = `gitops:auto-export:${siteId}:${row.id}`;
    if (await cache.get(lockKey)) continue;
    await cache.set(lockKey, '1', { ttl: LOCK_TTL_SECONDS });
    try {
      const provider = await resolveProvider(row);
      const result = await runGitOpsExport({
        db,
        siteId,
        row,
        provider,
        draft: true,
        triggeredBy: 'the git-sync agent (auto-export after a schema change)',
      });
      exported++;
      await new AuditLogger({ db, siteId }).write({
        event: 'git_gitops_exported',
        requestId: deps.requestId ?? null,
        metadata: {
          integrationId: row.id,
          actor: 'system',
          agentRole: 'git-sync',
          trigger: 'schema_change',
          status: result.status,
          branch: result.branch,
          prNumber: result.prNumber,
        },
      });
    } catch (err) {
      await new AuditLogger({ db, siteId })
        .write({
          event: 'git_gitops_export_failed',
          requestId: deps.requestId ?? null,
          metadata: {
            integrationId: row.id,
            actor: 'system',
            trigger: 'schema_change',
            message: err instanceof Error ? err.message.slice(0, 300) : 'error',
          },
        })
        .catch(() => undefined);
    } finally {
      await cache.delete(lockKey);
    }
  }
  return exported;
}
