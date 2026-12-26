import { and, eq, inArray, sql } from 'drizzle-orm';
import { settings, userSites, users, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { readBound } from '../../services/decision-provider';
import { readFlowMailPolicy } from '../../services/flow-mail-policy';
import { checkSiteLimits, DAY_MS, parseSiteLimits, takeQuotaCounters, type QuotaHold } from '../../services/quota-ledger';
import { normalizeEmail } from '../login-guard/email-normalize';

/**
 * Who a form may write to, and how much a site may send (epic #870).
 *
 * An anonymous visitor decides when a notification goes out and staff decide
 * where it goes, so both ends are bounded here: the recipients are people of
 * the site or addresses its admin allowed for flow mail, and the site has a
 * number of notification emails a day, counted in recipients. Without a
 * counter no email leaves.
 */

/** `lumibase_settings` key: `{ recipientsPerDay }`. It may only lower the platform's number. */
export const FORMS_MAIL_SETTING_KEY = 'formsMail';
const SITE_MINIMUMS = { recipientsPerDay: 0 } as const;

type Env = { readonly FORMS_NOTIFY_MAILS_PER_DAY?: unknown } | undefined;

/** Recipients the notifications of one site may reach per UTC day. `0` sends none. */
export function notifyMailsPerDay(env: Env): number {
  const raw = env?.FORMS_NOTIFY_MAILS_PER_DAY;
  return readBound(typeof raw === 'string' ? raw : undefined, 500, 0, 1_000_000, 'FORMS_NOTIFY_MAILS_PER_DAY');
}

/**
 * What the site itself allows per day: the platform's number, or the lower one
 * in its `formsMail` setting. A malformed setting reads as `0`, never as more.
 */
export async function siteNotifyMailsPerDay(db: Database, siteId: string, ceiling: number): Promise<number> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, FORMS_MAIL_SETTING_KEY)))
    .limit(1);
  const own = parseSiteLimits(row?.value, SITE_MINIMUMS, 'forms-notify', FORMS_MAIL_SETTING_KEY).recipientsPerDay;
  return Math.min(own ?? ceiling, ceiling);
}

/** Write-time check of `formsMail`: its shape, and that it does not go above the platform's number. */
export function validateFormsMailSetting(value: unknown, env: Env): string | null {
  const problem = checkSiteLimits(value, SITE_MINIMUMS, FORMS_MAIL_SETTING_KEY);
  if (problem) return problem;
  const own = (value as { recipientsPerDay?: number }).recipientsPerDay;
  const ceiling = notifyMailsPerDay(env);
  return own !== undefined && own > ceiling ? `${FORMS_MAIL_SETTING_KEY}.recipientsPerDay may only lower the platform limit (${ceiling}).` : null;
}

/**
 * The addresses among `emails` a form of this site may write to, lower case, in
 * the order given: an active, non-anonymous user of the site, or an address (or
 * `@domain`) in the flow mail allow-list of the site (`flowsMail.allowedRecipients`).
 * Public sign-up adds a membership before the address is proven, so a
 * membership alone is not enough.
 */
export async function allowedNotifyRecipients(db: Database, siteId: string, emails: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(emails.map((e) => normalizeEmail(e)))].filter(Boolean);
  if (wanted.length === 0) return [];
  const listed = new Set((await readFlowMailPolicy(db, siteId, undefined)).allowedRecipients);
  const isListed = (a: string) => listed.has(a) || listed.has(a.slice(a.lastIndexOf('@')));
  const unlisted = wanted.filter((a) => !isListed(a));
  const own = new Set<string>();
  if (unlisted.length > 0) {
    const address = sql<string>`lower(trim(${users.email}))`;
    const members = await db
      .select({ address })
      .from(userSites)
      .innerJoin(users, eq(users.id, userSites.userId))
      .where(and(eq(userSites.siteId, siteId), eq(users.status, 'active'), eq(users.isAnonymous, false), inArray(address, unlisted)));
    for (const m of members) own.add(m.address);
  }
  return wanted.filter((a) => isListed(a) || own.has(a));
}

/** How many of `emails` a form of this site may not write to. */
export async function refusedRecipientCount(db: Database, siteId: string, emails: readonly string[]): Promise<number> {
  const wanted = new Set(emails.map((e) => normalizeEmail(e)));
  return wanted.size - (await allowedNotifyRecipients(db, siteId, [...wanted])).length;
}

export class NotifyBudgetError extends Error {
  constructor(readonly reason: 'exceeded' | 'unavailable') {
    super(reason === 'exceeded' ? 'The daily number of notification emails of this site is used up.' : 'Notification emails cannot be counted right now.');
    this.name = 'NotifyBudgetError';
  }
}

/** The counter of a site's day. The site id is the second segment: the Cloudflare cache keeps one counter object per site. */
export const notifyBudgetKey = (siteId: string, now: number) => `fnm:${siteId}:d:${Math.floor(now / DAY_MS)}`;

/**
 * Take `recipients` from the site's day, all or nothing. Throws
 * {@link NotifyBudgetError}: `exceeded` when the day is used up, `unavailable`
 * when there is no counter or it does not answer. The caller sends nothing in
 * either case, and gives back what a refused send did not use.
 */
export async function takeNotifyBudget(
  cache: CacheProvider | undefined,
  siteId: string,
  recipients: number,
  limit: number,
  now: number,
): Promise<{ refund(unsent: number): Promise<void> }> {
  const unavailable = () => new NotifyBudgetError('unavailable');
  if (!cache) throw unavailable();
  const key = notifyBudgetKey(siteId, now);
  const hold: QuotaHold = await takeQuotaCounters(
    cache,
    [{ key, by: recipients, limit, ttlSeconds: 2 * 86_400, exceeded: () => new NotifyBudgetError('exceeded') }],
    unavailable,
    'forms-notify',
  );
  return { refund: (unsent) => hold.adjust([[key, -unsent]]) };
}
