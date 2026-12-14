import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  emailTemplates,
  organizationMembers,
  refreshTokens,
  sites,
  userSites,
  users,
} from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { WhereMemoryDb } from '../../test-utils/where-memory-db';

/**
 * Account links are scoped to the tenant that asks for them.
 *
 * `users` is instance-global (ADR-011): one password serves every site. The
 * reset link, however, is built from the requesting site's `siteUrl` and
 * `password_reset` template, both editable by that site's admin. So a reset
 * requested on site B must never put a token for an account that reaches
 * beyond site B into anything site B controls.
 */

interface SentMail {
  to: readonly string[];
  subject: string;
  html?: string;
  text?: string;
}

const h = vi.hoisted(() => ({ sent: [] as unknown[], audit: [] as unknown[] }));

vi.mock('../../services/email/email-service', () => ({
  EmailService: {
    fromEnv: () => ({
      send: (mail: unknown) => {
        h.sent.push(mail);
        return Promise.resolve({ ok: true });
      },
    }),
  },
}));

vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write(entry: unknown) {
      h.audit.push(entry);
      return Promise.resolve();
    }
  },
}));

const { authRouter, meRouter } = await import('../auth');
const { hashPassword, verifyPassword } = await import('../../services/auth/password');
const { signPasswordResetToken } = await import('../../services/auth/password-reset');
const { signVerificationToken } = await import('../../services/auth/email-verification');

const SECRET = 'auth-reset-tenant-scope-test-only';
const SITE_A = 'site_a';
const SITE_B = 'site_b';
const SITE_B_URL = 'https://site-b.example.test';
const INSTANCE_URL = 'https://cms.example.test';
const USER = 'user_victim';
const EMAIL = 'victim@example.test';
const OLD_PASSWORD = 'Original-Password-42!';
const NEW_PASSWORD = 'Attacker-Chosen-Pass-77!';

