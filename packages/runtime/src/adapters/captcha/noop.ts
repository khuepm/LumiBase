/**
 * Test and development verifiers (#1261). Neither is wired by a
 * runtime factory: a deployment gets Turnstile, and tests or custom runtimes
 * opt into these explicitly.
 */

import type { CaptchaVerdict, CaptchaVerifier, CaptchaVerifyInput } from '../../interfaces/captcha';

/** Passes every token. For tests and local development only. */
export class NoopCaptchaVerifier implements CaptchaVerifier {
  readonly provider = 'noop';

  async verify(input: CaptchaVerifyInput): Promise<CaptchaVerdict> {
    return { outcome: 'pass', action: input.expectedAction, hostname: null };
  }

  async probe(): Promise<'up' | 'down'> {
    return 'up';
  }
}

/** Answers from a token → verdict table and records every call. For tests. */
export class StaticCaptchaVerifier implements CaptchaVerifier {
  readonly provider = 'static';
  readonly calls: CaptchaVerifyInput[] = [];
  health: 'up' | 'down' = 'up';

  constructor(
    private readonly verdicts: Record<string, CaptchaVerdict> = {},
    private readonly fallback: CaptchaVerdict = { outcome: 'fail', reason: 'invalid', errorCodes: [] },
  ) {}

  async verify(input: CaptchaVerifyInput): Promise<CaptchaVerdict> {
    this.calls.push(input);
    return this.verdicts[input.token] ?? this.fallback;
  }

  async probe(): Promise<'up' | 'down'> {
    return this.health;
  }
}
