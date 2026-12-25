import { describe, expect, it } from 'vitest';
import { SignJWT, decodeJwt } from 'jose';
import { TOKEN_AUDIENCE } from '../token-audience';
import { challengeAmr, signMfaChallengeToken, verifyMfaChallengeToken } from '../mfa-challenge';

const SECRET = 'mfa-challenge-unit-secret-0123456789abcdef';
const base = { userId: 'usr_1', siteId: 'site_a', loginAudience: 'frontend' };

describe('MFA challenge token — first leg', () => {
  it('a password challenge is byte-compatible: no firstFactor claim, amr pwd + factor', async () => {
    const { token } = await signMfaChallengeToken(base, SECRET);
    expect(decodeJwt(token)).not.toHaveProperty('firstFactor');
    const claims = await verifyMfaChallengeToken(token, SECRET);
    expect(claims).toMatchObject(base);
    expect(claims!.firstFactor).toBeUndefined();
    expect(challengeAmr(claims!, 'totp')).toEqual(['pwd', 'totp']);
  });

  it('a social challenge carries fed into the session amr', async () => {
    const { token, expiresInSeconds } = await signMfaChallengeToken({ ...base, firstFactor: 'fed' }, SECRET);
    expect(expiresInSeconds).toBe(300);
    const claims = await verifyMfaChallengeToken(token, SECRET);
    expect(claims!.firstFactor).toBe('fed');
    expect(challengeAmr(claims!, 'webauthn')).toEqual(['fed', 'webauthn']);
  });

  it('refuses a token with an unknown firstFactor', async () => {
    const forged = await new SignJWT({ siteId: 'site_a', jti: 'j', loginAudience: 'frontend', firstFactor: 'magic' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('usr_1')
      .setAudience(TOKEN_AUDIENCE.mfaChallenge)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(SECRET));
    expect(await verifyMfaChallengeToken(forged, SECRET)).toBeNull();
  });
});