const sent = h.sent as SentMail[];
const bodyOf = (mail: SentMail): string => [mail.subject, mail.html, mail.text].join('\n');
const tokenIn = (mail: SentMail): string =>
  decodeURIComponent(/[?&]token=([^"&\s]+)/.exec(bodyOf(mail))?.[1] ?? '');

let store: WhereMemoryDb;
let ipSeq = 0;
let app: Hono<AppEnv>;
const oldHash = await hashPassword(OLD_PASSWORD);

async function post(
  site: string,
  path: string,
  body: unknown,
  env: Record<string, string> = { LUMIBASE_PUBLIC_URL: INSTANCE_URL },
): Promise<Response> {
  ipSeq += 1;
  const res = await app.request(
    `/api/v1/${path}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-site': site,
        'cf-connecting-ip': `198.51.100.${ipSeq % 250}`,
      },
      body: JSON.stringify(body),
    },
    { JWT_SECRET: SECRET, ...env } as unknown as AppEnv['Bindings'],
  );
  // The mail is sent detached from the response; let it settle.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return res;
}

const user = () => store.rows(users)[0]!;
const join = (...siteIds: string[]) =>
  store.seed(userSites, ...siteIds.map((siteId) => ({ userId: USER, siteId, roleId: `role_${siteId}` })));
const errorCode = async (res: Response) =>
  ((await res.json()) as { errors: Array<{ code: string }> }).errors[0]?.code;

beforeEach(() => {
  h.sent.length = 0;
  h.audit.length = 0;
  store = new WhereMemoryDb();
  store.seed(
    sites,
    { id: SITE_A, siteUrl: 'https://site-a.example.test', displayTitle: 'Site A', organizationId: 'org_a' },
    { id: SITE_B, siteUrl: SITE_B_URL, displayTitle: 'Site B', organizationId: 'org_b' },
  );
  store.seed(users, {
    id: USER,
    email: EMAIL,
    status: 'active',
    isBootstrap: false,
    passwordHash: oldHash,
    passwordChangedAt: null,
    tokenVersion: 0,
  });
  const runtime = { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() };
  app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', store.asDatabase());
    c.set('siteId', c.req.header('x-test-site') ?? '');
    c.set('runtime', runtime as never);
    c.set('auth', { userId: USER, email: EMAIL, roles: [], raw: {} } as never);
    await next();
  });
  app.route('/api/v1/auth', authRouter);
  app.route('/api/v1/me', meRouter);
});

describe('POST /auth/forgot-password — requested on a site the account does not belong to', () => {
  it('sends nothing, audits nothing, and answers exactly like an unknown address', async () => {
    join(SITE_A);
    const foreign = await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    const unknown = await post(SITE_B, 'auth/forgot-password', { email: 'nobody@example.test' });

    expect(sent).toEqual([]);
    expect(h.audit).toEqual([]);
    expect(foreign.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(await foreign.json()).toEqual(await unknown.json());
  });

  it('cannot be turned into a takeover of the global password', async () => {
    join(SITE_A);
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    // What the site B host would have received from the click, if anything.
    const leaked = sent[0] ? tokenIn(sent[0]) : await signPasswordResetToken({ userId: USER, siteId: SITE_B }, SECRET);

    const res = await post(SITE_B, 'auth/reset-password', { token: leaked, password: NEW_PASSWORD });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('INVALID_TOKEN');
    expect(await verifyPassword(OLD_PASSWORD, String(user().passwordHash))).toBe(true);
  });
});

describe('POST /auth/forgot-password — account that reaches beyond the requesting site', () => {
  // `POST /users/invite` binds any existing account to the inviting site with
  // no consent, so membership alone does not make site B trustworthy.
  const template = () =>
    store.seed(emailTemplates, {
      siteId: SITE_B,
      key: 'password_reset',
      enabled: true,
      subject: 'Site B {{token}}',
      bodyHtml: `<img src="${SITE_B_URL}/px?t={{token}}">`,
      bodyText: null,
      layoutId: null,
    });

  it('a second membership: the link goes to the instance, not to the site URL or template', async () => {
    join(SITE_A, SITE_B);
    template();
    expect((await post(SITE_B, 'auth/forgot-password', { email: EMAIL })).status).toBe(202);

    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!)).not.toContain(SITE_B_URL);
    expect(bodyOf(sent[0]!)).not.toContain('Site B');
    expect(bodyOf(sent[0]!)).toContain(`${INSTANCE_URL}/reset-password?`);

    const res = await post(SITE_B, 'auth/reset-password', { token: tokenIn(sent[0]!), password: NEW_PASSWORD });
    expect(res.status).toBe(200);
  });

  it('points the link at LUMIBASE_STUDIO_URL when Studio is served apart from the API', async () => {
    const studioUrl = 'https://studio.instance.test';
    join(SITE_A, SITE_B);
    const env = { LUMIBASE_PUBLIC_URL: INSTANCE_URL, LUMIBASE_STUDIO_URL: `${studioUrl}/` };
    expect((await post(SITE_B, 'auth/forgot-password', { email: EMAIL }, env)).status).toBe(202);

    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!)).toContain(`${studioUrl}/reset-password?`);
    expect(bodyOf(sent[0]!)).not.toContain(`${INSTANCE_URL}/reset-password`);
  });

  it('sends no token anywhere when the instance has no public URL', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    join(SITE_A, SITE_B);
    const res = await post(SITE_B, 'auth/forgot-password', { email: EMAIL }, {});
    expect(res.status).toBe(202);
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).not.toContain(EMAIL);
    warn.mockRestore();
  });

  it('inherited organization admin: allowed, through the instance link', async () => {
    store.seed(organizationMembers, { organizationId: 'org_b', userId: USER, role: 'admin' });
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!)).not.toContain(SITE_B_URL);
  });

  it('bootstrap admin: allowed, through the instance link', async () => {
    user().isBootstrap = true;
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!)).not.toContain(SITE_B_URL);
  });

  it('organization admin of another organization is not a member of this site', async () => {
    store.seed(organizationMembers, { organizationId: 'org_a', userId: USER, role: 'owner' });
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    expect(sent).toEqual([]);
  });
});

describe('POST /auth/forgot-password — account that belongs only to the requesting site', () => {
  it('keeps the site-branded link and the reset works', async () => {
    join(SITE_B);
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!)).toContain(`${SITE_B_URL}/reset-password?token=`);

    const res = await post(SITE_B, 'auth/reset-password', { token: tokenIn(sent[0]!), password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(await verifyPassword(NEW_PASSWORD, String(user().passwordHash))).toBe(true);
  });
});

describe('POST /auth/reset-password — access is checked again on consume', () => {
  it('refuses a link whose account has since left the site', async () => {
    join(SITE_B);
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    store.rows(userSites).length = 0;
    const res = await post(SITE_B, 'auth/reset-password', { token: tokenIn(sent[0]!), password: NEW_PASSWORD });
    expect(await errorCode(res)).toBe('INVALID_TOKEN');
  });

  it('refuses a site-delivered link once the account reaches beyond the site', async () => {
    join(SITE_B);
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    join(SITE_A);
    const res = await post(SITE_B, 'auth/reset-password', { token: tokenIn(sent[0]!), password: NEW_PASSWORD });
    expect(await errorCode(res)).toBe('INVALID_TOKEN');
    expect(await verifyPassword(OLD_PASSWORD, String(user().passwordHash))).toBe(true);
  });
});

describe('a global password change signs the account out of every site', () => {
  const live = () => store.rows(refreshTokens).filter((row) => row.revokedAt === null);
  beforeEach(() => {
    join(SITE_A, SITE_B);
    store.seed(
      refreshTokens,
      { id: 'rt_a', siteId: SITE_A, userId: USER, revokedAt: null },
      { id: 'rt_b', siteId: SITE_B, userId: USER, revokedAt: null },
      { id: 'rt_other', siteId: SITE_A, userId: 'someone_else', revokedAt: null },
    );
  });

  it('after /auth/reset-password', async () => {
    await post(SITE_B, 'auth/forgot-password', { email: EMAIL });
    const res = await post(SITE_B, 'auth/reset-password', { token: tokenIn(sent[0]!), password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(live().map((row) => row.id)).toEqual(['rt_other']);
  });

  it('after /me/change-password', async () => {
    const res = await post(SITE_B, 'me/change-password', {
      currentPassword: OLD_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(live().map((row) => row.id)).toEqual(['rt_other']);
  });
});

describe('email verification links', () => {
  beforeEach(() => {
    user().status = 'invited';
  });

  it('resend from a foreign site sends nothing', async () => {
    join(SITE_A);
    const res = await post(SITE_B, 'auth/resend-verification', { email: EMAIL });
    expect(res.status).toBe(202);
    expect(sent).toEqual([]);
    expect(h.audit).toEqual([]);
  });

  it('resend from the account\'s own site still works, and the link verifies', async () => {
    join(SITE_B);
    await post(SITE_B, 'auth/resend-verification', { email: EMAIL });
    expect(sent).toHaveLength(1);
    const res = await post(SITE_B, 'auth/verify-email', { token: tokenIn(sent[0]!) });
    expect(res.status).toBe(200);
    expect(user().status).toBe('active');
  });

  it('verify refuses a token for a site the account does not belong to', async () => {
    join(SITE_A);
    const token = await signVerificationToken({ userId: USER, siteId: SITE_B }, SECRET);
    const res = await post(SITE_B, 'auth/verify-email', { token });
    expect(await errorCode(res)).toBe('INVALID_TOKEN');
    expect(user().status).toBe('invited');
  });
});
