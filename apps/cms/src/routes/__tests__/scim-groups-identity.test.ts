import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { scimTokens, teamMembers, teams, userSites } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { scimRouter } from '../scim';

/**
 * `POST /Groups` only groups this site's own users. It used to insert a
 * `user_sites` row for every `members[].value`, so a site's SCIM token could
 * put any account id on the instance into its site (and then rewrite that
 * account's email). A member that is not a user of the site is now refused
 * with `400 invalidValue` before anything is written, and the group never
 * creates a site membership.
 */

interface Recorder {
  teamsCreated: number;
  teamMembersWritten: number;
  siteMembershipsWritten: number;
  committed: boolean;
}

/** `siteUsers`: the user ids that are members of the token's site. */
function fakeDb(rec: Recorder, siteUsers: readonly string[]) {
  const token = { id: 'tok_1', siteId: 'site_a', label: 'okta', expiresAt: null, revokedAt: null };
  const select = () => ({
    from: (table: unknown) => ({
      where: () => {
        const rows = table === scimTokens ? [token] : table === userSites ? siteUsers.map((id) => ({ id })) : [];
        return Object.assign(Promise.resolve(rows), { limit: async () => rows });
      },
    }),
  });
  const insert = (table: unknown) => ({
    values: () => ({
      returning: async () => {
        if (table === teams) rec.teamsCreated += 1;
        return [{ id: 'team_1', siteId: 'site_a', name: 'Editors' }];
      },
      onConflictDoNothing: async () => {
        if (table === teamMembers) rec.teamMembersWritten += 1;
        if (table === userSites) rec.siteMembershipsWritten += 1;
      },
    }),
  });
  const handle = {
    select,
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert,
  };
  return {
    ...handle,
    transaction: async <T>(fn: (tx: typeof handle) => Promise<T>): Promise<T> => {
      const out = await fn(handle);
      rec.committed = true;
      return out;
    },
  };
}

function app(rec: Recorder, siteUsers: readonly string[]) {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('db', fakeDb(rec, siteUsers) as unknown as AppEnv['Variables']['db']);
    await next();
  });
  a.route('/', scimRouter);
  return a;
}

function postGroup(a: Hono<AppEnv>, members: readonly string[]) {
  return a.request('/Groups', {
    method: 'POST',
    headers: { Authorization: 'Bearer scim-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: 'Editors', members: members.map((value) => ({ value })) }),
  });
}

const fresh = (): Recorder => ({ teamsCreated: 0, teamMembersWritten: 0, siteMembershipsWritten: 0, committed: false });

describe('SCIM POST /Groups — members must already be users of the site', () => {
  it('an account id from outside the site → 400 invalidValue, nothing written', async () => {
    const rec = fresh();
    const res = await postGroup(app(rec, ['u_member']), ['u_member', 'u_elsewhere']);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ status: '400', scimType: 'invalidValue' });
    expect(rec).toEqual(fresh());
  });

  it("the site's own users are grouped and no site membership is created", async () => {
    const rec = fresh();
    const res = await postGroup(app(rec, ['u_member']), ['u_member', 'u_member']);
    expect(res.status).toBe(201);
    expect(rec.teamsCreated).toBe(1);
    expect(rec.teamMembersWritten).toBe(1);
    expect(rec.siteMembershipsWritten).toBe(0);
    expect(rec.committed).toBe(true);
  });

  it('a group with no members is created', async () => {
    const rec = fresh();
    const res = await postGroup(app(rec, []), []);
    expect(res.status).toBe(201);
    expect(rec.teamsCreated).toBe(1);
  });
});
