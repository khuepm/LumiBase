/**
 * End-user authentication (`/api/v1/auth/*`) for apps built on LumiBase:
 * sign-up, email verification, sign-in — password or social — (with the
 * second-factor step when the account or site asks for one), session refresh, sign-out and password reset.
 *
 * Two ways to use it:
 *
 * - Command factories `(client) => Promise<T>`, like the rest of the REST
 *   module: `await lumi.request(login({ email, password }))`. They return what
 *   the server answered and change nothing on the client.
 * - The `auth()` plugin: `createLumiClient({ url, siteId, token: "" }).with(auth())`
 *   adds `lumi.auth.*`. Its sign-in methods also adopt the new session on the
 *   client (and `logout` drops it), so the next `lumi.items(…)` call runs as
 *   the signed-in user and refreshes silently on a 401.
 *
 * Every call carries the client's site (`X-Lumi-Site`): accounts, sessions and
 * memberships belong to a site (and, on Enterprise, to its identity pool).
 * Persisting tokens is the app's job — `onSession` and the client's
 * `onTokensRefreshed` hand over every new pair. Keep refresh tokens out of
 * `localStorage`; an httpOnly cookie set by your server is the safe place.
 */

import type { LumiClient } from "../client";

/** Which accounts a sign-in addresses on a site with its own identity pool. */
export type AuthRealm = "studio" | "frontend";

export interface AuthUser {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  avatar: string | null;
  [key: string]: unknown;
}

/** A signed-in session. `token` is the access JWT; `refreshToken` rotates on every refresh. */
export interface AuthSession {
  token: string;
  refreshToken: string;
  refreshTokenExpiresAt?: string;
  user?: AuthUser;
  [key: string]: unknown;
}

export type SecondFactorMethod = "totp" | "webauthn" | "email_otp";

/** Sign-in needs a second factor: finish it with the `challengeToken`. */
export interface MfaChallenge {
  status: "mfa_required";
  challengeToken: string;
  /** Seconds the challenge stays valid. */
  expiresIn: number;
  /**
   * Factors this account can use: `totp` → {@link verifyTotp}, `email_otp` →
   * {@link sendEmailOtp} + {@link verifyEmailOtp}, `webauthn` → passkey flow
   * (`/api/v1/auth/passkey/*`, needs a browser WebAuthn ceremony).
   */
  methods: Array<SecondFactorMethod | (string & {})>;
}

/** Result of {@link login}: a session, or a second-factor challenge. */
export type LoginResult =
  | { status: "authenticated"; session: AuthSession }
  | MfaChallenge;

export interface RegisterInput {
  email: string;
  /** Checked against the site's password policy ({@link getPasswordPolicy}). */
  password: string;
  firstName?: string;
  lastName?: string;
  /** Widget token, when the site requires a captcha for `register` ({@link CaptchaConfig}). */
  captchaToken?: string;
}

export interface LoginInput {
  email: string;
  password: string;
  /** Only on sites with their own identity pool: `studio` signs in staff, `frontend` (default) end users. */
  realm?: AuthRealm;
  /** Widget token, when the site requires a captcha for `login` ({@link CaptchaConfig}). */
  captchaToken?: string;
}

/**
 * Bot protection a site asks its end users for (`PasswordPolicy.captcha`).
 * Render the provider's widget with `siteKey` and the endpoint's action, then
 * send the token as `captchaToken`. Each token is single use: render a new
 * one before retrying. Only the endpoints listed in `actions` need one.
 */
export interface CaptchaConfig {
  provider: "turnstile" | (string & {});
  siteKey: string;
  /** Endpoint id (`register`, `login`, `forgot_password`, `otp_request`, `magic_link`, `resend_verification`) → widget action. */
  actions: Partial<Record<"register" | "login" | "forgot_password" | "otp_request" | "magic_link" | "resend_verification", string>>;
}

