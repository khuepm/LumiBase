import { activity, agentApprovals, settings, type Database } from '@lumibase/database';
import { and, eq, gt, gte, isNull, lt, lte, min, or, sql, type SQL } from 'drizzle-orm';
import { publishSettingEvent } from '../modules/cdc/change-feed/settings-events';

/**
 * How long a parked approval waits for a decision, per site.
 *
 * The deadline is written on the approval when it is parked. Changing the
 * setting never touches an approval that already exists, and an approval with
 * no deadline never expires.
 */

export const APPROVAL_SETTINGS_KEY = 'agentApprovals';
export const APPROVAL_TTL_DEFAULT_HOURS = 168;
export const APPROVAL_TTL_MIN_HOURS = 1;
export const APPROVAL_TTL_MAX_HOURS = 2160;

/** An overdue approval still `pending` after this long means the sweep is not running. */
const SWEEP_OVERDUE_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;

export interface ApprovalTtl {
  /** `null`: approvals of this site do not expire, by choice. */
  ttlHours: number | null;
  source: 'default' | 'site';
  /** A stored value exists but is unusable, so the default applies. */
  storedInvalid: boolean;
}

export interface ApprovalPolicyFinding {
  code: 'APPROVAL_TTL_STORED_INVALID' | 'APPROVAL_SWEEP_OVERDUE';
  message: string;
  count?: number;
}

export interface ApprovalPolicyView {
  ttlHours: number | null;
  source: 'default' | 'site';
  bounds: { minHours: number; maxHours: number; defaultHours: number };
  counts: { pending: number; pendingWithoutExpiry: number; expiringWithin24h: number; expiredLast30d: number };
  nextExpiryAt: string | null;
  humanOnlySkills: string[];
  findings: ApprovalPolicyFinding[];
}

export class ApprovalPolicyError extends Error {
  readonly code = 'APPROVAL_TTL_INVALID';
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalPolicyError';
  }
}

