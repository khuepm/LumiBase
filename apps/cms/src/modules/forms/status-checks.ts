import { and, eq, sql, type SQL } from 'drizzle-orm';
import { formDefinitions, formSubmissions, type Database } from '@lumibase/database';
import { rateLimiterFallbackStatus } from '@lumibase/runtime';
import { dueWhere } from './due';

/**
 * Read-only checks of a site's forms (E07 R6, R10). `GET /api/v1/forms/status`
 * and the feature descriptor run the same functions, so the two cannot
 * disagree. Each works inside a READ ONLY transaction and calls nothing
 * outside the database.
 */

/** `null` = nothing to report. */
export type Finding = { code: string; message: string } | null;

export interface SiteReads {
  db: Database;
  siteId: string;
}

/** Routing runs every minute; a retry waits on purpose and is not due before its time. */
const BACKLOG_MS = 10 * 60_000;

async function anyForm({ db, siteId }: SiteReads, setting: SQL): Promise<boolean> {
  const rows = await db.select({ id: formDefinitions.id }).from(formDefinitions).where(and(eq(formDefinitions.siteId, siteId), setting)).limit(1);
  return rows.length > 0;
}

export const LIMITS_NOT_SHARED = {
  code: 'RATE_LIMIT_NOT_SHARED',
  message: 'The rate limiter counts in the memory of each instance, so the limits of public forms do not hold. Configure the shared counter.',
};
const FALLBACK_RECENT_MS = 60_000;

/**
 * For the catalog, which is handed no rate limiter. Every `/api/v1` request
 * passes the limiter before it reaches a route, so where the counter is not
 * shared, the request that asks has just been counted in memory. A deployment
 * with `LUMIBASE_API_RATE_LIMIT=0` may not show it; the status check does.
 */
export function sharedLimitsFinding(now: Date): Finding {
  const { lastMemoryFallbackAt } = rateLimiterFallbackStatus();
  return lastMemoryFallbackAt !== null && now.getTime() - lastMemoryFallbackAt < FALLBACK_RECENT_MS ? LIMITS_NOT_SHARED : null;
}

export function encryptionFinding(configured: boolean): Finding {
  return configured
    ? null
    : { code: 'ENCRYPTION_UNAVAILABLE', message: 'No encryption key is configured. A form that collects personal data cannot be opened, and people cannot be found by email.' };
}

export async function challengeFinding(reads: SiteReads, configured: boolean): Promise<Finding> {
  if (configured || !(await anyForm(reads, sql`${formDefinitions.settings}->>'requireChallenge' = 'true'`))) return null;
  return { code: 'CHALLENGE_NOT_CONFIGURED', message: 'A form asks for a human check, and no challenge provider is configured. That form refuses every submission.' };
}

export async function emailFinding(reads: SiteReads, configured: boolean): Promise<Finding> {
  const hasRecipients = sql`jsonb_array_length(coalesce(${formDefinitions.settings}->'notifyEmails', '[]'::jsonb)) > 0`;
  if (configured || !(await anyForm(reads, hasRecipients))) return null;
  return { code: 'EMAIL_NOT_CONFIGURED', message: 'A form notifies people by email, and email is not configured on this deployment. Submissions still reach the inbox.' };
}

export async function routingFinding({ db, siteId }: SiteReads, now: Date): Promise<Finding> {
  const late = await db
    .select({ id: formSubmissions.id })
    .from(formSubmissions)
    .where(and(eq(formSubmissions.siteId, siteId), dueWhere(new Date(now.getTime() - BACKLOG_MS))))
    .limit(1);
  return late.length === 0
    ? null
    : { code: 'FORMS_ROUTING_BACKLOG', message: 'Submissions have waited more than 10 minutes for their event, flow or email. Check that the minute cron runs and read its log.' };
}
