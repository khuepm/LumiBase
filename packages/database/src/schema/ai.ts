import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  foreignKey,
  primaryKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { organizations, sites, users } from './core';
import { apiKeys } from './access';
import { items } from './cms';

/**
 * AI-First CMS Engine tables. Stores approval records for the
 * Human-in-the-Loop (HITL) system that gates dangerous AI actions.
 */

const id = () => text('id').$defaultFn(() => nanoid()).primaryKey();
const createdAt = () => timestamp('created_at').defaultNow().notNull();
const updatedAt = () => timestamp('updated_at').defaultNow().notNull();

export const aiApprovals = pgTable(
  'lumibase_ai_approvals',
  {
    id: id(),
    siteId: text('site_id')
      .references(() => sites.id, { onDelete: 'cascade' }),
    organizationId: text('organization_id').references(() => organizations.id, { onDelete: 'cascade' }),
    organizationRequester: jsonb('organization_requester').$type<
      { type: 'user'; userId: string } | { type: 'api_key'; apiKeyId: string }
    >(),
    result: jsonb('result'),
    agentName: text('agent_name').default('lumibase-copilot').notNull(),
    skillName: text('skill_name').notNull(),
    arguments: jsonb('arguments').default({}).notNull(),
    status: text('status').default('pending').notNull(),
    context: text('context'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at'),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => ({
    organizationStatusIdx: index('ai_approvals_org_status_idx').on(t.organizationId, t.status),
    scopeTarget: check('ai_approvals_scope_target', sql`
      (${t.siteId} is not null and ${t.organizationId} is null) or
      (${t.siteId} is null and ${t.organizationId} is not null and ${t.organizationRequester} is not null)`),
    siteStatusIdx: index('ai_approvals_site_status_idx').on(t.siteId, t.status),
  }),
);

// ---------------------------------------------------------------------------
// POST-GA Task #2 — Context Memory (conversation history)
// ---------------------------------------------------------------------------

/**
 * AI conversations — groups messages into threads.
 */
export const aiConversations = pgTable(
  'lumibase_ai_conversations',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    /**
     * API key that started the conversation when the caller has no user id
     * (#579). Without it every API key of a site shared one pool of
     * user-less conversations. Null for user conversations and for rows
     * created before migration 0023 (those have no owner any more).
     */
    apiKeyId: text('api_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    title: text('title').default('New conversation').notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    siteUserIdx: index('ai_conversations_site_user_idx').on(t.siteId, t.userId),
    siteApiKeyIdx: index('ai_conversations_site_api_key_idx').on(t.siteId, t.apiKeyId),
  }),
);

/**
 * AI messages — individual messages within a conversation.
 */
export const aiMessages = pgTable(
  'lumibase_ai_messages',
  {
    id: id(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    /** `user` | `assistant` | `system` */
    role: text('role').notNull(),
    content: text('content').notNull(),
    /** Tool calls made in this message (assistant messages only). */
    toolCalls: jsonb('tool_calls').default([]).notNull(),
    /** Execution result metadata (status, approvalId). */
    metadata: jsonb('metadata').default({}).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    conversationIdx: index('ai_messages_conversation_idx').on(t.conversationId, t.createdAt),
  }),
);

// ---------------------------------------------------------------------------
// POST-GA Task #3 — AI Embeddings for RAG
// ---------------------------------------------------------------------------

/**
 * Vector embeddings for items content — used by aiSuggestField and
 * aiContentAssist skills to find relevant context via similarity search.
 *
 * Note: When pgvector is available, consider migrating `embedding` from
 * JSONB to `vector(1536)` for efficient ANN search. For now, JSONB arrays
 * work with brute-force cosine similarity for moderate dataset sizes.
 */