/** The caller as the server sees them (`GET /api/v1/auth/me`). */
export interface CurrentUser {
  userId: string;
  email: string;
  roles: string[];
  /** `true` for an app's end user, `false` for staff and API keys. */
  isFrontendUser: boolean;
  siteId: string;
  externalId?: string | null;
  [key: string]: unknown;
}

export interface PasswordPolicy {
  minLength: number;
  maxLength: number;
  requireLowercase: boolean;
  requireUppercase: boolean;
  requireDigit: boolean;
  requireSpecial: boolean;
  specialChars: string;
  minStrength: number;
  breachCheck: boolean;
  /** The site's captcha for end-user sign-up and sign-in, or null when it has none. */
  captcha?: CaptchaConfig | null;
  [key: string]: unknown;
}

/** A guest (anonymous) account's state: `expiresAt` is when a never-upgraded guest is removed. */
export interface AnonymousStatus {
  isAnonymous: boolean;
  expiresAt: string | null;
}

/** Statuses the server answers flows with; unknown future values pass through. */
export type AuthFlowStatus<S extends string> = { status: S | (string & {}); [key: string]: unknown };

const AUTH = "/api/v1/auth";

function post<T>(client: LumiClient, path: string, body: unknown): Promise<T> {
  return client.rawRequest<T>(`${AUTH}${path}`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.data);
}

function toLoginResult(data: AuthSession | MfaChallenge): LoginResult {
  if ((data as MfaChallenge).status === "mfa_required") return data as MfaChallenge;
  return { status: "authenticated", session: data as AuthSession };
}

/**
 * Create an end-user account. The server always answers the same way, whether
 * or not the address already has an account (no account enumeration), and
 * emails a verification link to the site's URL + `/verify-email?token=…`.
 * Fails with `REGISTRATION_DISABLED` when the site closed sign-up, and with a
 * `400` naming each password rule that was not met.
 */
export const register = (input: RegisterInput) => (client: LumiClient) =>
  post<AuthFlowStatus<"pending_verification">>(client, "/register", input);

/** Activate an account with the token from the verification link. */
export const verifyEmail = (token: string) => (client: LumiClient) =>
  post<AuthFlowStatus<"verified" | "already_verified">>(client, "/verify-email", { token });

/** Send the verification email again (same answer whether or not the address exists). */
export const resendVerification = (email: string, options: { captchaToken?: string } = {}) => (client: LumiClient) =>
  post<AuthFlowStatus<string>>(client, "/resend-verification", {
    email,
    ...(options.captchaToken ? { captchaToken: options.captchaToken } : {}),
  });

/**
 * Sign in with email and password. Resolves with the session, or with an
 * {@link MfaChallenge} when the account or site requires a second factor.
 * Wrong credentials reject with a `LumiError` (`INVALID_CREDENTIALS`, 401); an
 * unverified or disabled account with `ACCOUNT_DISABLED` (403); an account that
 * is not a member of this site with `TENANT_ACCESS_DENIED` (403).
 */
export const login = (input: LoginInput) => async (client: LumiClient): Promise<LoginResult> =>
  toLoginResult(await post<AuthSession | MfaChallenge>(client, "/login", input));

/** A social provider the site can enable (`/api/v1/auth/social/*`). */
export type SocialProvider = "google" | "github" | "apple" | (string & {});

export interface SocialStartRequest {
  /** Allow-listed URI of your app the provider round trip ends on (`?code=…&state=…`). */
  redirectUri: string;
  /** S256 challenge of a PKCE verifier your app generated and keeps until the callback. */
  codeChallenge: string;
  /** Echoed back on the redirect; your own CSRF state. */
  state?: string;
}

/**
 * Begin "Sign in with …": resolves with the provider URL to send the browser
 * to. The provider returns to the CMS, which redirects to `redirectUri` with a
 * one-time `code` (never a token); finish with {@link exchangeSocialCode}.
 */
