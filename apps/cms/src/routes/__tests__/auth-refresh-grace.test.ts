import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';

/**
 * `/auth/refresh` passes the refresh grace window to the rotation, and a grace
 * answer is a normal renewal for the same session. The window's own rules are
 * covered against Postgres in `refresh-token.db.integration.test.ts`.
 */

const h = vi.hoisted(() => ({ rotate: vi.fn() }));

vi.mock('../../services/auth/refresh-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/refresh-token')>();
  return { ...actual, rotateRefreshToken: h.rotate };
});

vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write() {
      return Promise.resolve();
    }
  },
}));

const { authRouter } = await import('../auth');

const JWT_SECRET = 'test-secret-for-refresh-tfa-0123456789abcdef';

function fakeDb(): Database {
  const user = { id: 'usr_1', email: 'admin@example.test', status: 'active', isBootstrap: true, tokenVersion: 2 };
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: () => Promise.resolve(table === users ? [user] : []) }),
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

async function refresh(env: Record<string, string> = {}) {
  const res = await buildApp().request(
    '/api/v1/auth/refresh',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: 'rt_1' }) },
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

beforeEach(() => h.rotate.mockReset());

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

  it('leaves the studio access-token lifetime at 12h', async () => {
    h.rotate.mockResolvedValue(outcome());
    const { claims } = await refresh();
    expect(claims.aud).toBe('studio');
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(12 * 3600);
  });
});
