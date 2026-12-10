import { describe, expect, it } from 'vitest';
import { SignJWT, generateKeyPair } from 'jose';
import { EXTERNAL_JWT_ALGORITHMS, EXTERNAL_JWT_PQ_ALGORITHMS, ExternalIssuerConfigSchema } from '@lumibase/contracts/schemas';
import { runtimeSupportsJwsAlgorithm, unsupportedJwsAlgorithms } from '../pq-support';
import { verifyExternalJwt, type TrustedIssuer } from '../verifier';

/** What `jose` can actually do on this runtime — the ground truth the probe must match. */
async function joseCanSign(alg: string): Promise<boolean> {
  try {
    await generateKeyPair(alg);
    return true;
  } catch {
    return false;
  }
}

const config = (algorithms: string[]) => ({
  issuer: 'https://idp.example.com/',
  jwksUri: 'https://idp.example.com/jwks',
  audience: 'lumibase-api',
  algorithms,
  claimMapping: { email: 'email', roles: 'roles' },
});

describe('post-quantum JWS algorithms', () => {
  it('the allowlist accepts ML-DSA next to the classical algorithms, and still no symmetric ones', () => {
    expect(EXTERNAL_JWT_ALGORITHMS).toEqual(expect.arrayContaining(['RS256', 'ES256', ...EXTERNAL_JWT_PQ_ALGORITHMS]));
    expect(ExternalIssuerConfigSchema.safeParse(config(['RS256', 'ML-DSA-65'])).success).toBe(true);
    for (const alg of ['HS256', 'none', 'ML-DSA-99']) {
      expect(ExternalIssuerConfigSchema.safeParse(config([alg])).success).toBe(false);
    }
  });

  it('classical algorithms are always supported', async () => {
    expect(await unsupportedJwsAlgorithms(['RS256', 'ES256', 'ES512'])).toEqual([]);
  });

  it.each(EXTERNAL_JWT_PQ_ALGORITHMS)('the probe for %s agrees with what jose can do here', async (alg) => {
    expect(await runtimeSupportsJwsAlgorithm(alg)).toBe(await joseCanSign(alg));
  });

  it('reports exactly the unsupported algorithms of a mixed list', async () => {
    const expected = [];
    for (const alg of EXTERNAL_JWT_PQ_ALGORITHMS) if (!(await joseCanSign(alg))) expected.push(alg);
    expect(await unsupportedJwsAlgorithms(['RS256', ...EXTERNAL_JWT_PQ_ALGORITHMS])).toEqual(expected);
  });

  it('an ML-DSA token verifies end to end where the runtime supports it, and is refused where it does not', async () => {
    const alg = 'ML-DSA-65';
    const supported = await joseCanSign(alg);
    const issuer: TrustedIssuer = {
      id: 'iss_pq',
      issuer: 'https://idp.example.com/',
      jwksUri: 'https://idp.example.com/jwks',
      discoveryUrl: null,
      audience: 'lumibase-api',
      algorithms: [alg],
      claimMapping: { email: 'email', roles: 'roles', externalId: 'sub' },
      roleMapping: { editor: { roleId: 'role_editor' } },
      defaultRoleId: null,
      jitProvisioning: true,
      clockSkewSeconds: 60,
    };
    // Without runtime support no ML-DSA token can be minted here; a classical
    // token for the same issuer must still be refused by the allowlist.
    const { publicKey, privateKey } = await generateKeyPair(supported ? alg : 'RS256');
    const token = await new SignJWT({ email: 'u@x.dev', roles: ['editor'] })
      .setProtectedHeader({ alg: supported ? alg : 'RS256' })
      .setIssuer(issuer.issuer)
      .setAudience('lumibase-api')
      .setSubject('ext-user-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
    const out = await verifyExternalJwt(token, {
      requestSiteId: 'site_1',
      getTrustedIssuers: async () => [issuer],
      resolveJwks: async () => publicKey,
      resolveRoleIds: async () => ['role_editor'],
      provisionUser: async () => ({ userId: 'usr_jit' }),
    });
    if (supported) expect(out.kind).toBe('authenticated');
    else expect(out).toMatchObject({ kind: 'rejected', code: 'ALG_NOT_ALLOWED' });
  });
});
