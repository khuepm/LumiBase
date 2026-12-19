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
 * updates to one document per minute (`429 RATE_LIMITED` with
 * `Retry-After`, through the runtime rate limiter; fail-open when it is
 * unavailable, as the document's size and pending caps still hold). A
 * document whose pending log is full, or that an update would grow past its
 * size limit, is compacted to its content instead of refusing the update
 * (`CoEditService.apply`).
 *
 * Rate-limiter keys start `coedit:<siteId>:`: the Cloudflare cache routes a
 * key to its Durable Object by the second segment, so the site must be there.
 *
 * `doc` is `formatCoEditDocKey(...)`: `collection/item/version|~/field/locale|~`.
 *
 * Who may co-edit: a signed-in person in Studio — never an API key, a
 * frontend session or an agent. Agents keep writing through the harness and
 * `ai_approvals`; their writes reach a co-edited field as outside writes
 * (new generation), so the realtime channel is no way around HITL.
 *
 * Behind the release flag `co-editing` (#869 registry, stage `dark`): off
 * until the deployment releases it (signed manifest or
 * `LUMIBASE_RELEASE_FLAGS=co-editing=on`) AND the site opts in
 * (`PUT /api/v1/release-flags/site`, `siteDefault: false`). While off every
 * route answers `404`, like an unknown route.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  COEDIT_LIMITS,
  decodeUpdateBase64,
  encodeUpdateBase64,
  formatCoEditDocKey,
  parseCoEditDocKey,
  type CoEditDocKey,
} from '@lumibase/contracts/coedit';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { isReleaseFlagEnabled } from '../modules/release-flags/middleware';
import { signDocGrant } from '../realtime/coedit-relay';
import { consumeRateLimit } from '../middleware/rate-limit-helper';
import { CoEditError, CoEditService } from '../services/coedit-service';
import { ContentVersionService } from '../services/content-version-service';
import { itemServiceForRequest, permissionServiceForRequest } from '../services/item-service-factory';
import { SchemaService } from '../services/schema-service';
import { isFrontendAudience } from '../services/auth/token-audience';

type AppContext = Context<AppEnv>;

export const coeditRouter = new Hono<AppEnv>();

/** Release flag gating every co-editing route (#854, registry of #869). */
export const COEDIT_RELEASE_FLAG = 'co-editing' as const;

/** Header carrying the caller's realtime session id, so its own update is not echoed back. */
export const REALTIME_SESSION_HEADER = 'x-lumi-realtime-session';

const fail = (c: AppContext, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  c.json({ errors: [{ code, message, ...extra }] }, status as 400);

/**
 * Whether this request's site co-edits. The one place the gate is read: the
 * relay needs a doc grant from `GET /state`, so it is gated through here too.
 */
export function coEditingEnabled(c: AppContext): Promise<boolean> {
  return isReleaseFlagEnabled(c, COEDIT_RELEASE_FLAG);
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
    // Fails open when the runtime has no limiter: compaction by ratio is a
    // nicety; recovery compaction and the size caps do not depend on it.
    mayCompact: async () => {
      if (!doc) return true;
      const gate = await consumeRateLimit(runtime?.rateLimiter, `coedit:${siteId}:compact:${doc}`, 1, COEDIT_LIMITS.compactEverySeconds);
      return gate.status !== 'block';
    },
    // Recovery compaction: also bounded (every editor reloads), fail-open
    // like the rest — the size and pending caps hold either way.
    mayRecover: async () => {
      if (!doc) return { allowed: true };
      const gate = await consumeRateLimit(runtime?.rateLimiter, `coedit:${siteId}:recover:${doc}`, 1, COEDIT_LIMITS.recoveryCompactEverySeconds);
      return gate.status === 'block' ? { allowed: false, retryAfter: gate.retryAfterSeconds } : { allowed: true };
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

/**
 * A refused write is recorded (`coedit.denied`, #916), at most
 * `DENIED_AUDIT_PER_MINUTE` times a minute per user and document: a client
 * that keeps retrying a write it may not make must not fill the activity log.
 * Fails open (records) when the runtime has no limiter.
 */
const DENIED_AUDIT_PER_MINUTE = 5;

async function auditDenied(c: AppContext, key: CoEditDocKey, operation: 'update' | 'checkpoint' | 'reset', err: unknown): Promise<void> {
  if (!(err instanceof CoEditError) || err.code !== 'FORBIDDEN') return;
  const doc = formatCoEditDocKey(key);
  const gate = await consumeRateLimit(
    c.get('runtime')?.rateLimiter,
    `coedit:${c.get('siteId')}:denied:${c.get('auth')!.userId}:${doc}`,
    DENIED_AUDIT_PER_MINUTE,
    60,
  );
  if (gate.status === 'block') return;
  await service(c).recordDenied(key, operation, { ip: c.get('ip') ?? null, userAgent: c.req.header('user-agent') ?? null });
}

function toError(c: AppContext, err: unknown) {
  if (err instanceof CoEditError) {
    if (err.retryAfter !== undefined) c.header('Retry-After', String(err.retryAfter));
    return fail(c, err.status, err.code, err.message, {
      ...(err.generation !== undefined ? { generation: err.generation } : {}),
      ...(err.reason ? { reason: err.reason } : {}),
    });
  }
  throw err;
}

// Gate: a person, in Studio, on a site where the `co-editing` release flag is on.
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
    await auditDenied(c, key, 'update', err);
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
    await auditDenied(c, key, 'checkpoint', err);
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
    await auditDenied(c, key, 'reset', err);
    return toError(c, err);
  }
});
