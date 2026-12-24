import { publicLLMFailure } from './llm-provider';
import type { Database } from '@lumibase/database';
import { aiMessages } from '@lumibase/database';
import type { CacheProvider, KeyProvider } from '@lumibase/runtime';
import { AISecureHarness } from './ai-harness';
import { loadCopilotHistory } from './copilot-history';
import { ExtensionsService } from './extensions-service';
import { EffectiveCapabilityService } from './effective-capability-service';
import { copilotChatRefusal } from './copilot-chat-authorization';
import { resolvePrincipalCapabilities } from './governed-capabilities';
import { itemServiceForPrincipal, itemServiceForSystem } from './item-service-factory';
import { backgroundAiScope, resolveBudgetedConfiguredLLM, resolveBudgetedLLMProvider } from './ai-provider-resolution';
import { generationBudgetForJob, GenerationQuotaError } from './generation-quota';
import { SchemaService } from './schema-service';
import { resolveCopilotPlaybooks } from './site-skill-service';
import { queuedFlowAccess } from './flow-agent-tools';
import { claimPendingRun, persistAiChatOutcome, type AiChatRunJob } from './flow-run-service';

/**
 * Worker path for `Prefer: respond-async` AI chat (high-load §10.3).
 * HITL semantics unchanged: dangerous skills still return `pending_approval`
 * in the run output — they are never auto-executed.
 */
