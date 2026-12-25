import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CHALLENGE_ACTION, verifyChallenge } from '../challenge';

/** A solved challenge counts only for the form's own websites and for a form (E07 R5.5, SEC-04). */

const CFG = { provider: 'turnstile', siteKey: 's', secret: 'x' } as const;
const check = (answer: Record<string, unknown>, allowedOrigins: string[] = []) =>
  verifyChallenge(CFG, 'token', vi.fn(async () => new Response(JSON.stringify({ success: true, ...answer }))) as unknown as typeof fetch, allowedOrigins);
const refused = { code: 'CHALLENGE_FAILED', status: 422 };

describe('challenge binding', () => {
  it('🔒 refuses a token solved on a host the form does not list', async () => {
    const own = ['https://shop.example', 'http://localhost:4321'];
    await expect(check({ hostname: 'shop.example' }, own)).resolves.toBeUndefined();
    await expect(check({ hostname: 'SHOP.example' }, own)).resolves.toBeUndefined();
    await expect(check({ hostname: 'localhost' }, own)).resolves.toBeUndefined(); // The port is not part of a hostname.
    for (const hostname of ['evil.example', 'shop.example.evil.example', 'www.shop.example', 'example']) {
      await expect(check({ hostname }, own), hostname).rejects.toMatchObject(refused);
    }
  });

  it('🔒 refuses a token without a hostname when the form lists its websites', async () => {
    for (const hostname of [undefined, null, '', 7]) await expect(check({ hostname }, ['https://shop.example'])).rejects.toMatchObject(refused);
    await expect(check({ hostname: '' }, ['not a url'])).rejects.toMatchObject(refused);
    await expect(check({ hostname: 'anywhere.example' })).resolves.toBeUndefined();
  });

  it('🔒 refuses a token solved for another action, and accepts one without an action', async () => {
    await expect(check({ action: CHALLENGE_ACTION })).resolves.toBeUndefined();
    for (const action of [undefined, null, '']) await expect(check({ action })).resolves.toBeUndefined();
    for (const action of ['login', 'lumibase-form2', 1]) await expect(check({ action })).rejects.toMatchObject(refused);
  });

  it('names the same action as the widget the SDK renders', () => {
    const sdk = readFileSync(new URL('../../../../../../packages/sdk/src/form-element.ts', import.meta.url), 'utf8');
    expect(sdk).toContain(`action: "${CHALLENGE_ACTION}"`);
  });
});
