import { and, eq, isNull, lte, ne, or, type SQL } from 'drizzle-orm';
import { formSubmissions } from '@lumibase/database';

/** Submissions with routing work left that nobody holds, as of `now`. */
export function dueWhere(now: Date): SQL {
  return and(
    ne(formSubmissions.status, 'spam'),
    or(isNull(formSubmissions.dispatchedAt), eq(formSubmissions.notifyStatus, 'pending')),
    lte(formSubmissions.routeAfter, now),
  )!;
}
