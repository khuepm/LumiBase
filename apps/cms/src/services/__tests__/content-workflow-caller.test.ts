import { describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { AppEnv, AuthPrincipal } from '../../env';

vi.mock('../item-service-factory', async (original) => ({
  ...(await original<typeof import('../item-service-factory')>()),
  itemServiceForRequest: () => ({}),
}));

import { assertStaffCaller, workflowCallerForRequest } from '../content-workflow-caller';

const callerOf = (auth: Partial<AuthPrincipal> | undefined) =>
  workflowCallerForRequest({ get: (key: string) => (key === 'auth' ? auth : 'site-a') } as unknown as Context<AppEnv>);

describe('workflowCallerForRequest', () => {
  it.each<[string, Partial<AuthPrincipal> | undefined]>([
    ['nobody', undefined],
    ['a session that is not a Studio one', { userId: 'u', isFrontendUser: true, raw: {} }],
    ['a verified token for the frontend audience', { userId: 'u', raw: { aud: ['frontend', 'other'] } }],
    ['a publishable key', { type: 'api_key', apiKeyId: 'k', apiKey: { prefix: 'lbk_pub_x' }, raw: {} } as Partial<AuthPrincipal>],
  ])('refuses %s', async (_name, auth) => {
    const caller = callerOf(auth);
    expect(caller.isEndUser).toBe(true);
    await expect(assertStaffCaller(caller)).rejects.toMatchObject({ code: 'APP_ACCESS_DENIED', status: 403 });
  });

  it.each<[string, Partial<AuthPrincipal>]>([
    ['a Studio session', { userId: 'u', isFrontendUser: false, raw: { aud: 'studio' } }],
    ['a secret key', { type: 'api_key', apiKeyId: 'k', apiKey: { prefix: 'lbk_x' }, raw: {} } as Partial<AuthPrincipal>],
    ['an organization key', { type: 'api_key', apiKeyId: 'k', apiKey: { prefix: 'lbo_x', scope: 'organization' }, raw: {} } as Partial<AuthPrincipal>],
  ])('does not take %s for a visitor', (_name, auth) => {
    expect(callerOf(auth).isEndUser).toBe(false);
  });
});
