import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '@lumibase/database';
import type { AppEnv } from '../../env';

/**
 * `POST /api/v1/me/delete` (#1049) — the re-authentication matrix and error
 * mapping, with the account-deletion service, factor checks and audit mocked.
 * The SQL (blockers, credential sweep) and the real auth chain are covered by
 * `account-deletion.db.integration.test.ts`.
 */

const m = vi.hoisted(() => ({
  loadDeletionAccount: vi.fn(),
  findDeletionBlockers: vi.fn(),
  executeAccountDeletion: vi.fn(),
  loadSecondFactors: vi.fn(),
  countUnusedRecoveryCodes: vi.fn(),
  verifyUserTotpCode: vi.fn(),
  verifyUserRecoveryCode: vi.fn(),
  verifyPassword: vi.fn(),
  consumeCeremony: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
  rateLimit: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('../../middleware/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/db')>()),
  systemDbFor: () => ({}) as Database,
}));
vi.mock('../../services/account-deletion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/account-deletion')>()),
  loadDeletionAccount: m.loadDeletionAccount,
  findDeletionBlockers: m.findDeletionBlockers,
  executeAccountDeletion: m.executeAccountDeletion,
}));
vi.mock('../../modules/mfa/tfa-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../modules/mfa/tfa-state')>()),
  loadStaffSecondFactors: m.loadSecondFactors,
  countUnusedRecoveryCodes: m.countUnusedRecoveryCodes,
}));
vi.mock('../../modules/mfa/totp-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../modules/mfa/totp-service')>()),
  verifyUserTotpCode: m.verifyUserTotpCode,
  verifyUserRecoveryCode: m.verifyUserRecoveryCode,
}));
vi.mock('../../modules/mfa/passkey-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../modules/mfa/passkey-service')>()),
  consumeCeremony: m.consumeCeremony,
  verifyPasskeyAssertion: m.verifyPasskeyAssertion,
}));
vi.mock('../../services/auth/password', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auth/password')>()),
  verifyPassword: m.verifyPassword,
}));
vi.mock('../../modules/mfa/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../modules/mfa/rate-limit')>()),
  checkTotpVerifyRateLimit: m.rateLimit,
}));
vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write(entry: unknown) {
      m.audit(entry);
      return Promise.resolve();
    }
  },
}));

const { accountDeletionRouter } = await import('../account-deletion');
const { TotpError } = await import('../../modules/mfa/totp-service');
const { AccountNoLongerActiveError } = await import('../../services/account-deletion');

const EMAIL = 'user@example.com';
const account = (over: Record<string, unknown> = {}) => ({
  id: 'usr_1', email: EMAIL, status: 'active', isBootstrap: false, passwordHash: 'hash', ...over,
});
const passkeyBody = { ceremonyId: 'c'.repeat(24), response: { id: 'cred', rawId: 'cred', type: 'public-key', response: {} } };

function buildApp(auth: Record<string, unknown> = { userId: 'usr_1', email: EMAIL }): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', {} as Database);
    c.set('siteId', 'site-a');
    c.set('runtime', { cache: {}, keys: {} } as never);
    c.set('auth', { roles: ['member'], raw: {}, ...auth } as never);
    await next();
  });
  app.route('/api/v1/me/delete', accountDeletionRouter);
  return app;
}

const post = (body: unknown, app = buildApp()) =>
  app.request('/api/v1/me/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const codes = async (res: Response) =>
  ((await res.json()) as { errors?: Array<{ code: string }> }).errors?.map((e) => e.code);

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.rateLimit.mockResolvedValue({ allowed: true });
  m.loadDeletionAccount.mockResolvedValue(account());
  m.findDeletionBlockers.mockResolvedValue([]);
  m.loadSecondFactors.mockResolvedValue({ totp: false, passkeys: 0 });
  m.verifyPassword.mockResolvedValue(true);
  m.executeAccountDeletion.mockResolvedValue({
    revokedRefreshTokens: 3, removedPasskeys: 0, removedTotp: true, removedRecoveryCodes: 8, revokedApiKeys: ['key_1'],
  });
});

