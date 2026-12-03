import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../../../env';
import {
  MIN_INSTANCE_TOKEN_LENGTH,
  authorizeInstanceRequest,
  instanceCredentialFingerprint,
  resolveInstanceToken,
} from '../token';

const TOKEN = 'instance-token-for-tests-0123456789abcdef';
const env = (value?: string) => ({ LUMIBASE_INSTANCE_TOKEN: value }) as AppEnv['Bindings'];

describe('instance credential gate', () => {
  it('treats an unset or short token as "not configured"', async () => {
    expect(resolveInstanceToken(env())).toBeUndefined();
    expect(resolveInstanceToken(env(''))).toBeUndefined();
    expect(resolveInstanceToken(env('x'.repeat(MIN_INSTANCE_TOKEN_LENGTH - 1)))).toBeUndefined();
    expect(resolveInstanceToken(env('x'.repeat(MIN_INSTANCE_TOKEN_LENGTH)))).toBeDefined();
    // Not configured wins even when the caller presents the short value itself.
    expect(await authorizeInstanceRequest(env('short'), 'Bearer short')).toEqual({ configured: false });
    expect(await authorizeInstanceRequest(env(), undefined)).toEqual({ configured: false });
  });

  it('authorizes only the exact bearer credential', async () => {
    const ok = await authorizeInstanceRequest(env(TOKEN), `Bearer ${TOKEN}`);
    expect(ok).toMatchObject({ configured: true, authorized: true });
    for (const header of [
      undefined, '', 'Bearer', 'Bearer ', TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`,
      `Bearer ${TOKEN.toUpperCase()}`, `Bearer x${TOKEN.slice(1)}`,
    ]) {
      expect(await authorizeInstanceRequest(env(TOKEN), header), String(header)).toEqual({ configured: true, authorized: false });
    }
  });

  it('exposes a fingerprint that identifies the credential without containing it', async () => {
    const fingerprint = await instanceCredentialFingerprint(TOKEN);
    expect(fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(TOKEN).not.toContain(fingerprint);
    expect(await instanceCredentialFingerprint(`${TOKEN}2`)).not.toBe(fingerprint);
    const ok = await authorizeInstanceRequest(env(TOKEN), `Bearer ${TOKEN}`);
    expect(ok).toEqual({ configured: true, authorized: true, credentialFingerprint: fingerprint });
  });
});
