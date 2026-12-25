import { agentScopesEnabled } from '../services/agent-scoped-credential';
import { noteRequestMembers } from '../modules/account-filter/service';
import { emitSettingEvent } from '../modules/cdc/change-feed/settings-events';
import { publicLLMFailure } from '../services/llm-provider';
import { retrievalServiceForRequest } from '../services/retrieval-request';
import { aiApprovals, aiConversations, aiMessages } from '@lumibase/database';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv, AuthPrincipal } from '../env';
import { buildAgentNotifier } from '../modules/notifications/notify-context';
import { managedSettingsKeys } from '../modules/feature-catalog/catalog';
import { FEATURE_CATALOG } from '../modules/feature-catalog/registry';
import { backendTemplateToolsFor } from './backend-templates';
import { formToolsFor } from '../modules/forms/routes';
import { siteDoctorToolsFor } from '../modules/site-doctor/tool-context';
import { featureLifecycleToolsFor } from '../modules/feature-catalog/tool-context';
import { siteExternalToolRegistry } from '../extensions/mcp-extension-tools';
import { AISecureHarness } from '../services/ai-harness';
import { systemDbFor } from '../middleware/db';
import { AccessService } from '../services/access-service';
import { ConfigService } from '../services/config-service';
import { environmentLimitsFromEnv, type EnvironmentLimitsEnv } from '../services/environments/limits';
import { ExtensionsService } from '../services/extensions-service';
import { approvalDeciderFromAuth, deciderNotAUser, approvalRequesterFromAuth, principalRefFromAuth, resolveRequestCapabilities } from '../services/governed-capabilities';
import { copilotChatRefusal } from '../services/copilot-chat-authorization';
import { IntentService } from '../services/intent-service';
import { SchemaService } from '../services/schema-service';
import { itemServiceForRequest, buildRequestPermissionContext } from '../services/item-service-factory';
import { withAttachmentNotice, type LLMAttachment } from '../services/llm-provider';
import {
  aiScopeFor,
  precheckResolvedGenerationQuota,
  resolveBudgetedConfiguredLLM,
  resolveBudgetedLLMProvider,
  resolveDecisionProvider,
} from '../services/ai-provider-resolution';
import {
  generationBudgetForRequest,
  generationQuotaResponse,
  GenerationQuotaError,
} from '../services/generation-quota';
import {
  AI_ATTACHMENT_LIMITS,
  AttachmentError,
  attachmentReaderForRequest,
  lazyAttachmentReader,
  readTurnAttachments,
} from '../services/ai-attachments';
import { loadCopilotHistory } from '../services/copilot-history';
import { resolveCopilotPlaybooks } from '../services/site-skill-service';
import type { DecisionProviderEnv } from '../services/decision-provider';
import { decisionAuditContextForRequest } from '../services/decision-refusal-audit';
import {
  authorizeDecision,
  decisionQuotaFromEnv,
  DecisionGovernanceError,
  readDecisionSettings,
  runGovernedDecision,
  writeDecisionAudit,
  type DecisionQuotaEnv,
} from '../services/decision-governance';
import { formatSafeError } from '@lumibase/contracts/utils';
import { createPendingRun, FLOW_RUNS_QUEUE } from '../services/flow-run-service';
import { queueAccepts } from '../services/queue-routing';
import { quotaGateFor } from '../platform/quota';

/**
 * A Copilot conversation belongs to the user who started it (#579).
 *
 * Every conversation route used to check only `site_id`, so any member of the
 * site who had a conversation id could read its messages, delete it, or append
 * to it through `POST /chat`. Appending is the dangerous part: the next turn of
 * the owner feeds the appended message to the model as the owner's own history,
 * and any tool call it produces runs under the owner's rights.
 *
 * Callers without a user id (API keys) own only the conversations recorded
 * with their own `api_key_id`. Matching "user_id IS NULL" instead would let
 * every API key of the site share one pool of conversations. A principal with
 * neither id owns nothing.
 */
function conversationOwnerClause(auth: AuthPrincipal | undefined) {
  if (auth?.userId) return eq(aiConversations.userId, auth.userId);
  if (auth?.apiKeyId) {
    return and(isNull(aiConversations.userId), eq(aiConversations.apiKeyId, auth.apiKeyId))!;
  }
  return sql`false`;
}

