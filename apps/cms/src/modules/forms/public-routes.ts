/**
 * Public plane of forms (epic #870): the only anonymous write in the CMS that
 * creates a row a site owner reads. Registered on the root app, before the
 * authenticated `/api/v1` tree, after the tenant is resolved.
 *
 *   GET  /api/v1/forms/:formId/public       the form as a visitor may see it
 *   POST /api/v1/forms/:formId/submissions  send one submission
 *
 * `:formId` is the form id or its key. Order of the checks on a write: content
 * type, per-IP limit, size, shape, form state, origin, challenge, answers, then
 * for a submission about to be stored the per-form limit and the daily limits.
 * The session cookie and `Authorization` are never read.
 *
 * The per-form limit counts what is stored, so requests that fail the human
 * check or the validation cannot hold a form at `429`. When the client address
 * is not known (a proxy the deployment does not trust) there is no per-IP
 * limit to bound such requests, and no bucket is shared in its place: the
 * per-form limit is then taken before the human check instead.
 *
 * Both handlers carry the `forms` release flag themselves, so they cannot be
 * mounted without it. The flag is checked first: before the shared cache and
 * before any form is read (E07 R2).
 */

import type { Context, Handler } from 'hono';
import { FormSubmissionInputSchema } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../../env';
import { resolveCorsOrigin } from '../../config/cors';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { readCappedJson } from '../../services/read-capped-body';
import { requireReleaseFlag } from '../release-flags';
import { clientHashSecret, hashClientIdentifier } from '../../services/client-ip-hash';
import { ipBucket } from '../activitypub/federation';
import { extractClientIp } from '../login-guard/ip-extract';
import { challengeConfig, verifyChallenge } from './challenge';
import { FormError, zodFormIssues } from './errors';
import { bodyLimit, DAY_S, readIpLimit, sharedOnly, siteDailyIpLimit, siteDailyLimit, submitFormLimit, submitIpLimit } from './limits';
import { PUBLIC_FORM_CACHE_CONTROL, formsCacheTag, publicFormCacheUrl, readCachedForm, storeCachedForm } from './public-cache';
import { formService, handle, startRouting } from './routes';
import type { FormDefinition } from './service';
import { acceptSubmission, toPublicForm } from './submit';

type C = Context<AppEnv>;

const formsReleased = requireReleaseFlag('forms');

/** A public handler that answers like an unknown route while the flag is off. */
function released(fn: (c: C) => Promise<Response>): Handler<AppEnv> {
  const run = handle(fn);
  return async (c) => {
    let response: Response | undefined;
    const refused = await formsReleased(c, async () => {
      response = await run(c);
    });
    return (refused as Response | undefined) ?? response!;
  };
}

const WINDOW_S = 60;

/** `extractClientIp` when no trusted source names the client. */
const UNKNOWN_IP = 'unknown';

/**
 * Take one unit from a limit. A write is refused when the limiter cannot
 * answer: on an anonymous write the limits are the control, so losing them must
 * not open it. A read (`failOpen`) is served.
 */
async function enforceLimit(c: C, key: string, max: number, o: { windowS?: number; failOpen?: boolean; message?: string } = {}): Promise<void> {
  if (max === 0) return;
  const limiter = c.get('runtime')?.rateLimiter;
  const verdict = await consumeRateLimit(o.failOpen ? limiter : sharedOnly(limiter), key, max, o.windowS ?? WINDOW_S);
  if (verdict.status === 'unavailable' && !o.failOpen) {
    throw new FormError('RATE_LIMIT_UNAVAILABLE', 503, 'Rate limiter is temporarily unavailable.');
  }
  if (verdict.status === 'block') {
    c.header('Cache-Control', 'no-store');
    c.header('Retry-After', String(verdict.retryAfterSeconds));
    throw new FormError('RATE_LIMITED', 429, o.message ?? 'Too many submissions. Please try again in a moment.');
  }
}

/**
 * A limit per client address. An address nobody could resolve is not a client:
 * counting it would put every visitor of every site in one bucket, so it is
 * left to the per-form and per-site limits.
 */
async function enforceIpLimit(c: C, prefix: string, ip: string, max: number, o: Parameters<typeof enforceLimit>[3] = {}): Promise<void> {
  if (ip === UNKNOWN_IP) return;
  await enforceLimit(c, `${prefix}${ipBucket(ip)}`, max, o);
}

