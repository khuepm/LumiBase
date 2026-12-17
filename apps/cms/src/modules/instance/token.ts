/**
 * Instance-plane credential gate (#1108, ADR-013 §6).
 *
 * `LUMIBASE_INSTANCE_TOKEN` is a static bearer secret held by the operator of
 * the deployment. It authorizes exactly one operation: creating an organization
 * with its first site. Unset (or shorter than the minimum) means the plane does
 * not exist — every route answers the canonical 404, in every environment (no
 * dev fallback). It is separate from `LUMIBASE_OPS_TOKEN` (read-only
 * diagnostics) so neither secret implies the other.
 */
import type { AppEnv } from '../../env';

/** Below this length a token is treated as unset (guards against `"x"` / `"changeme"`). */
export const MIN_INSTANCE_TOKEN_LENGTH = 32;

function processEnvValue(key: string): string | undefined {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    return env?.[key];
  } catch {
    return undefined;
  }
}

export function resolveInstanceToken(env: AppEnv['Bindings'] | undefined): string | undefined {
  const token = env?.LUMIBASE_INSTANCE_TOKEN || processEnvValue('LUMIBASE_INSTANCE_TOKEN');
  return token && token.length >= MIN_INSTANCE_TOKEN_LENGTH ? token : undefined;
}

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, ...rest] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer') return null;
  const token = rest.join(' ').trim();
  return token.length > 0 ? token : null;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Non-secret identifier of a credential for audit rows: the first 8 hex chars
 * of its SHA-256 (the same projection `maskSensitive` uses for tokens). It
 * tells two rotated credentials apart and cannot be turned back into either.
 */
export async function instanceCredentialFingerprint(token: string): Promise<string> {
  return toHex(await sha256(token)).slice(0, 8);
}

export type InstanceAuthorization =
  | { readonly configured: false }
  | { readonly configured: true; readonly authorized: false }
  | { readonly configured: true; readonly authorized: true; readonly credentialFingerprint: string };

/**
 * Compare the presented bearer with the configured credential in constant
 * time. Both sides are hashed first, so the comparison always runs over 32
 * bytes: neither the length of the configured secret nor the position of the
 * first differing character influences the timing.
 */
export async function authorizeInstanceRequest(
  env: AppEnv['Bindings'] | undefined,
  authorization: string | undefined,
): Promise<InstanceAuthorization> {
  const expected = resolveInstanceToken(env);
  if (!expected) return { configured: false };
  const [a, b] = await Promise.all([sha256(bearer(authorization) ?? ''), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < b.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  if (diff !== 0) return { configured: true, authorized: false };
  return { configured: true, authorized: true, credentialFingerprint: toHex(b).slice(0, 8) };
}
