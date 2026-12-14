/**
 * Bulk account-existence check (#1183). Mounted at
 * `/api/v1/admin/account-existence` under `withAuth`.
 *
 *   POST /check   body `{ emails: string[] }` (1..1000) — bootstrap admin only
 *     → `{ data: [{ email, exists }], meta: { source } }`
 *
 * `exists` means "a member of the active site has this address". The answer is an
 * account-enumeration oracle by nature, so it is limited to the bootstrap admin
 * in person (never an API key), rate limited (refused when the limiter is
 * down) and audit-logged with counts, not addresses.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { users } from '@lumibase/database';

import type { AppEnv } from '../env';
import { systemDbFor } from '../middleware/db';
import { consumeRateLimit } from '../middleware/rate-limit-helper';
import type { AccountFilterEnv } from '../modules/account-filter/config';
import { checkSiteAccounts } from '../modules/account-filter/service';
import { AuditLogger } from '../modules/audit/logger';

export const ACCOUNT_CHECK_MAX_EMAILS = 1_000;
const CHECKS_PER_MINUTE = 60;

const checkSchema = z.object({
  emails: z.array(z.string().trim().min(3).max(320)).min(1).max(ACCOUNT_CHECK_MAX_EMAILS),
});

export const adminAccountExistenceRouter = new Hono<AppEnv>();

adminAccountExistenceRouter.post('/check', async (c) => {
  const auth = c.get('auth');
  const [actor] = auth?.userId && !auth.apiKeyId
    ? await systemDbFor(c).select({ bootstrap: users.isBootstrap }).from(users).where(eq(users.id, auth.userId)).limit(1)
    : [];
  if (!actor?.bootstrap) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Only the bootstrap admin can check account existence.' }] }, 403);
  }

  const siteId = c.get('siteId');
  const verdict = await consumeRateLimit(
    c.get('runtime')?.rateLimiter,
    `rl:${siteId}:account-check:${auth!.userId}`,
    CHECKS_PER_MINUTE,
    60,
  );
  if (verdict.status === 'unavailable') {
    return c.json({ errors: [{ code: 'RATE_LIMIT_UNAVAILABLE', message: 'Rate limiter is temporarily unavailable.' }] }, 503);
  }
  if (verdict.status === 'block') {
    c.header('Retry-After', String(verdict.retryAfterSeconds));
    return c.json({ errors: [{ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }] }, 429);
  }

  const parsed = checkSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message, path: i.path })) }, 400);
  }
  const { emails } = parsed.data;

  const db = c.get('db');
  const { exists, source } = await checkSiteAccounts(
    { db, runtime: c.get('runtime'), env: c.env as unknown as AccountFilterEnv },
    siteId,
    emails,
  );
  await new AuditLogger({ db, siteId }).write({
    event: 'account_existence_checked',
    actorEmail: auth?.email ?? null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: { checked: emails.length, found: exists.filter(Boolean).length, source },
  });
  return c.json({ data: emails.map((email, i) => ({ email, exists: exists[i] })), meta: { source } });
});
