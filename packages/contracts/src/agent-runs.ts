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