// ---------------------------------------------------------------------------
// Zod Schemas
// ---------------------------------------------------------------------------

export const chatSchema = z.object({
  message: z
    .string()
    .max(2000)
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'Message must not be empty after trimming')),
  conversationId: z.string().optional(),
  /**
   * Media-library images / PDFs sent to the model with this turn (#709).
   * Read with the caller's `files::read` access; see services/ai-attachments.ts.
   */
  attachments: z
    .array(z.object({ fileId: z.string().min(1).max(64) }).strict())
    .max(AI_ATTACHMENT_LIMITS.maxPerTurn)
    .optional(),
});

export const decideSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
});

const decisionPayloadSchema = z.union([
  z.string().min(1).max(20_000),
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);

const decisionQuestionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('noul'),
    instructions: decisionPayloadSchema,
    criteria: z.object({ true: decisionPayloadSchema, false: decisionPayloadSchema }),
  }),
  z.object({
    type: z.literal('choice'),
    instructions: decisionPayloadSchema,
    criteria: z
      .record(z.string().min(1).max(128), decisionPayloadSchema.nullable())
      .refine((options) => {
        const count = Object.keys(options).length;
        return count >= 2 && count <= 255;
      }, 'A choice question needs 2-255 options'),
  }),
  z.object({
    type: z.literal('score'),
    instructions: decisionPayloadSchema,
    criteria: z.array(decisionPayloadSchema).min(2).max(10),
  }),
]);

export const decisionRequestSchema = z.object({
  // Size is bounded on the whole request (state + questions) by the provider's
  // input budget, so an oversized payload fails with 413 before any fetch.
  state: decisionPayloadSchema,
  questions: z
    .record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid question key'), decisionQuestionSchema)
    .refine((questions) => {
      const count = Object.keys(questions).length;
      return count >= 1 && count <= 32;
    }, 'Provide 1-32 questions'),
});

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export const aiRouter = new Hono<AppEnv>();

/**
 * Capabilities for the current principal, resolved from the live RBAC bundle
 * (#472).
 *
 * This used to return `auth.roles` — a role *id* for a normal user, `[]` for an
 * API key, and the literal `'admin'` only for bootstrap/dev. Compared by exact
 * string against `items:write` and friends, that made the harness
 * admin-or-nothing on every transport. Now the same model REST uses decides.
 */
async function getUserCapabilities(c: Context<AppEnv>): Promise<string[]> {
  return (await resolveRequestCapabilities(c)).capabilities;
}

/**
 * Builds a harness with every governed service wired, for the paths that
 * actually execute an approved action.
 *
 * Approval decisions are the one place where an unwired dependency is
 * indistinguishable from a completed side effect, so the decision paths must
 * not construct a partially-wired harness. Previously `/ai/approvals/:id/decide`
 * omitted access/intent/config/extensions while `routes/mcp.ts` wired them —
 * so an approved `access:*`/`intents:*`/`config:*`/`extensions:*` skill (all
 * forced dangerous, hence all park for approval) resolved with its service
 * absent. Both decision routes now share this builder.
 */
