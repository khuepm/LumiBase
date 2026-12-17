import { describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import {
  hashRefreshToken,
  issueRefreshToken,
  rotateRefreshToken,
  revokeRefreshToken,
  revokeAllRefreshTokens,
  refreshCookieSettings,
  refreshCsrfOk,
  pruneRefreshTokens,
  runScheduledRefreshTokenPrune,
  listUserSessions,
  revokeSessionById,
  revokeOtherSessions,
  isSessionLive,
  newSessionId,
  normalizeAmr,
  amrHasSecondFactor,
  deriveSuccessorSecret,
} from '../refresh-token';

/**
 * Configurable in-memory Drizzle stub. Where-conditions are opaque SQL
 * objects we can't introspect, so we ignore them and drive behaviour from
 * the configured `selectRows` — asserting the control flow + the mutation
 * payloads (`set(...)`) instead.
 */
function fakeDb(opts: {
  selectRows?: unknown[];
  updateReturning?: unknown[];
}): { db: Database; calls: { inserts: any[]; updates: any[] } } {
  const calls = { inserts: [] as any[], updates: [] as any[] };
  let pendingInsert: any = null;
  let insertSeq = 0;

  const builder: any = {
    select: () => builder,
    from: () => builder,
    where: () => builder,
    groupBy: () => builder,
    limit: () => Promise.resolve(opts.selectRows ?? []),
    insert: () => builder,
    values: (v: any) => {
      pendingInsert = v;
      return builder;
    },
    update: () => builder,
    delete: () => builder,
    set: (s: any) => {
      calls.updates.push(s);
      return builder;
    },
    returning: () => {
      if (pendingInsert) {
        calls.inserts.push(pendingInsert);
        pendingInsert = null;
        return Promise.resolve([{ id: `tok_${++insertSeq}` }]);
      }
      return Promise.resolve(opts.updateReturning ?? []);
    },
    transaction: (cb: (tx: any) => unknown) => cb(builder),
    // Awaitable terminal for queries that end at `.where(...)` (no `.limit()`
    // / `.returning()`), e.g. listUserSessions. Resolves the configured rows;
    // update-without-returning awaits this too but ignores the value.
    then: (resolve: (v: unknown) => void) => resolve(opts.selectRows ?? []),
  };
  return { db: builder as Database, calls };
}

describe('hashRefreshToken + issueRefreshToken', () => {
  it('hashes deterministically and distinguishes inputs', async () => {
    expect(await hashRefreshToken('abc')).toBe(await hashRefreshToken('abc'));
    expect(await hashRefreshToken('abc')).not.toBe(await hashRefreshToken('abd'));
    expect(await hashRefreshToken('abc')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('issues a unique secret and an expiry in the future', async () => {
    const { db, calls } = fakeDb({});
    const a = await issueRefreshToken(db, { siteId: 's1', userId: 'u1', audience: 'studio' }, undefined);
    const b = await issueRefreshToken(db, { siteId: 's1', userId: 'u1', audience: 'studio' }, undefined);
    expect(a.token).not.toBe(b.token);
    expect(a.expiresAt.getTime()).toBeGreaterThan(Date.now());
    // The stored row never contains the plaintext, only its hash.
    expect(calls.inserts[0].tokenHash).toBe(await hashRefreshToken(a.token));
    expect(JSON.stringify(calls.inserts[0])).not.toContain(a.token);
  });

  it('uses a longer default TTL for frontend than studio', async () => {
    const { db: ds } = fakeDb({});
    const studio = await issueRefreshToken(ds, { siteId: 's', userId: 'u', audience: 'studio' }, undefined);
    const { db: df } = fakeDb({});
    const frontend = await issueRefreshToken(df, { siteId: 's', userId: 'u', audience: 'frontend' }, undefined);
    expect(frontend.expiresAt.getTime()).toBeGreaterThan(studio.expiresAt.getTime());
  });
});

describe('rotateRefreshToken', () => {
  const live = {
    id: 'r1',
    userId: 'u1',
    audience: 'studio',
    familyId: 'fam1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
  };

  it('returns invalid when the token is unknown', async () => {
    const { db, calls } = fakeDb({ selectRows: [] });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    expect(out).toEqual({ ok: false, reason: 'invalid' });
    expect(calls.updates).toHaveLength(0);
  });

  it('detects reuse of a revoked token and revokes the family', async () => {
    const { db, calls } = fakeDb({ selectRows: [{ ...live, revokedAt: new Date() }] });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    // The family owner rides along for the audit trail (#739).
    expect(out).toEqual({ ok: false, reason: 'reuse', userId: 'u1' });
    // One update: the family-wide revoke.
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]).toHaveProperty('revokedAt');
    expect(calls.inserts).toHaveLength(0);
  });

  it('rejects (and retires) an expired token', async () => {
    const { db, calls } = fakeDb({
      selectRows: [{ ...live, expiresAt: new Date(Date.now() - 1000) }],
    });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    expect(out).toEqual({ ok: false, reason: 'expired' });
    expect(calls.updates).toHaveLength(1);
    expect(calls.inserts).toHaveLength(0);
  });

  it('rotates a live token: atomically claims it, issues a successor, records lineage', async () => {
    // `updateReturning` drives the conditional claim UPDATE — one row back
    // means this caller won the `revoked_at IS NULL` race.
    const { db, calls } = fakeDb({ selectRows: [live], updateReturning: [{ id: 'r1' }] });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.userId).toBe('u1');
      expect(out.audience).toBe('studio');
      expect(out.token).toBeTruthy();
      // The session id survives rotation so the new access JWT keeps its `sid`.
      expect(out.familyId).toBe('fam1');
    }
    // Successor inserted in the same family...
    expect(calls.inserts).toHaveLength(1);
    expect(calls.inserts[0].familyId).toBe('fam1');
    // ...two updates: the atomic claim (revokedAt) then the lineage pointer.
    expect(calls.updates).toHaveLength(2);
    expect(calls.updates[0]).toHaveProperty('revokedAt');
    expect(calls.updates[1]).toHaveProperty('replacedBy');
  });

  it('treats a lost claim race as reuse and revokes the family (M1)', async () => {
    // The row looked live at SELECT time, but the conditional claim UPDATE
    // matched zero rows — a concurrent /refresh already rotated it. That is
    // a parallel use of one token: revoke the family, report reuse.
    const { db, calls } = fakeDb({ selectRows: [live], updateReturning: [] });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    // The family owner rides along for the audit trail (#739).
    expect(out).toEqual({ ok: false, reason: 'reuse', userId: 'u1' });
    // No successor minted; the family-wide revoke ran after the failed claim.
    expect(calls.inserts).toHaveLength(0);
    expect(calls.updates.length).toBeGreaterThanOrEqual(1);
    expect(calls.updates.at(-1)).toHaveProperty('revokedAt');
  });
});

