import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { roles, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';

/**
 * `/auth/refresh` passes the refresh grace window to the rotation, and a grace
 * answer is a normal renewal for the same session. The window's own rules are
 * covered against Postgres in `refresh-token.db.integration.test.ts`.
 */

const h = vi.hoisted(() => ({ rotate: vi.fn(), audit: vi.fn(), authEvent: vi.fn() }));

vi.mock('../../services/auth/auth-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/auth-events')>();
  return { ...actual, emitAuthEvent: (_c: unknown, event: unknown) => h.authEvent(event) };
});

vi.mock('../../services/auth/refresh-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/refresh-token')>();
  return { ...actual, rotateRefreshToken: h.rotate };
});

vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write(entry: unknown) {
      h.audit(entry);
      return Promise.resolve();
    }
  },
}));

const { authRouter } = await import('../auth');

const JWT_SECRET = 'test-secret-for-refresh-tfa-0123456789abcdef';

/**
 * `staff`: the bootstrap admin (Studio realm). `member`: a site member whose
 * role has no Studio access (frontend realm). A frontend family renews only
 * for an account whose realm is frontend; the staff case is refused (401).
 */
let account: 'staff' | 'member' = 'staff';

function fakeDb(): Database {
  const user = { id: 'usr_1', email: 'admin@example.test', status: 'active', isBootstrap: account === 'staff', tokenVersion: 2 };
  const rows = (table: unknown): unknown[] => {
    if (table === users) return [user];
    if (account === 'member' && table === userSites) return [{ roleId: 'role_subscriber', organizationRole: null }];
    if (account === 'member' && table === roles) return [{ appAccess: false }];
    return [];
  };
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: () => Promise.resolve(rows(table)) }),
      }),
    }),
  } as unknown as Database;
}

function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', fakeDb());
    c.set('siteId', 'site-a');
    c.set('runtime', { cache: {} } as never);
    await next();
  });
  app.route('/api/v1/auth', authRouter);
  return app;
}

const UA = 'Mozilla/5.0 (grace-route-test)';

async function refresh(env: Record<string, string> = {}) {
  const res = await buildApp().request(
    '/api/v1/auth/refresh',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': UA, 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify({ refreshToken: 'rt_1' }),
    },
    { JWT_SECRET, ...env } as never,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { token: string; refreshToken: string } };
  return { claims: decodeJwt(body.data.token), refreshToken: body.data.refreshToken };
}

function outcome(extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    userId: 'usr_1',
    audience: 'studio',
    token: 'rt_2',
    expiresAt: new Date(Date.now() + 60_000),
    familyId: 'fam_1',
    amr: null,
    ...extra,
  };
}

beforeEach(() => {
  account = 'staff';
  h.rotate.mockReset();
  h.audit.mockReset();
  h.authEvent.mockReset();
});

describe('POST /auth/refresh — grace window wiring', () => {
  it('passes the default 10 s window and the server key to the rotation', async () => {
    h.rotate.mockResolvedValue(outcome());
    await refresh();
    expect(h.rotate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rawToken: 'rt_1', graceSeconds: { frontend: 10, studio: 0 }, graceKey: JWT_SECRET }),
      expect.anything(),
    );
  });

  it('honours FRONTEND_REFRESH_REUSE_GRACE_SECONDS for the frontend realm, including 0 (off)', async () => {
    h.rotate.mockResolvedValue(outcome());
    await refresh({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '0' });
    expect(h.rotate.mock.calls[0]![1]).toMatchObject({ graceSeconds: { frontend: 0, studio: 0 } });
    await refresh({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '25' });
    expect(h.rotate.mock.calls[1]![1]).toMatchObject({ graceSeconds: { frontend: 25, studio: 0 } });
  });

  it('keeps the staff (studio) realm out of the window unless STUDIO_REFRESH_REUSE_GRACE_SECONDS opts in', async () => {
    h.rotate.mockResolvedValue(outcome());
    await refresh({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '30' });
    expect(h.rotate.mock.calls[0]![1]).toMatchObject({ graceSeconds: { frontend: 30, studio: 0 } });
    await refresh({ STUDIO_REFRESH_REUSE_GRACE_SECONDS: '5' });
    expect(h.rotate.mock.calls[1]![1]).toMatchObject({ graceSeconds: { frontend: 10, studio: 5 } });
  });

  it('answers a grace outcome like a renewal: same successor, same session', async () => {
    h.rotate.mockResolvedValue(outcome({ grace: true }));
    const { claims, refreshToken } = await refresh();
    expect(refreshToken).toBe('rt_2');
    expect(claims).toMatchObject({ userId: 'usr_1', sid: 'fam_1' });
  });

  it('records every grace answer: audit row and auth event, ids and a keyed UA hash only', async () => {
    account = 'member';
    h.rotate.mockResolvedValue(outcome({ grace: true, graceAgeMs: 1234, audience: 'frontend' }));
    await refresh();

    const metadata = { siteId: 'site-a', userId: 'usr_1', sessionId: 'fam_1', realm: 'frontend', graceAgeMs: 1234, userAgentHash: expect.stringMatching(/^[0-9a-f]{16}$/) };
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'refresh_grace_used', metadata }));
    const entry = h.audit.mock.calls.find(([e]) => e.event === 'refresh_grace_used')![0];
    // No raw User-Agent, no IP, no token anywhere in the row.
    expect(entry.ip ?? null).toBeNull();
    expect(entry.userAgent ?? null).toBeNull();
    const serialized = JSON.stringify(entry);
    for (const secret of [UA, '203.0.113.9', 'rt_1', 'rt_2']) expect(serialized).not.toContain(secret);

    expect(h.authEvent).toHaveBeenCalledWith({
      type: 'session.refresh_grace',
      userId: 'usr_1',
      sessionId: 'fam_1',
      audience: 'frontend',
      graceAgeMs: 1234,
      userAgentHash: metadata.userAgentHash,
    });
  });

  it('does not hand a grace successor to a frontend family of an account with Studio access', async () => {
    h.rotate.mockResolvedValue(outcome({ grace: true, graceAgeMs: 1234, audience: 'frontend' }));
    const res = await buildApp().request(
      '/api/v1/auth/refresh',
      { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ refreshToken: 'rt_1' }) },
      { JWT_SECRET } as never,
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('SIGN_IN_REQUIRED');
    expect(h.audit.mock.calls.some(([e]) => e.event === 'refresh_grace_used')).toBe(false);
  });

  it('records nothing for an ordinary renewal', async () => {
    h.rotate.mockResolvedValue(outcome());
    await refresh();
    expect(h.audit.mock.calls.some(([e]) => e.event === 'refresh_grace_used')).toBe(false);
    expect(h.authEvent.mock.calls.some(([e]) => e.type === 'session.refresh_grace')).toBe(false);
  });

  it('leaves the studio access-token lifetime at 12h', async () => {
    // A session that outlasts the TTL: the token is never capped below it
    // here (#1250 caps an access token at its session's end).
    h.rotate.mockResolvedValue(outcome({ expiresAt: new Date(Date.now() + 30 * 24 * 3600_000) }));
    const { claims } = await refresh();
    expect(claims.aud).toBe('studio');
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(12 * 3600);
  });
});