export async function buildAuthorizedHarness(c: Context<AppEnv>): Promise<AISecureHarness> {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const runtime = c.get('runtime');
  const llm = await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c));
  const itemService = itemServiceForRequest(c);
  // An approved extension tool (#715) is released here, so this harness must
  // know the site's extension tools exactly as the one that parked it did.
  const externalTools = await siteExternalToolRegistry({
    db, siteId, env: c.env, dataAccess: itemService.extensionDataAccess(),
  });

  return new AISecureHarness({
    retrieval: retrievalServiceForRequest(c),
    quota: quotaGateFor(c, 'rest'),
    db,
    siteId,
    schemaService: new SchemaService({ db, siteId, cache: runtime.cache }),
    // Request-scoped so an executed skill enforces the same row/field RBAC the
    // caller's own token would.
    itemService,
    externalTools,
    accessService: new AccessService({
      db, systemDb: systemDbFor(c), siteId, userId: auth.userId ?? null, cache: runtime.cache,
      onMember: (userId) => noteRequestMembers(c, [userId]),
      agentScopesEnabled: () => agentScopesEnabled(c),
      actor: { actorEmail: auth.email, ip: c.get('ip'), userAgent: c.get('userAgent'), requestId: c.get('requestId') },
    }),
    intentService: new IntentService({ db, siteId, userId: auth.userId ?? null, llm }),
    configService: new ConfigService({
      db,
      siteId,
      environmentLimits: environmentLimitsFromEnv(c.env as unknown as EnvironmentLimitsEnv | undefined),
      env: c.env as unknown as Record<string, unknown>,
      managedKeys: managedSettingsKeys(FEATURE_CATALOG),
      onSettingChange: (change) => emitSettingEvent(c, change, siteId, 'agent'),
    }),
    extensionsService: new ExtensionsService({
      db, siteId, userId: auth.userId ?? null, cache: runtime.cache, env: c.env,
      permissionCtx: buildRequestPermissionContext({ auth, siteId, headers: c.req.header(), ip: c.get('ip') ?? null }),
    }),
    llm,
    attachments: lazyAttachmentReader(c),
    queue: runtime.queue,
    notify: buildAgentNotifier(c),
    // An approved `triggerDeployment` executes here — without the KeyProvider
    // the approval would resolve into a configuration error.
    keys: runtime.keys,
    cache: runtime.cache,
    // Write ceilings (AGENT_*_WRITES_PER_MINUTE): on Workers they are bindings, not process.env.
    env: c.env as unknown as Record<string, unknown>,
    // An approved `instantiateBackendTemplate` (#906) executes here.
    backendTemplates: backendTemplateToolsFor(c),
    // Approved `createForm` / `updateForm` (#870) execute here.
    forms: formToolsFor(c),
    featureLifecycle: featureLifecycleToolsFor(c),
    siteDoctor: siteDoctorToolsFor(c),
  });
}

/**
 * Admin gate for the legacy approval surface.
 *
 * Now asks the resolver rather than looking for the literal role string
 * `'admin'`, which only a bootstrap or dev principal ever carried — a site admin
 * holding a real `adminAccess` role was rejected here.
 */
async function requireAdmin(c: Context<AppEnv>) {
  const grant = await resolveRequestCapabilities(c);

  if (!grant.controlPlaneAdmin) {
    return c.json(
      {
        errors: [
          {
            code: 'FORBIDDEN',
            message: 'Admin role required.',
          },
        ],
      },
      403,
    );
  }

  return null;
}

// ItemService for AI routes is built via the shared `itemServiceForRequest`
// factory so LLM-driven skills enforce the same row/field RBAC as the normal
// `/items` API (see item-service-factory.ts).

function prefersAsyncResponse(c: Context<AppEnv>): boolean {
  const prefer = c.req.header('prefer') ?? '';
  return prefer.toLowerCase().includes('respond-async');
}

/**
 * POST /chat
 * Receives a natural language message, analyzes intent via LLM (or echo
 * fallback), and executes via AISecureHarness.
 * Supports conversation history via `conversationId`.
 * `Prefer: respond-async` enqueues execution and returns 202 + runId when a
 * queue worker is available (high-load §10.3; reuses `flow_runs`).
 */
