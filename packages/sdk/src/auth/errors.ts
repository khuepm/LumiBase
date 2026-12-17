import { LumiError } from "../client";

/**
 * Codes the auth client raises itself. Errors the CMS answers keep the
 * server's code (`INVALID_CREDENTIALS`, `INVALID_CODE`, `RATE_LIMITED`, …).
 */
export type AuthClientErrorCode =
  | "NO_SESSION"
  | "SESSION_EXPIRED"
  | "NETWORK_ERROR"
  | "WEBAUTHN_UNSUPPORTED"
  | "WEBAUTHN_CANCELLED"
  | "WEBAUTHN_ALREADY_REGISTERED"
  | "WEBAUTHN_FAILED"
  | "SOCIAL_STATE_MISMATCH"
  | "SOCIAL_CALLBACK_INVALID"
  | "MAGIC_LINK_MISSING"
  | "INVALID_RESPONSE";

/**
 * Every failure of the auth client. A `LumiError`, so existing `instanceof
 * LumiError` handling keeps working; `code` is the first error code (from the
 * server, or one of {@link AuthClientErrorCode}), `status` the HTTP status
 * (`0` when the request never got an answer).
 */
export class AuthError extends LumiError {
  public readonly code: AuthClientErrorCode | (string & {});

  constructor(
    code: AuthClientErrorCode | (string & {}),
    message: string,
    options: { status?: number; body?: unknown; headers?: Headers; cause?: unknown } = {},
  ) {
    super(options.status ?? 0, options.body ?? { errors: [{ code, message }] }, options.headers);
    this.name = "AuthError";
    this.code = code;
    this.message = message;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }

  /** Build from a non-2xx response body (`{ errors: [...] }`). */
  static fromResponse(status: number, body: unknown, headers?: Headers): AuthError {
    const first = (body as { errors?: Array<{ code?: unknown; message?: unknown }> } | null)?.errors?.[0];
    const code = typeof first?.code === "string" ? first.code : status === 401 ? "UNAUTHENTICATED" : "HTTP_ERROR";
    const message = typeof first?.message === "string" ? first.message : `LumiBase ${status}`;
    return new AuthError(code, message, {
      status,
      body: body && typeof body === "object" && Array.isArray((body as { errors?: unknown }).errors) ? body : { errors: [{ code, message }] },
      headers,
    });
  }
}
