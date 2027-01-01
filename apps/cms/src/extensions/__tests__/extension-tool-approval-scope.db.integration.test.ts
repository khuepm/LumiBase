import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentRoles,
  apiKeyPolicies,
  apiKeys,
  collections,
  extensions,
  fields,
  items,
  permissions,
  policies,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AISecureHarness } from '../../services/ai-harness';
import { EffectiveCapabilityService } from '../../services/effective-capability-service';
import { ExternalActionToolRegistry } from '../../services/external-action-tools';
import { itemServiceForPrincipal } from '../../services/item-service-factory';
import { SchemaService } from '../../services/schema-service';
import { evictExtensionProcesses } from '../host/process-host';
import { siteExternalToolRegistry } from '../mcp-extension-tools';
import { ExtensionSandbox } from '../sandbox';

/**
 * An approved extension tool reads and writes items as the principal that asked
 * for the call. Real PostgreSQL, real `ItemService`, and the real sandbox
 * running a real bundle, in process and in its child process; only the download
 * of the bundle is a stand-in.
 */

const SITE = 'site_exttool_scope';
const ADMIN = 'usr_exttool_scope';
const ROLE = 'role_exttool_scope';
const POLICY = 'pol_exttool_scope';
const KEY = 'key_exttool_scope';
const ORIGIN = 'https://bundles.example.test';

const BUNDLE = `export default (ctx) => ({ mcp: { tools: [
  { name: 'retitle', handler: async (args) => {
    if (args.waitMs) await new Promise((done) => setTimeout(done, args.waitMs));
    await ctx.items.patch('posts', args.id, { data: { [args.field]: args.value } });
    return { ok: true };
  } },
  { name: 'greet', handler: async () => ({ greeting: 'hello' }) },
  { name: 'peek', handler: async (args) => ({ item: await ctx.items.detail('posts', args.id) }) },
] } });`;

const tool = (name: string, properties: Record<string, unknown>) => ({
  name,
  description: name,
  capability: 'items:update',
  riskClass: 'low',
  inputSchema: { type: 'object', properties: { id: { type: 'string' }, ...properties }, required: ['id'] },
});

