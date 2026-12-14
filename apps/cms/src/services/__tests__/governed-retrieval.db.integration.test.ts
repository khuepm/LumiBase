import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  apiKeyPolicies,
  apiKeys,
  collections,
  fields,
  items,
  permissions,
  policies,
  sites,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AISecureHarness } from '../ai-harness';
import { EffectiveCapabilityService } from '../effective-capability-service';
import { itemServiceForPrincipal } from '../item-service-factory';
import { PermissionService } from '../permission-service';
import type { ConfiguredLLM, LLMMessage } from '../llm-provider';
import { reconcileRetrievalItem, rebuildRetrievalIndex, retrievalIndexName, type RetrievalIndexerDeps } from '../retrieval-index';
import { readRetrievalPolicy } from '../retrieval-policy';
import { RetrievalService } from '../retrieval-service';
import { SchemaService } from '../schema-service';
import { MemorySearch } from './helpers/memory-search';

/**
 * Governed retrieval against REAL PostgreSQL and a REAL `ItemService` bound to
 * a resolved API-key principal (ADR-016, R03 #1030). The engine is the
 * in-memory stand-in (it refuses what Meilisearch refuses); the live
 * authorization, versions and policy all come from the database.
 */

const SITE_A = 'site_r03_a';
const SITE_B = 'site_r03_b';
const POLICY = 'pol_r03_reader';
const KEY = 'key_r03_reader';
const HIDDEN = 'CANARY-R03-HIDDEN-FIELD';
const SITE_B_CANARY = 'CANARY-R03-SITE-B';

const CORPUS = [
  { key: 'solar', status: 'published', title: 'Solar panel cleaning schedule', body: 'Rinse panels every three months.' },
  { key: 'inverter', status: 'published', title: 'Inverter fault codes explained', body: 'Code E21 means grid overvoltage.' },
  { key: 'heat', status: 'published', title: 'Choosing a heat pump', body: 'Compare SCOP ratings before buying.' },
  { key: 'draft', status: 'draft', title: 'Draft inverter roadmap', body: 'Unreleased inverter plan.' },
];