/** A browser names its origin on every cross-site write; a server-side client sends none. */
function originAllowed(c: C, form: FormDefinition): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true;
  if (form.settings.allowedOrigins.length > 0) return form.settings.allowedOrigins.includes(origin);
  try {
    if (new URL(origin).host === (c.req.header('host') ?? new URL(c.req.url).host)) return true;
  } catch {
    return false;
  }
  return resolveCorsOrigin(origin, c.env ?? ({} as AppEnv['Bindings'])) !== undefined;
}

async function openForm(c: C): Promise<FormDefinition> {
  const form = await (await formService(c)).resolve(c.req.param('formId')!);
  if (!form || form.status === 'draft') throw new FormError('NOT_FOUND', 404, 'Form not found.');
  if (form.status === 'closed') throw new FormError('FORM_CLOSED', 410, 'This form no longer accepts answers.');
  return form;
}

export const getPublicForm: Handler<AppEnv> = released(async (c) => {
  const siteId = c.get('siteId');
  const runtime = c.get('runtime');
  await enforceIpLimit(c, 'rl:forms:read:', extractClientIp(c), readIpLimit(c.env), { failOpen: true, message: 'Too many requests. Please try again in a moment.' });
  const cacheUrl = publicFormCacheUrl(c.req.url, siteId);
  const hit = cacheUrl ? await readCachedForm(runtime, cacheUrl) : null;
  if (hit) return hit;

  c.header('Cache-Control', 'no-store');
  const form = await openForm(c);
  if (cacheUrl) {
    c.header('Cache-Control', PUBLIC_FORM_CACHE_CONTROL);
    c.header('Cache-Tag', formsCacheTag(siteId));
  }
  const response = c.json({ data: toPublicForm(form, challengeConfig(c.env)) });
  if (cacheUrl) await storeCachedForm(runtime, siteId, cacheUrl, response.clone());
  return response;
});

export const postSubmission: Handler<AppEnv> = released(async (c) => {
  c.header('Cache-Control', 'no-store');
  // Anything else is a "simple" request a foreign page could send without a preflight.
  if (!/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) {
    throw new FormError('UNSUPPORTED_MEDIA_TYPE', 415, 'Send JSON (Content-Type: application/json).');
  }
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  await enforceIpLimit(c, 'rl:forms:ip:', ip, submitIpLimit(c.env));

  const body = await readCappedJson(c.req.raw, bodyLimit(c.env));
  if (body.tooLarge) throw new FormError('PAYLOAD_TOO_LARGE', 413, 'The submission is too large.');
  const input = FormSubmissionInputSchema.safeParse(body.value);
  if (!input.success) throw new FormError('VALIDATION', 400, 'Invalid submission.', zodFormIssues(input.error));

  const form = await openForm(c);
  if (!originAllowed(c, form)) throw new FormError('ORIGIN_NOT_ALLOWED', 403, 'This form does not accept answers from this website.');
  const formLimit = () => enforceLimit(c, `rl:forms:form:${siteId}:${form.id}`, submitFormLimit(c.env));
  const early = ip === UNKNOWN_IP;
  if (early) await formLimit();
  if (form.settings.requireChallenge) {
    await verifyChallenge(challengeConfig(c.env), input.data.challengeToken, undefined, form.settings.allowedOrigins);
  }

  const secret = clientHashSecret(c.env);
  const userAgent = c.req.header('user-agent');
  const result = await acceptSubmission(
    {
      db: c.get('db'),
      siteId,
      admit: async () => {
        if (!early) await formLimit();
        // One address cannot use up the site's day alone: its share comes first.
        const message = 'This website has received too many submissions today. Please try again later.';
        await enforceIpLimit(c, `rl:forms:site-day-ip:${siteId}:`, ip, siteDailyIpLimit(c.env), { windowS: DAY_S, message });
        await enforceLimit(c, `rl:forms:site-day:${siteId}`, siteDailyLimit(c.env), { windowS: DAY_S, message });
      },
      keys: c.get('runtime')?.keys,
      ipHash: ip === UNKNOWN_IP ? null : await hashClientIdentifier(siteId, `form-ip|${ip}`, secret),
      userAgentHash: userAgent ? await hashClientIdentifier(siteId, `form-ua|${userAgent}`, secret) : null,
    },
    form,
    input.data,
  );
  // The visitor's answer is stored; everything else happens after this response.
  if (result.route) startRouting(c, result.id);
  return c.json({ data: { id: result.id } }, 201);
});
