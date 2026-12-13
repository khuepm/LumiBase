import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { userSites, type Database } from '@lumibase/database';
import { authEventCollection, type AuthEvent } from '@lumibase/contracts/platform';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { CacheProvider, QueueProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { runDetached } from '../../lib/detached';
import { CDC_DISPATCH_QUEUE } from '../../modules/cdc/change-feed/dispatcher';
import { OutboxWriter } from '../../modules/cdc/change-feed/outbox-writer';
import { dispatchAuthEvent } from '../flow-dispatch';

/**
 * Publish one typed auth event of the current site: to the change feed (pull,
 * webhook and extension consumers that asked for `auth:*` by name) and to the
 * flows triggered by it.
 *
 * Detached from the response and never throws, so it can neither fail nor slow
 * a sign-in, and response timing says nothing about the account.
 */
export function emitAuthEvent(c: Context<AppEnv>, event: AuthEvent, siteId = c.get('siteId')): void {
  const db = c.get('db');
  if (!db || !siteId) return;
  const runtime = c.get('runtime');
  runDetached(
    c,
    publish({ db, siteId, queue: runtime?.queue, cache: runtime?.cache }, event).catch((err) => {
      console.error('[auth-events] publish failed', { type: event.type, err: formatSafeError(err) });
    }),
  );
}

export interface AuthEventDeps {
  db: Database;
  siteId: string;
  queue?: QueueProvider;
  cache?: CacheProvider;
}

export async function publish(deps: AuthEventDeps, event: AuthEvent): Promise<void> {
  const { db, siteId, queue, cache } = deps;
  // Accounts are instance-wide. A failed sign-in on this site is reported to
  // it only for its own members; otherwise its admins could learn that an
  // address has an account on another site.
  if (event.type === 'user.login_failed') {
    const [member] = await db
      .select({ userId: userSites.userId })
      .from(userSites)
      .where(and(eq(userSites.siteId, siteId), eq(userSites.userId, event.userId)))
      .limit(1);
    if (!member) return;
  }

  const { type, ...payload } = event;
  const written = await new OutboxWriter({
    db,
    siteId,
    cache,
    getSensitiveFields: async () => new Set<string>(),
  }).write(
    {
      resource: 'auth',
      collection: authEventCollection(type),
      itemId: event.userId,
      operation: type === 'user.created' ? 'create' : 'update',
      payload,
    },
    { type: 'user', id: event.userId },
    'system',
  );
  if (written.written && queue) {
    // The periodic sweep delivers it anyway; this only shortens the wait.
    await queue.enqueue(CDC_DISPATCH_QUEUE, 'dispatch', { siteId }).catch(() => undefined);
  }
  await dispatchAuthEvent({ db, siteId, queue }, event);
}
