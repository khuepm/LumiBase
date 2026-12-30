import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { publicFormCacheUrl } from '../public-cache';
import { A, B, cleanForms, CONTACT, EDITOR, seedForms, staffApp, publicApp, testKeys } from './forms-harness';

/** Edge cache of the public form and the form block (#925). */

class FakeEdge {
  store = new Map<string, Response>();
  match = async (r: Request) => this.store.get(r.url)?.clone() ?? null;
  put = async (r: Request, res: Response) => void this.store.set(r.url, res);
  purge = async ({ urls = [] }: { urls?: string[] }) => urls.filter((u) => this.store.delete(u)).length;
}

it('caches only a URL that names the site, in one spelling', () => {
  expect(publicFormCacheUrl('https://cms.test/api/v1/forms/contact/public', A)).toBeNull();
  expect(publicFormCacheUrl(`https://cms.test/api/v1/forms/contact/public?site=${B}`, A)).toBeNull();
  expect(publicFormCacheUrl(`https://cms.test/api/v1/forms/contact/public?x=1&site=${A}&y=2`, A)).toBe(`https://cms.test/api/v1/forms/contact/public?site=${A}`);
});

describe.skipIf(!hasDbIntegrationUrl)('public form cache — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-cache');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  it('serves the stored copy and drops it when the form changes', async () => {
    const o = { keys: testKeys(), cache: new MemoryCacheProvider(), edgeCache: new FakeEdge() as never };
    const staff = staffApp(db, o);
    const id = (await staff('POST', '/', CONTACT)).json.data.id as string;
    const read = () => publicApp(db, o)('GET', `/contact/public?site=${A}`);
    const first = await read();
    expect(first.headers.get('cache-control')).toContain('s-maxage');
    expect(first.text).not.toMatch(/notifyEmails|retentionDays|spamAction|classification/);
    expect(o.edgeCache as unknown as FakeEdge).toMatchObject({ store: { size: 1 } });

    await staff('PATCH', `/${id}`, { name: 'Renamed' });
    expect((await read()).json.data.name).toBe('Renamed');
    await staff('PATCH', `/${id}`, { status: 'closed' });
    const closed = await read();
    expect(closed.status).toBe(410);
    expect(closed.headers.get('cache-control')).toBe('no-store');
    expect((await publicApp(db, o)('GET', '/contact/public')).headers.get('cache-control')).toBe('no-store');
  });

  it('installs the form block once, for an admin only', async () => {
    const staff = staffApp(db, { keys: testKeys() });
    expect((await staffApp(db, { keys: testKeys(), userId: EDITOR })('POST', '/block/install')).status).toBe(403);
    const first = await staff('POST', '/block/install');
    expect(first.status, first.text).toBe(201);
    expect(first.json.data).toEqual({ created: true, addedFields: ['form', 'heading', 'description'] });
    expect((await staff('POST', '/block/install')).json.data).toEqual({ created: false, addedFields: [] });
  });
});
