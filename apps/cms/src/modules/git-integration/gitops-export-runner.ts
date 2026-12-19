/**
 * Runs a write-back export for one integration (#349): loads the site's
 * schema, intents and access definitions (all scoped by `site_id`), writes
 * them to a sync branch through the provider and remembers the open PR in
 * `sync_config.lastExport` so the next export updates it.
 *
 * Shared by `POST /integrations/git/:id/gitops/export` and the opt-in
 * auto-export after schema changes. Audit metadata carries paths, branch and
 * PR number only — never the token or file contents.
 */
import type { Database } from '@lumibase/database';
import { gitIntegrations } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import { AccessExportService } from '../../services/access-export';
import { ConfigExportService } from '../../services/config-export-service';
import { IntentService } from '../../services/intent-service';
import {
  exportToRepo,
  serializeRepoLayout,
  type ExportResult,
  type PreviousExport,
} from './gitops-export';
import type { GitProvider } from './providers/types';
import { parseRepoFullName } from './providers/types';

type IntegrationRow = typeof gitIntegrations.$inferSelect;

export function previousExportOf(row: Pick<IntegrationRow, 'syncConfig'>): PreviousExport | null {
  const last = (row.syncConfig as Record<string, unknown> | null)?.['lastExport'];
  if (!last || typeof last !== 'object') return null;
  const { branch, prNumber } = last as Record<string, unknown>;
  return typeof branch === 'string' && typeof prNumber === 'number' ? { branch, prNumber } : null;
}

export async function runGitOpsExport(args: {
  db: Database;
  siteId: string;
  row: IntegrationRow;
  provider: GitProvider;
  triggeredBy: string;
  base?: string;
  draft?: boolean;
  now?: Date;
}): Promise<ExportResult> {
  const { db, siteId, row } = args;
  const [schema, intents, access] = await Promise.all([
    new ConfigExportService({ db, siteId }).export({ scope: 'schema' }),
    new IntentService({ db, siteId, userId: null }).list(),
    new AccessExportService({ db, siteId }).export(),
  ]);
  const files = serializeRepoLayout({ schema, intents, access });
  const result = await exportToRepo(args.provider, parseRepoFullName(row.repoFullName), files, {
    now: args.now ?? new Date(),
    base: args.base,
    draft: args.draft,
    triggeredBy: args.triggeredBy,
    previous: previousExportOf(row),
  });
  if (result.status === 'opened') {
    const syncConfig = {
      ...((row.syncConfig as Record<string, unknown> | null) ?? {}),
      lastExport: { branch: result.branch, prNumber: result.prNumber },
    };
    await db
      .update(gitIntegrations)
      .set({ syncConfig, updatedAt: new Date() })
      .where(and(eq(gitIntegrations.siteId, siteId), eq(gitIntegrations.id, row.id)));
  }
  return result;
}