aiRouter.post('/chat', async (c) => {
  // Step 0: who may spend a model call. Before the body is read, before any
  // write and before the provider is called (copilot-chat-authorization.ts).
  // A refusal writes nothing, so a flood of refused requests costs no rows.
  const grant = await resolveRequestCapabilities(c);
  const refusal = copilotChatRefusal(grant);
  if (refusal) return c.json({ errors: [{ code: refusal.code, message: refusal.message }] }, 403);

  // Step 1: Parse and validate input
  const body = await c.req.json().catch(() => null);
  const parsed = chatSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      {
        errors: parsed.error.issues.map((issue) => ({
          code: 'VALIDATION',
          message: issue.message,
          path: issue.path.map(String),
        })),
      },
      400,
    );
  }

  const { message, conversationId: inputConversationId } = parsed.data;

  // Files first (#709): a refused attachment must not leave a stored turn.
  let attachments: LLMAttachment[] = [];
  if (parsed.data.attachments && parsed.data.attachments.length > 0) {
    try {
      attachments = await readTurnAttachments(
        await attachmentReaderForRequest(c),
        parsed.data.attachments.map((a) => a.fileId),
      );
    } catch (err) {
      if (err instanceof AttachmentError) {
        return c.json({ errors: [{ code: err.code, message: err.message, path: ['attachments'] }] }, err.status);
      }
      throw err;
    }
  }
  // Stored with the turn: which files, never their bytes.
  const attachmentsMeta = attachments.length > 0
    ? { attachments: attachments.map(({ fileId, name, mimeType, size }) => ({ fileId, name, mimeType, size })) }
    : {};

  try {
    const db = c.get('db');
    const siteId = c.get('siteId');
    const auth = c.get('auth');
    const runtime = c.get('runtime');
    const userId = auth.userId ?? null;

    // Generation quota (F3): refuse an exhausted hour/day before the user turn
    // is stored. The provider wrapper still reserves atomically at call time.
    const generationBudget = generationBudgetForRequest(c);
    await precheckResolvedGenerationQuota(aiScopeFor(c), generationBudget);

    // Step 2: Resolve or create conversation
    let conversationId = inputConversationId;

    if (conversationId) {
      // Verify the conversation belongs to this site AND this caller (#579).
      const [conv] = await db
        .select({ id: aiConversations.id })
        .from(aiConversations)
        .where(
          and(
            eq(aiConversations.id, conversationId),
            eq(aiConversations.siteId, siteId),
            conversationOwnerClause(auth),
          ),
        );
      if (!conv) {
        conversationId = undefined; // Will create new
      }
    }

    if (!conversationId) {
      // Create a new conversation
      const title =
        message.length > 60 ? `${message.substring(0, 57)}...` : message;
      const [newConv] = await db
        .insert(aiConversations)
        .values({ siteId, userId, apiKeyId: userId ? null : auth.apiKeyId ?? null, title })
        .returning();
      conversationId = newConv!.id;
    }

    // Step 3: Persist user message
    await db.insert(aiMessages).values({
      conversationId,
      role: 'user',
      content: message,
      ...(attachments.length > 0 ? { metadata: attachmentsMeta } : {}),
    });

    const userCapabilities = grant.capabilities;

    // Async path: enqueue LLM + harness on worker; HITL still surfaces via poll.
    // Without a `flow-runs` binding (Workers, B118) fall through to the sync path.
    // A turn with files always runs here: file access is the caller's, checked
    // on this request, and the bytes are not queued (#709).
    if (attachments.length === 0 && prefersAsyncResponse(c) && queueAccepts(runtime.queue, FLOW_RUNS_QUEUE)) {
      const run = await createPendingRun(db, {
        siteId,
        runType: 'ai_chat',
        input: { conversationId, message },
      });
      await runtime.queue.enqueue(FLOW_RUNS_QUEUE, 'ai:chat', {
        kind: 'ai_chat',
        siteId,
        runId: run.id,
        conversationId,
        message,
        // Principal reference, not a capability snapshot (#472) — the worker
        // re-resolves the grant when it picks the job up.
        principal: principalRefFromAuth(auth, siteId),
        userId,
      });
      return c.json(
        {
          data: {
            status: 'pending',
            runId: run.id,
            conversationId,
            pollUrl: `/api/v1/flows/runs/${run.id}`,
          },
        },
        202,
      );
    }

    // Step 4: Load conversation history for LLM context (newest window, #582)
    const llmMessages = await loadCopilotHistory(db, conversationId);
    if (attachments.length > 0) {
      // The turn just stored is the newest user message of the window.
      const current = llmMessages.map((m) => m.role).lastIndexOf('user');
      if (current !== -1) {
        llmMessages[current] = {
          ...llmMessages[current]!,
          content: withAttachmentNotice(llmMessages[current]!.content, attachments),
          attachments,
        };
      }
    }

    // Step 5: Call LLM
    const llmProvider = await resolveBudgetedLLMProvider(aiScopeFor(c), generationBudget);
    // Site playbooks (#712) matching the latest user turns join the Copilot prompt.
    const playbooks = await resolveCopilotPlaybooks(
      { db, siteId },
      { text: message, history: llmMessages, capabilities: userCapabilities },
    );
    const siteSkillsMeta = playbooks.applied.length > 0 ? { siteSkills: playbooks.applied } : {};
    const llmResponse = await llmProvider.chat(
      llmMessages,
      playbooks.systemPrompt ? { systemPrompt: playbooks.systemPrompt } : undefined,
    );

    // Step 6: Handle response
    if (llmResponse.toolCalls.length === 0) {
      const responseText =
        llmResponse.content ?? 'Could not determine action from your message.';

      // Persist assistant response
      await db.insert(aiMessages).values({
        conversationId,
        role: 'assistant',
        content: responseText,
        metadata: { status: 'denied', ...siteSkillsMeta },
      });

      // Update conversation timestamp
      await db
        .update(aiConversations)
        .set({ updatedAt: new Date() })
        .where(eq(aiConversations.id, conversationId));

      return c.json(
        {
          data: {
            status: 'denied' as const,
            message: responseText,
            conversationId,
            ...siteSkillsMeta,
            ...attachmentsMeta,
          },
        },
        200,
      );
    }

    // Execute the first tool call via AISecureHarness
    const toolCall = llmResponse.toolCalls[0]!;

    const schemaService = new SchemaService({
      db,
      siteId,
      cache: runtime.cache,
    });
    const itemService = itemServiceForRequest(c);

    const harness = new AISecureHarness({
      retrieval: retrievalServiceForRequest(c),
      quota: quotaGateFor(c, 'rest'),
      db,
      siteId,
      schemaService,
      itemService,
      llm: await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudget),
      attachments: lazyAttachmentReader(c),
      queue: runtime.queue,
      notify: buildAgentNotifier(c),
      // Enables the deployment skills, which decrypt target tokens.
      keys: runtime.keys,
      cache: runtime.cache,
      flowAccess: backendTemplateToolsFor(c),
      // Write ceilings (AGENT_*_WRITES_PER_MINUTE): on Workers they are bindings, not process.env.
      env: c.env as unknown as Record<string, unknown>,
      extensionsService: new ExtensionsService({
        db, siteId, userId: auth.userId ?? null, cache: runtime.cache, env: c.env,
        permissionCtx: buildRequestPermissionContext({ auth, siteId, headers: c.req.header(), ip: c.get('ip') ?? null }),
      }),
    });
    const result = await harness.execute(
      toolCall.name,
      toolCall.arguments,
      userCapabilities,
      message,
      {
        // Provenance for anything this call parks (#472). A capability snapshot
        // would go stale while the approval waits; a reference is re-resolved at
        // the moment a human approves.
        requestId: c.get('requestId'),
        requestedByPrincipal: approvalRequesterFromAuth(c.get('auth'), siteId),
      },
    );

    const responseMessage =
      result.message ??
      (llmResponse.content
        ? llmResponse.content
        : result.status === 'executed'
          ? 'Done.'
          : result.status);

    // Persist assistant response
    await db.insert(aiMessages).values({
      conversationId,
      role: 'assistant',
      content: responseMessage,
      toolCalls: llmResponse.toolCalls,
      metadata: {
        status: result.status,
        approvalId: result.approvalId,
        ...siteSkillsMeta,
      },
    });

    // Update conversation timestamp
    await db
      .update(aiConversations)
      .set({ updatedAt: new Date() })
      .where(eq(aiConversations.id, conversationId));

    return c.json(
      {
        data: {
          ...result,
          message: responseMessage,
          conversationId,
          ...siteSkillsMeta,
          ...attachmentsMeta,
        },
      },
      200,
    );
  } catch (err: unknown) {
    if (err instanceof GenerationQuotaError) return generationQuotaResponse(c, err);
    const failure = publicLLMFailure(err);
    if (failure) return c.json({ errors: [{ code: failure.code, message: failure.message }] }, failure.status);
    const errorMessage = err instanceof Error ? err.message : 'Internal server error';
    console.error('[ai/chat] execution error', formatSafeError(err));
    return c.json(
      {
        errors: [{ code: 'INTERNAL', message: errorMessage }],
      },
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// Conversation management routes
// ---------------------------------------------------------------------------

/**
 * GET /conversations
 * Lists conversations for the current user/site, most recent first.
 */
aiRouter.get('/conversations', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');

  const rows = await db
    .select()
    .from(aiConversations)
    .where(
      and(
        eq(aiConversations.siteId, siteId),
        // A caller without a user id used to list every conversation of the site.
        conversationOwnerClause(auth),
      ),
    )
    .orderBy(desc(aiConversations.updatedAt))
    .limit(50);

  return c.json({ data: rows });
});

/**
 * GET /conversations/:id/messages
 * Returns all messages in a conversation, oldest first.
 */
aiRouter.get('/conversations/:id/messages', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const conversationId = c.req.param('id');

  // Verify the conversation belongs to this site AND this caller (#579). Another
  // user's conversation answers 404, the same as one that does not exist.
  const [conv] = await db
    .select({ id: aiConversations.id })
    .from(aiConversations)
    .where(
      and(
        eq(aiConversations.id, conversationId),
        eq(aiConversations.siteId, siteId),
        conversationOwnerClause(c.get('auth')),
      ),
    );

  if (!conv) {
    return c.json(
      { errors: [{ code: 'NOT_FOUND', message: 'Conversation not found' }] },
      404,
    );
  }

  const messages = await db
    .select()
    .from(aiMessages)
    .where(eq(aiMessages.conversationId, conversationId))
    .orderBy(asc(aiMessages.createdAt))
    .limit(200);

  return c.json({ data: messages });
});

