import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { EnvKeyProvider, type CacheProvider } from '@lumibase/runtime';
import { userTotpCredentials, userTotpRecoveryCodes, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { verifyTotpCode } from '../../../services/auth/totp';
import {
  beginTotpSetup,
  confirmTotpSetup,
  getTotpStatus,
  verifyUserRecoveryCode,
  verifyUserTotpCode,
} from '../totp-service';

/**
 * #1191 — confirming a TOTP setup must never enable a secret the user did not
 * scan, nor hand out recovery codes that a parallel confirm already replaced.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

const USER = 'usr_totp_confirm_1191';
const keys = new EnvKeyProvider(new Map([['v0', Buffer.alloc(32, 7).toString('base64')]]), 'v0');

/** Same contract as the real providers: `set` takes JSON text, `get` parses it. */
function memoryCache(): CacheProvider {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => (store.has(key) ? JSON.parse(store.get(key)!) : null),
    set: async (key: string, value: string) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
  } as unknown as CacheProvider;
}

/** The code an authenticator shows now. */
async function codeFor(secret: string): Promise<string> {
  const { createHmac } = await import('node:crypto');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map((ch) => alphabet.indexOf(ch).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[19]! & 15;
  const code = String((mac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, '0');
  expect((await verifyTotpCode(secret, code)).valid).toBe(true);
  return code;
}

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe.skipIf(!hasDbIntegrationUrl)('confirmTotpSetup (Postgres, #1191)', () => {
  let db: Database;
  let cache: CacheProvider;

  const begin = () => beginTotpSetup(db, cache, keys, USER, 'totp-1191@example.test', 'LumiBase');
  const confirm = (secret: string, code: string) => confirmTotpSetup(db, cache, keys, USER, secret, code);
  const removeUser = () => db.delete(users).where(eq(users.id, USER));

  beforeAll(async () => {
    db = await connectDbIntegration('totp-confirm');
  });
  afterAll(async () => {
    if (db) await removeUser();
  });
  beforeEach(async () => {
    cache = memoryCache();
    await removeUser();
    await db.insert(users).values({ id: USER, email: 'totp-1191@example.test', status: 'active' });
  });

  it('enables the confirmed secret with eight working recovery codes', async () => {
    const { secret } = await begin();
    const code = await codeFor(secret);
    const { recoveryCodes } = await confirm(secret, code);
    expect(recoveryCodes).toHaveLength(8);
    expect(await getTotpStatus(db, USER)).toMatchObject({ enabled: true, recoveryCodesRemaining: 8 });
    expect(await verifyUserRecoveryCode(db, USER, recoveryCodes[0]!, '127.0.0.1')).toBe(true);
    // The code that enrolled cannot be replayed to sign in.
    expect(await verifyUserTotpCode(db, keys, USER, code)).toBe(false);
  });

  it('refuses the secret of a setup that was restarted, and the new one still works', async () => {
    const first = await begin();
    const second = await begin();
    expect(await outcome(confirm(first.secret, await codeFor(first.secret)))).toBe('SETUP_SUPERSEDED');
    expect((await getTotpStatus(db, USER)).enabled).toBe(false);
    expect(await outcome(confirm(second.secret, await codeFor(second.secret)))).toBe('ok');
  });

  it('lets one of two parallel confirms win and keeps its recovery codes valid', async () => {
    const { secret } = await begin();
    const code = await codeFor(secret);
    const results = await Promise.allSettled([confirm(secret, code), confirm(secret, code)]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: 'TFA_ALREADY_ENABLED' });

    const rows = await db.select().from(userTotpRecoveryCodes).where(eq(userTotpRecoveryCodes.userId, USER));
    expect(rows).toHaveLength(8);
    expect(await verifyUserRecoveryCode(db, USER, won[0]!.value.recoveryCodes[0]!, '127.0.0.1')).toBe(true);
  });

  it('says 2FA is already on when a confirm is retried, and "expired" only when it is not', async () => {
    const { secret } = await begin();
    const code = await codeFor(secret);
    await confirm(secret, code);
    expect(await outcome(confirm(secret, code))).toBe('TFA_ALREADY_ENABLED');

    await db.delete(userTotpCredentials).where(eq(userTotpCredentials.userId, USER));
    expect(await outcome(confirm(secret, code))).toBe('SETUP_EXPIRED');
  });

  it('a wrong code changes nothing and the same setup can be retried', async () => {
    const { secret } = await begin();
    const code = await codeFor(secret);
    const wrong = code === '000000' ? '111111' : '000000';
    expect(await outcome(confirm(secret, wrong))).toBe('INVALID_CODE');
    expect((await getTotpStatus(db, USER)).enabled).toBe(false);
    expect(await outcome(confirm(secret, code))).toBe('ok');
  });
});
