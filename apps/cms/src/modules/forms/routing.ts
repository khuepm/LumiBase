import { and, asc, eq, isNull, lte, ne, notInArray, or, type SQL } from 'drizzle-orm';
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
import { CDC_DISPATCH_QUEUE } from '../cdc/change-feed/dispatcher';
import { OutboxWriter } from '../cdc/change-feed/outbox-writer';
import { SuppressionService } from '../email/suppression';
import { maskAnswers } from './crypto';
import { formsRoutingEnabled } from './flag';
import { HOUR_S, notifyHourlyLimit } from './limits';
import { FormService, type FormDefinition } from './service';

/**
 * What happens after a submission is stored (#922): a Change Feed event, the
 * flows that listen for the form, and an email to the recipients staff chose.
 *
 * The submission row is the outbox. A worker claims it by moving `route_after`
 * ahead (a lease); if it dies, the minute sweep claims the row again when the
 * lease ends. So every step runs at least once, and a consumer deduplicates on
 * the submission id. Spam is never claimed. Personal data leaves masked.
 */

const LEASE_MS = 5 * 60_000;
export const NOTIFY_MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [1, 5, 30, 120];

export interface RoutingDeps {
  db: Database;
  /** The control-plane database, when `db` serves only some sites (#1110). */
  systemDb?: Database;
  emailService: EmailService | null;
  queue?: QueueProvider;
  cache?: CacheProvider;
  /** Holds back notification emails above `notifyHourlyLimit` per form (`limits.ts`; `0` = no limit, absent = the default). */
  rateLimiter?: RateLimiterProvider;
  notifyHourlyLimit?: number;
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
    .set({ routeAfter: new Date(now.getTime() + LEASE_MS) })
    .where(and(eq(formSubmissions.siteId, siteId), eq(formSubmissions.id, id), dueWhere(now)))
    .returning();
  return row ?? null;
}

async function save(deps: RoutingDeps, row: Row, set: Partial<typeof formSubmissions.$inferInsert>): Promise<void> {
  await deps.db.update(formSubmissions).set(set).where(and(eq(formSubmissions.siteId, row.siteId), eq(formSubmissions.id, row.id)));
}

async function publish(deps: RoutingDeps, form: FormDefinition, row: Row): Promise<void> {
  const { db, queue, cache } = deps;
  const { siteId } = row;
  const data = maskAnswers(row);
  const submittedAt = row.createdAt.toISOString();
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
  if (written.written && queue) await queue.enqueue(CDC_DISPATCH_QUEUE, 'dispatch', { siteId }).catch(() => undefined);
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

async function notify(deps: RoutingDeps, form: FormDefinition, row: Row, now: Date): Promise<void> {
  const to = await new SuppressionService({ db: deps.db }).filter({ siteId: row.siteId, emails: form.settings.notifyEmails });
  if (to.length === 0) {
    const none = form.settings.notifyEmails.length === 0;
    return save(deps, row, none ? { notifyStatus: 'none' } : { notifyStatus: 'failed', notifyError: 'Every recipient is on the suppression list.' });
  }
  if (!deps.emailService) return save(deps, row, { notifyStatus: 'failed', notifyError: 'Email is not configured on this deployment.' });

  // The visitor decides how many submissions there are, not how many emails staff
  // get. Only a first attempt counts, so retries of one message use one unit. An
  // unavailable limiter lets the email out: the write limits already failed closed.
  if (row.notifyAttempts === 0) {
    const verdict = await consumeRateLimit(deps.rateLimiter, `rl:forms:notify:${row.siteId}:${form.id}`, deps.notifyHourlyLimit ?? notifyHourlyLimit(undefined), HOUR_S);
    if (verdict.status === 'block') return save(deps, row, { notifyStatus: 'suppressed', notifyError: null });
  }

  const attempts = row.notifyAttempts + 1;
  let error: string | null = null;
  try {
    const result = await deps.emailService.send({ to, ...renderNotification(form, row) });
    if (!result.ok) error = result.error ?? 'The mail server refused the message.';
  } catch (err) {
    error = err instanceof Error && err.message ? err.message : 'Sending failed.';
  }
  if (error === null) return save(deps, row, { notifyStatus: 'sent', notifyAttempts: attempts, notifyError: null });
  const retry = attempts < NOTIFY_MAX_ATTEMPTS;
  return save(deps, row, {
    notifyStatus: retry ? 'pending' : 'failed',
    notifyAttempts: attempts,
    notifyError: error.slice(0, 500),
    ...(retry ? { routeAfter: new Date(now.getTime() + RETRY_MINUTES[attempts - 1]! * 60_000) } : {}),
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
    if (!environment) await publish(deps, form, row);
    await save(deps, row, { dispatchedAt: now });
  }
  if (row.notifyStatus === 'pending') await notify(deps, form, row, now);
  return true;
}

const FLAG_READS = 10;

/**
 * Sites with work left whose `forms` flag is off. Their submissions wait
 * untouched, however long, so every batch has to leave them out: the oldest
 * rows would otherwise fill it for good.
 */
async function pausedSites(deps: RoutingDeps, now: Date): Promise<string[]> {
  const sites = await deps.db
    .selectDistinct({ siteId: formSubmissions.siteId })
    .from(formSubmissions)
    .where(and(dueWhere(now), siteScopeWhere(formSubmissions.siteId, deps.scope)));
  const paused: string[] = [];
  for (let i = 0; i < sites.length; i += FLAG_READS) {
    const part = sites.slice(i, i + FLAG_READS);
    const on = await Promise.all(part.map(({ siteId }) => formsRoutingEnabled(deps, siteId)));
    paused.push(...part.filter((_, n) => !on[n]).map(({ siteId }) => siteId));
  }
  return paused;
}

/** Minute backstop on both runtimes: rows the request did not finish, and due retries. */
export async function sweepFormRouting(deps: RoutingDeps, opts: { limit?: number; budgetMs?: number } = {}): Promise<number> {
  const started = Date.now();
  // One instant for both reads: a row that falls due in between belongs to a site nobody asked about.
  const now = deps.now?.() ?? new Date();
  const paused = await pausedSites(deps, now);
  // Routing mails staff and starts flows: work on the site's behalf. A site not
  // accepting writes keeps its submissions due, and they are read past so they
  // cannot fill the batch; they are routed on the first pass after it reopens.
  const due = await batchForOpenSites(deps.tenantGate, 'write', (closed) => deps.db
    .select({ id: formSubmissions.id, siteId: formSubmissions.siteId })
    .from(formSubmissions)
    .where(and(
      dueWhere(now),
      siteScopeWhere(formSubmissions.siteId, deps.scope),
      paused.length + closed.length > 0 ? notInArray(formSubmissions.siteId, [...paused, ...closed]) : undefined,
    ))
    .orderBy(asc(formSubmissions.routeAfter))
    .limit(opts.limit ?? 100));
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

