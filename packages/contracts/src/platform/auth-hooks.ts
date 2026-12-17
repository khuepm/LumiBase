import type { SeamContext, TenantRef } from './index';

/**
 * Auth hooks: the points where a deployment may refuse a sign-up or sign-in,
 * or add claims to an access token, without patching the auth routes.
 *
 * These are the one exception to the "a failing seam never refuses" rule of
 * this module. A hook is a security decision, so what its failure means is
 * declared per hook in {@link AuthHook.onFailure} and has no default.
 */

/** What a hook failure (throw, timeout, malformed answer) does. */
export type AuthHookFailurePolicy =
  /** Fail closed: the request is refused with 503 `AUTH_HOOK_UNAVAILABLE`. */
  | 'deny'
  /** Fail open: the request proceeds as if the hook were not registered. */
  | 'allow';

export interface AuthHookContext<TRuntime = unknown> extends SeamContext<TRuntime> {
  /** Aborted when the hook runs out of time. Pass it to `fetch`. */
  signal: AbortSignal;
}

export interface AuthHook<TInput, TResult, TRuntime = unknown> {
  onFailure: AuthHookFailurePolicy;
  /** Defaults to {@link AUTH_HOOK_DEFAULT_TIMEOUT_MS}; capped at {@link AUTH_HOOK_MAX_TIMEOUT_MS}. */
  timeoutMs?: number;
  run(ctx: AuthHookContext<TRuntime>, input: TInput): Promise<TResult>;
}

export const AUTH_HOOK_DEFAULT_TIMEOUT_MS = 3_000;
export const AUTH_HOOK_MAX_TIMEOUT_MS = 10_000;

export interface AuthHookDenial {
  allowed: false;
  /** Stable machine-readable reason, returned to the client as `reason`. */
  code: string;
  /** Shown to the person signing in. */
  message: string;
}

export type AuthHookDecision = { allowed: true } | AuthHookDenial;

export interface BeforeSignUpInput {
  tenant: TenantRef;
  email: string;
  firstName: string | null;
  lastName: string | null;
  /**
   * How the visitor is signing up. `anonymous` is a guest account: `email` is
   * empty, and the hook is the place to verify `captchaToken`.
   */
  method: 'password' | 'magic_link' | 'social' | 'anonymous';
  ip: string | null;
  /**
   * Opaque token the client sent with an anonymous sign-up (a CAPTCHA /
   * bot-check response). The CMS never interprets it; a deployment's
   * `beforeSignUp` hook verifies it and refuses the sign-up when invalid.
   */
  captchaToken?: string | null;
}

/** The account a session is about to be opened (or renewed) for. */
export interface AuthSessionSubject {
  tenant: TenantRef;
  userId: string;
  email: string;
  /** `studio` or `frontend`. */
  audience: string;
  /** RFC 8176-style methods proved so far, e.g. `['pwd', 'totp']`. */
  amr: readonly string[];
}

export interface BeforeSignInInput extends AuthSessionSubject {
  ip: string | null;
}

/** Per-site user metadata. `private` must never be copied into a token as is. */
export interface UserMetadata {
  public: Readonly<Record<string, unknown>>;
  private: Readonly<Record<string, unknown>>;
}

export interface BeforeTokenIssueInput extends AuthSessionSubject {
  /** `refresh` and `step_up` renew an existing session; `sign_in` opens one. */
  trigger: 'sign_in' | 'refresh' | 'step_up';
  roles: readonly string[];
  /** Reads the user's metadata on this site. Costs a query only when called. */
  loadMetadata(): Promise<UserMetadata>;
}

export type TokenIssueDecision =
  | { allowed: true; claims?: Readonly<Record<string, unknown>> }
  | AuthHookDenial;

