import type { Context } from 'hono';
import {
  AUTH_HOOK_DEFAULT_TIMEOUT_MS,
  AUTH_HOOK_MAX_TIMEOUT_MS,
  CUSTOM_CLAIMS_MAX_BYTES,
  RESERVED_TOKEN_CLAIMS,
  type AuthHook,
  type AuthHookContext,
  type BeforeSignUpInput,
  type BeforeTokenIssueInput,
} from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { knownClientIp } from '../../modules/login-guard/ip-extract';
import { isPlatformSeamRegistered, platform } from '../../platform/registry';
import { reportSeamFailure, seamContextFor, tenantRefFor } from '../../platform/request';
import { emitAuthEvent } from './auth-events';
import { readUserMetadata } from './user-metadata';

/**
 * Runs the auth hooks a deployment registered (`platform().authHooks`).
 *
 * With none registered every function here returns at its first line: no I/O,
 * no timer. A hook that throws, times out or answers something malformed is
 * logged, then treated the way the hook declared in `onFailure`.
 */

type AppContext = Context<AppEnv>;

export type HookRefusal =
  | { kind: 'denied'; reason: string; message: string }
  | { kind: 'unavailable' };

/** Thrown by a sign-up that happens below the route; the route answers it. */
export class SignUpRefusedError extends Error {
  constructor(readonly refusal: HookRefusal) {
    super('Sign-up refused by an auth hook.');
    this.name = 'SignUpRefusedError';
  }
}

export type HookOutcome<T> = { ok: true; value: T } | { ok: false; refusal: HookRefusal };

/** Custom claims ready to be merged into a token payload. */
export type CustomClaims = Record<string, unknown>;

const reserved = new Set(RESERVED_TOKEN_CLAIMS);

/**
 * The claims a hook may add: reserved names removed, values reduced to plain
 * JSON. Throws when the result is not an object or is too large, which the
 * runner handles as a hook failure.
 */
export function sanitizeCustomClaims(claims: unknown): { claims: CustomClaims; dropped: string[] } {
  if (claims === undefined || claims === null) return { claims: {}, dropped: [] };
  if (typeof claims !== 'object' || Array.isArray(claims)) throw new Error('claims must be an object');
  const dropped: string[] = [];
  const kept: CustomClaims = {};
  for (const [name, value] of Object.entries(claims)) {
    if (reserved.has(name)) dropped.push(name);
    else kept[name] = value;
  }
  const json = JSON.stringify(kept);
  if (new TextEncoder().encode(json).length > CUSTOM_CLAIMS_MAX_BYTES) {
    throw new Error(`custom claims exceed ${CUSTOM_CLAIMS_MAX_BYTES} bytes`);
  }
  // Filter again after the round trip: a `toJSON` value can serialize to
  // names the first pass never saw.
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('claims must serialize to an object');
  }
  const out: CustomClaims = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (reserved.has(name)) {
      if (!dropped.includes(name)) dropped.push(name);
    } else out[name] = value;
  }
  return { claims: out, dropped };
}

async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`auth hook timed out after ${ms}ms`));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function runHook<TInput, TResult extends { allowed: boolean }, T>(
  c: AppContext,
  name: string,
  hook: AuthHook<TInput, TResult, RuntimeContext>,
  input: TInput,
  accept: (result: TResult) => T,
  fallback: T,
): Promise<HookOutcome<T>> {
  const base = seamContextFor(c);
  try {
    const result = await withTimeout(
      Math.min(hook.timeoutMs ?? AUTH_HOOK_DEFAULT_TIMEOUT_MS, AUTH_HOOK_MAX_TIMEOUT_MS),
      async (signal) => hook.run({ ...base, signal } satisfies AuthHookContext<RuntimeContext>, input),
    );
    if (result?.allowed === true) return { ok: true, value: accept(result) };
    if (result?.allowed === false) {
      const { code, message } = result as unknown as { code?: unknown; message?: unknown };
      return {
        ok: false,
        refusal: {
          kind: 'denied',
          reason: typeof code === 'string' && code ? code : 'DENIED',
          message: typeof message === 'string' && message ? message : 'This request was refused.',
        },
      };
    }
    throw new Error('auth hook returned no decision');
  } catch (err) {
    reportSeamFailure('authHooks', name, base.requestId, err);
    return hook.onFailure === 'allow' ? { ok: true, value: fallback } : { ok: false, refusal: { kind: 'unavailable' } };
  }
}