/**
 * DELETE /conversations/:id
 * Deletes a conversation and all its messages.
 */
aiRouter.delete('/conversations/:id', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const conversationId = c.req.param('id');

  await db
    .delete(aiConversations)
    .where(
      and(
        eq(aiConversations.id, conversationId),
        eq(aiConversations.siteId, siteId),
        // Owner only (#579). Idempotent 204 either way, so the response does
        // not reveal whether another user's conversation exists.
        conversationOwnerClause(c.get('auth')),
      ),
    );

  return c.body(null, 204);
});

// ---------------------------------------------------------------------------
// Decision routes (TypeSafe Jev / equivalent)
// ---------------------------------------------------------------------------

/**
 * POST /decisions
 * Asks the configured decision model (DECISION_PROVIDER) typed questions
 * about `state`. Read-only: no content is written, so no HITL approval.
 * Governed (#511): `ai:decide` capability, site opt-in, field allowlist,
 * per-site quota, and an audit event — all before the provider is called.
 * Publishable API keys and `frontend` sessions are refused with 403 FORBIDDEN
 * even with that capability (#562), before the body is read.
 */
aiRouter.post('/decisions', async (c) => {
  const startedAt = Date.now();

  const grant = await resolveRequestCapabilities(c);
  try {
    authorizeDecision(grant);
  } catch (err) {
    const error = err as DecisionGovernanceError;
    // Refusals are aggregated per window (#564): this bounds the audit rows a
    // flood of refused requests can write.
    await writeDecisionAudit(decisionAuditContextForRequest(c), {
      outcome: error.code,
      status: 403,
      startedAt,
      refusalReason: error.reason,
    });
    return c.json({ errors: [{ code: error.code, message: error.message }] }, 403);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = decisionRequestSchema.safeParse(body);

  if (!parsed.success) {
    await writeDecisionAudit(decisionAuditContextForRequest(c), { outcome: 'VALIDATION', status: 400, startedAt });
    return c.json(
      {
        errors: parsed.error.issues.map((issue) => ({
          code: 'VALIDATION',
          message: issue.message,
          path: issue.path.map(String),
        })),
      },
      400,
    );
  }

  const request = parsed.data;
  const env = c.env as unknown as DecisionProviderEnv & DecisionQuotaEnv;
  const outcome = await runGovernedDecision(
    async () => ({
      configured: await resolveDecisionProvider(aiScopeFor(c)),
      settings: await readDecisionSettings(c.get('db'), c.get('siteId')),
      quota: decisionQuotaFromEnv(env),
      cache: c.get('runtime').cache,
      siteId: c.get('siteId'),
    }),
    request,
    // Client disconnect aborts the upstream call and suppresses retries.
    { signal: c.req.raw.signal, audit: decisionAuditContextForRequest(c), startedAt },
  );
  if (outcome.retryAfterSeconds !== undefined) c.header('Retry-After', String(outcome.retryAfterSeconds));
  return c.json(outcome.body, outcome.status);
});

// ---------------------------------------------------------------------------
// Approval routes
// ---------------------------------------------------------------------------

/**
 * GET /approvals
 * Returns pending approval records for the current site, sorted by createdAt DESC, max 100.
 */
aiRouter.get('/approvals', async (c) => {
  const forbidden = await requireAdmin(c);
  if (forbidden) return forbidden;

  const db = c.get('db');
  const siteId = c.get('siteId');
  const userCapabilities = await getUserCapabilities(c);
  const harness = new AISecureHarness({ db, siteId, env: c.env as unknown as Record<string, unknown> });

  const pendingApprovals = await db
    .select()
    .from(aiApprovals)
    .where(
      and(
        eq(aiApprovals.siteId, siteId),
        eq(aiApprovals.status, 'pending'),
      ),
    )
    .orderBy(desc(aiApprovals.createdAt))
    .limit(100);

  const data = pendingApprovals.filter((approval) => {
    const skill = harness.validateSkill(approval.skillName);
    return Boolean(skill && harness.checkCapabilities(skill, userCapabilities));
  });

  return c.json({ data });
});

/**
 * POST /approvals/:id/decide
 * Approves or rejects a pending approval record.
 */
aiRouter.post('/approvals/:id/decide', async (c) => {
  const forbidden = await requireAdmin(c);
  if (forbidden) return forbidden;

  // Step 1: Parse and validate input
  const body = await c.req.json().catch(() => null);
  const parsed = decideSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      {
        errors: parsed.error.issues.map((issue) => ({
          code: 'VALIDATION',
          message: issue.message,
          path: issue.path.map(String),
        })),
      },
      400,
    );
  }

  const { decision } = parsed.data;
  const approvalId = c.req.param('id');
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const runtime = c.get('runtime');
  const userId = auth.userId;
  const userCapabilities = await getUserCapabilities(c);
  const harness = new AISecureHarness({ db, siteId, env: c.env as unknown as Record<string, unknown> });

  const [approval] = await db
    .select({
      id: aiApprovals.id,
      status: aiApprovals.status,
      skillName: aiApprovals.skillName,
    })
    .from(aiApprovals)
    .where(
      and(
        eq(aiApprovals.id, approvalId),
        eq(aiApprovals.siteId, siteId),
      ),
    );

  const skill = approval ? harness.validateSkill(approval.skillName) : undefined;
  if (!approval || approval.status !== 'pending' || !skill) {
    return c.json(
      {
        errors: [{ code: 'FORBIDDEN', message: 'Approval not found or already processed' }],
      },
      403,
    );
  }

  if (!harness.checkCapabilities(skill, userCapabilities)) {
    return c.json(
      {
        errors: [{ code: 'FORBIDDEN', message: 'Insufficient capabilities' }],
      },
      403,
    );
  }

  if (!userId) return deciderNotAUser(c);

  if (decision === 'approved') {
    // Wire up real services for skill execution on approval only after authorization.
    const authorizedHarness = await buildAuthorizedHarness(c);
    const result = await authorizedHarness.executeApproved(
      approvalId,
      userId,
      userCapabilities,
      approvalDeciderFromAuth(auth),
    );

    if (result.status === 'denied') {
      return c.json(
        {
          errors: [
            {
              code: result.code ?? 'FORBIDDEN',
              message: result.message ?? 'Approval not found or already processed',
            },
          ],
        },
        403,
      );
    }

    return c.json({ data: result });
  }

  // decision === 'rejected'
  // The wired harness, as for an approve: without services it does not see the
  // `agent_approvals` row, which would then stay pending in the inbox.
  const rejecting = await buildAuthorizedHarness(c);
  const rejected = await rejecting.rejectApproval(approvalId, userId, approvalDeciderFromAuth(auth));
  if (!rejected) {
    if (await rejecting.approvalExpired(approvalId)) {
      return c.json({ errors: [{ code: 'EXPIRED', message: 'Approval expired' }] }, 403);
    }
    return c.json(
      {
        errors: [
          {
            code: 'CONFLICT',
            message: 'Approval not found or already processed',
          },
        ],
      },
      409,
    );
  }
  return c.json({ data: { success: true } });
});