export const aiEmbeddings = pgTable(
  'lumibase_ai_embeddings',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Source collection name. */
    collection: text('collection').notNull(),
    /** Source item id. */
    itemId: text('item_id'),
    /** Which field this chunk came from. */
    fieldName: text('field_name'),
    /** The text chunk that was embedded. */
    chunkText: text('chunk_text').notNull(),
    /** Embedding vector stored as JSON array of numbers. */
    embedding: jsonb('embedding').notNull(),
    /** Embedding model used (e.g. 'text-embedding-3-small'). */
    model: text('model').default('text-embedding-3-small').notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    siteCollectionIdx: index('ai_embeddings_site_collection_idx').on(t.siteId, t.collection),
    /** Same-site item (migration 0070); erasure of the item removes this row. */
    itemFk: foreignKey({
      name: 'lumibase_ai_embeddings_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    itemIdx: index('ai_embeddings_item_idx').on(t.itemId),
  }),
);

// ---------------------------------------------------------------------------
// Agent Harness Layer
// ---------------------------------------------------------------------------

export const agentGoals = pgTable(
  'lumibase_agent_goals',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    source: text('source').default('user').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    assigneeAgent: text('assignee_agent').default('lumibase-copilot').notNull(),
    priority: text('priority').default('normal').notNull(),
    deadline: timestamp('deadline'),
    status: text('status').default('open').notNull(),
    successCriteria: jsonb('success_criteria').default({}).notNull(),
    metadata: jsonb('metadata').default({}).notNull(),
    /**
     * Planner delegation (Module C, Req 10.1): parent goal in the goal
     * tree. Sub-goals inherit the parent's remaining budget and report
     * acceptance back to it.
     */
    parentGoalId: text('parent_goal_id').references((): AnyPgColumn => agentGoals.id, {
      onDelete: 'set null',
    }),
    /** `user` | `reconciler` | `planner` | `flow` */
    origin: text('origin').default('user').notNull(),
    /**
     * Governing content intent id. Plain text (no FK): `content_intents`
     * is declared in the downstream content-os schema module, which itself
     * imports this file — a declared FK would create an import cycle.
     */
    intentId: text('intent_id'),
    /** Drift fingerprint this goal resolves (reconciler origin). */
    driftFingerprint: text('drift_fingerprint'),
    /** Role from the `agent_roles` library executing this goal. */
    agentRole: text('agent_role'),
    /**
     * Dispatch lease: until when, and by whom (#455, reviewer R3/R4).
     *
     * Advancing a reconciler goal is a read-then-write — read the latest run,
     * then insert a new one — and it has more than one entry point (the cron tick
     * and `POST /intents/:id/scan`). Two callers that both read "no active run"
     * both created a run and a queue job for the same drift. The cron's leader
     * lock cannot help: it does not cover the HTTP path, and it was being released
     * early anyway.
     *
     * The lease is the serialization point. A conditional UPDATE takes it
     * (`WHERE lease IS NULL OR lease < now()`), so exactly one caller proceeds and
     * the database decides which. It is time-bounded rather than a boolean
     * because the holder can die: an expired lease is reclaimable without an
     * operator, which is also what lets a goal recover from a crash between
     * inserting the run and enqueueing its job.
     */
    dispatchLeaseUntil: timestamp('dispatch_lease_until'),
    dispatchLeaseBy: text('dispatch_lease_by'),
    /**
     * When dispatch last CONSIDERED this goal — not when it last succeeded
     * (#481 R3.3).
     *
     * The rotation key. A pass takes the N goals least recently considered, so a
     * goal that keeps being skipped moves to the back of the queue instead of
     * occupying the same slot on every tick. Null means "never considered", which
     * sorts first: a new goal is served before anything already looked at.
     */
    dispatchAttemptedAt: timestamp('dispatch_attempted_at'),
    /**
     * `agent_scope` of the scoped API key that submitted this goal; null when no
     * scoped key did. This is the ownership a scoped key's reads and cancels are
     * filtered by. Plain text, no FK: run history outlives the key.
     */
    ownerAgent: text('owner_agent'),
    /** Client-chosen idempotency key for submitting this goal, unique per site and owner. */
    dispatchKey: text('dispatch_key'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteStatusIdx: index('agent_goals_site_status_idx').on(t.siteId, t.status),
    siteCreatedIdx: index('agent_goals_site_created_idx').on(t.siteId, t.createdAt),
    siteParentIdx: index('agent_goals_site_parent_idx').on(t.siteId, t.parentGoalId),
    siteOriginIdx: index('agent_goals_site_origin_idx').on(t.siteId, t.origin),
    /** Serves the rotation order of the dispatch queue (#481 R3.3). */
    dispatchRotationIdx: index('agent_goals_dispatch_rotation_idx').on(
      t.siteId,
      t.dispatchAttemptedAt,
    ),
    /** Finds the reconciler's goals whose dispatch lease ran out (migration 0016). */
    dispatchLeaseIdx: index('agent_goals_dispatch_lease_idx')
      .on(t.siteId, t.dispatchLeaseUntil)
      .where(sql`${t.origin} = 'reconciler' and ${t.status} in ('open', 'in_progress')`),
    siteOwnerCreatedIdx: index('agent_goals_site_owner_created_idx')
      .on(t.siteId, t.ownerAgent, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.ownerAgent} is not null`),
    /** `''` is not a valid agent scope, so unowned goals never share a namespace with a scoped key. */
    dispatchKeyUnique: uniqueIndex('agent_goals_dispatch_key_unique')
      .on(t.siteId, sql`coalesce(${t.ownerAgent}, '')`, t.dispatchKey)
      .where(sql`${t.dispatchKey} is not null`),
  }),
);

export const agentRuns = pgTable(
  'lumibase_agent_runs',
  {
    id: id(),
    goalId: text('goal_id')
      .notNull()
      .references(() => agentGoals.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    agentName: text('agent_name').default('lumibase-copilot').notNull(),
    provider: text('provider').default('local').notNull(),
    model: text('model').default('tool-registry').notNull(),
    status: text('status').default('running').notNull(),
    budget: jsonb('budget').default({}).notNull(),
    policySnapshotHash: text('policy_snapshot_hash'),
    risk: text('risk').default('safe').notNull(),
    metrics: jsonb('metrics').default({}).notNull(),
    error: text('error'),
    retryOfRunId: text('retry_of_run_id'),
    /**
     * `agent_scope` of the scoped key whose authority this run executes under;
     * null when it executes as anyone else (an admin's retry included). Only a run
     * with this set shows its tool inputs and outputs to that scoped key, so an
     * insert that forgets it withholds them.
     */
    principalAgentScope: text('principal_agent_scope'),
    startedAt: timestamp('started_at').defaultNow().notNull(),
    finishedAt: timestamp('finished_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteStatusIdx: index('agent_runs_site_status_idx').on(t.siteId, t.status),
    goalCreatedIdx: index('agent_runs_goal_created_idx').on(t.goalId, t.createdAt),
    /** Keyset order of a site's run list. */
    siteCreatedIdx: index('agent_runs_site_created_idx').on(
      t.siteId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    /**
     * At most ONE in-flight run per goal (#481 R3.2).
     *
     * Dispatch already serializes on the goal's lease inside a transaction; this
     * is the same rule stated where it cannot be forgotten by a future call site
     * that inserts a run without taking that lease. `awaiting_approval` is out of
     * scope on purpose — a parked run coexists with the human decision flow, and
     * duplicate parking is prevented by the run-claim CAS instead.
     */
    oneActivePerGoalIdx: uniqueIndex('agent_runs_one_active_per_goal_idx')
      .on(t.siteId, t.goalId)
      .where(sql`${t.status} IN ('queued', 'running')`),
  }),
);

export const agentPlans = pgTable(
  'lumibase_agent_plans',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    steps: jsonb('steps').default([]).notNull(),
    status: text('status').default('draft').notNull(),
    risk: text('risk').default('safe').notNull(),
    approvalPolicy: text('approval_policy').default('none').notNull(),
    approvedAt: timestamp('approved_at'),
    approvedBy: text('approved_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    runCreatedIdx: index('agent_plans_run_created_idx').on(t.runId, t.createdAt),
    siteStatusIdx: index('agent_plans_site_status_idx').on(t.siteId, t.status),
  }),
);

export const agentTools = pgTable(
  'lumibase_agent_tools',
  {
    id: id(),
    siteId: text('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').default('').notNull(),
    inputSchema: jsonb('input_schema').default({}).notNull(),
    outputSchema: jsonb('output_schema').default({}).notNull(),
    requiredCapabilities: jsonb('required_capabilities').default([]).notNull(),
    riskPolicy: jsonb('risk_policy').default({ level: 'safe' }).notNull(),
    rateLimit: jsonb('rate_limit').default({}).notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    owner: text('owner').default('core').notNull(),
    extensionId: text('extension_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteNameIdx: index('agent_tools_site_name_idx').on(t.siteId, t.name),
    siteEnabledIdx: index('agent_tools_site_enabled_idx').on(t.siteId, t.enabled),
  }),
);

/**
 * Secrets for external-action tools, per site.
 *
 * An external-action tool declares the NAMES of the secrets it needs; the
 * value lives here, encrypted with the runtime KeyProvider (versioned
 * `{keyId}:{body}` envelope, AAD bound to site and name), and is decrypted by
 * the harness only while the handler runs. No API returns `ciphertext` or the
 * plaintext: a secret can be set, replaced and deleted, never read back.
 */
export const agentToolSecrets = pgTable(
  'lumibase_agent_tool_secrets',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Reference name a tool declares, e.g. `TICKETS_API_TOKEN`. */
    name: text('name').notNull(),
    /** AES-GCM envelope of the value. */
    ciphertext: text('ciphertext').notNull(),
    /** KeyProvider key version that wrapped the value. */
    keyId: text('key_id').notNull(),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteNameUnique: uniqueIndex('agent_tool_secrets_site_name_unique').on(t.siteId, t.name),
  }),
);

export const agentPermissions = pgTable(
  'lumibase_agent_permissions',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    agentName: text('agent_name').notNull(),
    principalType: text('principal_type').default('agent').notNull(),
    principalId: text('principal_id'),
    policyId: text('policy_id'),
    capabilities: jsonb('capabilities').default([]).notNull(),
    environment: text('environment').default('all').notNull(),
    validFrom: timestamp('valid_from').defaultNow().notNull(),
    validUntil: timestamp('valid_until'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteAgentIdx: index('agent_permissions_site_agent_idx').on(t.siteId, t.agentName),
    sitePrincipalIdx: index('agent_permissions_site_principal_idx').on(t.siteId, t.principalType, t.principalId),
  }),
);

export const agentToolCalls = pgTable(
  'lumibase_agent_tool_calls',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    toolName: text('tool_name').notNull(),
    input: jsonb('input').default({}).notNull(),
    output: jsonb('output').default({}).notNull(),
    error: text('error'),
    status: text('status').default('pending').notNull(),
    risk: text('risk').default('safe').notNull(),
    approvalId: text('approval_id'),
    latencyMs: integer('latency_ms'),
    cost: jsonb('cost').default({}).notNull(),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at'),
  },
  (t) => ({
    runCreatedIdx: index('agent_tool_calls_run_created_idx').on(t.runId, t.createdAt),
    siteStatusIdx: index('agent_tool_calls_site_status_idx').on(t.siteId, t.status),
    siteToolIdx: index('agent_tool_calls_site_tool_idx').on(t.siteId, t.toolName),
  }),
);

export const agentApprovals = pgTable(
  'lumibase_agent_approvals',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    legacyApprovalId: text('legacy_approval_id').references(() => aiApprovals.id, { onDelete: 'set null' }),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    status: text('status').default('pending').notNull(),
    approvalPolicy: text('approval_policy').default('before_execute').notNull(),
    /** `approval` (pre-execute HITL) | `veto` (L3 post-veto window). */
    kind: text('kind').default('approval').notNull(),
    /** Veto window deadline: staged work auto-commits here unless vetoed. */
    autoCommitAt: timestamp('auto_commit_at'),
    requestedByAgent: text('requested_by_agent').default('lumibase-copilot').notNull(),
    /**
     * Who asked for this action, as a reference that can be re-resolved (#472).
     *
     * Deliberately a reference and not a capability snapshot. An approval can sit
     * pending for days; without this column the only identity available at
     * execution time was the decider's, so a requester who was demoted, had their
     * key revoked or was removed from the site between parking and approval still
     * had their action executed under the decider's rights. Storing the reference
     * means the grant is re-read when the action finally runs.
     *
     * Two shapes, because not every requester is a person:
     *   { kind: 'principal', ref: { type: 'user' | 'api_key' | 'dev', … } }
     *   { kind: 'agentRole', role: 'translator', intentId?, autonomyCap? }
     *
     * Null on rows created before this column existed. Those cannot be resolved,
     * so execution refuses them rather than guessing — see `executeApproved`.
     */
    requestedByPrincipal: jsonb('requested_by_principal'),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decisionReason: text('decision_reason'),
    /**
     * Who decided: `human` (default) or `agent` (Module C agent-as-reviewer,
     * Req 11.1). Agent decisions record the reviewing run in approverRunId.
     */
    approverType: text('approver_type').default('human').notNull(),
    /** Reviewing agent run when approverType='agent'. */
    approverRunId: text('approver_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at'),
  },
  (t) => ({
    siteStatusIdx: index('agent_approvals_site_status_idx').on(t.siteId, t.status),
    runCreatedIdx: index('agent_approvals_run_created_idx').on(t.runId, t.createdAt),
    subjectIdx: index('agent_approvals_subject_idx').on(t.subjectType, t.subjectId),
    vetoDueIdx: index('agent_approvals_veto_due_idx')
      .on(t.siteId, t.autoCommitAt)
      .where(sql`${t.kind} = 'veto' and ${t.status} = 'pending'`),
  }),
);

export const agentArtifacts = pgTable(
  'lumibase_agent_artifacts',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    target: text('target'),
    title: text('title').notNull(),
    contentRef: text('content_ref'),
    content: jsonb('content').default({}).notNull(),
    hash: text('hash').notNull(),
    version: integer('version').default(1).notNull(),
    status: text('status').default('draft').notNull(),
    metadata: jsonb('metadata').default({}).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteStatusIdx: index('agent_artifacts_site_status_idx').on(t.siteId, t.status),
    runCreatedIdx: index('agent_artifacts_run_created_idx').on(t.runId, t.createdAt),
    hashIdx: index('agent_artifacts_hash_idx').on(t.hash),
  }),
);

export const agentEvaluations = pgTable(
  'lumibase_agent_evaluations',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    artifactId: text('artifact_id').references(() => agentArtifacts.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    score: integer('score'),
    summary: text('summary').notNull(),
    details: jsonb('details').default({}).notNull(),
    artifactHash: text('artifact_hash'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteStatusIdx: index('agent_evaluations_site_status_idx').on(t.siteId, t.status),
    artifactIdx: index('agent_evaluations_artifact_idx').on(t.artifactId, t.createdAt),
    runCreatedIdx: index('agent_evaluations_run_created_idx').on(t.runId, t.createdAt),
  }),
);

export const agentMemory = pgTable(
  'lumibase_agent_memory',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    scopeId: text('scope_id'),
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id'),
    content: text('content').notNull(),
    embedding: jsonb('embedding'),
    confidence: integer('confidence').default(100).notNull(),
    metadata: jsonb('metadata').default({}).notNull(),
    expiresAt: timestamp('expires_at'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteScopeIdx: index('agent_memory_site_scope_idx').on(t.siteId, t.scope, t.scopeId),
    siteSourceIdx: index('agent_memory_site_source_idx').on(t.siteId, t.sourceType, t.sourceId),
  }),
);
// ---------------------------------------------------------------------------
// Jev J05 (#512) — versioned review profiles and item-bound decision runs
// ---------------------------------------------------------------------------
/**
 * A review profile: which fields a draft review reads and which Decision
 * questions it asks. Rows are immutable — an edit inserts `version + 1` and
 * archives the previous row — so a run always points at the exact rubric it
 * was answered against. `collection` is the collection name (null = any).
 */
export const reviewProfiles = pgTable(
  'lumibase_review_profiles',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collection: text('collection'),
    key: text('key').notNull(),
    version: integer('version').notNull(),
    /** `active` | `archived` */
    status: text('status').default('active').notNull(),
    /** `taxonomy` | `brand-voice` | `brief-alignment` | null (custom). */
    preset: text('preset'),
    /** Top-level field names the review reads. */
    fields: jsonb('fields').default([]).notNull(),
    /** Decision questions keyed by question key. */
    questions: jsonb('questions').default({}).notNull(),
    sourceField: text('source_field'),
    /** Below this confidence a run is `abstained`. */
    minConfidence: real('min_confidence'),
    /** Caveat shown with results, e.g. "no source — not a fact-check". */
    note: text('note'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteKeyVersionUq: uniqueIndex('review_profiles_site_key_version_uq').on(t.siteId, t.key, t.version),
    siteStatusIdx: index('review_profiles_site_status_idx').on(t.siteId, t.status, t.collection),
  }),
);
/**
 * One decision run of a profile against one item revision (or an unsaved
 * snapshot). Ids are uuidv7, supplied by the service. `content_hash` is the
 * sha256 of the canonical projected fields, so a later edit is detectable.
 */
export const reviewRuns = pgTable(
  'lumibase_review_runs',
  {
    id: text('id').primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    profileId: text('profile_id')
      .notNull()
      .references(() => reviewProfiles.id, { onDelete: 'cascade' }),
    profileKey: text('profile_key').notNull(),
    profileVersion: integer('profile_version').notNull(),
    collection: text('collection').notNull(),
    /**
     * Same-site item. Migration 0070 declares the composite FK with
     * `ON DELETE SET NULL (item_id)`, which keeps `site_id`; Drizzle has no
     * column-list form, so that FK lives in SQL only.
     */
    itemId: text('item_id'),
    revisionId: text('revision_id'),
    contentHash: text('content_hash').notNull(),
    /** `item` | `snapshot` */
    source: text('source').notNull(),
    /** Fields of the profile the caller could not read; never sent. */
    omittedFields: jsonb('omitted_fields').default([]).notNull(),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    /** `running` | `success` | `abstained` | `error` */
    status: text('status').notNull(),
    provider: text('provider'),
    model: text('model'),
    calibrated: boolean('calibrated'),
    answers: jsonb('answers'),
    usage: jsonb('usage'),
    latencyMs: integer('latency_ms'),
    errorCode: text('error_code'),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: createdAt(),
    completedAt: timestamp('completed_at'),
  },
  (t) => ({
    // Scoped to the principal so two callers that pick the same key never share a run.
    siteIdempotencyUq: uniqueIndex('review_runs_site_principal_idempotency_uq').on(
      t.siteId,
      t.principalType,
      t.principalId,
      t.idempotencyKey,
    ),
    siteItemIdx: index('review_runs_site_item_idx').on(t.siteId, t.itemId, t.createdAt),
    createdIdx: index('review_runs_created_idx').on(t.createdAt),
  }),
);
/** Editor verdict on one answer of a run. One row per principal and question. */
export const reviewFeedback = pgTable(
  'lumibase_review_feedback',
  {
    id: text('id').primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => reviewRuns.id, { onDelete: 'cascade' }),
    questionKey: text('question_key').notNull(),
    /** `accept` | `edit` | `reject` */
    verdict: text('verdict').notNull(),
    editedValue: jsonb('edited_value'),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    runQuestionPrincipalUq: uniqueIndex('review_feedback_run_question_principal_uq').on(
      t.siteId,
      t.runId,
      t.questionKey,
      t.principalId,
    ),
  }),
);
// ---------------------------------------------------------------------------
// Jev J09 (#516) — draft-review pilot timing
// ---------------------------------------------------------------------------
/**
 * One editor review session on a pilot collection: from opening the editor
 * to the first successful save. `baseline` sessions run with the review panel
 * hidden, `assisted` sessions with it shown; the pilot compares the two.
 * `viewed_questions` lists the suggestions of `run_id` that were rendered to
 * the editor, so acceptance rates are computed over viewed suggestions only.
 * No content is stored. Ids are uuidv7, supplied by the service.
 */
export const reviewSessions = pgTable(
  'lumibase_review_sessions',
  {
    id: text('id').primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    /**
     * Same-site item. Migration 0070 declares the composite FK with
     * `ON DELETE SET NULL (item_id)`, which keeps `site_id`; Drizzle has no
     * column-list form, so that FK lives in SQL only.
     */
    itemId: text('item_id'),
    /** `baseline` | `assisted` */
    mode: text('mode').notNull(),
    runId: text('run_id').references(() => reviewRuns.id, { onDelete: 'set null' }),
    viewedQuestions: jsonb('viewed_questions').default([]).notNull(),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    durationMs: integer('duration_ms').notNull(),
    locale: text('locale'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteCreatedIdx: index('review_sessions_site_created_idx').on(t.siteId, t.createdAt),
    /** Lookup for the item FK's ON DELETE (migration 0070). */
    siteItemIdx: index('review_sessions_site_item_idx').on(t.siteId, t.itemId),
    siteRunIdx: index('review_sessions_site_run_idx').on(t.siteId, t.runId),
  }),
);

// ---------------------------------------------------------------------------
// Jev J11 (#518) — shadow-first tagging and review-queue routing
// ---------------------------------------------------------------------------

/**
 * One metadata action proposed by a Flows automation node (`ai:apply-tags`,
 * `editorial:route`) for one item in one flow run. `shadow` rows record the
 * proposal only; `live` rows went through the governed harness, capped at L1,
 * so the write waits for a human approval (`approval_id`). The audit chain is
 * by id: `revision_id` (input revision) → `review_run_id` (decision) → this row
 * → `lumibase_review_feedback` (run id + question key). Ids are uuidv7.
 * Unique per (site, flow run, node, item), so a redelivered job never records
 * or proposes twice.
 */
export const aiAutomationActions = pgTable(
  'lumibase_ai_automation_actions',
  {
    id: text('id').primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    flowRunId: text('flow_run_id').notNull(),
    nodeId: text('node_id').notNull(),
    reviewRunId: text('review_run_id').references(() => reviewRuns.id, { onDelete: 'set null' }),
    collection: text('collection').notNull(),
    itemId: text('item_id').notNull(),
    revisionId: text('revision_id'),
    contentHash: text('content_hash'),
    /** `tag` | `route` */
    action: text('action').notNull(),
    /** `shadow` | `live` */
    mode: text('mode').notNull(),
    /** `pending` | `recorded` | `skipped` | `noop` | `pending_approval` | `applied` | `denied` | `rejected` | `reverted` */
    status: text('status').notNull(),
    /** Why the action was skipped, forced to shadow, or denied. */
    reason: text('reason'),
    questionKey: text('question_key'),
    locale: text('locale'),
    provider: text('provider'),
    model: text('model'),
    profileKey: text('profile_key'),
    profileVersion: integer('profile_version'),
    confidence: real('confidence'),
    /** Confidence at or above the locale/action threshold (the auto-action zone). */
    inZone: boolean('in_zone').default(false).notNull(),
    proposed: jsonb('proposed'),
    applied: boolean('applied').default(false).notNull(),
    previous: jsonb('previous'),
    /** `lumibase_agent_approvals.id` of a live proposal. */
    approvalId: text('approval_id'),
    agentRunId: text('agent_run_id'),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    revertedAt: timestamp('reverted_at'),
    revertedBy: text('reverted_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteRunNodeItemUq: uniqueIndex('ai_automation_actions_site_run_node_item_uq').on(
      t.siteId,
      t.flowRunId,
      t.nodeId,
      t.itemId,
    ),
    siteCreatedIdx: index('ai_automation_actions_site_created_idx').on(t.siteId, t.createdAt),
    /** Same-site item (migration 0070); erasure of the item removes this row. */
    itemFk: foreignKey({
      name: 'lumibase_ai_automation_actions_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    siteItemIdx: index('ai_automation_actions_site_item_idx').on(t.siteId, t.collection, t.itemId),
  }),
);

// ---------------------------------------------------------------------------
// Governed retrieval — pgvector chunk store (ADR-016, R05 #1032)
// ---------------------------------------------------------------------------

/**
 * Tables that exist only where the extension they need is installed
 * (migration 0076 skips them otherwise). Schema-drift checks treat their
 * absence as expected; `rls-policies.sql` keeps the same list.
 */
export const OPTIONAL_EXTENSION_TABLES: readonly string[] = ['lumibase_retrieval_chunks'];

/** pgvector `vector` without a fixed size: each row records its own model and size. */
const pgVector = customType<{ data: number[]; driverData: string }>({
  dataType: () => 'vector',
  toDriver: (value) => `[${value.join(',')}]`,
  fromDriver: (value) => JSON.parse(value) as number[],
});

const tsVector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/**
 * One chunk — text from one field of one item — for the pgvector retrieval
 * engine. Optional table: migration 0076 creates it only where the `vector`
 * extension is available. Derived data; PostgreSQL items stay the source of
 * truth and every hit is re-authorized through ItemService.
 */
export const retrievalChunks = pgTable(
  'lumibase_retrieval_chunks',
  {
    /** Deterministic per item, field and position (`retrieval-index.ts`). */
    id: text('id').notNull(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    itemId: text('item_id').notNull(),
    field: text('field').notNull(),
    position: integer('position').notNull(),
    /** `items.version` the chunk was built from. */
    revision: integer('revision').notNull(),
    /** Item status, so a status row rule is a pre-filter (ADR-016 decision 8). */
    status: text('status').notNull(),
    dataClasses: jsonb('data_classes').default([]).notNull(),
    text: text('text').notNull(),
    /** `model@dimensions`; null when the chunk has no vector. */
    vectorVersion: text('vector_version'),
    dimensions: integer('dimensions'),
    embedding: pgVector('embedding'),
    tsv: tsVector('tsv').generatedAlwaysAs(sql`to_tsvector('simple', "text")`),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.siteId, t.id] }),
    itemIdx: index('retrieval_chunks_item_idx').on(t.siteId, t.collection, t.itemId),
  }),
);

/**
 * Per-chunk embedding cache (migration 0077): the vector a chunk's text was
 * embedded to, keyed by the chunk id and checked against the SHA-256 of the
 * text and the `model@dimensions` version. The retrieval indexer reuses a
 * matching row instead of calling the embedding provider again (unchanged
 * re-index, retried job, PATCH loop). Plain `real[]`: no pgvector needed.
 */
export const retrievalEmbeddings = pgTable(
  'lumibase_retrieval_embeddings',
  {
    /** Chunk id (`retrieval-index.ts` `chunkId`): collection, item, field and position. */
    id: text('id').notNull(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    itemId: text('item_id').notNull(),
    /** SHA-256 hex of the chunk text the vector was computed from. */
    contentHash: text('content_hash').notNull(),
    /** `model@dimensions` of the vector. */
    vectorVersion: text('vector_version').notNull(),
    embedding: real('embedding').array().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.siteId, t.id] }),
    itemIdx: index('retrieval_embeddings_item_idx').on(t.siteId, t.collection, t.itemId),
  }),
);

