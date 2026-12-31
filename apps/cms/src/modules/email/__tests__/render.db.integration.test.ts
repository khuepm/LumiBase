import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emailLayouts, emailTemplates, organizations, sites, type Database } from '@lumibase/database';
import { eq, inArray } from 'drizzle-orm';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { EmailService } from '../../../services/email/email-service';
import { EmailModuleService, TemplateNotFoundError } from '../service';

/** A stored template and its layout, rendered from real rows (E06, slice 9). */

const ORG = 'org_email_render';
const A = 'site_email_render_a';
const B = 'site_email_render_b';

describe.skipIf(!hasDbIntegrationUrl)('EmailModuleService rendering — DB integration', () => {
  let db: Database;
  const sent: Array<{ html?: string }> = [];
  const service = (siteId: string) =>
    new EmailModuleService({ db, siteId, emailService: { send: async (m: { html?: string }) => { sent.push(m); return { ok: true }; } } as unknown as EmailService });

  const clean = async () => {
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
  };
  beforeAll(async () => { db = await connectDbIntegration('email-render'); });
  afterAll(async () => { if (db) await clean().catch(() => undefined); });
  beforeEach(async () => {
    sent.length = 0;
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: ORG });
    await db.insert(sites).values([A, B].map((id) => ({ id, name: id, organizationId: ORG })));
  });
  const store = async (templateSite: string, layoutSite: string) => {
    const [layout] = await db.insert(emailLayouts).values({ siteId: layoutSite, key: 'l', name: 'l', html: '<h1>{{site}}</h1>{{content}}' }).returning();
    await db.insert(emailTemplates).values({ siteId: templateSite, key: 'notice', name: 'n', layoutId: layout!.id, subject: 'Hi', bodyHtml: '<p>{{name}}</p>' });
  };

  it('ordinary data renders inside the layout; data that looks like a placeholder is sent as text', async () => {
    await store(A, A);
    const vars = { site: 'S', button: '<b>B</b>' };
    expect((await service(A).render('notice', { ...vars, name: 'Ann & Bo' })).html).toBe('<h1>S</h1><p>Ann &amp; Bo</p>');
    await service(A).send({ to: ['a@b.example'], templateKey: 'notice', variables: { ...vars, name: '{{{button}}}' } });
    expect(sent[0]!.html).toBe('<h1>S</h1><p>{{{button}}}</p>');
  });

  it('uses templates and layouts of its own site only', async () => {
    await store(A, B);
    expect((await service(A).render('notice', { name: 'x', site: 'S' })).html).toBe('<p>x</p>');
    await expect(service(B).render('notice', {})).rejects.toBeInstanceOf(TemplateNotFoundError);
  });
});
