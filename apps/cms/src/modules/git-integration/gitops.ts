/**
 * GitOps reconcile — treats the connected repo as the source of truth for
 * declarative content intents. Reads `lumibase/intents.json` (or `.yaml`/`.yml`; an array of
 * intent definitions), upserts them via IntentService, then runs a drift scan +
 * reconcile so out-of-policy items become agent goals. Provenance is recorded
 * per synced intent.
 *
 * Scope note: this syncs INTENTS only. The schema half (`lumibase/schema.*`)
 * is planned in `gitops-schema.ts` and applied only through the approval gate.
 */
import type { Database } from '@lumibase/database';
import { contentIntents } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import {
  intentInputSchema,
  IntentService,
} from '../../services/intent-service';
import { DriftService } from '../../services/drift-service';
import { ReconcilerService } from '../../services/reconciler-service';
import { GITOPS_INTENTS_PATH } from './constants';
import { parseConfigText, readConfigFile } from './config-file';
import { serializeIntent, stableJsonText } from './gitops-export';
import { recordProvenance } from './provenance';
import type { GitProvider, RepoRef } from './providers/types';

export { GITOPS_INTENTS_PATH };

export interface GitOpsDeps {
  db: Database;
  siteId: string;
  integrationId: string;
  userId?: string | null;
}

export interface GitOpsSyncResult {
  found: boolean;
  /** Which variant was read (`.json`, `.yaml` or `.yml`). */
  path?: string;
  applied: { name: string; action: 'created' | 'updated' | 'unchanged' }[];
  errors: string[];
  goalsCreated: number;
}

export interface ParsedIntentConfig {
  intents: import('../../services/intent-service').IntentInput[];
  errors: string[];
}

/**
 * Parse + validate the raw `intents.json` body into typed intent inputs (pure;
 * no DB). Invalid entries are collected into `errors` instead of throwing.
 */
export function parseIntentConfig(raw: string, path: string = GITOPS_INTENTS_PATH): ParsedIntentConfig {
  const text = parseConfigText(raw, path);
  if (!text.ok) return { intents: [], errors: [text.error] };
  const parsed = text.value;
  const configs = Array.isArray(parsed) ? parsed : [parsed];
  const intents: import('../../services/intent-service').IntentInput[] = [];
  const errors: string[] = [];
  configs.forEach((cfg, i) => {
    const res = intentInputSchema.safeParse(cfg);
    if (res.success) intents.push(res.data);
    else
      errors.push(
        `intent[${i}]: ${res.error.issues.map((x) => x.message).join('; ')}`,
      );
  });
  return { intents, errors };
}

/**
 * Read + apply the repo's intent config. `ref` (branch/sha) is optional;
 * defaults to the repo's default branch.
 */
export async function syncFromRepo(
  provider: GitProvider,
  repo: RepoRef,
  deps: GitOpsDeps,
  ref?: string,
): Promise<GitOpsSyncResult> {
  const result: GitOpsSyncResult = {
    found: false,
    applied: [],
    errors: [],
    goalsCreated: 0,
  };

  const file = await readConfigFile(provider, repo, GITOPS_INTENTS_PATH, ref);
  if (!file.found) return result;
  result.found = true;
  result.path = file.path;
  if ('error' in file) {
    result.errors.push(file.error);
    return result;
  }

  const { intents, errors } = parseIntentConfig(file.raw, file.path);
  result.errors.push(...errors);

  const intentService = new IntentService({
    db: deps.db,
    siteId: deps.siteId,
    userId: deps.userId ?? null,
  });
  const driftService = new DriftService({ db: deps.db, siteId: deps.siteId });
  const reconciler = new ReconcilerService({
    db: deps.db,
    siteId: deps.siteId,
  });

  for (const input of intents) {
    // Upsert by (siteId, name).
    const [existing] = await deps.db
      .select()
      .from(contentIntents)
      .where(
        and(
          eq(contentIntents.siteId, deps.siteId),
          eq(contentIntents.name, input.name),
        ),
      )
      .limit(1);

    let intentId: string;
    let changed = true;
    try {
      if (existing && sameIntent(existing, input)) {
        // Re-syncing an unchanged definition writes nothing (#349: a merged
        // write-back PR followed by a sync is a no-op).
        intentId = existing.id;
        changed = false;
        result.applied.push({ name: input.name, action: 'unchanged' });
      } else if (existing) {
        const updated = await intentService.update(existing.id, input);
        intentId = updated.id;
        result.applied.push({ name: input.name, action: 'updated' });
      } else {
        const created = await intentService.create(input);
        intentId = created.id;
        result.applied.push({ name: input.name, action: 'created' });
      }
    } catch (e) {
      result.errors.push(`intent[${input.name}]: ${(e as Error).message}`);
      continue;
    }

    // Detect drift + create corrective goals (best-effort per intent).
    try {
      await driftService.scanIntent(intentId);
      const reconciled = await reconciler.reconcileIntent(intentId);
      result.goalsCreated += reconciled.goalsCreated ?? 0;
    } catch {
      // scan/reconcile may be gated by feature flags or maintenance window
    }

    if (!changed) continue;
    await recordProvenance(deps.db, {
      siteId: deps.siteId,
      integrationId: deps.integrationId,
      commitSha: ref ?? 'HEAD',
      changeType: 'intent',
    });
  }

  return result;
}

function sameIntent(
  row: typeof contentIntents.$inferSelect,
  input: import('../../services/intent-service').IntentInput,
): boolean {
  const current = serializeIntent(row);
  const next = serializeIntent({ ...input, maintenanceWindow: input.maintenanceWindow ?? null });
  return current !== null && next !== null && stableJsonText(current) === stableJsonText(next);
}