describe('POST /api/v1/me/delete — validation and confirmation', () => {
  it('rejects a body that is not JSON', async () => {
    const res = await post('not json');
    expect(res.status).toBe(400);
    expect(await codes(res)).toEqual(['VALIDATION']);
  });

  it('rejects more than one second factor at once', async () => {
    const res = await post({ confirmEmail: EMAIL, password: 'pw', code: '123456', recoveryCode: 'AAAA-BBBB-CCCC' });
    expect(res.status).toBe(400);
  });

  it('400s when the typed email does not match the account', async () => {
    const res = await post({ confirmEmail: 'other@example.com', password: 'pw' });
    expect(res.status).toBe(400);
    expect(await codes(res)).toEqual(['EMAIL_CONFIRMATION_MISMATCH']);
    expect(m.verifyPassword).not.toHaveBeenCalled();
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });

  it('refuses API-key principals', async () => {
    const res = await post({ confirmEmail: EMAIL }, buildApp({ apiKeyId: 'key_1', userId: 'usr_1' }));
    expect(res.status).toBe(401);
  });

  it('429s once the verify budget is spent', async () => {
    m.rateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    const res = await post({ confirmEmail: EMAIL, password: 'pw' });
    expect(res.status).toBe(429);
    expect(m.verifyPassword).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/me/delete — password', () => {
  it('requires the password on a password account', async () => {
    const res = await post({ confirmEmail: EMAIL });
    expect(res.status).toBe(400);
    expect(await codes(res)).toEqual(['PASSWORD_REQUIRED']);
  });

  it('401s on a wrong password and deletes nothing', async () => {
    m.verifyPassword.mockResolvedValue(false);
    const res = await post({ confirmEmail: EMAIL, password: 'wrong' });
    expect(res.status).toBe(401);
    expect(await codes(res)).toEqual(['INVALID_CREDENTIALS']);
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/me/delete — TOTP', () => {
  beforeEach(() => m.loadSecondFactors.mockResolvedValue({ totp: true, passkeys: 0 }));

  it('401s SECOND_FACTOR_REQUIRED when no code is sent', async () => {
    const res = await post({ confirmEmail: EMAIL, password: 'pw' });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { errors: Array<{ code: string; methods: string[] }> };
    expect(body.errors[0]).toMatchObject({ code: 'SECOND_FACTOR_REQUIRED', methods: ['totp'] });
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });

  it('401s INVALID_CODE on a wrong TOTP code', async () => {
    m.verifyUserTotpCode.mockResolvedValue(false);
    const res = await post({ confirmEmail: EMAIL, password: 'pw', code: '000000' });
    expect(res.status).toBe(401);
    expect(await codes(res)).toEqual(['INVALID_CODE']);
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });

  it('does not check the code when the password is wrong', async () => {
    m.verifyPassword.mockResolvedValue(false);
    await post({ confirmEmail: EMAIL, password: 'wrong', code: '123456' });
    expect(m.verifyUserTotpCode).not.toHaveBeenCalled();
  });

  it('maps an unreadable TOTP seed to 409 so the user can fall back to a recovery code', async () => {
    m.verifyUserTotpCode.mockRejectedValue(new TotpError('TFA_KEY_UNAVAILABLE', 'key gone'));
    const res = await post({ confirmEmail: EMAIL, password: 'pw', code: '123456' });
    expect(res.status).toBe(409);
    expect(await codes(res)).toEqual(['TFA_KEY_UNAVAILABLE']);
  });

  it('deletes with password + valid TOTP code, clears the cookie and audits account_deleted', async () => {
    m.verifyUserTotpCode.mockResolvedValue(true);
    const res = await post({ confirmEmail: EMAIL, password: 'pw', code: '123456' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { status: 'deleted' } });
    expect(m.executeAccountDeletion).toHaveBeenCalledWith(expect.anything(), 'usr_1');
    expect(res.headers.get('set-cookie')).toContain('lumibase_refresh=');
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      event: 'account_deleted',
      actorEmail: EMAIL,
      metadata: expect.objectContaining({
        userId: 'usr_1',
        reauth: { password: true, factor: 'totp' },
        revokedApiKeys: ['key_1'],
      }),
    }));
  });

  it('accepts a recovery code instead of the TOTP code', async () => {
    m.verifyUserRecoveryCode.mockResolvedValue(true);
    const res = await post({ confirmEmail: EMAIL, password: 'pw', recoveryCode: 'AAAA-BBBB-CCCC' });
    expect(res.status).toBe(200);
    expect(m.verifyUserTotpCode).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/me/delete — blockers', () => {
  it('409s with every blocker before the password or a recovery code is checked', async () => {
    m.loadDeletionAccount.mockResolvedValue(account({ isBootstrap: true }));
    m.findDeletionBlockers.mockResolvedValue([
      { code: 'LAST_ORGANIZATION_OWNER', ids: ['org_1'] },
      { code: 'LAST_SITE_ADMIN', ids: ['site-a'] },
      { code: 'LAST_INSTANCE_ADMIN', ids: [] },
    ]);
    const res = await post({ confirmEmail: EMAIL, password: 'pw', recoveryCode: 'AAAA-BBBB-CCCC' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { errors: Array<{ code: string; ids: string[]; message: string }> };
    expect(body.errors.map((e) => [e.code, e.ids])).toEqual([
      ['LAST_ORGANIZATION_OWNER', ['org_1']],
      ['LAST_SITE_ADMIN', ['site-a']],
      ['LAST_INSTANCE_ADMIN', []],
    ]);
    expect(body.errors.every((e) => e.message.length > 0)).toBe(true);
    expect(m.verifyPassword).not.toHaveBeenCalled();
    expect(m.verifyUserRecoveryCode).not.toHaveBeenCalled();
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });

  it('409s when a concurrent request already deleted the account', async () => {
    m.executeAccountDeletion.mockRejectedValue(new AccountNoLongerActiveError());
    const res = await post({ confirmEmail: EMAIL, password: 'pw' });
    expect(res.status).toBe(409);
    expect(await codes(res)).toEqual(['ACCOUNT_NOT_ACTIVE']);
  });
});

describe('POST /api/v1/me/delete — accounts without a password', () => {
  it('refuses with REAUTH_UNAVAILABLE when there is no passkey either', async () => {
    m.loadDeletionAccount.mockResolvedValue(account({ passwordHash: null }));
    const res = await post({ confirmEmail: EMAIL });
    expect(res.status).toBe(409);
    expect(await codes(res)).toEqual(['REAUTH_UNAVAILABLE']);
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });

  it('requires a passkey assertion — a recovery code alone is not enough', async () => {
    m.loadDeletionAccount.mockResolvedValue(account({ passwordHash: null }));
    m.loadSecondFactors.mockResolvedValue({ totp: false, passkeys: 1 });
    const res = await post({ confirmEmail: EMAIL, recoveryCode: 'AAAA-BBBB-CCCC' });
    expect(res.status).toBe(401);
    expect(await codes(res)).toEqual(['PASSKEY_REQUIRED']);
    expect(m.verifyUserRecoveryCode).not.toHaveBeenCalled();
  });

  it('rejects a ceremony that is not a step-up for this user', async () => {
    m.loadDeletionAccount.mockResolvedValue(account({ passwordHash: null }));
    m.loadSecondFactors.mockResolvedValue({ totp: false, passkeys: 1 });
    m.consumeCeremony.mockResolvedValue({ kind: 'login', siteId: 'site-a', challenge: 'x', rpId: 'r', origins: [], expiresAt: 0 });
    const res = await post({ confirmEmail: EMAIL, passkey: passkeyBody });
    expect(res.status).toBe(401);
    expect(await codes(res)).toEqual(['CEREMONY_EXPIRED']);
    expect(m.verifyPasskeyAssertion).not.toHaveBeenCalled();
  });

  it('rejects a failed assertion', async () => {
    m.loadDeletionAccount.mockResolvedValue(account({ passwordHash: null }));
    m.loadSecondFactors.mockResolvedValue({ totp: false, passkeys: 1 });
    m.consumeCeremony.mockResolvedValue({ kind: 'stepup', userId: 'usr_1', siteId: 'site-a', challenge: 'x', rpId: 'r', origins: [], expiresAt: 0 });
    m.verifyPasskeyAssertion.mockResolvedValue({ ok: false, reason: 'invalid' });
    const res = await post({ confirmEmail: EMAIL, passkey: passkeyBody });
    expect(res.status).toBe(401);
    expect(await codes(res)).toEqual(['INVALID_PASSKEY']);
    expect(m.executeAccountDeletion).not.toHaveBeenCalled();
  });

  it('deletes with a verified step-up passkey', async () => {
    m.loadDeletionAccount.mockResolvedValue(account({ passwordHash: null }));
    m.loadSecondFactors.mockResolvedValue({ totp: false, passkeys: 1 });
    m.consumeCeremony.mockResolvedValue({ kind: 'stepup', userId: 'usr_1', siteId: 'site-a', challenge: 'x', rpId: 'r', origins: [], expiresAt: 0 });
    m.verifyPasskeyAssertion.mockResolvedValue({ ok: true, userId: 'usr_1', passkeyId: 'pk_1', userVerified: true });
    const res = await post({ confirmEmail: EMAIL, passkey: passkeyBody });
    expect(res.status).toBe(200);
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ reauth: { password: false, factor: 'webauthn' } }),
    }));
  });
});
