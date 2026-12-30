import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { count } from 'drizzle-orm';
import { formConsentVersions, formDefinitions, formSubmissions, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import cms from '../../../index';
import { A, cleanForms, CONTACT, publicApp, seedForms, setFormsFlag, staffApp, testKeys, type AppOptions } from './forms-harness';

/** The `forms` release flag (E07 R2): off means the routes do not exist. */

const NOT_RELEASED = { LUMIBASE_RELEASE_FLAGS: '' };
/** What the CMS answers for a path nobody registered. */
const UNKNOWN_BODY = '{"errors":[{"code":"NOT_FOUND","message":"Route not found."}]}';
const ANSWER = { data: { name: 'Ada', email: 'ada@example.com' } };

class FakeEdge {
  store = new Map<string, Response>();
  reads = 0;
  match = async (r: Request) => {
    this.reads += 1;
    return this.store.get(r.url)?.clone() ?? null;
  };
  put = async (r: Request, res: Response) => void this.store.set(r.url, res);
  purge = async ({ urls = [] }: { urls?: string[] }) => urls.filter((u) => this.store.delete(u)).length;
}

describe.skipIf(!hasDbIntegrationUrl)('forms release flag — DB integration', () => {
  let db: Database;
  let formId: string;
  let submissionId: string;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-flag');
  });
  beforeEach(async () => {
    await seedForms(db);
    formId = (await staffApp(db, { keys: testKeys() })('POST', '/', { ...CONTACT, consent: { text: 'I agree', required: false } })).json.data.id;
    submissionId = (await publicApp(db, { keys: testKeys() })('POST', '/contact/submissions', ANSWER)).json.data.id;
    expect(submissionId).toBeTruthy();
  });
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const totals = async () =>
    Promise.all([formDefinitions, formConsentVersions, formSubmissions].map(async (t) => (await db.select({ n: count() }).from(t))[0]!.n));

  it('the body below is what the running CMS answers for an unknown path', async () => {
    const res = await cms.request('/no-such-route', {}, { ...process.env });
    expect([res.status, await res.text()]).toEqual([404, UNKNOWN_BODY]);
  });

  /** Both ways of being off. */
  const OFF: Array<[string, Partial<AppOptions>, boolean]> = [
    ['not released, although the site switched it on', { env: NOT_RELEASED }, true],
    ['released, and the site switched it off', {}, false],
  ];

  describe.each(OFF)('%s', (_name, over, siteChoice) => {
    const o = (): AppOptions => ({ keys: testKeys(), storedFlag: true, ...over });
    beforeEach(async () => setFormsFlag(db, A, siteChoice));

    it('public routes answer like an unknown route and store nothing', async () => {
      const before = await totals();
      for (const ref of ['contact', formId, 'missing']) {
        const read = await publicApp(db, o())('GET', `/${ref}/public`);
        expect([read.status, read.text], ref).toEqual([404, UNKNOWN_BODY]);
        const write = await publicApp(db, o())('POST', `/${ref}/submissions`, ANSWER);
        expect([write.status, write.text], ref).toEqual([404, UNKNOWN_BODY]);
      }
      expect(await totals()).toEqual(before);
    });

    it('staff routes answer like an unknown route and change nothing', async () => {
      const before = await totals();
      const calls: Array<[string, string, unknown?]> = [
        ['GET', '/'],
        ['POST', '/', { ...CONTACT, key: 'second' }],
        ['GET', `/${formId}`],
        ['PATCH', `/${formId}`, { name: 'Renamed' }],
        ['DELETE', `/${formId}`],
        ['GET', `/${formId}/submissions`],
        ['GET', `/${formId}/submissions?reveal=true`],
        ['GET', `/${formId}/submissions/export`],
        ['PATCH', `/${formId}/submissions/${submissionId}`, { status: 'processed' }],
        ['DELETE', `/${formId}/submissions/${submissionId}`],
        ['POST', '/block/install'],
      ];
      for (const [method, path, body] of calls) {
        const res = await staffApp(db, o())(method, path, body);
        expect([res.status, res.text], `${method} ${path}`).toEqual([404, UNKNOWN_BODY]);
      }
      expect(await totals()).toEqual(before);
    });

    it('does not serve the shared copy of a form that was public a moment ago', async () => {
      const edge = new FakeEdge();
      const cache = new MemoryCacheProvider();
      const path = `/contact/public?site=${A}`;
      const on = await publicApp(db, { keys: testKeys(), cache, edgeCache: edge as never })('GET', path);
      expect(on.status).toBe(200);
      expect(edge.store.size).toBe(1);
      const reads = edge.reads;
      const off = await publicApp(db, { ...o(), edgeCache: edge as never })('GET', path);
      expect([off.status, off.text]).toEqual([404, UNKNOWN_BODY]);
      expect(edge.reads).toBe(reads);
    });
  });

  it('answers again as soon as the site switches it on', async () => {
    const o = { keys: testKeys(), storedFlag: true };
    await setFormsFlag(db, A, false);
    expect((await publicApp(db, o)('GET', '/contact/public')).status).toBe(404);
    await setFormsFlag(db, A, true);
    expect((await publicApp(db, o)('GET', '/contact/public')).status).toBe(200);
    expect((await staffApp(db, o)('GET', `/${formId}/submissions`)).json.data).toHaveLength(1);
  });

  it('a site that never chose has no forms', async () => {
    const o = { keys: testKeys(), storedFlag: true, siteId: 'site_forms_b' };
    expect((await staffApp(db, o)('GET', '/')).status).toBe(404);
    expect((await publicApp(db, o)('GET', '/contact/public')).status).toBe(404);
  });
});
