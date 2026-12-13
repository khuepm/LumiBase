/**
 * TOTP MFA rate limiter — per-user and per-IP budgets on verify/setup paths.
 */

import type { RateLimiterProvider } from '@lumibase/runtime';
import { MemoryRateLimiter } from '@lumibase/runtime';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';

export const TOTP_VERIFY_USER_LIMIT = 10;
export const TOTP_VERIFY_IP_LIMIT = 30;
export const TOTP_VERIFY_WINDOW_SECONDS = 15 * 60;

const fallbackLimiter = new MemoryRateLimiter();

export interface TotpRateLimitResult {
  allowed: boolean;
  retryAfterSeconds?: number;
}

async function checkLimit(
  limiter: RateLimiterProvider,
  key: string,
  limit: number,
): Promise<TotpRateLimitResult> {
  const result = await consumeRateLimit(
    limiter,
    key,
    limit,
    TOTP_VERIFY_WINDOW_SECONDS,
  );
  if (result.status === 'unavailable') {
    return { allowed: true };
  }
  if (result.status === 'block') {
    return { allowed: false, retryAfterSeconds: result.retryAfterSeconds || TOTP_VERIFY_WINDOW_SECONDS };
  }
  return { allowed: true };
}

export async function checkTotpVerifyRateLimit(
  limiter: RateLimiterProvider | undefined,
  userId: string,
  ip: string,
): Promise<TotpRateLimitResult> {
  const rl = limiter ?? fallbackLimiter;
  const ipResult = await checkLimit(rl, `rl:totp:ip:${ip}`, TOTP_VERIFY_IP_LIMIT);
  if (!ipResult.allowed) return ipResult;
  return checkLimit(rl, `rl:totp:user:${userId}`, TOTP_VERIFY_USER_LIMIT);
}

/** Passkey ceremonies (#735): options are cheap but unauthenticated, so they get an IP budget. */
export const PASSKEY_OPTIONS_IP_LIMIT = 60;

export async function checkPasskeyOptionsRateLimit(
  limiter: RateLimiterProvider | undefined,
  ip: string,
): Promise<TotpRateLimitResult> {
  return checkLimit(limiter ?? fallbackLimiter, `rl:passkey-options:ip:${ip}`, PASSKEY_OPTIONS_IP_LIMIT);
}

/**
 * Passkey verification shares the TOTP budgets' sizes but not their counters:
 * per IP before the credential is known, per user once it is.
 */
export async function checkPasskeyVerifyRateLimit(
  limiter: RateLimiterProvider | undefined,
  ip: string,
  userId?: string,
): Promise<TotpRateLimitResult> {
  const rl = limiter ?? fallbackLimiter;
  const ipResult = await checkLimit(rl, `rl:passkey:ip:${ip}`, TOTP_VERIFY_IP_LIMIT);
  if (!ipResult.allowed || !userId) return ipResult;
  return checkLimit(rl, `rl:passkey:user:${userId}`, TOTP_VERIFY_USER_LIMIT);
}

/**
 * Emailed codes and sign-in links (#145). Sending costs a mail, so it gets a
 * tight per-subject budget (subject = the user, or the hashed address on the
 * passwordless request) and a per-IP one. Verification shares the TOTP budget
 * sizes on its own counters. Same window as the TOTP budgets.
 */
export const EMAIL_OTP_SEND_SUBJECT_LIMIT = 5;
export const EMAIL_OTP_SEND_IP_LIMIT = 20;

export function checkEmailOtpSendIpRateLimit(
  limiter: RateLimiterProvider | undefined,
  ip: string,
): Promise<TotpRateLimitResult> {
  return checkLimit(limiter ?? fallbackLimiter, `rl:email-otp-send:ip:${ip}`, EMAIL_OTP_SEND_IP_LIMIT);
}

export function checkEmailOtpSendSubjectRateLimit(
  limiter: RateLimiterProvider | undefined,
  subject: string,
): Promise<TotpRateLimitResult> {
  return checkLimit(limiter ?? fallbackLimiter, `rl:email-otp-send:sub:${subject}`, EMAIL_OTP_SEND_SUBJECT_LIMIT);
}

export async function checkEmailOtpSendRateLimit(
  limiter: RateLimiterProvider | undefined,
  ip: string,
  subject: string,
): Promise<TotpRateLimitResult> {
  const ipResult = await checkEmailOtpSendIpRateLimit(limiter, ip);
  if (!ipResult.allowed) return ipResult;
  return checkEmailOtpSendSubjectRateLimit(limiter, subject);
}

export async function checkEmailOtpVerifyRateLimit(
  limiter: RateLimiterProvider | undefined,
  ip: string,
  subject?: string,
): Promise<TotpRateLimitResult> {
  const rl = limiter ?? fallbackLimiter;
  const ipResult = await checkLimit(rl, `rl:email-otp:ip:${ip}`, TOTP_VERIFY_IP_LIMIT);
  if (!ipResult.allowed || !subject) return ipResult;
  return checkLimit(rl, `rl:email-otp:sub:${subject}`, TOTP_VERIFY_USER_LIMIT);
}