/**
 * Sequenced stub for the grace window: each `.limit()` answers the next entry
 * of `selects`, each UPDATE ... RETURNING the next entry of `updates`.
 */
function sequencedDb(opts: { selects: unknown[][]; updates?: unknown[][] }) {
  const calls = { inserts: [] as any[], updates: [] as any[] };
  const selects = [...opts.selects];
  const updates = [...(opts.updates ?? [])];
  let pendingInsert: any = null;
  const builder: any = {
    select: () => builder,
    from: () => builder,
    where: () => builder,
    limit: () => {
      const rows = Promise.resolve(selects.shift() ?? []);
      return Object.assign(rows, { for: () => rows });
    },
    insert: () => builder,
    values: (v: any) => {
      pendingInsert = v;
      return builder;
    },
    update: () => builder,
    set: (v: any) => {
      calls.updates.push(v);
      return builder;
    },
    returning: () => {
      if (pendingInsert) {
        calls.inserts.push(pendingInsert);
        pendingInsert = null;
        return Promise.resolve([{ id: 'succ_new' }]);
      }
      return Promise.resolve(updates.shift() ?? []);
    },
    transaction: (cb: (tx: any) => unknown) => cb(builder),
    then: (resolve: (v: unknown) => void) => resolve([]),
  };
  return { db: builder as Database, calls };
}

