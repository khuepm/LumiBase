import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { activity, scimTokens, sites, userSites, users, type Database } from '@lumibase/database';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { scimRouter } from '../scim';

/**
 * SCIM and the suspension source (#1250, item 22), on real Postgres through
 * the real router. A SCIM deactivation is a `directory_sync` suspension; a
 * SCIM re-activation lifts only that one. An administrator's or an anomaly's
 * suspension stays: the client gets the resource back still inactive
 * (RFC 7644: the service provider answers with the resource as it is) and the
 * refusal is audited.
 */

const DOMAIN = 'scimsrc-it.test';
const SITE = 'site_scimsrc';
const TOKEN = 'scimsrc-token';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe.skipIf(!hasDbIntegrationUrl)('SCIM /Users — suspension source — DB integration', () => {
  let db: Database;
  let app: Hono<AppEnv>;

  async function cleanup(): Promise<void> {
    await db.delete(userSites).where(eq(userSites.siteId, SITE));
    await db.delete(activity).where(eq(activity.siteId, SITE));
    await db.execute(sql`DELETE FROM lumibase_users WHERE lower(email) LIKE ${`%@${DOMAIN}`}`);
    await db.delete(scimTokens).where(eq(scimTokens.siteId, SITE));
    await db.delete(sites).where(inArray(sites.id, [SITE]));
  }

  async function member(local: string, values: Partial<typeof users.$inferInsert> = {}): Promise<string> {
    const [row] = await db.insert(users).values({ email: `${local}@${DOMAIN}`, status: 'active', ...values }).returning({ id: users.id });
    await db.insert(userSites).values({ userId: row!.id, siteId: SITE });
    return row!.id;
  }

  const state = async (id: string) =>
    (await db.select({ status: users.status, suspendedBy: users.suspendedBy }).from(users).where(eq(users.id, id)))[0]!;

  function scim(method: string, path: string, body?: unknown) {
    return app.request(`/scim/v2${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  const patchActive = (id: string, value: boolean) =>
    scim('PATCH', `/Users/${id}`, { Operations: [{ op: 'replace', path: 'active', value }] });

  beforeAll(async () => {
    db = await connectDbIntegration('scim-suspension-source');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('systemDb', db);
      await next();
    });
    app.route('/scim/v2', scimRouter);
  });
  afterAll(async () => {
    if (db) await cleanup();
  });
  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values({ organizationId: org, id: SITE, name: 'SCIMSRC' });
    await db.insert(scimTokens).values({ siteId: SITE, tokenHash: sha256(TOKEN), label: 'scimsrc' });
  });

  it('PATCH active:false records directory_sync, and active:true lifts it', async () => {
    const id = await member('patch');
    expect((await patchActive(id, false)).status).toBe(200);
    expect(await state(id)).toEqual({ status: 'suspended', suspendedBy: 'directory_sync' });
    const res = await patchActive(id, true);
    expect(((await res.json()) as { active: boolean }).active).toBe(true);
    expect(await state(id)).toEqual({ status: 'active', suspendedBy: null });
  });

  it('PUT active:false and DELETE record directory_sync', async () => {
    const put = await member('put');
    expect((await scim('PUT', `/Users/${put}`, { userName: `put@${DOMAIN}`, active: false })).status).toBe(200);
    expect(await state(put)).toEqual({ status: 'suspended', suspendedBy: 'directory_sync' });
    const del = await member('del');
    expect((await scim('DELETE', `/Users/${del}`)).status).toBe(204);
    expect(await state(del)).toEqual({ status: 'suspended', suspendedBy: 'directory_sync' });
  });

  it.each(['admin', 'anomaly'] as const)('re-activation leaves a %s suspension in place, answers it inactive and audits it', async (source) => {
    const viaPatch = await member(`p-${source}`, { status: 'suspended', suspendedBy: source });
    const patched = await patchActive(viaPatch, true);
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { active: boolean }).active).toBe(false);
    expect(await state(viaPatch)).toEqual({ status: 'suspended', suspendedBy: source });

    const viaPut = await member(`u-${source}`, { status: 'suspended', suspendedBy: source });
    const put = await scim('PUT', `/Users/${viaPut}`, { userName: `u-${source}@${DOMAIN}`, active: true });
    expect(((await put.json()) as { active: boolean }).active).toBe(false);
    expect(await state(viaPut)).toEqual({ status: 'suspended', suspendedBy: source });

    const refused = await db
      .select({ itemId: activity.itemId, payload: activity.payload })
      .from(activity)
      .where(and(eq(activity.siteId, SITE), eq(activity.action, 'scim.user.reactivation_refused')));
    expect(refused.map((r) => r.itemId).sort()).toEqual([viaPatch, viaPut].sort());
    expect(refused[0]!.payload).toMatchObject({ suspendedBy: source });
  });

  it('a suspension without a recorded source (before 0081) reads as admin and is not lifted', async () => {
    const id = await member('legacy', { status: 'suspended' });
    expect(((await (await patchActive(id, true)).json()) as { active: boolean }).active).toBe(false);
    expect((await state(id)).status).toBe('suspended');
  });

  it('every SCIM user write is audited (the actor is the token, not an account)', async () => {
    const id = await member('audited');
    await patchActive(id, false);
    const rows = await db
      .select({ userId: activity.userId, payload: activity.payload })
      .from(activity)
      .where(and(eq(activity.siteId, SITE), eq(activity.action, 'scim.user.patch'), eq(activity.itemId, id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: null, payload: { actor: 'scim', tokenLabel: 'scimsrc' } });
  });

  it('deactivating an account already suspended by an administrator keeps the first source', async () => {
    const id = await member('keep', { status: 'suspended', suspendedBy: 'admin' });
    await patchActive(id, false);
    expect((await scim('DELETE', `/Users/${id}`)).status).toBe(204);
    expect(await state(id)).toEqual({ status: 'suspended', suspendedBy: 'admin' });
  });
});