export const startSocialSignIn = (provider: SocialProvider, input: SocialStartRequest) => (client: LumiClient) =>
  post<{ authorizationUrl: string; expiresIn: number }>(client, `/social/${encodeURIComponent(provider)}/start`, {
    ...input,
    codeChallengeMethod: "S256",
  });

/**
 * Redeem the one-time `code` from the social callback with the PKCE verifier.
 * Same result as {@link login}: a session, or an {@link MfaChallenge} when the
 * account has a second factor (or the site requires one) — finish it with
 * {@link verifyTotp}, {@link verifyEmailOtp} or the passkey flow exactly as
 * after a password; that session's `amr` is `["fed", <factor>]`.
 */
export const exchangeSocialCode = (input: { code: string; codeVerifier: string }) =>
  async (client: LumiClient): Promise<LoginResult> =>
    toLoginResult(await post<AuthSession | MfaChallenge>(client, "/social/exchange", input));

/** Finish a sign-in with an authenticator code, or a recovery code. */
export const verifyTotp =
  (input: { challengeToken: string; code?: string; recoveryCode?: string }) => (client: LumiClient) =>
    post<AuthSession>(client, "/verify-totp", input);

/** Email a one-time sign-in code for an `email_otp` challenge. */
export const sendEmailOtp = (challengeToken: string) => (client: LumiClient) =>
  post<AuthFlowStatus<string>>(client, "/email-otp/send", { challengeToken });

/** Finish a sign-in with the emailed one-time code. */
export const verifyEmailOtp = (input: { challengeToken: string; code: string }) => (client: LumiClient) =>
  post<AuthSession>(client, "/verify-email-otp", input);

/**
 * Exchange a refresh token for a new pair. The old refresh token stops
 * working; presenting it again is treated as theft and ends the whole session
 * family. The client already does this on a 401 when created with
 * `refreshToken` — call it yourself only to refresh ahead of time (e.g. in
 * Next.js middleware).
 */
export const refreshSession = (refreshToken: string) => (client: LumiClient) =>
  post<Pick<AuthSession, "token" | "refreshToken" | "refreshTokenExpiresAt">>(client, "/refresh", { refreshToken });

/**
 * End the session server-side by revoking the refresh token. The server
 * revokes only a token it is given: without one (and without the refresh
 * cookie) it answers `logged_out` and the session stays valid. The `auth()`
 * plugin's `logout()` passes the client's own refresh token by default.
 */
export const logout = (refreshToken?: string) => (client: LumiClient) =>
  post<AuthFlowStatus<"logged_out">>(client, "/logout", refreshToken ? { refreshToken } : {});

/** The signed-in caller. Rejects with a 401 `LumiError` when the session is missing or expired. */
export const getCurrentUser = () => (client: LumiClient) =>
  client.rawRequest<CurrentUser>(`${AUTH}/me`).then((r) => r.data);

/** Email a password-reset link (same answer whether or not the address exists). */
export const forgotPassword =
  (email: string, realm?: AuthRealm, options: { captchaToken?: string } = {}) => (client: LumiClient) =>
    post<AuthFlowStatus<string>>(client, "/forgot-password", {
      email,
      ...(realm ? { realm } : {}),
      ...(options.captchaToken ? { captchaToken: options.captchaToken } : {}),
    });

/** Set a new password with the token from the reset link. */
export const resetPassword = (input: { token: string; password: string; realm?: AuthRealm }) => (client: LumiClient) =>
  post<AuthFlowStatus<"reset">>(client, "/reset-password", input);

/** The site's password rules, to validate a sign-up form before submitting it. */
export const getPasswordPolicy = () => (client: LumiClient) =>
  client.rawRequest<PasswordPolicy>(`${AUTH}/password-policy`).then((r) => r.data);

const ME_ANONYMOUS = "/api/v1/me/anonymous";