describe('refresh grace window', () => {
  const KEY = 'server-key';
  const UA = 'Mozilla/5.0 tab';
  const RAW = 'presented-token';

  async function scenario(over: { retired?: Record<string, unknown>; successor?: Record<string, unknown> } = {}) {
    const derived = await deriveSuccessorSecret(KEY, RAW);
    const retired = {
      id: 'r1',
      userId: 'u1',
      audience: 'frontend',
      familyId: 'fam1',
      replacedBy: 'r2',
      revokedAt: new Date(Date.now() - 2_000),
      graceUsedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...over.retired,
    };
    const successor = {
      id: 'r2',
      userId: 'u1',
      audience: 'frontend',
      familyId: 'fam1',
      tokenHash: await hashRefreshToken(derived),
      revokedAt: null,
      expiresAt: new Date(Date.now() + 90 * 86400_000),
      lastUserAgent: UA,
      amr: null,
      ...over.successor,
    };
    return { derived, retired, successor };
  }

  const args = { rawToken: RAW, siteId: 's1', userAgent: UA, graceSeconds: 10, graceKey: KEY };

  it('derives the successor deterministically from the presented token and the server key', async () => {
    expect(await deriveSuccessorSecret(KEY, RAW)).toBe(await deriveSuccessorSecret(KEY, RAW));
    expect(await deriveSuccessorSecret(KEY, RAW)).not.toBe(await deriveSuccessorSecret('other-key', RAW));
    expect(await deriveSuccessorSecret(KEY, RAW)).not.toBe(await deriveSuccessorSecret(KEY, `${RAW}x`));
    expect(await deriveSuccessorSecret(KEY, RAW)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('never uses the server key itself as the HMAC key (purpose subkey)', async () => {
    const hmac = async (key: string | Uint8Array, msg: string) => {
      const raw: Uint8Array<ArrayBuffer> = typeof key === 'string' ? new TextEncoder().encode(key) : new Uint8Array(key);
      const k = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
    };
    const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    // JWT_SECRET also keys HS256 tokens, OTP records, preview and client
    // hashes: the successor is keyed with HMAC(JWT_SECRET, label) instead.
    const subkey = await hmac(KEY, 'lumibase:refresh-successor:v1');
    expect(await deriveSuccessorSecret(KEY, RAW)).toBe(b64url(await hmac(subkey, RAW)));
    expect(await deriveSuccessorSecret(KEY, RAW)).not.toBe(b64url(await hmac(KEY, `lumibase:refresh-successor:v1\u0000${RAW}`)));
  });

  it('a realm with no window mints a random successor and treats re-presentation as reuse', async () => {
    const perRealm = { ...args, graceSeconds: { frontend: 10, studio: 0 } };
    const live = { id: 'r1', userId: 'u1', audience: 'studio', familyId: 'fam1', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) };
    const rotated = sequencedDb({ selects: [[live]], updates: [[{ id: 'r1' }]] });
    const out = await rotateRefreshToken(rotated.db, perRealm, undefined);
    expect(out.ok && out.token).not.toBe(await deriveSuccessorSecret(KEY, RAW));

    const { retired, successor } = await scenario({ retired: { audience: 'studio' }, successor: { audience: 'studio' } });
    const again = sequencedDb({ selects: [[retired], [successor], [{ ageMs: 2_000 }]], updates: [[{ id: 'r1' }]] });
    expect(await rotateRefreshToken(again.db, perRealm, undefined)).toMatchObject({ ok: false, reason: 'reuse' });
  });

  it('a rotation with the grace key mints the derived successor', async () => {
    const live = { id: 'r1', userId: 'u1', audience: 'frontend', familyId: 'fam1', revokedAt: null, expiresAt: new Date(Date.now() + 60_000) };
    const { db, calls } = sequencedDb({ selects: [[live]], updates: [[{ id: 'r1' }]] });
    const out = await rotateRefreshToken(db, args, undefined);
    expect(out.ok && out.token).toBe(await deriveSuccessorSecret(KEY, RAW));
    expect(out.ok && out.grace).toBeFalsy();
    expect(calls.inserts[0].tokenHash).toBe(await hashRefreshToken(await deriveSuccessorSecret(KEY, RAW)));
  });

  it('hands the same successor back once, inside the window, to the same client', async () => {
    const { derived, retired, successor } = await scenario();
    const { db, calls } = sequencedDb({ selects: [[retired], [successor], [{ ageMs: 2_000 }]], updates: [[{ id: 'r1' }]] });
    const out = await rotateRefreshToken(db, args, undefined);
    expect(out).toMatchObject({ ok: true, grace: true, token: derived, familyId: 'fam1', userId: 'u1', audience: 'frontend' });
    // Only the one-shot marker is written: no family revoke, no new row.
    expect(calls.updates).toEqual([{ graceUsedAt: expect.any(Date) }]);
    expect(calls.inserts).toHaveLength(0);
  });

  it('a lost claim race from the same client gets the winner\'s successor', async () => {
    const { derived, retired, successor } = await scenario();
    const liveAtSelect = { ...retired, revokedAt: null, replacedBy: null };
    const { db, calls } = sequencedDb({
      // Looked live, then re-read after the winner committed.
      selects: [[liveAtSelect], [retired], [successor], [{ ageMs: 2_000 }]],
      updates: [[], [{ id: 'r1' }]],
    });
    const out = await rotateRefreshToken(db, args, undefined);
    expect(out).toMatchObject({ ok: true, grace: true, token: derived });
    expect(calls.inserts).toHaveLength(0);
  });

  const reuseCases: Array<[string, () => Promise<{ selects: unknown[][]; args?: Record<string, unknown> }>]> = [
    ['after the window', async () => {
      // The age comes from the database clock, not from `revokedAt` here.
      const { retired, successor } = await scenario();
      return { selects: [[retired], [successor], [{ ageMs: 10_001 }]] };
    }],
    ['when the grace was already used (once per rotation)', async () => {
      const { retired, successor } = await scenario({ retired: { graceUsedAt: new Date() } });
      return { selects: [[retired], [successor], [{ ageMs: 2_000 }]] };
    }],
    ['from a different client', async () => {
      const { retired, successor } = await scenario({ successor: { lastUserAgent: 'curl/8' } });
      return { selects: [[retired], [successor], [{ ageMs: 2_000 }]] };
    }],
    ['for a successor in another family', async () => {
      // The family is part of the successor lookup, so another family's row
      // never comes back.
      const { retired } = await scenario();
      return { selects: [[retired], []] };
    }],
    ['once the successor was itself used or revoked', async () => {
      const { retired, successor } = await scenario({ successor: { revokedAt: new Date() } });
      return { selects: [[retired], [successor], [{ ageMs: 2_000 }]] };
    }],
    ['for a token revoked by sign-out (no successor)', async () => {
      const { retired } = await scenario({ retired: { replacedBy: null } });
      return { selects: [[retired]] };
    }],
    ['for a successor not derived from this token (step-up, random secret)', async () => {
      const { retired, successor } = await scenario({ successor: { tokenHash: await hashRefreshToken('random') } });
      return { selects: [[retired], [successor], [{ ageMs: 2_000 }]] };
    }],
    ['when the window is off', async () => {
      const { retired, successor } = await scenario();
      return { selects: [[retired], [successor], [{ ageMs: 2_000 }]], args: { graceSeconds: 0 } };
    }],
    ['without a server key', async () => {
      const { retired, successor } = await scenario();
      return { selects: [[retired], [successor], [{ ageMs: 2_000 }]], args: { graceKey: undefined } };
    }],
  ];

  for (const [name, build] of reuseCases) {
    it(`is reuse ${name}: the family is revoked`, async () => {
      const { selects, args: extra } = await build();
      const { db, calls } = sequencedDb({ selects, updates: [[{ id: 'r1' }]] });
      const out = await rotateRefreshToken(db, { ...args, ...extra }, undefined);
      expect(out).toEqual({ ok: false, reason: 'reuse', userId: 'u1' });
      expect(calls.updates.at(-1)).toHaveProperty('revokedAt');
      expect(calls.updates.some((u) => 'graceUsedAt' in u)).toBe(false);
    });
  }

  it('is reuse when the one-shot marker was claimed by a concurrent caller', async () => {
    const { retired, successor } = await scenario();
    const { db, calls } = sequencedDb({ selects: [[retired], [successor], [{ ageMs: 2_000 }]], updates: [[]] });
    const out = await rotateRefreshToken(db, args, undefined);
    expect(out).toEqual({ ok: false, reason: 'reuse', userId: 'u1' });
    expect(calls.updates.at(-1)).toHaveProperty('revokedAt');
  });
});

describe('second factor across rotation (#987)', () => {
  const live = {
    id: 'r1',
    userId: 'u1',
    audience: 'studio',
    familyId: 'fam1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
  };

  it('stores the login amr on the new family row', async () => {
    const { db, calls } = fakeDb({});
    await issueRefreshToken(db, { siteId: 's1', userId: 'u1', audience: 'studio', amr: ['pwd', 'totp'] }, undefined);
    expect(calls.inserts[0].amr).toEqual(['pwd', 'totp']);
  });

  it('stores NULL for a single-factor family', async () => {
    const { db, calls } = fakeDb({});
    await issueRefreshToken(db, { siteId: 's1', userId: 'u1', audience: 'studio' }, undefined);
    expect(calls.inserts[0].amr).toBeNull();
  });

  it('copies amr to the successor and returns it to /refresh', async () => {
    const { db, calls } = fakeDb({
      selectRows: [{ ...live, amr: ['pwd', 'webauthn'] }],
      updateReturning: [{ id: 'r1' }],
    });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.amr).toEqual(['pwd', 'webauthn']);
    expect(calls.inserts[0].amr).toEqual(['pwd', 'webauthn']);
  });

  it('a family minted before migration 0044 (amr NULL) renews without a second factor', async () => {
    const { db } = fakeDb({ selectRows: [{ ...live, amr: null }], updateReturning: [{ id: 'r1' }] });
    const out = await rotateRefreshToken(db, { rawToken: 'x', siteId: 's1' }, undefined);
    expect(out.ok && out.amr).toBeNull();
    expect(amrHasSecondFactor(out.ok ? out.amr : null)).toBe(false);
  });

  it('normalizes amr: strings only, de-duplicated, capped, empty → null', () => {
    expect(normalizeAmr(['pwd', 'pwd', 7, '', 'totp'])).toEqual(['pwd', 'totp']);
    expect(normalizeAmr([])).toBeNull();
    expect(normalizeAmr('totp')).toBeNull();
    expect(normalizeAmr(Array.from({ length: 20 }, (_, i) => `m${i}`))).toHaveLength(8);
  });

  it('recognizes second-factor methods only', () => {
    expect(amrHasSecondFactor(['pwd'])).toBe(false);
    expect(amrHasSecondFactor(['pwd', 'totp'])).toBe(true);
    expect(amrHasSecondFactor(['webauthn'])).toBe(true);
    expect(amrHasSecondFactor(null)).toBe(false);
  });
});

describe('refreshCookieSettings (cross-domain)', () => {
  it('defaults to the safe same-site posture', () => {
    expect(refreshCookieSettings()).toEqual({ sameSite: 'Lax', secure: true });
    expect(refreshCookieSettings({})).toEqual({ sameSite: 'Lax', secure: true });
  });

  it('enables cross-site cookies with SameSite=None (case-insensitive) + Domain', () => {
    expect(
      refreshCookieSettings({ REFRESH_COOKIE_SAMESITE: 'none', REFRESH_COOKIE_DOMAIN: '.example.com' }),
    ).toEqual({ sameSite: 'None', secure: true, domain: '.example.com' });
  });

  it('forces Secure when SameSite=None even if secure is disabled', () => {
    expect(
      refreshCookieSettings({ REFRESH_COOKIE_SAMESITE: 'None', REFRESH_COOKIE_SECURE: 'false' }),
    ).toEqual({ sameSite: 'None', secure: true });
  });

  it('allows insecure cookies for local http dev (Lax + secure=false)', () => {
    expect(refreshCookieSettings({ REFRESH_COOKIE_SECURE: 'false' })).toEqual({
      sameSite: 'Lax',
      secure: false,
    });
  });

  it('accepts Strict and ignores an unknown value (falls back to Lax)', () => {
    expect(refreshCookieSettings({ REFRESH_COOKIE_SAMESITE: 'Strict' }).sameSite).toBe('Strict');
    expect(refreshCookieSettings({ REFRESH_COOKIE_SAMESITE: 'bogus' }).sameSite).toBe('Lax');
  });
});

describe('listUserSessions / revokeSessionById', () => {
  it('returns sessions newest-first without any token hash', async () => {
    const rows = [
      { id: 'a', familyId: 'fa', audience: 'studio', createdAt: new Date(1000), expiresAt: new Date(9e12), lastIp: '1.1.1.1', lastUserAgent: 'x' },
      { id: 'b', familyId: 'fb', audience: 'studio', createdAt: new Date(3000), expiresAt: new Date(9e12), lastIp: null, lastUserAgent: null },
      { id: 'c', familyId: 'fc', audience: 'studio', createdAt: new Date(2000), expiresAt: new Date(9e12), lastIp: null, lastUserAgent: null },
    ];
    const { db } = fakeDb({ selectRows: rows });
    const out = await listUserSessions(db, 's1', 'u1');
    expect(out.map((s) => s.id)).toEqual(['b', 'c', 'a']);
    expect(out.map((s) => s.sessionId)).toEqual(['fb', 'fc', 'fa']);
    expect(out[0]!.lastSeenAt).toEqual(new Date(3000));
    expect(JSON.stringify(out)).not.toContain('tokenHash');
  });

  it('takes startedAt from the oldest retained row of each session', async () => {
    let call = 0;
    const live = [
      { id: 'b', familyId: 'fb', audience: 'studio', createdAt: new Date(5000), expiresAt: new Date(9e12), lastIp: null, lastUserAgent: null },
    ];
    const starts = [{ familyId: 'fb', startedAt: new Date(1000) }];
    const builder: any = {
      select: () => builder,
      from: () => builder,
      where: () => builder,
      groupBy: () => builder,
      then: (resolve: (v: unknown) => void) => resolve(call++ === 0 ? live : starts),
    };
    const out = await listUserSessions(builder as Database, 's1', 'u1');
    expect(out[0]!.startedAt).toEqual(new Date(1000));
    expect(out[0]!.lastSeenAt).toEqual(new Date(5000));
  });

  it('returns [] without a second query when nothing is live', async () => {
    const { db } = fakeDb({ selectRows: [] });
    expect(await listUserSessions(db, 's1', 'u1')).toEqual([]);
  });

  it('revokeSessionById returns the revoked session id, or null', async () => {
    expect(
      await revokeSessionById(fakeDb({ updateReturning: [{ familyId: 'fa' }] }).db, 's', 'u', 'a'),
    ).toBe('fa');
    expect(await revokeSessionById(fakeDb({ updateReturning: [] }).db, 's', 'u', 'a')).toBeNull();
  });

  it('revokeOtherSessions reports how many tokens it revoked', async () => {
    const { db, calls } = fakeDb({ updateReturning: [{ id: 'x' }, { id: 'y' }] });
    expect(await revokeOtherSessions(db, 's', 'u', 'keep')).toBe(2);
    expect(calls.updates[0]).toHaveProperty('revokedAt');
  });
});

describe('isSessionLive / newSessionId', () => {
  it('is true only while the session holds a live token', async () => {
    expect(await isSessionLive(fakeDb({ selectRows: [{ id: 'r1' }] }).db, 'fam1')).toBe(true);
    expect(await isSessionLive(fakeDb({ selectRows: [] }).db, 'fam1')).toBe(false);
  });

  it('mints distinct UUID session ids', () => {
    const a = newSessionId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(newSessionId()).not.toBe(a);
  });
});

describe('pruneRefreshTokens', () => {
  it('returns the number of swept rows', async () => {
    const { db } = fakeDb({ updateReturning: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    expect(await pruneRefreshTokens(db)).toBe(3);
  });

  it('runScheduledRefreshTokenPrune never throws and reports the count', async () => {
    const { db } = fakeDb({ updateReturning: [{ id: 'a' }] });
    expect(await runScheduledRefreshTokenPrune(db)).toEqual({ deleted: 1 });

    const throwing = {
      delete: () => {
        throw new Error('db down');
      },
    } as unknown as import('@lumibase/database').Database;
    expect(await runScheduledRefreshTokenPrune(throwing)).toEqual({ deleted: 0 });
  });
});

describe('refreshCsrfOk', () => {
  it('exempts body-token and absent-token callers', () => {
    expect(refreshCsrfOk('body', undefined)).toBe(true);
    expect(refreshCsrfOk('none', undefined)).toBe(true);
  });

  it('requires a non-empty custom header for the cookie path', () => {
    expect(refreshCsrfOk('cookie', undefined)).toBe(false);
    expect(refreshCsrfOk('cookie', '   ')).toBe(false);
    expect(refreshCsrfOk('cookie', '1')).toBe(true);
  });
});

describe('revokeRefreshToken / revokeAllRefreshTokens', () => {
  it('returns true when the family was revoked', async () => {
    const { db } = fakeDb({ selectRows: [{ familyId: 'fam1' }], updateReturning: [{ id: 'r1' }] });
    expect(await revokeRefreshToken(db, 'x', 's1')).toBe(true);
  });

  it('returns false when the token is unknown', async () => {
    const { db } = fakeDb({ selectRows: [] });
    expect(await revokeRefreshToken(db, 'x', 's1')).toBe(false);
  });

  it('revokeAll issues a single bulk update', async () => {
    const { db, calls } = fakeDb({});
    await revokeAllRefreshTokens(db, 's1', 'u1');
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]).toHaveProperty('revokedAt');
  });
});
