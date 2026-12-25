import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { auditLog, systemState, users, type Database } from '@lumibase/database';
import app from '../../../index';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { EmailService, type OutboundEmail } from '../../../services/email/email-service';

// Three requests an hour for each address, kept in Redis; `rate-limit.test.ts` covers it.
vi.mock('../rate-limit', async (original) => ({
  ...(await original<typeof import('../rate-limit')>()),
  checkRecoveryRateLimit: async () => ({ allowed: true }),
}));

/** `forgot-path` through the mounted app, with an email transport (#1346). */

const run = nanoid(8).toLowerCase();
const BOOT = `usr_boot_${run}`;
const STAFF = `usr_staff_${run}`;
const mail = (id: string) => `${id}@example.com`;
const ADMIN_PATH = `/console-${run}`;

describe.skipIf(!hasDbIntegrationUrl)('forgot admin path — email, DB integration', () => {
  let db: Database;
  let before: { adminPath: string | null } | undefined;
  const sent: OutboundEmail[] = [];
  const env = {
    LUMIBASE_ENV: 'development',
    LUMIBASE_RUNTIME: 'docker',
    DATABASE_URL: process.env['DATABASE_URL'],
    LUMIBASE_STUDIO_URL: 'https://studio.example.com',
  };

  async function forgot(email: string, over: Record<string, unknown> = {}) {
    const res = await app.request(
      '/api/v1/admin/security/forgot-path',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'elsewhere.example.net' },
        body: JSON.stringify({ email }),
      },
      { ...env, ...over },
    );
    return { status: res.status, body: await res.json() };
  }

  const transport = (send: (email: OutboundEmail) => Promise<unknown>) =>
    vi.spyOn(EmailService, 'fromEnv').mockReturnValue({ send } as unknown as EmailService);

  beforeAll(async () => {
    db = await connectDbIntegration('forgot-path-email');
    [before] = await db.select({ adminPath: systemState.adminPath }).from(systemState).where(eq(systemState.id, 'singleton'));
    await db.insert(systemState).values({ id: 'singleton', adminPath: ADMIN_PATH })
      .onConflictDoUpdate({ target: systemState.id, set: { adminPath: ADMIN_PATH } });
    await db.insert(users).values([
      { id: BOOT, email: mail(BOOT), isBootstrap: true },
      { id: STAFF, email: mail(STAFF) },
    ]);
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    sent.length = 0;
    transport(async (email) => {
      sent.push(email);
      return { ok: true };
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    if (before) await db.update(systemState).set(before).where(eq(systemState.id, 'singleton'));
    else await db.delete(systemState).where(eq(systemState.id, 'singleton'));
    await db.delete(auditLog).where(inArray(auditLog.targetEmail, [mail(BOOT)]));
    await db.delete(users).where(inArray(users.id, [BOOT, STAFF]));
  });

  const GENERIC = { status: 200, body: { data: { sent: true } } };

  it('mails the bootstrap admin the sign-in address on the configured origin', async () => {
    expect(await forgot(mail(BOOT).toUpperCase())).toEqual(GENERIC);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([mail(BOOT)]);
    expect(sent[0]!.text).toContain(`https://studio.example.com${ADMIN_PATH}/login`);
    expect(JSON.stringify(sent[0])).not.toContain('elsewhere');
    expect(JSON.stringify(sent[0])).not.toMatch(/token/i);
  });

  it('names the path alone when no origin is configured', async () => {
    expect(await forgot(mail(BOOT), { LUMIBASE_STUDIO_URL: undefined })).toEqual(GENERIC);
    expect(sent[0]!.text).toContain(`Your admin path is: ${ADMIN_PATH}`);
    expect(sent[0]!.text).not.toContain('http');
  });

  it.each([mail(STAFF), `nobody-${run}@example.com`])('answers %s the same and sends nothing', async (email) => {
    expect(await forgot(email)).toEqual(GENERIC);
    expect(sent).toHaveLength(0);
  });

  it('answers before the mail is delivered, and the same when delivery fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    transport(() => new Promise(() => {}));
    expect(await forgot(mail(BOOT))).toEqual(GENERIC);
    transport(() => Promise.reject(new Error('down')));
    expect(await forgot(mail(BOOT))).toEqual(GENERIC);
  });

  it('answers the same without an email transport', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(EmailService, 'fromEnv').mockReturnValue(null);
    expect(await forgot(mail(BOOT))).toEqual(GENERIC);
  });
});
