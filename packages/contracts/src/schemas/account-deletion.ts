import { z } from 'zod';
import { TotpCodeSchema, WebAuthnCredentialJsonSchema } from './tfa';

/**
 * Self-service account deletion (#1049) — `POST /api/v1/me/delete`.
 *
 * POST rather than `DELETE /me`: the request carries secrets (password, a
 * one-time code, a WebAuthn assertion), and a body on DELETE is dropped or
 * rejected by some proxies, CDNs and HTTP clients.
 *
 * Which fields the server requires depends on the account, not on the body:
 *
 *   - `confirmEmail` always, and it must equal the account email
 *     (case-insensitive, trimmed);
 *   - `password` when the account has a local password;
 *   - one second factor when one is enrolled: `code` (TOTP), `recoveryCode`,
 *     or `passkey` (an assertion from `POST /me/delete/passkey-options`);
 *   - an account without a password must present `passkey` — it is the only
 *     re-authentication such an account can perform. With neither, the
 *     server refuses (`409 REAUTH_UNAVAILABLE`).
 *
 * The schema only bounds shapes; the per-account rules are enforced server
 * side so a missing factor is reported with its own code.
 */
export const AccountDeletionPasskeySchema = z.object({
  ceremonyId: z.string().min(16).max(128),
  response: WebAuthnCredentialJsonSchema,
});

export const AccountDeletionRequestSchema = z
  .object({
    confirmEmail: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(1024).optional(),
    code: TotpCodeSchema.optional(),
    recoveryCode: z.string().min(8).max(32).optional(),
    passkey: AccountDeletionPasskeySchema.optional(),
  })
  .refine(
    (v) => (v.code ? 1 : 0) + (v.recoveryCode ? 1 : 0) + (v.passkey ? 1 : 0) <= 1,
    { message: 'Provide at most one of code, recoveryCode or passkey.' },
  );

/** Why the account cannot be deleted right now (409). */
export const ACCOUNT_DELETION_BLOCKER_CODES = [
  'LAST_ORGANIZATION_OWNER',
  'LAST_SITE_ADMIN',
  'LAST_INSTANCE_ADMIN',
] as const;
export type AccountDeletionBlockerCode = (typeof ACCOUNT_DELETION_BLOCKER_CODES)[number];

export interface AccountDeletionBlocker {
  code: AccountDeletionBlockerCode;
  /** Organization ids (`LAST_ORGANIZATION_OWNER`) or site ids (`LAST_SITE_ADMIN`). */
  ids: string[];
}

/** `GET /api/v1/me/delete` — what the Studio must ask for, and what blocks it. */
export interface AccountDeletionPreflight {
  email: string;
  /** The account has a local password, so `password` is required. */
  password: boolean;
  /** Enrolled second factors; one of them is required when non-empty. */
  secondFactors: Array<'totp' | 'webauthn'>;
  /** Unused recovery codes, accepted in place of a second factor. */
  recoveryCodes: boolean;
  /** Empty when the account can be deleted. */
  blockers: AccountDeletionBlocker[];
  /** False when no re-authentication is possible (no password, no passkey). */
  reauthAvailable: boolean;
}

export type AccountDeletionPasskeyInput = z.infer<typeof AccountDeletionPasskeySchema>;
export type AccountDeletionRequestInput = z.infer<typeof AccountDeletionRequestSchema>;
