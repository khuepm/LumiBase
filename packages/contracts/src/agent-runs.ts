import { z } from 'zod';

/**
 * Agent run contract (#1116): how a caller outside the harness submits agent
 * goals, follows their runs and reads their results.
 */

/** Page sizes of `GET /agent/runs` and `GET /agent/goals`. */
export const RUN_PAGE = { defaultLimit: 50, maxLimit: 200 } as const;
export const GOAL_PAGE = { defaultLimit: 100, maxLimit: 200 } as const;

export const AGENT_RUN_STATUSES = [
  'queued',
  'running',
  'awaiting_approval',
  'waiting_user',
  'succeeded',
  'failed',
  'cancelled',
] as const;

const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const pageLimit = (page: { defaultLimit: number; maxLimit: number }) =>
  z.coerce.number().int().min(1).max(page.maxLimit).default(page.defaultLimit);
/** Decoded separately: a cursor the caller may not use answers `INVALID_CURSOR`, not `VALIDATION`. */
const cursor = z.string().optional();

/** Identity of an external agent, as stored on its API key. Same shape as the database check. */
export const AGENT_SCOPE_PATTERN = /^[a-z][a-z0-9_-]{2,47}$/;

export const DISPATCH_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
export const dispatchKeySchema = z.string().regex(DISPATCH_KEY_PATTERN, 'dispatchKey must be 8-128 characters of A-Z a-z 0-9 . _ : -');

export const runListQuerySchema = z.object({
  goalId: recordId.optional(),
  /** Repeatable; several values are combined with OR. */
  status: z.array(z.enum(AGENT_RUN_STATUSES)).default([]),
  stopReason: z.string().regex(/^[a-z0-9_]{1,80}$/).optional(),
  limit: pageLimit(RUN_PAGE),
  cursor,
});
export type RunListQuery = z.infer<typeof runListQuerySchema>;

/** Inputs of the run tools an agent calls: the REST parameters, strict. */
export const AgentRunToolSchemas = {
  getAgentRun: z.strictObject({ runId: recordId, includeResult: z.boolean().optional() }),
  listAgentRuns: z.strictObject({
    goalId: recordId.optional(),
    status: z.array(z.enum(AGENT_RUN_STATUSES)).optional(),
    stopReason: runListQuerySchema.shape.stopReason,
    limit: z.number().int().min(1).max(RUN_PAGE.maxLimit).optional(),
    cursor,
  }),
};
export const AGENT_RUN_TOOL_NAMES = Object.keys(AgentRunToolSchemas) as (keyof typeof AgentRunToolSchemas)[];

export const goalListQuerySchema = z.object({
  dispatchKey: dispatchKeySchema.optional(),
  status: z.string().regex(/^[a-z_]{1,40}$/).optional(),
  limit: pageLimit(GOAL_PAGE),
  cursor,
});
export type GoalListQuery = z.infer<typeof goalListQuerySchema>;

const timestamp = z.iso.datetime();

export const runSummarySchema = z.object({
  id: z.string(),
  goalId: z.string(),
  agentName: z.string(),
  status: z.string(),
  stopReason: z.string().nullable(),
  risk: z.string(),
  error: z.string().nullable(),
  retryOfRunId: z.string().nullable(),
  provider: z.string(),
  model: z.string(),
  createdAt: timestamp,
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  updatedAt: timestamp,
  /** True once the run can no longer change state by itself: stop polling. */
  terminal: z.boolean(),
  counts: z.object({
    toolCalls: z.number().int(),
    pendingApprovals: z.number().int(),
    pendingQuestions: z.number().int(),
  }),
});
export type RunSummary = z.infer<typeof runSummarySchema>;

/**
 * List cursor: the id of the last row returned, versioned and opaque to
 * clients. It carries no position, because a JavaScript date would truncate the
 * column's microseconds and skip or repeat rows; the server compares against
 * the row itself.
 */
