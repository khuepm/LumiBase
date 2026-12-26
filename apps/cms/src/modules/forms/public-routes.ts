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
 * for a submission about to be stored the per-form limit and the limits of the
 * site. The session cookie and `Authorization` are never read.
 *
 * The per-form limit counts what is stored, so requests that fail the human
 * check or the validation cannot hold a form at `429`.
 *
 * Who the client is (`clientAddress`). On Workers it is Cloudflare's
 * `CF-Connecting-IP`. On Node it is the socket peer, or the address a proxy
 * listed in `LUMIBASE_TRUSTED_PROXIES` reports. Behind a proxy that is NOT
 * listed, the peer is the proxy: a peer that is not a public address (private,
 * loopback, link-local, the shared space `100.64.0.0/10` of carrier-grade NAT
 * and overlay networks) is therefore never counted as a visitor, or every
 * visitor would share its bucket. Such requests have no per-IP limit; the
 * per-form limit is then taken before the human check and the limits of the
 * site still hold. A proxy with a public address that is not listed cannot be
 * told from a visitor: all its visitors share one address's part of the day.
 * When one address alone uses up that part, the audit log says so and names
 * this cause.
 *
 * The limits are taken one after the other and none is given back, since the
 * limiter cannot return a unit. The order is chosen for that: the per-address
 * limits come before the limits of the site, so an address over its share is
 * turned away without taking anything from what all visitors share. The other
 * way round is the cost accepted: a visitor turned away by a limit of the site
 * has used one unit of their own address's day.
 *
 * Every limiter key has the site id as its second segment, so that Cloudflare
 * counts each site in its own Durable Object and a flood on one site cannot
 * make the limiter of another unavailable.
 */

import type { Context, Handler } from 'hono';
import { FormSubmissionInputSchema } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../../env';
import { resolveCorsOrigin } from '../../config/cors';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { readCappedJson } from '../../services/read-capped-body';
import { clientHashSecret, hashClientIdentifier } from '../../services/client-ip-hash';
import { ipBucket } from '../activitypub/federation';
import { isPrivateOrLoopback } from '../anomaly/private-ip';
import { AuditLogger } from '../audit/logger';
import { extractClientIp } from '../login-guard/ip-extract';
import { challengeConfig, verifyChallenge } from './challenge';
import { FormError, zodFormIssues } from './errors';
import { bodyLimit, DAY_S, HOUR_S, readIpLimit, sharedOnly, siteDailyIpLimit, siteDailyLimit, submitFormLimit, submitIpLimit } from './limits';
import { PUBLIC_FORM_CACHE_CONTROL, formsCacheTag, publicFormCacheUrl, readCachedForm, storeCachedForm } from './public-cache';
import { formService, handle, startRouting } from './routes';
import type { FormDefinition } from './service';
import { acceptSubmission, toPublicForm } from './submit';

type C = Context<AppEnv>;

const WINDOW_S = 60;
/** `extractClientIp` when no trusted source names the client. */
const UNKNOWN_IP = 'unknown';
/** The site's day cannot be used up faster than in this many hours. */
const HOURLY_SHARE = 4;
/** Stored spam has a day of its own, this part of the site's, so it cannot use up the day of real answers. */
const SPAM_SHARE = 5;

let warnedUnlistedProxy = false;

/**
 * The visitor's address, or `unknown`. A private or loopback address is a proxy
 * or an internal caller, never a visitor (see the header of this file).
 */
function clientAddress(c: C): string {
  const ip = extractClientIp(c);
  if (ip === UNKNOWN_IP || !isPrivateOrLoopback(ip)) return ip;
  if (!warnedUnlistedProxy) {
    warnedUnlistedProxy = true;
    console.warn('[forms] a request arrived from a private address that is not in LUMIBASE_TRUSTED_PROXIES. If that is a reverse proxy, list it: until then forms have no per-IP limits for its requests.');
  }
  return UNKNOWN_IP;
}

class LimitHit extends FormError {}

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
    throw new LimitHit('RATE_LIMITED', 429, o.message ?? 'Too many submissions. Please try again in a moment.');
  }
}

/** A limit per client address; none for a client nobody could name. */
async function enforceIpLimit(c: C, prefix: string, ip: string, max: number, o: Parameters<typeof enforceLimit>[3] = {}): Promise<void> {
  if (ip === UNKNOWN_IP) return;
  await enforceLimit(c, `${prefix}${ipBucket(ip)}`, max, o);
}

/**
 * A limit of the site holds answers back. Staff are told in the audit log,
 * about once per limit and window: visitors are being turned away and nothing
 * else would show it. "About": the entry is remembered per calendar hour or
 * day while the limiter counts from the first answer, so one window of the
 * limiter can give two entries; without a cache every refusal gives one.
 * Never fails the request.
 */
