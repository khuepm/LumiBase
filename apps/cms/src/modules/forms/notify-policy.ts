import { and, eq, inArray, sql } from 'drizzle-orm';
import { userSites, users, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { readBound } from '../../services/decision-provider';
import { PermissionService } from '../../services/permission-service';
import { DAY_MS, takeQuotaCounters, type QuotaHold } from '../../services/quota-ledger';
import { normalizeEmail } from '../login-guard/email-normalize';

/**
 * Who a form may write to, and how much a site may send (epic #870).
 *
 * An anonymous visitor decides when a notification goes out and staff decide
 * where it goes, so both ends are bounded here: the recipients are staff of
 * the site, and the site has a number of notification emails a day, counted in
 * recipients. Without a counter no email leaves.
 */

type Env = { readonly FORMS_NOTIFY_MAILS_PER_DAY?: unknown } | undefined;

/** Recipients the notifications of one site may reach per UTC day. `0` sends none. */
export function notifyMailsPerDay(env: Env): number {
  const raw = env?.FORMS_NOTIFY_MAILS_PER_DAY;
  return readBound(typeof raw === 'string' ? raw : undefined, 500, 0, 1_000_000, 'FORMS_NOTIFY_MAILS_PER_DAY');
}

/**
 * The addresses among `emails` that belong to staff of the site: an active,
 * non-anonymous user who may sign in to Studio there. Lower case, in the order
 * given. A member of the website (front-end sign-up, which anyone can do) is
 * not staff, so a form cannot be pointed at an address a visitor registered.
 */
export async function siteStaffRecipients(db: Database, siteId: string, emails: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(emails.map((e) => normalizeEmail(e)))].filter(Boolean);
  if (wanted.length === 0) return [];
  const address = sql<string>`lower(trim(${users.email}))`;
  const members = await db
    .select({ address, userId: users.id })
    .from(userSites)
    .innerJoin(users, eq(users.id, userSites.userId))
    .where(and(eq(userSites.siteId, siteId), eq(users.status, 'active'), eq(users.isAnonymous, false), inArray(address, wanted)));
  const staff = new Set<string>();
  for (const { address: found, userId } of members) {
    // The same answer Studio gives at its door (`middleware/studio-access.ts`).
    const bundle = await new PermissionService({ db, ctx: { userId, siteId, roleId: null, ip: null, headers: {} } }).bundle();
    if (bundle.admin || bundle.appAccess) staff.add(found);
  }
  return wanted.filter((a) => staff.has(a));
}

/** Those of `emails` a form of this site does not write to: not, or no longer, staff of the site. Lower case. */
export async function refusedRecipients(db: Database, siteId: string, emails: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(emails.map((e) => normalizeEmail(e)))].filter(Boolean);
  const own = new Set(await siteStaffRecipients(db, siteId, wanted));
  return wanted.filter((a) => !own.has(a));
}

/** How many of `emails` a form of this site may not write to. */
export async function refusedRecipientCount(db: Database, siteId: string, emails: readonly string[]): Promise<number> {
  const wanted = new Set(emails.map((e) => normalizeEmail(e)));
  return wanted.size - (await siteStaffRecipients(db, siteId, [...wanted])).length;
}

/** `notify_error` of a sent notification that left recipients out, with their number. The inbox reads it. */
export const LEFT_OUT_NOTE = 'recipients_left_out:';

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
