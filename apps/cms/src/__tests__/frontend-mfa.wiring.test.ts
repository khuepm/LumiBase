import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * #145 wiring tripwires. The email-code and sign-in-link endpoints run before
 * the caller has a session, so — like `/auth/verify-totp` — they must sit in
 * all three public sets, and the router must be attached before `/auth` is
 * mounted (see router-mount-order.wiring.test.ts for why).
 */

const read = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8');
const PUBLIC = [
  '/api/v1/auth/email-otp/send',
  '/api/v1/auth/verify-email-otp',
  '/api/v1/auth/otp/request',
  '/api/v1/auth/otp/verify',
  '/api/v1/auth/magic-link/request',
  '/api/v1/auth/magic-link/verify',
];

describe('frontend MFA wiring', () => {
  it.each(['middleware/auth.ts', 'middleware/site-membership.ts', 'middleware/studio-access.ts'])(
    '%s lists the frontend email sign-in paths as public',
    (file) => {
      const src = read(file);
      for (const p of PUBLIC) expect(src).toContain(`'${p}'`);
    },
  );

  it('attaches the router before /auth is mounted', () => {
    const src = read('index.ts');
    const at = src.indexOf("authRouter.route('/', frontendOtpAuthRouter)");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(src.indexOf("api.route('/auth', authRouter)"));
  });
});
