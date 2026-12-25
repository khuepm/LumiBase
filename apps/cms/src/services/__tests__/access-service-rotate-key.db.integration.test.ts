import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { apiKeys, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AccessService } from '../access-service';
import { isPublishablePrefix } from '../api-key-publishable';
import { createPlaintextToken, sha256Hex } from '../api-key-token';

const SITE = 'site_rotate_key_it';
const OTHER = 'site_rotate_key_it_b';

/** Rotation through the governed skill keeps the kind of the key. */
describe.skipIf(!hasDbIntegrationUrl)('AccessService.rotateApiKey', () => {
  let db: Database;
  const cleanup = async () => {
    for (const id of [SITE, OTHER]) await db.delete(sites).where(eq(sites.id, id));
  };
  beforeAll(async () => {
    db = await connectDbIntegration('access-service-rotate-key');
  });
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    await cleanup();
    for (const id of [SITE, OTHER]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id, name: id,
      });
    }
  });

  async function key(publishable: boolean) {
    const token = await createPlaintextToken({ publishable });
    const [row] = await db.insert(apiKeys)
      .values({ siteId: SITE, name: 'k', prefix: token.prefix, tokenHash: token.tokenHash }).returning();
    return row!;
  }
  const stored = async (id: string) => (await db.select().from(apiKeys).where(eq(apiKeys.id, id)))[0]!;

  it.each([true, false])('publishable: %s stays so, with a new token', async (publishable) => {
    const before = await key(publishable);
    const result = await new AccessService({ db, siteId: SITE }).rotateApiKey(before.id);
    const after = await stored(before.id);
    expect(isPublishablePrefix(after.prefix)).toBe(publishable);
    expect(isPublishablePrefix(result.token)).toBe(publishable);
    expect(after.tokenHash).toBe(await sha256Hex(result.token));
    expect(after.tokenHash).not.toBe(before.tokenHash);
  });

  it.each([true, false])('publishable: %s refuses a revoked key and leaves it as it was', async (publishable) => {
    const { id } = await key(publishable);
    await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, id));
    const before = await stored(id);
    await expect(new AccessService({ db, siteId: SITE }).rotateApiKey(id)).rejects.toThrow('API_KEY_REVOKED');
    expect(await stored(id)).toEqual(before);
  });

  it('never brings a key back when it is revoked while it is rotated', async () => {
    const service = new AccessService({ db, siteId: SITE });
    for (let i = 0; i < 10; i++) {
      const { id } = await key(false);
      const [, rotated] = await Promise.allSettled([service.revokeApiKey(id), service.rotateApiKey(id)]);
      if (rotated.status === 'rejected') expect(String(rotated.reason)).toMatch(/API_KEY_(REVOKED|NOT_FOUND)/);
      expect((await stored(id)).revokedAt).not.toBeNull();
    }
  });

  it('keeps the limits of an agent-scoped key, which stays revoked once revoked', async () => {
    const { id } = await key(false);
    const agentScope = 'runs';
    await db.update(apiKeys).set({ agentScope }).where(eq(apiKeys.id, id));
    const service = new AccessService({ db, siteId: SITE });
    await service.rotateApiKey(id);
    expect((await stored(id)).agentScope).toBe(agentScope);
    await service.revokeApiKey(id);
    await expect(service.rotateApiKey(id)).rejects.toThrow('API_KEY_REVOKED');
  });

  it('rotates an expired key', async () => {
    const { id } = await key(false);
    await db.update(apiKeys).set({ expiresAt: new Date(0) }).where(eq(apiKeys.id, id));
    const result = await new AccessService({ db, siteId: SITE }).rotateApiKey(id, null);
    expect(result.expiresAt).toBeNull();
  });

  it('refuses a key of another site and leaves it as it was', async () => {
    const before = await key(true);
    await expect(new AccessService({ db, siteId: OTHER }).rotateApiKey(before.id)).rejects.toThrow('API_KEY_NOT_FOUND');
    expect(await stored(before.id)).toEqual(before);
  });
});