/**
 * Create a guest (anonymous) account and sign it in — only on a site that
 * enabled guest accounts (`ANONYMOUS_DISABLED`, 404, otherwise). The account
 * has a stable id from the start, so everything the visitor creates stays
 * attached when it is later upgraded. Rate-limited per network
 * (`RATE_LIMITED`, 429); `captchaToken` is handed to the site's sign-up hook.
 */
export const signInAnonymously = (input: { captchaToken?: string } = {}) => (client: LumiClient) =>
  post<AuthSession>(client, "/anonymous", input);

/** Whether the signed-in account is a guest, and when a never-upgraded guest expires. */
export const getAnonymousStatus = () => (client: LumiClient) =>
  client.rawRequest<AnonymousStatus>(ME_ANONYMOUS).then((r) => r.data);

/**
 * Start upgrading the signed-in guest: a code is emailed to `email` (and the
 * optional `password` is checked against the password policy). The answer is
 * the same whether or not the address is free; when it belongs to another
 * account no code arrives and {@link verifyAnonymousUpgrade} fails.
 */
export const startAnonymousUpgrade = (input: { email: string; password?: string }) => (client: LumiClient) =>
  client
    .rawRequest<AuthFlowStatus<"code_sent">>(`${ME_ANONYMOUS}/upgrade/email`, { method: "POST", body: JSON.stringify(input) })
    .then((r) => r.data);

/**
 * Finish the upgrade with the emailed code. The SAME account (same user id,
 * same data) becomes a regular one and a new session is returned — the guest
 * session's access token stops working. `UPGRADE_REFUSED` (409) when the
 * address now belongs to another account (accounts are never merged).
 * To upgrade with a social provider instead, link it from the account
 * (`POST /api/v1/me/identities/:provider/link`, then `/complete`).
 */
export const verifyAnonymousUpgrade = (code: string) => (client: LumiClient) =>
  client
    .rawRequest<AuthSession>(`${ME_ANONYMOUS}/upgrade/email/verify`, { method: "POST", body: JSON.stringify({ code }) })
    .then((r) => r.data);

export interface AuthPluginOptions {
  /**
   * Called with every session the plugin adopts (sign-in, second factor,
   * {@link AuthApi.refresh}) and with `null` on sign-out: persist it here.
   * Silent refreshes on a 401 go to the client's `onTokensRefreshed` instead.
   */
  onSession?: (session: AuthSession | null) => void;
}

export interface AuthApi {
  register: (input: RegisterInput) => ReturnType<ReturnType<typeof register>>;
  verifyEmail: (token: string) => ReturnType<ReturnType<typeof verifyEmail>>;
  resendVerification: (email: string, options?: { captchaToken?: string }) => ReturnType<ReturnType<typeof resendVerification>>;
  /** Signs in and, unless a second factor is required, adopts the session. */
  login: (input: LoginInput) => Promise<LoginResult>;
  /** Returns the provider URL to send the browser to. */
  startSocialSignIn: (provider: SocialProvider, input: SocialStartRequest) => ReturnType<ReturnType<typeof startSocialSignIn>>;
  /** Redeems the social callback code and, unless a second factor is required, adopts the session. */
  exchangeSocialCode: (input: { code: string; codeVerifier: string }) => Promise<LoginResult>;
  /** Completes a TOTP challenge and adopts the session. */
  verifyTotp: (input: { challengeToken: string; code?: string; recoveryCode?: string }) => Promise<AuthSession>;
  sendEmailOtp: (challengeToken: string) => ReturnType<ReturnType<typeof sendEmailOtp>>;
  /** Completes an email-code challenge and adopts the session. */
  verifyEmailOtp: (input: { challengeToken: string; code: string }) => Promise<AuthSession>;
  /** Rotates the session now with the given refresh token and adopts the new pair. */
  refresh: (refreshToken: string) => Promise<Pick<AuthSession, "token" | "refreshToken" | "refreshTokenExpiresAt">>;
  /**
   * Signs out: revokes the refresh token server-side, then drops the session
   * from the client — also when the server call fails (e.g. already expired).
   * Without an argument it revokes the refresh token the client holds.
   */
  logout: (refreshToken?: string) => Promise<void>;
  /** The signed-in caller (the data, unwrapped — `legacyRest()`'s `auth.me()` returns the envelope). */
  currentUser: () => Promise<CurrentUser>;
  forgotPassword: (
    email: string,
    realm?: AuthRealm,
    options?: { captchaToken?: string },
  ) => ReturnType<ReturnType<typeof forgotPassword>>;
  resetPassword: (input: { token: string; password: string; realm?: AuthRealm }) => ReturnType<ReturnType<typeof resetPassword>>;
  passwordPolicy: () => Promise<PasswordPolicy>;
  /** Creates a guest account and adopts its session. */
  signInAnonymously: (input?: { captchaToken?: string }) => Promise<AuthSession>;
  anonymousStatus: () => Promise<AnonymousStatus>;
  startAnonymousUpgrade: (input: { email: string; password?: string }) => ReturnType<ReturnType<typeof startAnonymousUpgrade>>;
  /** Completes the upgrade and adopts the upgraded account's new session. */
  verifyAnonymousUpgrade: (code: string) => Promise<AuthSession>;
}