describe.skipIf(!hasDbIntegrationUrl)('approved extension tools run with the requester’s item access — DB integration', () => {
  let db: Database;
  let itemId: string;

  const cleanup = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, ADMIN));
  };

  beforeAll(async () => {
    db = await connectDbIntegration('extension-tool-approval-scope');
    vi.spyOn(ExtensionSandbox.prototype as unknown as { fetchBundleBytes: () => Promise<Uint8Array> }, 'fetchBundleBytes')
      .mockImplementation(async () => new TextEncoder().encode(BUNDLE));
  });
  afterAll(async () => {
    await evictExtensionProcesses();
    vi.restoreAllMocks();
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Extension tool scope',
    });
    await db.insert(users).values({ id: ADMIN, email: 'exttool-scope@example.dev' });
    await db.insert(roles).values({ id: ROLE, siteId: SITE, name: 'Admin', adminAccess: true, appAccess: true });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: ROLE });
    await db.insert(policies).values({ id: POLICY, siteId: SITE, name: 'Writer', key: 'exttool-writer', adminAccess: false, appAccess: true });
    await db.insert(permissions).values([
      { siteId: SITE, policyId: POLICY, collection: 'posts', action: 'read', fields: ['body'] },
      { siteId: SITE, policyId: POLICY, collection: 'posts', action: 'update', fields: ['body'] },
    ]);
    await db.insert(apiKeys).values({ id: KEY, siteId: SITE, name: 'writer', prefix: 'lbk_ets', tokenHash: 'fixture-not-a-credential-ets' });
    await db.insert(apiKeyPolicies).values({ siteId: SITE, apiKeyId: KEY, policyId: POLICY, priority: 0 });
    const [collection] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning();
    await db.insert(fields).values(
      ['title', 'body'].map((name) => ({ siteId: SITE, collectionId: collection!.id, name, type: 'string', interface: 'input' })),
    );
    const [item] = await db
      .insert(items)
      .values({ siteId: SITE, collectionId: collection!.id, data: { title: 'original-title', body: 'original-body' } })
      .returning();
    itemId = item!.id;
    await db.insert(extensions).values({
      siteId: SITE,
      key: 'editor',
      name: 'editor',
      version: '1.0.0',
      type: 'hook',
      enabled: true,
      bundleUrl: `${ORIGIN}/editor.mjs`,
      manifest: {
        mcp: {
          tools: [
            tool('retitle', { field: { type: 'string' }, value: { type: 'string' }, waitMs: { type: 'number' } }),
            tool('peek', {}),
            tool('greet', {}),
          ],
        },
      },
      capabilities: ['mcp:tools', 'items:read', 'items:write'],
    });
  });

  const keyRef = { type: 'api_key' as const, siteId: SITE, apiKeyId: KEY };
  const adminRef = { type: 'user' as const, siteId: SITE, userId: ADMIN };

  /** The harness a request of this principal gets, wired as `buildAuthorizedHarness` does. */
  async function harnessOf(ref: typeof keyRef | typeof adminRef, runtime: string, timeoutMs?: number) {
    const grant = await new EffectiveCapabilityService({ db, siteId: SITE }).resolve(ref);
    if (!grant.allowed) throw new Error('fixture principal must resolve');
    const itemService = itemServiceForPrincipal({ db, siteId: SITE }, grant.permissionContext!);
    const harness = new AISecureHarness({
      db,
      siteId: SITE,
      schemaService: new SchemaService({ db, siteId: SITE }),
      itemService,
      externalTools: await siteExternalToolRegistry({
        db,
        siteId: SITE,
        env: { EXTENSION_BUNDLE_ORIGINS: ORIGIN, LUMIBASE_EXT_SIGNATURE_POLICY: 'warn', EXTENSION_RUNTIME: runtime },
        base: new ExternalActionToolRegistry(),
        ...(timeoutMs ? { timeoutMs } : {}),
      }),
      enableAgentHarnessAudit: true,
    });
    return { harness, capabilities: grant.capabilities };
  }

  /** The key asks, the admin approves. */
  async function askAndApprove(name: string, args: Record<string, unknown>, runtime: string, timeoutMs?: number, requestedBy: unknown = { kind: 'principal', ref: keyRef }) {
    const requester = await harnessOf(keyRef, runtime);
    const parked = await requester.harness.execute(`ext_editor__${name}`, { id: itemId, ...args }, requester.capabilities, 'fixture', {
      autonomyCap: 1,
      requestedByPrincipal: requestedBy as never,
    });
    expect(parked.status, parked.message ?? '').toBe('pending_approval');
    const admin = await harnessOf(adminRef, runtime, timeoutMs);
    return admin.harness.executeApproved(parked.approvalId!, ADMIN, admin.capabilities, { kind: 'human', userId: ADMIN });
  }

  const stored = async () =>
    (await db.select().from(items).where(and(eq(items.siteId, SITE), eq(items.id, itemId))))[0]!.data as Record<string, unknown>;

  describe.each(['in-process', 'process'])('runtime %s', (runtime) => {
    it('refuses a field the requester may not write', async () => {
      const result = await askAndApprove('retitle', { field: 'title', value: 'changed' }, runtime);
      expect(await stored()).toEqual({ title: 'original-title', body: 'original-body' });
      expect(result.status).not.toBe('executed');
      expect(result.message).toMatch(/writing field\(s\): title/);
    });

    it('writes a field the requester may write', async () => {
      const result = await askAndApprove('retitle', { field: 'body', value: 'changed' }, runtime);
      expect(result.status, result.message ?? '').toBe('executed');
      expect(await stored()).toEqual({ title: 'original-title', body: 'changed' });
    });

    it('returns only what the requester may read', async () => {
      const result = await askAndApprove('peek', {}, runtime);
      expect(result.status, result.message ?? '').toBe('executed');
      expect(JSON.stringify(result)).toContain('original-body');
      expect(JSON.stringify(result)).not.toContain('original-title');
    });

    it('a call that outlives its deadline keeps the requester’s access', async () => {
      const result = await askAndApprove('retitle', { field: 'title', value: 'late', waitMs: 600 }, runtime, 200);
      expect(result.status).not.toBe('executed');
      await new Promise((done) => setTimeout(done, 1_200));
      expect(await stored()).toEqual({ title: 'original-title', body: 'original-body' });
    });
  });

  // A job that no user and no API key started: it acts under an agent role.
  it.each([['peek', {}], ['retitle', { field: 'body', value: 'changed' }]] as const)(
    'without a requesting principal %s runs without item access, not with the approver’s',
    async (name, args) => {
      await db.insert(agentRoles).values({ siteId: SITE, name: 'editor-bot', capabilities: ['items:update'], enabled: true });
      const result = await askAndApprove(name, args, 'in-process', undefined, { kind: 'agentRole', role: 'editor-bot' });
      expect(result.status).not.toBe('executed');
      expect(result.message).toContain('Actor data access is not available');
      expect(JSON.stringify(result)).not.toContain('original-');
      expect(await stored()).toEqual({ title: 'original-title', body: 'original-body' });
    },
  );

  it('without a requesting principal a tool that touches no item still runs', async () => {
    await db.insert(agentRoles).values({ siteId: SITE, name: 'editor-bot', capabilities: ['items:update'], enabled: true });
    const result = await askAndApprove('greet', {}, 'in-process', undefined, { kind: 'agentRole', role: 'editor-bot' });
    expect(result.status, result.message ?? '').toBe('executed');
    expect(JSON.stringify(result)).toContain('hello');
  });

  it('a call that needs no approval uses the caller’s own access', async () => {
    const admin = await harnessOf(adminRef, 'in-process');
    const result = await admin.harness.execute('ext_editor__peek', { id: itemId }, admin.capabilities, 'fixture', {
      requestedByPrincipal: { kind: 'principal', ref: adminRef } as never,
    });
    if (result.status === 'executed') expect(JSON.stringify(result)).toContain('original-title');
    else expect(result.status).toBe('pending_approval');
  });
});
