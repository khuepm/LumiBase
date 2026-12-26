import { and, asc, eq, isNull, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { formSubmissions, type Database } from '@lumibase/database';
import type { CacheProvider, QueueProvider, RateLimiterProvider } from '@lumibase/runtime';
import { FORM_SUBMISSION_EVENT, formEventCollection } from '@lumibase/contracts/schemas';
import { formatSafeError } from '@lumibase/contracts/utils';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';
import { batchForOpenSites, type SiteWorkGate } from '../../platform/tenant-state';
import type { EmailService } from '../../services/email/email-service';
import { escapeHtml } from '../../services/email/render';
import { environmentNotificationsAllowed, environmentOriginOf } from '../../services/environments/isolation';
import { dispatchFormEvent, type FormSubmissionEvent } from '../../services/flow-dispatch';
import { AuditLogger } from '../audit/logger';
import { CDC_DISPATCH_QUEUE } from '../cdc/change-feed/dispatcher';
import { OutboxWriter } from '../cdc/change-feed/outbox-writer';
import { SuppressionService } from '../email/suppression';
import { maskAnswers } from './crypto';
import { HOUR_S, notifyHourlyLimit } from './limits';
import { NotifyBudgetError, notifyMailsPerDay, siteStaffRecipients, takeNotifyBudget } from './notify-policy';
import { FormService, type FormDefinition } from './service';

/**
 * What happens after a submission is stored (#922): a Change Feed event, the
 * flows that listen for the form, and an email to the recipients staff chose.
 *
 * The submission row is the outbox. A worker claims it by moving `route_after`
 * ahead (a lease); if it dies, the minute sweep claims the row again when the
 * lease ends. So every step runs at least once, and a consumer deduplicates on
 * the submission id. Spam is never claimed. Personal data leaves masked.
 *
 * Neither step is tried for ever, and what a retry must not repeat is kept on
 * the row. The email has `NOTIFY_MAX_ATTEMPTS`; the event
 * and the flows have `DISPATCH_MAX_ATTEMPTS`, after which the submission gets
 * the flag `dispatch_failed`, an audit entry, and leaves the queue.
 */

const LEASE_MS = 5 * 60_000;
export const NOTIFY_MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [1, 5, 30, 120];
/** Tries of the event and the flows of one submission, five minutes apart. */
export const DISPATCH_MAX_ATTEMPTS = 5;
export const DISPATCH_FAILED_FLAG = 'dispatch_failed';

export interface RoutingDeps {
  db: Database;
  emailService: EmailService | null;
  queue?: QueueProvider;
  /** Counts the site's notification emails of the day. Without it no email is sent. */
  cache?: CacheProvider;
  /** Holds back notification emails above `notifyHourlyLimit` per form (`limits.ts`; `0` = no limit, absent = the default). */
  rateLimiter?: RateLimiterProvider;
  notifyHourlyLimit?: number;
  /** Recipients the site's notifications may reach per day (`notify-policy.ts`; absent = the default). */
  notifyMailsPerDay?: number;
  scope?: SiteScope;
  /** The sweep leaves the submissions of a site that is not accepting writes (#1106). */
  tenantGate?: SiteWorkGate;
  now?: () => Date;
}

type Row = typeof formSubmissions.$inferSelect;

/** Rows with work left that nobody holds. */
function dueWhere(now: Date): SQL {
  return and(
    ne(formSubmissions.status, 'spam'),
    or(isNull(formSubmissions.dispatchedAt), eq(formSubmissions.notifyStatus, 'pending')),
    lte(formSubmissions.routeAfter, now),
  )!;
}

async function claim(deps: RoutingDeps, siteId: string, id: string, now: Date): Promise<Row | null> {
  const [row] = await deps.db
    .update(formSubmissions)
    // A try of the event and the flows is counted here, when the row is taken:
    // a worker that hangs or dies has used one all the same.
    .set({
      routeAfter: new Date(now.getTime() + LEASE_MS),
      dispatchAttempts: sql`${formSubmissions.dispatchAttempts} + case when ${formSubmissions.dispatchedAt} is null then 1 else 0 end`,
    })
    .where(and(eq(formSubmissions.siteId, siteId), eq(formSubmissions.id, id), dueWhere(now)))
    .returning();
  return row ?? null;
}

async function save(deps: RoutingDeps, row: Row, set: Partial<typeof formSubmissions.$inferInsert>, only?: SQL): Promise<void> {
  await deps.db.update(formSubmissions).set(set).where(and(eq(formSubmissions.siteId, row.siteId), eq(formSubmissions.id, row.id), only));
}

async function publish(deps: RoutingDeps, form: FormDefinition, row: Row): Promise<void> {
  const { db, queue, cache } = deps;
  const { siteId } = row;
  const data = maskAnswers(row);
  const submittedAt = row.createdAt.toISOString();
  // A retry after the flows failed must not write the event a second time.
  if (!row.feedWrittenAt) {
    const written = await new OutboxWriter({ db, siteId, cache, getSensitiveFields: async () => new Set<string>() }).write(
      {
        resource: 'form',
        collection: formEventCollection(form.key),
        itemId: row.id,
        operation: 'create',
        payload: { formId: form.id, formKey: form.key, submittedAt, data },
      },
      { type: 'system' },
      'system',
    );
    if (written.failed) throw new Error('The change feed event could not be written.');
    await save(deps, row, { feedWrittenAt: new Date() });
    if (written.written && queue) await queue.enqueue(CDC_DISPATCH_QUEUE, 'dispatch', { siteId }).catch(() => undefined);
  }
  const event: FormSubmissionEvent = {
    type: FORM_SUBMISSION_EVENT,
    submissionId: row.id,
    submittedAt,
    form: { id: form.id, key: form.key, name: form.name },
    data,
  };
  await dispatchFormEvent({ db, siteId, queue }, event);
}

function answerText(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  return value === undefined || value === null ? '' : String(value);
}

/** The notification. Everything a visitor typed is escaped, and never becomes a header. */
export function renderNotification(form: Pick<FormDefinition, 'name' | 'fields'>, row: Pick<Row, 'id' | 'createdAt' | 'data' | 'sensitiveFields'>) {
  const data = maskAnswers(row);
  const lines = form.fields.filter((f) => f.name in data).map((f) => [f.label, answerText(data[f.name])] as const);
  const footer = `Submission ${row.id}, ${row.createdAt.toISOString()}. Personal data is hidden; open the form in Studio to read it.`;
  return {
    subject: `New answer: ${form.name}`.replace(/[\r\n]+/g, ' ').slice(0, 200),
    text: `${lines.map(([l, v]) => `${l}: ${v}`).join('\n')}\n\n${footer}`,
    html: `<table>${lines
      .map(([l, v]) => `<tr><th align="left" valign="top">${escapeHtml(l)}</th><td>${escapeHtml(v).replace(/\n/g, '<br>')}</td></tr>`)
      .join('')}</table><p>${escapeHtml(footer)}</p>`,
  };
}

async function addressHash(address: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The notification of one submission. Each recipient gets a message of their
 * own, so a retry reaches only those an earlier try did not.
 */
async function notify(deps: RoutingDeps, form: FormDefinition, row: Row, now: Date): Promise<void> {
  const chosen = form.settings.notifyEmails;
  if (chosen.length === 0) return save(deps, row, { notifyStatus: 'none' });
  // A form writes to staff of its site only; anyone else is left out, whoever saved the form.
  const own = await siteStaffRecipients(deps.db, row.siteId, chosen);
  if (own.length === 0) return save(deps, row, { notifyStatus: 'failed', notifyError: 'No recipient is an active Studio user of this site.' });
  const wanted = await new SuppressionService({ db: deps.db }).filter({ siteId: row.siteId, emails: own });
  if (wanted.length === 0) return save(deps, row, { notifyStatus: 'failed', notifyError: 'Every recipient is on the suppression list.' });
  if (!deps.emailService) return save(deps, row, { notifyStatus: 'failed', notifyError: 'Email is not configured on this deployment.' });
  const skipped = new Set(chosen.map((e) => e.trim().toLowerCase())).size - own.length;
  const note = skipped > 0 ? `${skipped} recipient(s) left out: not an active Studio user of this site.` : null;

  const done = new Set(row.notifiedRecipients);
  const pending: Array<{ address: string; hash: string }> = [];
  for (const address of wanted) {
    const hash = await addressHash(address);
    if (!done.has(hash)) pending.push({ address, hash });
  }
  if (pending.length === 0) return save(deps, row, { notifyStatus: 'sent', notifyError: note });

  // The visitor decides how many submissions there are, not how many emails staff
  // get. Only a first attempt counts, so retries of one message use one unit. An
  // unavailable limiter lets the email out: the site's day below still bounds it.
  if (row.notifyAttempts === 0) {
    const verdict = await consumeRateLimit(deps.rateLimiter, `rl:${row.siteId}:forms:notify:${form.id}`, deps.notifyHourlyLimit ?? notifyHourlyLimit(undefined), HOUR_S);
    if (verdict.status === 'block') {
      await limitReached(deps, row.siteId, 'form_notifications_suppressed', { limit: 'form_hour', formId: form.id }, `${form.id}:${Math.floor(now.getTime() / 3_600_000)}`);
      return save(deps, row, { notifyStatus: 'suppressed', notifyError: null });
    }
  }

  const attempts = row.notifyAttempts + 1;
  let error: string | null = null;
  try {
    // The site's day, in recipients. Taken for what this try sends; what the
    // mail server refuses is given back, so a retry does not count twice.
    const budget = await takeNotifyBudget(deps.cache, row.siteId, pending.length, deps.notifyMailsPerDay ?? notifyMailsPerDay(undefined), now.getTime());
    const mail = renderNotification(form, row);
    let refused = 0;
    for (const { address, hash } of pending) {
      try {
        const result = await deps.emailService.send({ to: [address], ...mail });
        if (result.ok) {
          // Written at once: whatever happens next, this person is not written to again.
          done.add(hash);
          await save(deps, row, { notifiedRecipients: [...done] });
          continue;
        }
        refused += 1;
        error ??= result.error || 'The mail server refused the message.';
      } catch (err) {
        // Not given back: nobody knows whether the message left.
        error ??= err instanceof Error && err.message ? err.message : 'Sending failed.';
      }
    }
    if (refused > 0) await budget.refund(refused);
  } catch (err) {
    if (!(err instanceof NotifyBudgetError)) throw err;
    // Used up: this answer stays in the inbox without an email, like one above the hourly limit.
    if (err.reason === 'exceeded') {
      await limitReached(deps, row.siteId, 'form_notifications_suppressed', { limit: 'site_day', formId: form.id }, `day:${Math.floor(now.getTime() / 86_400_000)}`);
      return save(deps, row, { notifyStatus: 'suppressed', notifyError: err.message });
    }
    error = err.message;
  }
  if (error === null) return save(deps, row, { notifyStatus: 'sent', notifyAttempts: attempts, notifyError: note });
  const retry = attempts < NOTIFY_MAX_ATTEMPTS;
  return save(deps, row, {
    notifyStatus: retry ? 'pending' : 'failed',
    notifyAttempts: attempts,
    notifyError: error.slice(0, 500),
    ...(retry ? { routeAfter: new Date(now.getTime() + RETRY_MINUTES[attempts - 1]! * 60_000) } : {}),
  });
}

/**
 * Tell the site that a limit holds back its notifications: one audit entry per
 * limit and window, not one per answer. Without a cache to remember the first
 * one, every answer writes its own.
 */
async function limitReached(deps: RoutingDeps, siteId: string, event: string, metadata: Record<string, unknown>, window: string): Promise<void> {
  try {
    const seen = deps.cache ? await deps.cache.increment(`fnl:${siteId}:${window}`, 1, { ttl: 2 * 86_400 }).catch(() => 1) : 1;
    if (seen !== 1) return;
    console.warn(`[forms] ${event}`, { siteId, ...metadata });
    await new AuditLogger({ db: deps.db, siteId }).write({ event, requestId: null, metadata: { siteId, ...metadata } });
  } catch (err) {
    console.error('[forms] audit failed', { siteId, event, err: formatSafeError(err) });
  }
}

/** The event and the flows are given up: flagged on the row, audited, out of the queue. */
async function giveUpDispatch(deps: RoutingDeps, row: Row, now: Date, err: unknown): Promise<void> {
  console.error('[forms] routing given up', { submissionId: row.id, attempts: row.dispatchAttempts, err: formatSafeError(err) });
  const flags = Array.isArray(row.flags) ? (row.flags as unknown[]).filter((f) => f !== DISPATCH_FAILED_FLAG) : [];
  await save(deps, row, { dispatchedAt: now, flags: [...flags, DISPATCH_FAILED_FLAG] });
  await new AuditLogger({ db: deps.db, siteId: row.siteId }).write({
    event: 'form_submission_dispatch_failed',
    requestId: null,
    metadata: { siteId: row.siteId, formId: row.formId, submissionId: row.id, attempts: row.dispatchAttempts },
  });
}

/** Route one submission if it has work left and nobody else holds it. */
export async function routeSubmission(deps: RoutingDeps, siteId: string, id: string): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const row = await claim(deps, siteId, id, now);
  if (!row) return false;
  const form = await new FormService({ db: deps.db, siteId, capabilities: { encryption: false, challenge: false } }).find(row.formId);
  if (!form) return false;
  // A content environment (#853) feeds no consumer and runs no flow, and mails
  // only when its admin allowed that. An error here leaves the row for a retry.
  const environment = (await environmentOriginOf(deps.db, siteId)) !== null;
  if (environment && !(await environmentNotificationsAllowed(deps.db, siteId))) {
    await save(deps, row, { dispatchedAt: now, notifyStatus: 'none' });
    return true;
  }
  if (!row.dispatchedAt) {
    if (row.dispatchAttempts > DISPATCH_MAX_ATTEMPTS) {
      // Every try was used without an answer: workers that hung or died.
      await giveUpDispatch(deps, row, now, new Error('No try finished.'));
    } else {
      try {
        if (!environment) await publish(deps, form, row);
      } catch (err) {
        // Under the cap the lease ends and the next sweep tries again.
        if (row.dispatchAttempts < DISPATCH_MAX_ATTEMPTS) throw err;
        await giveUpDispatch(deps, row, now, err);
      }
      // Outside the `try`: when only this write fails, nothing is given up.
      if (!row.dispatchedAt) await save(deps, row, { dispatchedAt: now }, sql`${formSubmissions.dispatchedAt} is null`);
    }
  }
  if (row.notifyStatus === 'pending') await notify(deps, form, row, now);
  return true;
}

/** Minute backstop on both runtimes: rows the request did not finish, and due retries. */
export async function sweepFormRouting(deps: RoutingDeps, opts: { limit?: number; budgetMs?: number } = {}): Promise<number> {
  const started = Date.now();
  // Routing mails staff and starts flows: work on the site's behalf. A site not
  // accepting writes keeps its submissions due, and they are read past so they
  // cannot fill the batch; they are routed on the first pass after it reopens.
  // The batch is dealt round robin: the oldest row of every site, then the
  // second oldest, so a site with a long queue cannot keep the others waiting.
  const due = await batchForOpenSites(deps.tenantGate, 'write', (excluded) => {
    const ranked = deps.db
      .select({
        id: formSubmissions.id,
        siteId: formSubmissions.siteId,
        routeAfter: formSubmissions.routeAfter,
        turn: sql<number>`row_number() over (partition by ${formSubmissions.siteId} order by ${formSubmissions.routeAfter})`.as('turn'),
      })
      .from(formSubmissions)
      .where(and(
        dueWhere(deps.now?.() ?? new Date()),
        siteScopeWhere(formSubmissions.siteId, deps.scope),
        excluded.length > 0 ? notInArray(formSubmissions.siteId, [...excluded]) : undefined,
      ))
      .as('ranked');
    return deps.db
      .select({ id: ranked.id, siteId: ranked.siteId })
      .from(ranked)
      .orderBy(asc(ranked.turn), asc(ranked.routeAfter))
      .limit(opts.limit ?? 100);
  });
  let routed = 0;
  for (const row of due) {
    if (Date.now() - started > (opts.budgetMs ?? 25_000)) break;
    try {
      if (await routeSubmission(deps, row.siteId, row.id)) routed += 1;
    } catch (err) {
      // The lease ends and the next sweep tries again.
      console.error('[forms] routing failed', { submissionId: row.id, err: formatSafeError(err) });
    }
  }
  return routed;
}

