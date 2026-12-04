/**
 * Field co-editing (#854). Mounted at `/api/v1/coedit` on the authenticated
 * `api` chain (tenant → db → auth → membership → …).
 *
 *   GET  /state?doc=&sv=   join or resync: document state (or the diff for the
 *                          caller's state vector) + a doc grant for the room
 *   POST /updates          store one Yjs update, then relay it to the room
 *   POST /checkpoint       fold pending updates into the item (+ one revision)
 *   POST /reset            drop the pending updates of a document that can no
 *                          longer be saved (or any, for an admin): re-seed it
 *                          from the stored value as a new generation
 *
 * Bounds: one user may send `COEDIT_LIMITS.maxUpdatesPerUserPerMinute`
 * updates to one document per minute (`429 RATE_LIMITED`, through the
 * runtime rate limiter; fail-open when it is unavailable, as the document's
 * pending caps still hold). A document whose checkpoint keeps failing refuses
 * updates with `409 CHECKPOINT_FAILING` and the checkpoint's error as `reason`.
 *
 * `doc` is `formatCoEditDocKey(...)`: `collection/item/version|~/field/locale|~`.
 *
 * Who may co-edit: a signed-in person in Studio — never an API key, a
 * frontend session or an agent. Agents keep writing through the harness and
 * `ai_approvals`; their writes reach a co-edited field as outside writes
 * (new generation), so the realtime channel is no way around HITL.
 *
 * Off unless the site enables it: `settings` key `coEditing` = `{ enabled: true }`.
 * While off every route answers `404`, like an unknown route.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import {
  COEDIT_LIMITS,
  decodeUpdateBase64,
  encodeUpdateBase64,
  formatCoEditDocKey,
  parseCoEditDocKey,
  type CoEditDocKey,
} from '@lumibase/contracts/coedit';
import { settings } from '@lumibase/database';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { signDocGrant } from '../realtime/coedit-relay';
import { consumeRateLimit } from '../middleware/rate-limit-helper';
import { CoEditError, CoEditService } from '../services/coedit-service';
import { ContentVersionService } from '../services/content-version-service';
import { itemServiceForRequest, permissionServiceForRequest } from '../services/item-service-factory';
import { SchemaService } from '../services/schema-service';
import { isFrontendAudience } from '../services/auth/token-audience';

type AppContext = Context<AppEnv>;

export const coeditRouter = new Hono<AppEnv>();

export const COEDIT_SETTINGS_KEY = 'coEditing';

/** Header carrying the caller's realtime session id, so its own update is not echoed back. */
export const REALTIME_SESSION_HEADER = 'x-lumi-realtime-session';

const fail = (c: AppContext, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  c.json({ errors: [{ code, message, ...extra }] }, status as 400);

async function coEditingEnabled(c: AppContext): Promise<boolean> {
  const [row] = await c
    .get('db')
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, c.get('siteId')), eq(settings.key, COEDIT_SETTINGS_KEY)))
    .limit(1);
  const value = row?.value as { enabled?: unknown } | null | undefined;
  return value?.enabled === true;
}

function secretOf(c: AppContext): Uint8Array | null {
  const raw = c.env.JWT_SECRET || (typeof process !== 'undefined' ? process.env.JWT_SECRET : undefined);
  return raw ? new TextEncoder().encode(raw) : null;
}

function publishDoc(c: AppContext, doc: NonNullable<Parameters<NonNullable<AppEnv['Variables']['runtime']>['realtime']['publish']>[1]['doc']>) {
  const realtime = c.get('runtime')?.realtime;
  if (!realtime) return;
  const pending = realtime
    .publish(c.get('siteId'), { type: 'event', plane: 'studio', payload: null, doc })
    .catch((err: unknown) => console.warn('[coedit] relay publish failed', err));
  runDetached(c, pending);
}

function service(c: AppContext, doc?: string): CoEditService {
  const auth = c.get('auth');
  const siteId = c.get('siteId');
  const runtime = c.get('runtime');
  return new CoEditService({
    // Both fail open when the runtime has no cache / limiter: the document's
    // own caps (size, pending log, history per update) still hold.
    historyBudget: async (bytes) => {
      if (!doc || !runtime?.cache?.increment) return true;
      try {
        const spent = await runtime.cache.increment(`coedit:history:${siteId}:${auth!.userId}:${doc}`, bytes, {
          ttl: COEDIT_LIMITS.historyBudgetWindowSeconds,
        });
        return spent <= COEDIT_LIMITS.historyBudgetBytes;
      } catch {
        return true;
      }
    },
    mayCompact: async () => {
      if (!doc) return true;
      const gate = await consumeRateLimit(runtime?.rateLimiter, `coedit:compact:${siteId}:${doc}`, 1, COEDIT_LIMITS.compactEverySeconds);
      return gate.status !== 'block';
    },
    db: c.get('db'),
    siteId,
    userId: auth!.userId!,
    permissions: permissionServiceForRequest(c),
    schema: new SchemaService({ db: c.get('db'), siteId, cache: c.get('runtime')?.cache }),
    itemsFor: (db) => itemServiceForRequest(c, { db }),
    versionsFor: (db) =>
      new ContentVersionService({ db, siteId, userId: auth!.userId!, items: itemServiceForRequest(c, { db }) }),
    onReset: (key, generation) => publishDoc(c, { id: formatCoEditDocKey(key), generation, reset: true }),
  });
}