async function siteLimitReached(c: C, limit: string, windowS: number, note?: string): Promise<void> {
  const siteId = c.get('siteId');
  try {
    const cache = c.get('runtime')?.cache;
    const window = Math.floor(Date.now() / (windowS * 1_000));
    const seen = cache ? await cache.increment(`fsl:${siteId}:${limit}:${window}`, 1, { ttl: 2 * windowS }).catch(() => 1) : 1;
    if (seen !== 1) return;
    console.warn('[forms] form_submission_limit_reached', { siteId, limit });
    await new AuditLogger({ db: c.get('db'), siteId }).write({ event: 'form_submission_limit_reached', requestId: c.get('requestId') ?? null, metadata: { siteId, limit, ...(note ? { note } : {}) } });
  } catch {
    // The visitor still gets the 429.
  }
}

/** Like `enforceLimit`, and says so in the audit log when the limit is reached. */
async function enforceSiteLimit(c: C, limit: string, key: string, max: number, windowS: number, message: string): Promise<void> {
  try {
    await enforceLimit(c, key, max, { windowS, message });
  } catch (err) {
    if (err instanceof LimitHit) await siteLimitReached(c, limit, windowS);
    throw err;
  }
}

/** One address used up its part of the site's day. Either a flood, or every visitor arrives as that address. */
const ADDRESS_DAY_NOTE =
  'One address reached its share of the daily submissions of this site. If the site is behind a reverse proxy or load balancer that is not listed in LUMIBASE_TRUSTED_PROXIES, every visitor is counted as that one address: list it.';
const SPAM_DAY_NOTE = 'The daily number of stored spam submissions is reached. Until the day ends, a submission the spam checks catch is dropped and not kept for review.';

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

export const getPublicForm: Handler<AppEnv> = handle(async (c) => {
  const siteId = c.get('siteId');
  const runtime = c.get('runtime');
  await enforceIpLimit(c, `rl:${siteId}:forms:read:`, clientAddress(c), readIpLimit(c.env), { failOpen: true, message: 'Too many requests. Please try again in a moment.' });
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

export const postSubmission: Handler<AppEnv> = handle(async (c) => {
  c.header('Cache-Control', 'no-store');
  // Anything else is a "simple" request a foreign page could send without a preflight.
  if (!/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) {
    throw new FormError('UNSUPPORTED_MEDIA_TYPE', 415, 'Send JSON (Content-Type: application/json).');
  }
  const siteId = c.get('siteId');
  const ip = clientAddress(c);
  await enforceIpLimit(c, `rl:${siteId}:forms:ip:`, ip, submitIpLimit(c.env));

  const body = await readCappedJson(c.req.raw, bodyLimit(c.env));
  if (body.tooLarge) throw new FormError('PAYLOAD_TOO_LARGE', 413, 'The submission is too large.');
  const input = FormSubmissionInputSchema.safeParse(body.value);
  if (!input.success) throw new FormError('VALIDATION', 400, 'Invalid submission.', zodFormIssues(input.error));

  const form = await openForm(c);
  if (!originAllowed(c, form)) throw new FormError('ORIGIN_NOT_ALLOWED', 403, 'This form does not accept answers from this website.');
  const formLimit = () => enforceLimit(c, `rl:${siteId}:forms:form:${form.id}`, submitFormLimit(c.env));
  const early = ip === UNKNOWN_IP;
  if (early) await formLimit();
  if (form.settings.requireChallenge) await verifyChallenge(challengeConfig(c.env), input.data.challengeToken);

  const secret = clientHashSecret(c.env);
  const userAgent = c.req.header('user-agent');
  const result = await acceptSubmission(
    {
      db: c.get('db'),
      siteId,
      admit: async (spam) => {
        const day = siteDailyLimit(c.env);
        if (spam) {
          // Kept spam takes space, so it is bounded, but apart from real answers:
          // junk cannot use up their day. Over it the junk is dropped, unseen.
          try {
            await enforceLimit(c, `rl:${siteId}:forms:day-spam`, Math.ceil(day / SPAM_SHARE), { windowS: DAY_S });
          } catch (err) {
            if (!(err instanceof LimitHit)) throw err;
            c.header('Retry-After', undefined);
            // Staff are told: from here on a real answer the checks take for spam is lost.
            await siteLimitReached(c, 'site_day_spam', DAY_S, SPAM_DAY_NOTE);
            return false;
          }
          return true;
        }
        if (!early) await formLimit();
        // One address cannot use up the site's day alone, and nobody can within
        // the hour: a site that is flooded gets room again every hour.
        const message = 'This website has received too many submissions. Please try again later.';
        try {
          await enforceIpLimit(c, `rl:${siteId}:forms:day-ip:`, ip, siteDailyIpLimit(c.env), { windowS: DAY_S, message });
        } catch (err) {
          if (err instanceof LimitHit) await siteLimitReached(c, 'address_day', DAY_S, ADDRESS_DAY_NOTE);
          throw err;
        }
        await enforceSiteLimit(c, 'site_hour', `rl:${siteId}:forms:hour`, Math.ceil(day / HOURLY_SHARE), HOUR_S, message);
        await enforceSiteLimit(c, 'site_day', `rl:${siteId}:forms:day`, day, DAY_S, message);
        return true;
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