export function encodeRunCursor(id: string): string {
  return btoa(JSON.stringify({ v: 1, id })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The row id in `value`, or null for anything {@link encodeRunCursor} did not write. */
export function decodeRunCursor(value: string): string | null {
  if (value.length > 256) return null;
  try {
    const parsed: unknown = JSON.parse(atob(value.replace(/-/g, '+').replace(/_/g, '/')));
    const result = z.strictObject({ v: z.literal(1), id: recordId }).safeParse(parsed);
    return result.success ? result.data.id : null;
  } catch {
    return null;
  }
}

// ── Result payload ─────────────────────────────────────────────────────────

/** Versions `?schemaVersion=` accepts, newest last. Adding a field does not add a version. */
export const RUN_RESULT_SCHEMA_VERSIONS = [1] as const;
/** Largest tool input, tool output or artifact content returned, in bytes of JSON. */
export const RUN_OUTPUT_MAX_BYTES = 64 * 1024;
export const RUN_RESULT_MAX_TOOL_CALLS = 200;
export const RUN_RESULT_MAX_ARTIFACTS = 100;

/** Token usage counted where Core calls the model provider, never taken from a skill. */
export const meteredUsageSchema = z.object({
  source: z.literal('meter'),
  modelCalls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** Model calls whose response carried no usage. They are counted, not estimated. */
  unreportedCalls: z.number().int(),
});
export type MeteredUsage = z.infer<typeof meteredUsageSchema>;

/** Stands in for a value larger than {@link RUN_OUTPUT_MAX_BYTES}. */
export const truncatedValueSchema = z.object({ truncated: z.literal(true), bytes: z.number().int() });

/** Why a value is null although the tool call or artifact has one. */
export const withheldReasonSchema = z.enum(['executed_by_other_principal', 'approved_non_core_tool']);
export type WithheldReason = z.infer<typeof withheldReasonSchema>;

const runDecisionSchema = z.object({
  id: z.string(),
  kind: z.string(),
  status: z.string(),
  createdAt: timestamp,
  expiresAt: timestamp.nullable(),
  decidedAt: timestamp.nullable(),
});

export const runResultV1Schema = z.object({
  schemaVersion: z.literal(1),
  /** True when the run is terminal. False means: poll again. */
  complete: z.boolean(),
  run: runSummarySchema,
  goal: z.object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
    dispatchKey: z.string().nullable(),
    successCriteria: z.unknown(),
  }),
  toolCalls: z.array(
    z.object({
      id: z.string(),
      toolName: z.string(),
      status: z.string(),
      risk: z.string(),
      input: z.unknown(),
      output: z.unknown(),
      outputWithheld: withheldReasonSchema.nullable(),
      error: z.string().nullable(),
      approvalId: z.string().nullable(),
      latencyMs: z.number().int().nullable(),
      createdAt: timestamp,
      finishedAt: timestamp.nullable(),
    }),
  ),
  approvals: z.array(runDecisionSchema),
  questions: z.array(runDecisionSchema),
  artifacts: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      title: z.string(),
      status: z.string(),
      hash: z.string(),
      version: z.number().int(),
      content: z.unknown(),
      contentWithheld: withheldReasonSchema.nullable(),
    }),
  ),
  usage: z.object({
    metered: meteredUsageSchema.nullable(),
    /** What the skills reported about themselves. Not verified by Core. */
    reported: z.object({ source: z.literal('skill_report'), tokens: z.number(), usd: z.number() }),
  }),
  truncated: z.object({ toolCalls: z.boolean(), artifacts: z.boolean() }),
});
export type RunResultV1 = z.infer<typeof runResultV1Schema>;

/**
 * `GET /agent/run-contract`: what this deployment and site support, and who the
 * caller is to it. Read before enabling the feature, and after to verify it.
 */
export const RUN_CONTRACT_VERSION = 1 as const;

const runContractCheckSchema = z.object({
  id: z.enum(['migration', 'queue', 'scoped-credentials-flag']),
  ok: z.boolean(),
  code: z.enum(['MIGRATION_PENDING', 'ASYNC_UNAVAILABLE', 'FLAG_DISABLED']).optional(),
});

export const runContractSchema = z.object({
  contractVersion: z.literal(RUN_CONTRACT_VERSION),
  resultSchemaVersions: z.array(z.number().int()),
  limits: z.object({
    pageDefault: z.number().int(),
    pageMax: z.number().int(),
    outputMaxBytes: z.number().int(),
    resultToolCalls: z.number().int(),
    resultArtifacts: z.number().int(),
    scopedMaxActiveRuns: z.number().int(),
  }),
  scopedCredentials: z.object({ flag: z.string(), enabled: z.boolean() }),
  principal: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('admin') }),
    z.object({ kind: z.literal('agent'), agentScope: z.string(), agentName: z.string() }),
  ]),
  checks: z.array(runContractCheckSchema),
});
export type RunContract = z.infer<typeof runContractSchema>;
