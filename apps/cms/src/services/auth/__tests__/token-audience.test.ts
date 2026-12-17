import { describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import {
  DEFAULT_REFRESH_GRACE_SECONDS,
  DEFAULT_REFRESH_TTL,
  DEFAULT_SESSION_TTL,
  assertSessionTtlConfig,
  frontendSessionTtlError,
  refreshGraceSeconds,
  refreshGraceSecondsError,
  refreshGraceSecondsByRealm,
  TOKEN_AUDIENCE,
  audienceValues,
  capTtlAtSessionExpiry,
  isFrontendAudience,
  refreshTtlFor,
  sessionTtlFor,
  ttlToSeconds,
} from '../token-audience';

describe('token-audience helpers', () => {
  it('normalizes string and array `aud` claims', () => {
    expect(audienceValues('frontend')).toEqual(['frontend']);
    expect(audienceValues(['studio', 'frontend'])).toEqual(['studio', 'frontend']);
    expect(audienceValues(undefined)).toEqual([]);
    expect(audienceValues(123)).toEqual([]);
    expect(audienceValues([1, 'studio', null])).toEqual(['studio']);
  });

  it('detects the frontend audience in either shape', () => {
    expect(isFrontendAudience(TOKEN_AUDIENCE.frontend)).toBe(true);
    expect(isFrontendAudience(['studio', 'frontend'])).toBe(true);
    expect(isFrontendAudience(TOKEN_AUDIENCE.studio)).toBe(false);
    expect(isFrontendAudience(undefined)).toBe(false);
    expect(isFrontendAudience(TOKEN_AUDIENCE.emailVerify)).toBe(false);
  });

  it('keeps the three audiences distinct', () => {
    const values = Object.values(TOKEN_AUDIENCE);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('sessionTtlFor', () => {
  it('uses per-realm defaults when no override is set', () => {
    expect(sessionTtlFor(TOKEN_AUDIENCE.studio)).toBe(DEFAULT_SESSION_TTL.studio);
    expect(sessionTtlFor(TOKEN_AUDIENCE.frontend)).toBe(DEFAULT_SESSION_TTL.frontend);
    // Any non-frontend audience is treated as the (stricter) studio realm.
    expect(sessionTtlFor('anything-else')).toBe(DEFAULT_SESSION_TTL.studio);
  });

  it('defaults the frontend access token to 15 minutes and leaves studio at 12h', () => {
    expect(DEFAULT_SESSION_TTL.frontend).toBe('15m');
    expect(ttlToSeconds(sessionTtlFor(TOKEN_AUDIENCE.frontend))).toBe(900);
    expect(DEFAULT_SESSION_TTL.studio).toBe('12h');
  });

  it('honours valid env overrides per realm', () => {
    const env = { STUDIO_SESSION_TTL: '4h', FRONTEND_SESSION_TTL: '30d' };
    expect(sessionTtlFor(TOKEN_AUDIENCE.studio, env)).toBe('4h');
    // The previous default stays available as an explicit override.
    expect(sessionTtlFor(TOKEN_AUDIENCE.frontend, env)).toBe('30d');
    expect(sessionTtlFor(TOKEN_AUDIENCE.frontend, { FRONTEND_SESSION_TTL: '60' })).toBe('60s');
  });

  it('falls back to 15m (and logs) for an out-of-range frontend override', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const bad of ['59', '30s', '31d', '1y', 'soon']) {
      expect(sessionTtlFor(TOKEN_AUDIENCE.frontend, { FRONTEND_SESSION_TTL: bad })).toBe('15m');
    }
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('accepts a bare number of seconds', () => {
    expect(sessionTtlFor(TOKEN_AUDIENCE.studio, { STUDIO_SESSION_TTL: '3600' })).toBe('3600s');
  });

  it('returns a lifetime jose can sign with for every accepted override', async () => {
    // `900` is what the FRONTEND_SESSION_TTL error message itself suggests;
    // jose's setExpirationTime refuses a bare number string and a double space.
    const key = new TextEncoder().encode('k'.repeat(32));
    const cases: Array<[string, Record<string, string>, number]> = [
      [TOKEN_AUDIENCE.frontend, { FRONTEND_SESSION_TTL: '900' }, 900],
      [TOKEN_AUDIENCE.frontend, { FRONTEND_SESSION_TTL: '15  m' }, 900],
      [TOKEN_AUDIENCE.frontend, { FRONTEND_SESSION_TTL: '0.25h' }, 900],
      [TOKEN_AUDIENCE.studio, { STUDIO_SESSION_TTL: '3600' }, 3600],
    ];
    for (const [audience, env, seconds] of cases) {
      const ttl = sessionTtlFor(audience, env);
      expect(ttlToSeconds(ttl)).toBe(seconds);
      const jwt = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setIssuedAt(1000).setExpirationTime(ttl).sign(key);
      expect(jwt.split('.')).toHaveLength(3);
    }
  });

  it('falls back to the default on a malformed or empty override', () => {
    for (const bad of ['', '   ', 'abc', '12 hours', '10x', 'h12']) {
      expect(sessionTtlFor(TOKEN_AUDIENCE.studio, { STUDIO_SESSION_TTL: bad })).toBe(
        DEFAULT_SESSION_TTL.studio,
      );
    }
  });

  it('does not cross realms (frontend override never affects studio)', () => {
    const env = { FRONTEND_SESSION_TTL: '1h' };
    expect(sessionTtlFor(TOKEN_AUDIENCE.studio, env)).toBe(DEFAULT_SESSION_TTL.studio);
  });
});

describe('refreshTtlFor', () => {
  it('defaults frontend longer than studio, both longer than the access TTL', () => {
    expect(refreshTtlFor(TOKEN_AUDIENCE.studio)).toBe(DEFAULT_REFRESH_TTL.studio);
    expect(refreshTtlFor(TOKEN_AUDIENCE.frontend)).toBe(DEFAULT_REFRESH_TTL.frontend);
    expect(ttlToSeconds(DEFAULT_REFRESH_TTL.studio)).toBeGreaterThan(
      ttlToSeconds(DEFAULT_SESSION_TTL.studio),
    );
    expect(ttlToSeconds(DEFAULT_REFRESH_TTL.frontend)).toBeGreaterThan(
      ttlToSeconds(DEFAULT_REFRESH_TTL.studio),
    );
  });

  it('honours valid env overrides and falls back on bad ones', () => {
    expect(refreshTtlFor(TOKEN_AUDIENCE.studio, { STUDIO_REFRESH_TTL: '7d' })).toBe('7d');
    expect(refreshTtlFor(TOKEN_AUDIENCE.studio, { STUDIO_REFRESH_TTL: 'bogus' })).toBe(
      DEFAULT_REFRESH_TTL.studio,
    );
  });
});

describe('ttlToSeconds', () => {
  it('parses compact units', () => {
    expect(ttlToSeconds('30s')).toBe(30);
    expect(ttlToSeconds('5m')).toBe(300);
    expect(ttlToSeconds('2h')).toBe(7200);
    expect(ttlToSeconds('1d')).toBe(86400);
    expect(ttlToSeconds('1w')).toBe(604800);
  });

  it('treats a bare number as seconds', () => {
    expect(ttlToSeconds('3600')).toBe(3600);
  });

  it('returns 0 for an unparseable value', () => {
    expect(ttlToSeconds('abc')).toBe(0);
    expect(ttlToSeconds('')).toBe(0);
  });
});

describe('frontend access-token TTL validation', () => {
  it('accepts unset and in-range values (60s .. 30d)', () => {
    expect(frontendSessionTtlError({})).toBeNull();
    expect(frontendSessionTtlError({ FRONTEND_SESSION_TTL: '  ' })).toBeNull();
    for (const ok of ['60', '1m', '15m', '1h', '30d', '2592000']) {
      expect(frontendSessionTtlError({ FRONTEND_SESSION_TTL: ok })).toBeNull();
    }
  });

  it('names the variable, the value and the range when it refuses', () => {
    expect(frontendSessionTtlError({ FRONTEND_SESSION_TTL: '59' })).toMatch(/FRONTEND_SESSION_TTL="59".*60s\.\.30d/);
    expect(frontendSessionTtlError({ FRONTEND_SESSION_TTL: '31d' })).toMatch(/outside the allowed range/);
    expect(frontendSessionTtlError({ FRONTEND_SESSION_TTL: '15 minutes' })).toMatch(/not a duration/);
  });

  it('assertSessionTtlConfig throws one start-up error listing every bad setting', () => {
    expect(() => assertSessionTtlConfig({})).not.toThrow();
    expect(() => assertSessionTtlConfig({ FRONTEND_SESSION_TTL: '15m', FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '0' })).not.toThrow();
    let message = '';
    try {
      assertSessionTtlConfig({ FRONTEND_SESSION_TTL: '90d', FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '600' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^Invalid session configuration:/);
    expect(message).toContain('FRONTEND_SESSION_TTL="90d"');
    expect(message).toContain('FRONTEND_REFRESH_REUSE_GRACE_SECONDS="600"');
  });

  it('never validates the studio setting through the frontend rule', () => {
    expect(() => assertSessionTtlConfig({ STUDIO_SESSION_TTL: '90d' })).not.toThrow();
  });
});

describe('refresh grace window setting', () => {
  it('defaults to 10 seconds, 0 turns it off, max 60', () => {
    expect(DEFAULT_REFRESH_GRACE_SECONDS).toBe(10);
    expect(refreshGraceSeconds()).toBe(10);
    expect(refreshGraceSeconds({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '0' })).toBe(0);
    expect(refreshGraceSeconds({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '30' })).toBe(30);
    expect(refreshGraceSeconds({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '61' })).toBe(10);
    expect(refreshGraceSecondsError({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '61' })).toMatch(/0 \(off\) to 60/);
    expect(refreshGraceSecondsError({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '2.5' })).not.toBeNull();
    expect(refreshGraceSecondsError({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '60' })).toBeNull();
  });

  it('keeps the studio realm out of the grace window unless STUDIO_REFRESH_REUSE_GRACE_SECONDS is set', () => {
    expect(refreshGraceSecondsByRealm()).toEqual({ frontend: 10, studio: 0 });
    expect(refreshGraceSecondsByRealm({ FRONTEND_REFRESH_REUSE_GRACE_SECONDS: '30' })).toEqual({ frontend: 30, studio: 0 });
    expect(refreshGraceSecondsByRealm({ STUDIO_REFRESH_REUSE_GRACE_SECONDS: '5' })).toEqual({ frontend: 10, studio: 5 });
    // An unusable studio value keeps the studio default (off), never the frontend one.
    expect(refreshGraceSecondsByRealm({ STUDIO_REFRESH_REUSE_GRACE_SECONDS: 'x' })).toEqual({ frontend: 10, studio: 0 });
    expect(() => assertSessionTtlConfig({ STUDIO_REFRESH_REUSE_GRACE_SECONDS: '61' })).toThrow(/STUDIO_REFRESH_REUSE_GRACE_SECONDS="61"/);
    expect(() => assertSessionTtlConfig({ STUDIO_REFRESH_REUSE_GRACE_SECONDS: '0' })).not.toThrow();
  });
});

describe('capTtlAtSessionExpiry (#1250, item 25)', () => {
  const now = Date.UTC(2026, 11, 17);
  it('keeps the TTL when the session outlasts it', () => {
    expect(capTtlAtSessionExpiry('15m', new Date(now + 3600_000), now)).toBe('15m');
    expect(capTtlAtSessionExpiry('15m', new Date(now + 900_000), now)).toBe('15m');
  });
  it('shortens it to what is left of the session', () => {
    expect(capTtlAtSessionExpiry('30d', new Date(now + 60_000), now)).toBe('60s');
    expect(capTtlAtSessionExpiry('12h', new Date(now + 90_500), now)).toBe('90s');
  });
  it('never signs a token without a lifetime, even for a session at its very end', () => {
    expect(capTtlAtSessionExpiry('15m', new Date(now + 200), now)).toBe('1s');
    expect(capTtlAtSessionExpiry('15m', new Date(now - 5_000), now)).toBe('1s');
  });
});
