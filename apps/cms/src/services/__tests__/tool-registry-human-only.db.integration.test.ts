import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agentTools, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { CORE_SKILLS } from '../ai-harness';
import { ToolRegistryService } from '../tool-registry-service';

const SITE = 'site_human_only_tools';

/** `GET /agent/tools` states which tools only a person may approve. */
describe.skipIf(!hasDbIntegrationUrl)('human-only in the tool listing — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('tool-registry-human-only');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Tools',
    });
  });

  const probe = { name: 'probe', description: '', requiredCapabilities: ['config:read'], service: 'agent' as const, handler: async () => null, humanOnly: true };
  const list = async () => new Map((await new ToolRegistryService(db, SITE, { ...CORE_SKILLS, probe }).listTools()).map((t) => [t.name, t]));
  const override = (name: string, riskPolicy: Record<string, unknown>) =>
    db.insert(agentTools).values({ siteId: SITE, name, description: 'o', requiredCapabilities: [], riskPolicy, owner: 'site' });

  it('is stated for every tool, by name or by declaration', async () => {
    const tools = await list();
    for (const tool of tools.values()) expect(typeof tool.humanOnly, tool.name).toBe('boolean');
    for (const name of ['createApiKey', 'probe', 'createIntent', 'createCdcSubscription', 'deleteFlow', 'deleteWebhook', 'triggerDeployment']) {
      expect(tools.get(name), name).toMatchObject({ humanOnly: true, riskPolicy: { level: 'dangerous', approvalPolicy: 'human_required' } });
    }
    expect(tools.get('runFlow')!.humanOnly).toBe(false);
    expect(tools.get('listItems')!.humanOnly).toBe(false);
  });

  it('the gate reads the declared risk, not the listing: getTool is not raised', async () => {
    const tool = await new ToolRegistryService(db, SITE, { ...CORE_SKILLS, probe }).getTool('probe');
    expect(tool!.riskPolicy.level).toBe('safe');
  });

  it('a site override cannot hide it, and a blocked tool still reads as blocked', async () => {
    await override('createApiKey', { level: 'safe', approvalPolicy: 'none' });
    await override('probe', { level: 'safe', approvalPolicy: 'none' });
    let tools = await list();
    for (const name of ['createApiKey', 'probe']) {
      expect(tools.get(name)).toMatchObject({ humanOnly: true, riskPolicy: { level: 'dangerous', approvalPolicy: 'human_required' } });
    }
    await db.delete(agentTools).where(eq(agentTools.siteId, SITE));
    await override('probe', { level: 'blocked' });
    tools = await list();
    expect(tools.get('probe')).toMatchObject({ humanOnly: true, riskPolicy: { level: 'blocked' } });
  });
});