/** Response for a refused hook. `denied` names the surface, e.g. `SIGN_IN_DENIED`. */
export function hookRefusalResponse(c: AppContext, refusal: HookRefusal, denied: 'SIGN_UP_DENIED' | 'SIGN_IN_DENIED'): Response {
  if (refusal.kind === 'unavailable') {
    return c.json(
      { errors: [{ code: 'AUTH_HOOK_UNAVAILABLE', message: 'This request could not be checked. Please try again.' }] },
      503,
    );
  }
  return c.json({ errors: [{ code: denied, reason: refusal.reason, message: refusal.message }] }, 403);
}

/** Whether a sign-up hook is registered: callers skip the lookups only it needs. */
export function hasSignUpHook(): boolean {
  return isPlatformSeamRegistered('authHooks') && platform().authHooks.beforeSignUp !== undefined;
}

/** Whether a token hook is registered. */
export function hasTokenHook(): boolean {
  return isPlatformSeamRegistered('authHooks') && platform().authHooks.beforeTokenIssue !== undefined;
}

/** `null` when the sign-up may proceed. */
export async function checkSignUp(
  c: AppContext,
  input: Omit<BeforeSignUpInput, 'tenant' | 'ip'>,
): Promise<HookRefusal | null> {
  if (!isPlatformSeamRegistered('authHooks')) return null;
  const hook = platform().authHooks.beforeSignUp;
  if (!hook) return null;
  const outcome = await runHook(
    c,
    'beforeSignUp',
    hook,
    { ...input, tenant: await tenantRefFor(c), ip: knownClientIp(c) },
    () => null,
    null,
  );
  return outcome.ok ? null : outcome.refusal;
}

export interface TokenSubject {
  siteId: string;
  userId: string;
  email: string;
  audience: string;
  roles: readonly string[];
  amr: readonly string[];
}

/** Claims the token hook adds; `{}` when there is no hook. */
export async function customClaimsFor(
  c: AppContext,
  trigger: BeforeTokenIssueInput['trigger'],
  subject: TokenSubject,
): Promise<HookOutcome<CustomClaims>> {
  if (!hasTokenHook()) return { ok: true, value: {} };
  const { siteId, ...rest } = subject;
  return runHook(
    c,
    'beforeTokenIssue',
    platform().authHooks.beforeTokenIssue!,
    {
      ...rest,
      trigger,
      tenant: await tenantRefFor(c, siteId),
      loadMetadata: () => readUserMetadata(c.get('db'), siteId, subject.userId),
    },
    (result) => {
      const { claims, dropped } = sanitizeCustomClaims('claims' in result ? result.claims : undefined);
      if (dropped.length > 0) {
        console.warn('[auth-hooks] reserved claims dropped', { claims: dropped, requestId: c.get('requestId') ?? null });
      }
      return claims;
    },
    {},
  );
}

/**
 * The one gate every new session passes: `beforeSignIn`, then
 * `beforeTokenIssue`. Call it once every factor is proved and before anything
 * records the sign-in as successful. A refusal is reported as
 * `user.login_failed` and comes back as the response to return.
 */
export async function authorizeSession(
  c: AppContext,
  subject: TokenSubject,
): Promise<{ ok: true; claims: CustomClaims } | { ok: false; response: Response }> {
  if (!isPlatformSeamRegistered('authHooks')) return { ok: true, claims: {} };
  const hook = platform().authHooks.beforeSignIn;
  let refusal: HookRefusal | null = null;
  if (hook) {
    const { siteId, userId, email, audience, amr } = subject;
    const outcome = await runHook(
      c,
      'beforeSignIn',
      hook,
      { tenant: await tenantRefFor(c, siteId), userId, email, audience, amr, ip: knownClientIp(c) },
      () => null,
      null,
    );
    if (!outcome.ok) refusal = outcome.refusal;
  }
  if (!refusal) {
    const claims = await customClaimsFor(c, 'sign_in', subject);
    if (claims.ok) return { ok: true, claims: claims.value };
    refusal = claims.refusal;
  }
  emitAuthEvent(c, { type: 'user.login_failed', userId: subject.userId, reason: 'denied_by_hook' }, subject.siteId);
  return { ok: false, response: hookRefusalResponse(c, refusal, 'SIGN_IN_DENIED') };
}