const TTL_RULE = `ttlHours must be an integer between ${APPROVAL_TTL_MIN_HOURS} and ${APPROVAL_TTL_MAX_HOURS}, or null.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidTtl(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= APPROVAL_TTL_MIN_HOURS &&
      value <= APPROVAL_TTL_MAX_HOURS)
  );
}

/** `null` when `value` may be stored under {@link APPROVAL_SETTINGS_KEY}, else the problem. */
export function validateApprovalSettings(value: unknown): string | null {
  if (!isRecord(value)) return `${APPROVAL_SETTINGS_KEY} must be an object.`;
  return value['ttlHours'] === undefined || isValidTtl(value['ttlHours']) ? null : TTL_RULE;
}

/**
 * Reads a stored setting. An unusable value gives the default, not "never
 * expires" (which would loosen the site) and not the minimum (which would throw
 * away work people are about to look at).
 */
export function parseApprovalTtl(value: unknown): ApprovalTtl {
  const fallback = { ttlHours: APPROVAL_TTL_DEFAULT_HOURS, source: 'default' as const };
  if (value === undefined) return { ...fallback, storedInvalid: false };
  if (!isRecord(value)) return { ...fallback, storedInvalid: true };
  const ttl = value['ttlHours'];
  if (ttl === undefined) return { ...fallback, storedInvalid: false };
  return isValidTtl(ttl)
    ? { ttlHours: ttl, source: 'site', storedInvalid: false }
    : { ...fallback, storedInvalid: true };
}

/** Deadline of an approval parked at `now`; `null` when the site has none. */
export function approvalDeadline(ttl: Pick<ApprovalTtl, 'ttlHours'>, now: Date): Date | null {
  return ttl.ttlHours === null ? null : new Date(now.getTime() + ttl.ttlHours * HOUR_MS);
}

/**
 * The deadline half of every guarded decision UPDATE. It belongs in the
 * statement, not in a read before it: that is what makes deciding and expiring
 * exclude each other.
 */
export function approvalNotExpired(now: Date): SQL {
  return or(isNull(agentApprovals.expiresAt), gt(agentApprovals.expiresAt, now))!;
}

export class ApprovalPolicyService {
  constructor(private readonly deps: { db: Database; siteId: string }) {}

  async getTtl(): Promise<ApprovalTtl> {
    const [row] = await this.deps.db
      .select({ value: settings.value })
      .from(settings)
      .where(and(eq(settings.siteId, this.deps.siteId), eq(settings.key, APPROVAL_SETTINGS_KEY)))
      .limit(1);
    return parseApprovalTtl(row?.value);
  }

  async describe(input: { humanOnlySkills: string[]; now?: Date }): Promise<ApprovalPolicyView> {
    const now = input.now ?? new Date();
    const ttl = await this.getTtl();
    const pending = eq(agentApprovals.status, 'pending');
    const count = (where: SQL | undefined) => sql<number>`(count(*) filter (where ${where}))::int`;
    const [row] = await this.deps.db
      .select({
        pending: count(pending),
        pendingWithoutExpiry: count(and(pending, isNull(agentApprovals.expiresAt))),
        expiringWithin24h: count(
          and(
            pending,
            gt(agentApprovals.expiresAt, now),
            lte(agentApprovals.expiresAt, new Date(now.getTime() + 24 * HOUR_MS)),
          ),
        ),
        expiredLast30d: count(
          and(
            eq(agentApprovals.status, 'expired'),
            gte(agentApprovals.decidedAt, new Date(now.getTime() - 30 * 24 * HOUR_MS)),
          ),
        ),
        overdue: count(and(pending, lt(agentApprovals.expiresAt, new Date(now.getTime() - SWEEP_OVERDUE_MS)))),
      })
      .from(agentApprovals)
      .where(and(eq(agentApprovals.siteId, this.deps.siteId), eq(agentApprovals.kind, 'approval')));
    const [next] = await this.deps.db
      .select({ at: min(agentApprovals.expiresAt) })
      .from(agentApprovals)
      .where(
        and(
          eq(agentApprovals.siteId, this.deps.siteId),
          eq(agentApprovals.kind, 'approval'),
          pending,
          gt(agentApprovals.expiresAt, now),
        ),
      );

    const findings: ApprovalPolicyFinding[] = [];
    if (ttl.storedInvalid) {
      findings.push({
        code: 'APPROVAL_TTL_STORED_INVALID',
        message: `The stored ${APPROVAL_SETTINGS_KEY} setting is not usable, so the default of ${APPROVAL_TTL_DEFAULT_HOURS} hours applies. ${TTL_RULE}`,
      });
    }
    const overdue = row?.overdue ?? 0;
    if (overdue > 0) {
      findings.push({
        code: 'APPROVAL_SWEEP_OVERDUE',
        message: 'Approvals passed their deadline more than 15 minutes ago and are still pending: the expiry sweep is not running.',
        count: overdue,
      });
    }

    return {
      ttlHours: ttl.ttlHours,
      source: ttl.source,
      bounds: { minHours: APPROVAL_TTL_MIN_HOURS, maxHours: APPROVAL_TTL_MAX_HOURS, defaultHours: APPROVAL_TTL_DEFAULT_HOURS },
      counts: {
        pending: row?.pending ?? 0,
        pendingWithoutExpiry: row?.pendingWithoutExpiry ?? 0,
        expiringWithin24h: row?.expiringWithin24h ?? 0,
        expiredLast30d: row?.expiredLast30d ?? 0,
      },
      nextExpiryAt: next?.at ? next.at.toISOString() : null,
      humanOnlySkills: input.humanOnlySkills,
      findings,
    };
  }

  /**
   * Sets the TTL for approvals parked from now on. Read-modify-write under a row
   * lock, so sibling fields survive and two concurrent changes record each
   * other's value as `before`. Announced on the Change Feed once committed.
   */
  async setTtl(input: {
    ttlHours: number | null;
    actorUserId: string;
    approvalId?: string | null;
    reason?: string | null;
  }): Promise<ApprovalTtl> {
    if (!isValidTtl(input.ttlHours)) throw new ApprovalPolicyError(TTL_RULE);
    const { db, siteId } = this.deps;
    const value = await db.transaction(async (tx) => {
      const where = and(eq(settings.siteId, siteId), eq(settings.key, APPROVAL_SETTINGS_KEY));
      await tx
        .insert(settings)
        .values({ siteId, key: APPROVAL_SETTINGS_KEY, value: {} })
        .onConflictDoNothing({ target: [settings.siteId, settings.key] });
      const [row] = await tx.select({ value: settings.value }).from(settings).where(where).for('update');
      const before = parseApprovalTtl(row?.value);
      const next = { ...(isRecord(row?.value) ? row.value : {}), ttlHours: input.ttlHours };
      await tx.update(settings).set({ value: next, updatedAt: new Date() }).where(where);
      await tx.insert(activity).values({
        siteId,
        action: 'approval.policy_updated',
        userId: input.actorUserId,
        payload: {
          before: { ttlHours: before.ttlHours, source: before.source },
          after: { ttlHours: input.ttlHours },
          actorUserId: input.actorUserId,
          approvalId: input.approvalId ?? null,
          reason: input.reason ?? null,
        },
      });
      return next;
    });
    await publishSettingEvent(
      { db, siteId, actor: { type: 'user', id: input.actorUserId }, source: input.approvalId ? 'agent' : 'api' },
      { key: APPROVAL_SETTINGS_KEY, operation: 'update', value },
    );
    return { ttlHours: input.ttlHours, source: 'site', storedInvalid: false };
  }
}