describe.skipIf(!hasDbIntegrationUrl)('governed retrieval (R03) — DB integration', () => {
  let db: Database;
  let collectionA: string;
  const ids = new Map<string, string>();
  let search: MemorySearch;
  let indexer: RetrievalIndexerDeps;

  beforeAll(async () => {
    db = await connectDbIntegration('governed-retrieval');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(sql`${sites.id} IN (${SITE_A}, ${SITE_B})`).catch(() => undefined);
  });

  beforeEach(async () => {
    ids.clear();
    search = new MemorySearch();
    indexer = { db, search, policyFor: (siteId) => readRetrievalPolicy(db, siteId), configured: new Set() };
    await db.delete(sites).where(sql`${sites.id} IN (${SITE_A}, ${SITE_B})`);
    await db.insert(sites).values([
      { organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE_A, name: 'R03 A' },
      { organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE_B, name: 'R03 B' },
    ]);
    await db.insert(policies).values({ id: POLICY, siteId: SITE_A, name: 'R03 reader', key: 'r03-reader', adminAccess: false, appAccess: true });
    await db.insert(permissions).values({
      siteId: SITE_A, policyId: POLICY, collection: 'articles', action: 'read',
      permissions: { status: { _eq: 'published' } }, fields: ['title', 'body'],
    });
    await db.insert(apiKeys).values({ id: KEY, siteId: SITE_A, name: 'R03 reader key', prefix: 'lbk_r03', tokenHash: 'fixture-not-a-credential' });
    await db.insert(apiKeyPolicies).values({ siteId: SITE_A, apiKeyId: KEY, policyId: POLICY, priority: 0 });

    const [articlesA] = await db.insert(collections).values({ siteId: SITE_A, name: 'articles', label: 'Articles' }).returning();
    collectionA = articlesA!.id;
    await db.insert(fields).values(['title', 'body', 'internalNote'].map((name) => ({
      siteId: SITE_A, collectionId: collectionA, name, type: 'string', interface: 'input',
      classification: name === 'internalNote' ? 'internal' : 'none',
    })));
    for (const entry of CORPUS) {
      const [row] = await db.insert(items).values({
        siteId: SITE_A, collectionId: collectionA, status: entry.status,
        data: { title: entry.title, body: entry.body, internalNote: `${HIDDEN} inverter` },
      }).returning();
      ids.set(entry.key, row!.id);
    }
    const [articlesB] = await db.insert(collections).values({ siteId: SITE_B, name: 'articles', label: 'Articles' }).returning();
    await db.insert(fields).values([{ siteId: SITE_B, collectionId: articlesB!.id, name: 'title', type: 'string', interface: 'input' }]);
    const [b] = await db.insert(items).values({
      siteId: SITE_B, collectionId: articlesB!.id, status: 'published', data: { title: `${SITE_B_CANARY} inverter` },
    }).returning();
    await rebuildRetrievalIndex(indexer, SITE_A, 'articles');
    await reconcileRetrievalItem(indexer, { siteId: SITE_B, collection: 'articles', id: b!.id });
  });

  const keyRef = { type: 'api_key' as const, siteId: SITE_A, apiKeyId: KEY };

  async function principal() {
    const grant = await new EffectiveCapabilityService({ db, siteId: SITE_A }).resolve(keyRef);
    expect(grant.allowed).toBe(true);
    return grant as Extract<typeof grant, { allowed: true }>;
  }

  async function retrieval() {
    const allowed = await principal();
    const itemService = itemServiceForPrincipal({ db, siteId: SITE_A }, allowed.permissionContext!);
    const permissionService = new PermissionService({ db, ctx: allowed.permissionContext! });
    return {
      allowed,
      itemService,
      service: new RetrievalService({
        db, siteId: SITE_A, search,
        items: { list: (c, p) => itemService.list(c, p) },
        permissions: { canAccess: (c, a) => permissionService.canAccess(c, a) },
        policy: await readRetrievalPolicy(db, SITE_A),
      }),
    };
  }

  it('indexes one field per chunk at the item version, and only fields the policy indexes', async () => {
    const docs = [...search.indexes.get(retrievalIndexName(SITE_A, 'articles'))!.values()];
    // title + body per item; internalNote is `internal`, indexed by default but never a candidate for this principal.
    expect(new Set(docs.map((d) => d.field))).toEqual(new Set(['title', 'body', 'internalNote']));
    expect(docs.every((d) => d.revision === 0)).toBe(true);
  });

  it('returns relevant, permitted items through ItemService and nothing hidden', async () => {
    const { service } = await retrieval();
    const result = await service.retrieve({ collection: 'articles', query: 'inverter fault codes', k: 3 });
    expect(result.items.map((i) => i.id)).toEqual([ids.get('inverter')]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(HIDDEN);
    expect(serialized).not.toContain(SITE_B_CANARY);
    expect(serialized).not.toContain('Unreleased');
    expect(result.meta).toEqual({ mode: 'lexical', reranked: false });
  });

  it('an edit is not answered from the stale chunk; reconciling brings it back', async () => {
    const id = ids.get('heat')!;
    await db.update(items).set({ data: { title: 'Choosing a heat pump', body: 'Inverter-driven compressors save power.' }, version: sql`${items.version} + 1` })
      .where(and(eq(items.siteId, SITE_A), eq(items.id, id)));
    const before = await (await retrieval()).service.retrieve({ collection: 'articles', query: 'heat pump', k: 3 });
    expect(before.items.map((i) => i.id)).not.toContain(id);
    await reconcileRetrievalItem(indexer, { siteId: SITE_A, collection: 'articles', id });
    const after = await (await retrieval()).service.retrieve({ collection: 'articles', query: 'inverter compressors', k: 3 });
    expect(after.items.map((i) => i.id)).toContain(id);
  });

  it('deletion and revocation stop answers before the indexer catches up', async () => {
    const id = ids.get('solar')!;
    await db.update(items).set({ deletedAt: new Date() }).where(and(eq(items.siteId, SITE_A), eq(items.id, id)));
    expect((await (await retrieval()).service.retrieve({ collection: 'articles', query: 'solar panel cleaning', k: 3 })).items).toEqual([]);
    await reconcileRetrievalItem(indexer, { siteId: SITE_A, collection: 'articles', id });
    expect([...search.indexes.get(retrievalIndexName(SITE_A, 'articles'))!.values()].some((d) => d.item === id)).toBe(false);

    await db.update(permissions).set({ fields: ['title'] }).where(and(eq(permissions.siteId, SITE_A), eq(permissions.policyId, POLICY)));
    const revoked = await (await retrieval()).service.retrieve({ collection: 'articles', query: 'SCOP ratings', k: 3 });
    expect(revoked.items).toEqual([]); // 'SCOP' is only in the body, which is no longer readable
  });

  it('content assist samples by relevance when retrieval is wired', async () => {
    const { allowed, itemService, service } = await retrieval();
    const prompts: string[] = [];
    const llm: ConfiguredLLM = {
      name: 'recorder', model: 'recorder-1',
      provider: { chat: async (messages: LLMMessage[]) => { prompts.push(messages.map((m) => m.content).join('\n')); return { content: '{"content":"ok"}', toolCalls: [] }; } },
    };
    const harness = new AISecureHarness({
      db, siteId: SITE_A, schemaService: new SchemaService({ db, siteId: SITE_A }), itemService, llm,
      retrieval: async () => service,
    });
    const result = await harness.execute('aiContentAssist', { collection: 'articles', fieldName: 'body', instruction: 'heat pump SCOP advice' },
      allowed.capabilities, 'R03 assist', { requestedByPrincipal: { kind: 'principal', ref: keyRef } as never });
    expect(result.status, result.message ?? '').toBe('executed');
    expect(prompts[0]).toContain('Choosing a heat pump');
    expect(prompts[0]).not.toContain('Solar panel cleaning');
    expect(prompts[0]).not.toContain(HIDDEN);
  });
});
