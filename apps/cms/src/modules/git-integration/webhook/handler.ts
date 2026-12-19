/**
 * Public webhook receiver: `POST /api/v1/integrations/git/webhook/:provider/:siteId/:integrationId`.
 *
 * The route is un-authenticated (providers can't carry a session) but the
 * per-integration secret signature is the authenticity gate. siteId +
 * integrationId in the path let this un-tenanted handler scope its lookup by
 * the path's siteId, so it can only ever touch that one site's rows. Every
 * query runs on `scopedDbFor(c, siteId)`, which under `LUMIBASE_DB_RLS=enforce`
 * scopes each statement to that site (B130).
 */
import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { gitIntegrations, gitPullRequests, gitWebhookEvents } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { scopedDbFor } from '../../../middleware/db';
import { prepareSiteDatabase } from '../../../middleware/db-routing';
import type { Database } from '@lumibase/database';
import { AuditLogger } from '../../audit/logger';
import { AutonomyService } from '../../../services/autonomy-service';
import { decryptSecretValue } from '../crypto';
import { getGitConfig } from '../config';
import { PreviewEnvManager, previewCommitStatus, previewPolicyFrom, type EnsurePreviewOutcome } from '../preview';
import { parseRepoFullName } from '../providers/types';
import { runDetached } from '../../../lib/detached';
import { runMergeTrigger } from '../gitops-trigger';
import { ciFailureFrom, ciSuccessJobKey, llmFixModel } from '../git-sync-agent';
import { ciFixEnabled, resetFixAttempts, runGitSyncFix } from '../git-sync-runner';
import { backgroundAiScope, resolveBudgetedConfiguredLLM } from '../../../services/ai-provider-resolution';
import { generationBudgetForJob } from '../../../services/generation-quota';
import { getProvider } from '../providers/factory';
import { processEvent, type ProcessEventResult } from './processor';
import type { WebhookProvider } from './verify';
import type { GitProvider } from '../providers/types';
import {
  extractRepoFullName,
  isWebhookProvider,
  normalizeHeaders,
  verifyWebhookSignature,
} from './verify';

