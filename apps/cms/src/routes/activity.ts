import { activity } from '@lumibase/database';
import { asc, desc, eq, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { requireSiteAdmin } from '../middleware/site-admin';

export const activityRouter = new Hono<AppEnv>();
activityRouter.use('*', requireSiteAdmin());

/** Columns the activity log sorts on (`?sort=action`, `?sort=-created_at`). */
const ACTIVITY_SORT = {
  created_at: activity.createdAt,
  user_id: activity.userId,
  action: activity.action,
  collection: activity.collection,
  ip: activity.ip,
} as const;

/**
 * ORDER BY of the activity log (#1256 TB08). The Studio table only holds one
 * page of the log, so its headers sort here rather than in the browser. An
 * unknown column falls back to newest first; ties break on the newest entry
 * and then the id, so paging never repeats or skips a row.
 */
export function activityOrder(sort: string | undefined): SQL[] {
  const token = sort?.trim() ?? '';
  const descending = token.startsWith('-');
  const key = descending ? token.slice(1) : token;
  const column = Object.hasOwn(ACTIVITY_SORT, key) ? ACTIVITY_SORT[key as keyof typeof ACTIVITY_SORT] : null;
  if (!column || column === activity.createdAt) {
    const dir = column && !descending ? asc : desc;
    return [dir(activity.createdAt), dir(activity.id)];
  }
  return [descending ? desc(column) : asc(column), desc(activity.createdAt), desc(activity.id)];
}

activityRouter.get('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');

  // Basic pagination
  const limit = parseInt(c.req.query('limit') || '50', 10);
  const offset = parseInt(c.req.query('offset') || '0', 10);

  const data = await db
    .select()
    .from(activity)
    .where(eq(activity.siteId, siteId))
    .orderBy(...activityOrder(c.req.query('sort')))
    .limit(limit)
    .offset(offset);

  return c.json({ data });
});