/**
 * Client plugin: `createLumiClient({ url, siteId, token: "" }).with(auth())`.
 * See the module comment for how sessions are adopted.
 */
export function auth(options: AuthPluginOptions = {}) {
  return (client: LumiClient): { auth: AuthApi } => {
    // A throwing persist handler must not turn a completed sign-in or
    // sign-out into a failure (same rule as the client's `onTokensRefreshed`).
    const notify = (session: AuthSession | null) => {
      try {
        options.onSession?.(session);
      } catch {
        /* ignore */
      }
    };
    const adopt = <S extends { token: string; refreshToken: string }>(session: S): S => {
      client.setSession({ token: session.token, refreshToken: session.refreshToken });
      notify(session as unknown as AuthSession);
      return session;
    };
    // Merge, never replace: `legacyRest()` also has an `auth` namespace
    // (`auth.me()`), and the two plugins may be added in either order.
    const existing = (client as unknown as { auth?: object }).auth;
    return {
      auth: {
        ...existing,
        register: (input) => register(input)(client),
        verifyEmail: (token) => verifyEmail(token)(client),
        resendVerification: (email, options) => resendVerification(email, options)(client),
        login: async (input) => {
          const result = await login(input)(client);
          if (result.status === "authenticated") adopt(result.session);
          return result;
        },
        startSocialSignIn: (provider, input) => startSocialSignIn(provider, input)(client),
        exchangeSocialCode: async (input) => {
          const result = await exchangeSocialCode(input)(client);
          if (result.status === "authenticated") adopt(result.session);
          return result;
        },
        verifyTotp: async (input) => adopt(await verifyTotp(input)(client)),
        sendEmailOtp: (challengeToken) => sendEmailOtp(challengeToken)(client),
        verifyEmailOtp: async (input) => adopt(await verifyEmailOtp(input)(client)),
        refresh: async (refreshToken) => adopt(await refreshSession(refreshToken)(client)),
        logout: async (refreshToken) => {
          try {
            await logout(refreshToken ?? client.refreshToken)(client);
          } finally {
            client.setSession(null);
            notify(null);
          }
        },
        currentUser: () => getCurrentUser()(client),
        forgotPassword: (email, realm, options) => forgotPassword(email, realm, options)(client),
        resetPassword: (input) => resetPassword(input)(client),
        passwordPolicy: () => getPasswordPolicy()(client),
        signInAnonymously: async (input) => adopt(await signInAnonymously(input)(client)),
        anonymousStatus: () => getAnonymousStatus()(client),
        startAnonymousUpgrade: (input) => startAnonymousUpgrade(input)(client),
        verifyAnonymousUpgrade: async (code) => adopt(await verifyAnonymousUpgrade(code)(client)),
      },
    };
  };
}
