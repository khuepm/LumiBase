import { Hono } from 'hono';
import type { AppEnv } from '../env';

/**
 * JWK Set (RFC 7517) with the public halves of this deployment's token-signing
 * keys, so another service can verify a session token without a shared secret.
 *
 * Public and not tenant-resolved: the keys belong to the deployment, not to a
 * site. 404 when none is configured, which is the default.
 */
export const jwksRouter = new Hono<AppEnv>();

jwksRouter.get('/', async (c) => {
  const keys = (await c.get('runtime')?.signingKeys?.listPublicKeys()) ?? [];
  if (keys.length === 0) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'No token signing keys are published.' }] }, 404);
  }
  // Bounds how long a verifier may keep a removed key, and how long a new key
  // must be published before it signs.
  c.header('Cache-Control', 'public, max-age=300');
  c.header('Access-Control-Allow-Origin', '*');
  return c.json({ keys });
});