export async function handleWebhook(c: Context<AppEnv>): Promise<Response> {
  const provider = c.req.param('provider');
  const siteId = c.req.param('siteId');
  const integrationId = c.req.param('integrationId');

  if (!provider || !isWebhookProvider(provider)) {
    return c.json({ errors: [{ code: 'UNKNOWN_PROVIDER' }] }, 404);
  }
  if (!siteId || !integrationId) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  const isDev =
    c.env.LUMIBASE_ENV === 'development' ||
    process.env.LUMIBASE_ENV === 'development';
  // The site comes from the path, not `withTenant`; scope every query to it
  // (defence-in-depth; the signature is the real gate) (B130).
  await prepareSiteDatabase(c, siteId);
  const db = scopedDbFor(c, siteId);
  const [integration] = await db
    .select()
    .from(gitIntegrations)
    .where(
      and(
        eq(gitIntegrations.siteId, siteId),
        eq(gitIntegrations.id, integrationId),
        eq(gitIntegrations.provider, provider),
      ),
    )
    .limit(1);

  if (!integration || !integration.webhookSecretEnc) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  const cfg = getGitConfig(c);
  if (!cfg.encryptionKey) {
    return c.json({ errors: [{ code: 'ENCRYPTION_NOT_CONFIGURED' }] }, 500);
  }

  let secret: string;
  try {
    secret = await decryptSecretValue(
      cfg.encryptionKey,
      integration.webhookSecretEnc,
      { siteId, integrationId },
      'webhook_secret',
    );
  } catch {
    return c.json({ errors: [{ code: 'SECRET_UNAVAILABLE' }] }, 500);
  }

  const rawBody = await c.req.text();
  const headers = normalizeHeaders(c.req.raw.headers);
  const result = await verifyWebhookSignature(provider, {
    rawBody,
    headers,
    secret,
  });
  if (!result.valid) {
    return c.json({ errors: [{ code: 'INVALID_SIGNATURE' }] }, 401);
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    // keep empty payload; still log the raw event below
  }

  // Confirm the payload targets this integration's repository (when present).
  const repo = extractRepoFullName(provider, payload);
  if (repo && repo !== integration.repoFullName) {
    return c.json({ errors: [{ code: 'REPO_MISMATCH' }] }, 400);
  }

  // Persist the raw event idempotently by (provider, delivery_id).
  const inserted = await db
    .insert(gitWebhookEvents)
    .values({
      siteId,
      integrationId,
      provider,
      deliveryId: result.deliveryId,
      event: result.event ?? 'unknown',
      payload,
      processed: false,
    })
    .onConflictDoNothing({
      target: [gitWebhookEvents.provider, gitWebhookEvents.deliveryId],
    })
    .returning({ id: gitWebhookEvents.id });

  // Duplicate delivery → already handled.
  if (inserted.length === 0) {
    return c.json({ data: { duplicate: true } });
  }
  const eventRowId = inserted[0]!.id;

  try {
    const outcome = await processEvent({
      db,
      siteId,
      integrationId,
      provider,
      event: result.event ?? 'unknown',
      payload,
    });
    await runPreviewSideEffects(c, {
      db,
      siteId,
      integration,
      isDev,
      outcome,
    });
    await runCiSideEffects({
      db,
      siteId,
      integrationId,
      provider,
      outcome,
      requestId: c.get('requestId') ?? null,
    });
    // Merge/push to the tracked branch → auto-reconcile (#350). Detached: a
    // reconcile reads the repo and may take longer than the provider waits.
    const cache = c.get('runtime').cache;
    const resolveProvider = (row: typeof integration) =>
      getProvider(row, { encryptionKey: cfg.encryptionKey ?? '', cache, githubApp: cfg.githubApp });
    await runGitSyncSideEffects(c, {
      db,
      siteId,
      integration,
      provider,
      event: result.event ?? 'unknown',
      payload,
      resolveProvider,
    });
    runDetached(
      c,
      runMergeTrigger({
        db,
        cache,
        siteId,
        row: integration,
        provider,
        event: result.event ?? 'unknown',
        payload,
        requestId: c.get('requestId') ?? null,
        resolveProvider,
      }).catch((err: unknown) => {
        console.warn('[gitops-trigger] reconcile failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      }),
    );
    await db
      .update(gitWebhookEvents)
      .set({ processed: true, processedAt: new Date() })
      .where(eq(gitWebhookEvents.id, eventRowId));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .update(gitWebhookEvents)
      .set({ error: message.slice(0, 1000) })
      .where(eq(gitWebhookEvents.id, eventRowId));
    // 200 so the provider doesn't hammer retries; the row is kept for replay.
  }

  return c.json({ data: { received: true } });
}

/**
 * On a failed CI run, record an agent incident (no capability → no autonomy
 * demotion, since a red build is not the agent's fault) and an audit entry.
 * Best-effort.
 */
async function runCiSideEffects(args: {
  db: Database;
  siteId: string;
  integrationId: string;
  provider: WebhookProvider;
  outcome: ProcessEventResult;
  requestId: string | null;
}): Promise<void> {
  const ci = args.outcome.ci;
  if (!ci || ci.status !== 'failure') return;
  try {
    await new AutonomyService({ db: args.db, siteId: args.siteId }).recordIncident({
      agentRole: 'git-sync',
      source: 'runtime_error',
      severity: 'medium',
      detail: {
        source: 'ci_failure',
        provider: args.provider,
        integrationId: args.integrationId,
        providerRunId: ci.providerRunId,
      },
    });
  } catch {
    // incidents are advisory; never block the webhook
  }
  try {
    await new AuditLogger({ db: args.db, siteId: args.siteId }).write({
      event: 'git_ci_failed',
      requestId: args.requestId,
      metadata: {
        integrationId: args.integrationId,
        provider: args.provider,
        providerRunId: ci.providerRunId,
      },
    });
  } catch {
    // audit is best-effort
  }
}

/**
 * The git-sync agent (#351): a failed CI run starts the fix loop in the
 * background (opt-in, gated in `runGitSyncFix`); a green run of the same job
 * clears its failure count. Best-effort.
 */
async function runGitSyncSideEffects(
  c: Context<AppEnv>,
  args: {
    db: Database;
    siteId: string;
    integration: typeof gitIntegrations.$inferSelect;
    provider: WebhookProvider;
    event: string;
    payload: Record<string, unknown>;
    resolveProvider: (row: typeof gitIntegrations.$inferSelect) => Promise<GitProvider>;
  },
): Promise<void> {
  const runtime = c.get('runtime');
  const { db, siteId, integration } = args;
  try {
    const green = ciSuccessJobKey(args.provider, args.event, args.payload);
    if (green) await resetFixAttempts(runtime.cache, siteId, integration.id, green);
  } catch {
    // a stale counter only delays the next fix attempt
  }
  const failure = ciFailureFrom(args.provider, args.event, args.payload);
  if (!failure || !ciFixEnabled(integration)) return;
  const env = (c.env ?? {}) as unknown as Record<string, unknown>;
  runDetached(
    c,
    runGitSyncFix(
      {
        db,
        cache: runtime.cache,
        storage: runtime.storage,
        siteId,
        row: integration,
        resolveProvider: args.resolveProvider,
        requestId: c.get('requestId') ?? null,
        resolveModel: async () => {
          const llm = await resolveBudgetedConfiguredLLM(
            backgroundAiScope({ runtime, env, siteId, db }),
            generationBudgetForJob({
              db,
              siteId,
              cache: runtime.cache,
              principal: null,
              env: env as Readonly<Record<string, string | undefined>>,
            }),
          );
          return llm ? llmFixModel(llm.provider, llm.pricing) : null;
        },
      },
      failure,
    ).catch((err: unknown) => {
      console.warn('[git-sync] fix loop failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }),
  );
}

const CLOSED_ACTIONS = new Set(['closed', 'close', 'merge', 'merged']);

/**
 * Drive preview-environment provisioning from a processed PR event. Opt-in via
 * `integration.syncConfig.preview === true`. Best-effort: errors are swallowed
 * so the webhook still acknowledges (the event row is already persisted).
 */
async function runPreviewSideEffects(
  c: Context<AppEnv>,
  args: {
    db: Database;
    siteId: string;
    integration: typeof gitIntegrations.$inferSelect;
    isDev: boolean;
    outcome: ProcessEventResult;
  },
): Promise<void> {
  const syncConfig = args.integration.syncConfig as Record<string, unknown> | null;
  if (syncConfig?.['preview'] !== true || !args.outcome.pr) return;
  const cfg = getGitConfig(c);
  const runtime = c.get('runtime');
  const manager = new PreviewEnvManager({
    db: args.db,
    scopedDb: (id) => scopedDbFor(c, id),
    runtime,
    siteId: args.siteId,
    integrationId: args.integration.id,
    publicBaseUrl: cfg.publicBaseUrl,
    isDev: args.isDev,
    policy: previewPolicyFrom(syncConfig),
  });
  const pr = args.outcome.pr;
  if (CLOSED_ACTIONS.has(pr.action) || pr.state === 'closed' || pr.state === 'merged') {
    try {
      await manager.destroy(pr.id);
    } catch (err) {
      console.warn('[git-preview] teardown failed', { err: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  let result: EnsurePreviewOutcome | { status: 'error' };
  try {
    result = await manager.ensureForPullRequest({ prId: pr.id, number: pr.number, state: pr.state });
  } catch (err) {
    console.warn('[git-preview] provisioning failed', { err: err instanceof Error ? err.message : String(err) });
    result = { status: 'error' };
  }
  // Report on the PR head so a failure is never silent (#352). Best-effort.
  try {
    const [row] = await args.db
      .select({ headSha: gitPullRequests.headSha })
      .from(gitPullRequests)
      .where(and(eq(gitPullRequests.siteId, args.siteId), eq(gitPullRequests.id, pr.id)))
      .limit(1);
    if (!row?.headSha) return;
    const provider = await getProvider(args.integration, {
      encryptionKey: cfg.encryptionKey ?? '',
      cache: runtime.cache,
      githubApp: cfg.githubApp,
    });
    await provider.postCommitStatus(parseRepoFullName(args.integration.repoFullName), row.headSha, previewCommitStatus(result));
  } catch {
    // missing write scope must not fail the webhook
  }
}