export async function executeAiChatRun(
  db: Database,
  job: AiChatRunJob,
  keys?: KeyProvider,
  env?: Record<string, string | undefined>,
  cache?: CacheProvider,
): Promise<void> {
  // A redelivered job must not repeat the model call or its skill (B166).
  if (!(await claimPendingRun(db, job.runId, job.siteId))) return;
  const envRecord = env ?? {};

  try {
    // Capabilities are re-resolved at pickup, not taken from the enqueued
    // snapshot (#472), so a grant revoked while the job queued is honoured.
    // Jobs enqueued before `principal` existed fall back to their snapshot.
    const capabilities = job.principal
      ? await resolvePrincipalCapabilities(
          new EffectiveCapabilityService({ db, siteId: job.siteId }),
          job.principal,
        )
      : {
          allowed: true as const,
          capabilities: job.userCapabilities ?? [],
          controlPlaneAdmin: false,
          callerClass: 'standard' as const,
        };

    // Same gate as the route (copilot-chat-authorization.ts), re-checked at
    // pickup: a key or role revoked while the job queued, or a legacy snapshot
    // without capabilities, must not reach the provider.
    const refusal = copilotChatRefusal(capabilities);
    if (refusal) {
      await persistAiChatOutcome(
        db,
        job.runId,
        job.siteId,
        { status: 'denied', code: refusal.code, message: refusal.message, conversationId: job.conversationId },
        'success',
      );
      return;
    }

    // Same newest-first window as the synchronous route (#582).
    const llmMessages = await loadCopilotHistory(db, job.conversationId);

    // Site playbooks (#712), resolved with the same inputs as the synchronous
    // route — which is why the capability resolution above runs before the
    // model call rather than after it.
    const playbooks = await resolveCopilotPlaybooks(
      { db, siteId: job.siteId },
      { text: job.message, history: llmMessages, capabilities: capabilities.capabilities },
    );
    const siteSkillsMeta = playbooks.applied.length > 0 ? { siteSkills: playbooks.applied } : {};

    const aiScope = backgroundAiScope({ runtime: { cache }, env: envRecord, siteId: job.siteId, db });
    // Charged to the site and to the principal that asked (F3). A legacy job
    // without a principal is charged to the site only.
    const generationBudget = generationBudgetForJob({
      db, siteId: job.siteId, cache, principal: job.principal ?? null, env: envRecord,
    });
    const llmProvider = await resolveBudgetedLLMProvider(aiScope, generationBudget);
    const llmResponse = await llmProvider.chat(
      llmMessages,
      playbooks.systemPrompt ? { systemPrompt: playbooks.systemPrompt } : undefined,
    );

    if (llmResponse.toolCalls.length === 0) {
      const responseText =
        llmResponse.content ?? 'Could not determine action from your message.';
      await db.insert(aiMessages).values({
        conversationId: job.conversationId,
        role: 'assistant',
        content: responseText,
        metadata: { status: 'denied', runId: job.runId, ...siteSkillsMeta },
      });
      await persistAiChatOutcome(
        db,
        job.runId,
        job.siteId,
        {
          status: 'denied',
          message: responseText,
          conversationId: job.conversationId,
          ...siteSkillsMeta,
        },
        'success',
      );
      return;
    }

    const toolCall = llmResponse.toolCalls[0]!;
    const schemaService = new SchemaService({ db, siteId: job.siteId });

    // ItemService must be PRINCIPAL-BOUND here, and this is the reason it has to
    // be built after resolution rather than before.
    //
    // Capabilities are the coarse gate; row rules and field masks live in
    // `ItemService` and apply only when it receives a `permissionCtx`. Without
    // one, a user whose policy grants `create` on `articles` alone resolves to
    // `items:write` — which is true, they may write *something* — and then
    // writes to any collection, because nothing narrower is left to stop them.
    // The coarse check passing is exactly what makes the gap easy to miss.
    //
    // It also made the two halves of one endpoint disagree: the synchronous
    // `POST /ai/chat` builds its harness with `itemServiceForRequest(c)`, so the
    // same message enforced row/field RBAC when answered inline and skipped it
    // when answered through the queue. Same request, same user, different
    // authorization — decided by a `Prefer` header.
    const itemDeps = { db, siteId: job.siteId, userId: job.userId, keyProvider: keys ?? undefined };
    const itemService = capabilities.permissionContext
      ? itemServiceForPrincipal(itemDeps, capabilities.permissionContext)
      : // Legacy jobs (enqueued before `principal`) have no principal to bind, so
        // there is nothing to derive a context from. Named rather than implicit,
        // and it disappears once the queue has drained past the deploy.
        itemServiceForSystem(itemDeps, 'background-worker');

    const harness = new AISecureHarness({
      db,
      siteId: job.siteId,
      schemaService,
      itemService,
      extensionsService: new ExtensionsService({
        db, siteId: job.siteId, userId: job.userId, cache,
        permissionCtx: capabilities.permissionContext,
        env: { ...envRecord, LUMIBASE_ENV: envRecord.LUMIBASE_ENV ?? 'production' },
      }),
      llm: await resolveBudgetedConfiguredLLM(aiScope, generationBudget),
      keys,
      cache,
      flowAccess: queuedFlowAccess(db, capabilities.permissionContext, job.principal?.type === 'dev'),
      // Write ceilings (AGENT_*_WRITES_PER_MINUTE) come from the worker's env;
      // absent, the harness reads process.env.
      env,
    });

    const result = capabilities.allowed
      ? await harness.execute(
          toolCall.name,
          toolCall.arguments,
          capabilities.capabilities,
          job.message,
          // Provenance travels with the execution, or the approval it parks is
          // unapprovable (#472 F2).
          //
          // `executeApproved` refuses an approval with no recorded requester,
          // which is correct for rows written before the column existed — but a
          // park that forgets to pass this produces a BRAND NEW row that is
          // indistinguishable from those, and then refuses it with "re-request
          // the action". Re-requesting through the same async path hits the same
          // wall, so the work becomes impossible rather than merely blocked.
          //
          // The synchronous half of `POST /ai/chat` already passed it. This is
          // the same class as the RBAC split above: one endpoint, two paths,
          // chosen by a `Prefer` header, and only one of them correct.
          job.principal
            ? { requestedByPrincipal: { kind: 'principal', ref: job.principal } }
            : undefined,
        )
      : {
          status: 'denied' as const,
          code: capabilities.code,
          message: capabilities.message ?? 'Capability resolution denied',
        };

    const responseMessage =
      result.message ??
      (llmResponse.content
        ? llmResponse.content
        : result.status === 'executed'
          ? 'Done.'
          : result.status);

    await db.insert(aiMessages).values({
      conversationId: job.conversationId,
      role: 'assistant',
      content: responseMessage,
      toolCalls: llmResponse.toolCalls,
      metadata: {
        status: result.status,
        approvalId: result.approvalId,
        runId: job.runId,
        ...siteSkillsMeta,
      },
    });

    await persistAiChatOutcome(
      db,
      job.runId,
      job.siteId,
      {
        ...result,
        message: responseMessage,
        conversationId: job.conversationId,
        ...siteSkillsMeta,
      },
      'success',
    );
  } catch (err) {
    // A quota refusal ends the run as an error carrying its code; the job is
    // not rethrown, so the queue does not retry it into the same refusal.
    if (err instanceof GenerationQuotaError) {
      await persistAiChatOutcome(
        db,
        job.runId,
        job.siteId,
        {
          status: 'error',
          code: err.code,
          message: err.message,
          ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
          conversationId: job.conversationId,
        },
        'error',
        `${err.code}: ${err.message}`,
      );
      return;
    }
    const failure = publicLLMFailure(err);
    const message = failure ? `${failure.code}: ${failure.message}` : err instanceof Error ? err.message : String(err);
    await persistAiChatOutcome(
      db,
      job.runId,
      job.siteId,
      { status: 'error', conversationId: job.conversationId },
      'error',
      message,
    );
  }
}