export interface AuthHooks<TRuntime = unknown> {
  /** Self-service sign-up only: never invites, SCIM or trusted-issuer provisioning. */
  beforeSignUp?: AuthHook<BeforeSignUpInput, AuthHookDecision, TRuntime>;
  /** After every required factor is proved, before the session exists. */
  beforeSignIn?: AuthHook<BeforeSignInInput, AuthHookDecision, TRuntime>;
  /** Before each access token of a session, including renewals. */
  beforeTokenIssue?: AuthHook<BeforeTokenIssueInput, TokenIssueDecision, TRuntime>;
}

/** Custom claims of one token, serialized, may not exceed this. More is a hook failure. */
export const CUSTOM_CLAIMS_MAX_BYTES = 2_048;

/**
 * Claims a hook can never set: registered JWT claims, everything the CMS signs
 * itself, and every claim a guard trusts as proof of a factor, a principal
 * kind or a subject. They are dropped (and logged), never merged.
 */
export const RESERVED_TOKEN_CLAIMS: readonly string[] = Object.freeze([
  'sub', 'aud', 'iss', 'exp', 'nbf', 'iat', 'jti', 'sid',
  'userId', 'email', 'roles', 'siteId', 'tokenVersion',
  'tfaVerified', 'amr', 'acr', 'mfa', 'mfaVerified',
  'dev', 'isBootstrap', 'anonymous', 'apiKey', 'mcpOAuth',
  'subject', 'citizenId', 'citizenID',
  // RFC 8693 actor (impersonation, #1250): the hook is not told which session
  // it renews, so it could not keep `act` on a refreshed token.
  'act', 'may_act',
  '__proto__', 'constructor', 'prototype',
]);

// ─── Events ───────────────────────────────────────────────────────────────────

export const AUTH_EVENT_TYPES = [
  'user.created',
  'user.verified',
  'user.login',
  'user.login_failed',
  'session.revoked',
  'session.refresh_grace',
  'mfa.enrolled',
] as const;

export type AuthEventType = (typeof AUTH_EVENT_TYPES)[number];

/**
 * One auth event. Carries ids only: no email address, IP or token, because it
 * is stored in the change feed and in flow runs.
 */
export type AuthEvent =
  | { type: 'user.created'; userId: string; method: 'password' | 'magic_link' | 'social' | 'external_issuer' | 'invite' | 'scim' | 'anonymous' }
  | { type: 'user.verified'; userId: string }
  | { type: 'user.login'; userId: string; sessionId: string; audience: string; amr: readonly string[] }
  | { type: 'user.login_failed'; userId: string; reason: 'invalid_credentials' | 'denied_by_hook' }
  | {
      type: 'session.revoked';
      userId: string;
      /** Set when one session ended; absent when several did. */
      sessionId?: string;
      scope: 'one' | 'others' | 'all';
      reason: 'sign_out' | 'user_request' | 'password_changed' | 'factor_changed' | 'token_reuse' | 'access_lost';
    }
  | {
      /**
       * A refresh token rotated moments ago was presented again and answered
       * with the same successor (refresh grace window) instead of a reuse
       * revoke. Normally two tabs refreshing together; repeated, it is worth a
       * look — anyone holding the old token with the same User-Agent gets it.
       */
      type: 'session.refresh_grace';
      userId: string;
      sessionId: string;
      audience: string;
      /** Age of the rotation when it was presented again, database clock, ms. */
      graceAgeMs: number;
      /**
       * Keyed per-site hash of the User-Agent (16 hex), never the raw value;
       * `null` when the request sent none.
       */
      userAgentHash: string | null;
    }
  | { type: 'mfa.enrolled'; userId: string; method: 'totp' | 'webauthn' };

/**
 * Prefix of an auth event's `collection` in the change feed, e.g.
 * `auth:user.created`. A colon cannot occur in a real collection name.
 */
export const AUTH_EVENT_COLLECTION_PREFIX = 'auth:';

export function authEventCollection(type: AuthEventType): string {
  return `${AUTH_EVENT_COLLECTION_PREFIX}${type}`;
}