function toError(c: AppContext, err: unknown) {
  if (err instanceof CoEditError) {
    return fail(c, err.status, err.code, err.message, {
      ...(err.generation !== undefined ? { generation: err.generation } : {}),
      ...(err.reason ? { reason: err.reason } : {}),
    });
  }
  throw err;
}

// Gate: a person, in Studio, on a site that enabled co-editing.
coeditRouter.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (!auth?.userId || auth.apiKeyId || auth.type === 'api_key' || auth.type === 'anonymous' || isFrontendAudience(auth.raw?.aud)) {
    return fail(c, 403, 'FORBIDDEN', 'Co-editing is for signed-in Studio users.');
  }
  if (!(await coEditingEnabled(c))) return fail(c, 404, 'NOT_FOUND', 'Route not found.');
  await next();
});

function docParam(c: AppContext, raw: unknown): CoEditDocKey | Response {
  const key = parseCoEditDocKey(raw);
  return key ?? fail(c, 400, 'VALIDATION', 'Invalid `doc`.');
}

coeditRouter.get('/state', async (c) => {
  const key = docParam(c, c.req.query('doc'));
  if (key instanceof Response) return key;
  const svRaw = c.req.query('sv');
  const sv = svRaw ? decodeUpdateBase64(svRaw) : null;
  if (svRaw && !sv) return fail(c, 400, 'VALIDATION', 'Invalid `sv`.');
  const secret = secretOf(c);
  if (!secret) return fail(c, 500, 'AUTH_NOT_CONFIGURED', 'JWT_SECRET missing');
  try {
    const snapshot = await service(c).open(key, sv);
    const doc = formatCoEditDocKey(key);
    const auth = c.get('auth')!;
    const { grant, expiresAt } = await signDocGrant(
      { siteId: c.get('siteId'), userId: auth.userId!, doc, write: snapshot.canEdit, name: auth.email ?? auth.userId! },
      secret,
    );
    return c.json({
      data: {
        doc,
        generation: snapshot.generation,
        canEdit: snapshot.canEdit,
        pending: snapshot.pending,
        checkpointError: snapshot.checkpointError,
        // A reconnecting client gets only what it is missing.
        update: encodeUpdateBase64(snapshot.diff ?? snapshot.state),
        stateVector: encodeUpdateBase64(snapshot.stateVector),
        grant,
        grantExpiresAt: expiresAt.toISOString(),
      },
    });
  } catch (err) {
    return toError(c, err);
  }
});

const updateBody = z.object({
  doc: z.string(),
  generation: z.number().int().min(1),
  updateId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  update: z.string().min(1).max(Math.ceil((COEDIT_LIMITS.maxUpdateBytes * 4) / 3) + 4),
});

coeditRouter.post('/updates', async (c) => {
  const parsed = updateBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return fail(c, 400, 'VALIDATION', parsed.error.issues[0]?.message ?? 'Invalid body.');
  const key = docParam(c, parsed.data.doc);
  if (key instanceof Response) return key;
  const update = decodeUpdateBase64(parsed.data.update);
  if (!update) return fail(c, 400, 'VALIDATION', 'Invalid `update`.');
  // Per user and document, on top of the per-user API limit.
  const limit = await consumeRateLimit(
    c.get('runtime')?.rateLimiter,
    `coedit:${c.get('siteId')}:${c.get('auth')!.userId}:${formatCoEditDocKey(key)}`,
    COEDIT_LIMITS.maxUpdatesPerUserPerMinute,
    60,
  );
  if (limit.status === 'block') {
    c.header('Retry-After', String(limit.retryAfterSeconds));
    return fail(c, 429, 'RATE_LIMITED', 'Too many updates to this document; slow down.');
  }
  try {
    const outcome = await service(c, formatCoEditDocKey(key)).apply(key, {
      generation: parsed.data.generation,
      updateId: parsed.data.updateId,
      update,
    });
    // Not when the generation moved (a compacting checkpoint folded it in):
    // collaborators reload that generation (`doc.reset`), and an update of
    // the old one, relayed under the new number, would corrupt their copy.
    if (!outcome.duplicate && outcome.generation === parsed.data.generation) {
      publishDoc(c, {
        id: formatCoEditDocKey(key),
        generation: outcome.generation,
        update: parsed.data.update,
        originSessionId: c.req.header(REALTIME_SESSION_HEADER) || undefined,
      });
    }
    return c.json({ data: outcome });
  } catch (err) {
    return toError(c, err);
  }
});

coeditRouter.post('/checkpoint', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { doc?: unknown } | null;
  const key = docParam(c, body?.doc);
  if (key instanceof Response) return key;
  try {
    return c.json({ data: await service(c, formatCoEditDocKey(key)).checkpoint(key) });
  } catch (err) {
    return toError(c, err);
  }
});

coeditRouter.post('/reset', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { doc?: unknown } | null;
  const key = docParam(c, body?.doc);
  if (key instanceof Response) return key;
  try {
    return c.json({ data: await service(c).reset(key) });
  } catch (err) {
    return toError(c, err);
  }
});
