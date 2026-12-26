import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { agentAutonomyGrants, roles, settings, sites, userSites, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AISecureHarness } from '../ai-harness';
import { SchemaService } from '../schema-service';
import { readLanguageRegistry } from '../language-registry';
import type { ApprovalDecider } from '../external-action-audit';

/**
 * `listLanguages` / `upsertLanguage` (#1362) against REAL PostgreSQL: the MCP
 * language tools run these skills through the harness.
 *
 * Pinned: the read executes; the write parks for approval below autopilot and
 * writes nothing until a human approves; an approved upsert adds a missing
 * language and changes only the given keys of a registered one; registry rules
 * (unknown fallback, disabling the default) are refused as REST refuses them;
 * everything is site-scoped.
 */

const SITE = 'site_g4_lang_a';
const OTHER = 'site_g4_lang_b';
const ADMIN = 'usr_g4_lang_admin';
const ADMIN_ROLE = 'role_g4_lang_admin';
const AGENT = 'g4-lang-agent';
const HUMAN: ApprovalDecider = { kind: 'human', userId: ADMIN };

describe.skipIf(!hasDbIntegrationUrl)('language registry skills (#1362) — DB integration', () => {
  let db: Database;

  const harness = (siteId = SITE) =>
    new AISecureHarness({ db, siteId, schemaService: new SchemaService({ db, siteId }), enableAgentHarnessAudit: true });

  const run = (skill: string, args: Record<string, unknown>, siteId = SITE) =>
    harness(siteId).execute(skill, args, ['admin'], 'manage languages', {
      agentName: AGENT,
      requestedByPrincipal: { kind: 'principal', ref: { type: 'user', siteId, userId: ADMIN } },
    });

  /** Park the write, approve it as the admin, return the executed result. */
  const approve = async (args: Record<string, unknown>) => {
    const parked = await run('upsertLanguage', args);
    expect(parked.status).toBe('pending_approval');
    return harness().executeApproved(parked.approvalId!, ADMIN, ['admin'], HUMAN);
  };

  const language = (code: string, extra: Record<string, unknown> = {}) => ({ code, name: code, direction: 'ltr', enabled: true, fallback: [], ...extra });

  beforeAll(async () => {
    db = await connectDbIntegration('language-skills');
  });
  const cleanup = async () => {
    await db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
    await db.delete(users).where(eq(users.id, ADMIN));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: 'G4 A', defaultLanguage: 'en' },
      { organizationId: org, id: OTHER, name: 'G4 B', defaultLanguage: 'en' },
    ]);
    await db.insert(users).values({ id: ADMIN, email: 'g4-lang-admin@example.dev' });
    await db.insert(roles).values({ id: ADMIN_ROLE, siteId: SITE, name: 'G4 Admin', adminAccess: true, appAccess: true });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: ADMIN_ROLE });
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: { version: 1, languages: [language('en'), language('vi')], supported: ['en', 'vi'] },
    });
    await db.insert(agentAutonomyGrants).values({ siteId: SITE, agentRole: AGENT, capability: 'config:write', level: 2 });
  });

  it('listLanguages returns the registry of the caller site', async () => {
    const result = await run('listLanguages', {});
    expect(result.status).toBe('executed');
    const registry = (result.data as { registry: { defaultLanguage: string; supported: string[] } }).registry;
    expect(registry).toMatchObject({ defaultLanguage: 'en', supported: ['en', 'vi'] });
    const other = await run('listLanguages', {}, OTHER);
    expect((other.data as { registry: { supported: string[] } }).registry.supported).toEqual(['en']);
  });

  it('upsertLanguage parks for approval and writes nothing until it is approved', async () => {
    const parked = await run('upsertLanguage', { code: 'fr' });
    expect(parked.status).toBe('pending_approval');
    expect((await readLanguageRegistry(db, SITE)).supported).toEqual(['en', 'vi']);
  });

  it('an approved upsert adds a missing language, with catalogue defaults and a canonical code', async () => {
    const result = await approve({ code: 'pt-br', fallback: ['vi'] });
    expect(result.status).toBe('executed');
    expect(result.data).toMatchObject({ created: true, language: { code: 'pt-BR', enabled: true, fallback: ['vi'] } });
    const registry = await readLanguageRegistry(db, SITE);
    expect(registry.supported).toEqual(['en', 'vi', 'pt-BR']);
    expect(registry.languages.find((l) => l.code === 'pt-BR')?.name).not.toBe('pt-BR');
    expect((await readLanguageRegistry(db, OTHER)).supported).toEqual(['en']);
  });

  it('an approved upsert of a registered language changes only the keys it is given', async () => {
    const result = await approve({ code: 'vi', enabled: false });
    expect(result.data).toMatchObject({ created: false, language: { code: 'vi', name: 'vi', enabled: false, direction: 'ltr' } });
    const [row] = await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, 'locales')));
    expect((row!.value as { supported: string[] }).supported).toEqual(['en']);
  });

  it('registry rules are refused as on REST, and nothing changes', async () => {
    const unknownFallback = await approve({ code: 'fr', fallback: ['de'] });
    expect(unknownFallback).toMatchObject({ status: 'denied', message: expect.stringContaining('LANGUAGE_FALLBACK_UNKNOWN') });
    const disableDefault = await approve({ code: 'en', enabled: false });
    expect(disableDefault.status).toBe('denied');
    expect((disableDefault as { message?: string }).message).toMatch(/^LANGUAGE_/);
    expect((await readLanguageRegistry(db, SITE)).supported).toEqual(['en', 'vi']);
  });

  it('refuses a malformed code before anything is parked', async () => {
    const result = await run('upsertLanguage', { code: 'not a code' });
    expect(result).toMatchObject({ status: 'denied', code: 'VALIDATION' });
  });
});
