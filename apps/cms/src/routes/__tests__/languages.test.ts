import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../env';

const registry = {
  version: 1,
  defaultLanguage: 'en',
  languages: [{ code: 'en', name: 'English', direction: 'ltr', enabled: true, fallback: [] }],
  supported: ['en'],
};
const service = vi.hoisted(() => ({
  addLanguage: vi.fn(),
  updateLanguage: vi.fn(),
  removeLanguage: vi.fn(),
  reorderLanguages: vi.fn(),
  setDefaultLanguage: vi.fn(),
  readLanguageRegistry: vi.fn(),
  languageUsage: vi.fn(),
  languageCompleteness: vi.fn(),
}));
vi.mock('../../services/language-registry', async (original) => ({
  ...(await original<typeof import('../../services/language-registry')>()),
  ...service,
}));
const siteAdmin = vi.hoisted(() => ({ allowed: false }));
vi.mock('../../middleware/site-admin', () => ({
  requireSiteAdmin: () => async (c: { json: (b: unknown, s: number) => Response }, next: () => Promise<void>) =>
    siteAdmin.allowed ? next() : c.json({ errors: [{ code: 'FORBIDDEN' }] }, 403),
}));

const { languagesRouter } = await import('../languages');
const { LanguageRegistryError } = await import('../../services/language-registry');

function app() {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('siteId', 'site-a');
    c.set('db', {} as never);
    await next();
  });
  a.route('/languages', languagesRouter);
  return a;
}
const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('languagesRouter', () => {
  afterEach(() => {
    vi.clearAllMocks();
    siteAdmin.allowed = false;
  });

  it('lets a non-admin read the registry and the catalogue', async () => {
    service.readLanguageRegistry.mockResolvedValue(registry);
    const res = await app().request('/languages');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: registry });
    expect(service.readLanguageRegistry).toHaveBeenCalledWith({}, 'site-a');
    const catalog = (await (await app().request('/languages/catalog')).json()) as { data: Array<{ code: string }> };
    expect(catalog.data.some((entry) => entry.code === 'vi')).toBe(true);
  });

  it.each([
    ['POST', '/languages', { code: 'vi' }],
    ['PATCH', '/languages/vi', { name: 'x' }],
    ['PUT', '/languages/order', { codes: ['en'] }],
    ['PUT', '/languages/default', { code: 'en' }],
    ['DELETE', '/languages/vi', undefined],
    ['GET', '/languages/vi/usage', undefined],
    ['GET', '/languages/completeness', undefined],
  ])('refuses %s %s for a non-admin before any service call', async (method, path, body) => {
    const res = await app().request(path, body ? json(method, body) : { method });
    expect(res.status).toBe(403);
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it('validates and canonicalizes the body', async () => {
    siteAdmin.allowed = true;
    service.addLanguage.mockResolvedValue(registry);
    expect((await app().request('/languages', json('POST', { code: 'english' }))).status).toBe(400);
    expect(service.addLanguage).not.toHaveBeenCalled();
    const res = await app().request('/languages', json('POST', { code: 'pt-br' }));
    expect(res.status).toBe(201);
    expect(service.addLanguage).toHaveBeenCalledWith({}, 'site-a', { code: 'pt-BR' });
  });

  it('PATCH passes only the keys the caller sent', async () => {
    siteAdmin.allowed = true;
    service.updateLanguage.mockResolvedValue(registry);
    await app().request('/languages/vi', json('PATCH', { enabled: false }));
    expect(service.updateLanguage).toHaveBeenCalledWith({}, 'site-a', 'vi', { enabled: false });
    expect((await app().request('/languages/vi', json('PATCH', { direction: 'up' }))).status).toBe(400);
  });

  it('maps service errors to the envelope with their details', async () => {
    siteAdmin.allowed = true;
    service.removeLanguage.mockRejectedValue(
      new LanguageRegistryError('LANGUAGE_IN_USE', 'has content', 409, { usage: { items: 2, strings: 1 } }),
    );
    const res = await app().request('/languages/vi', { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ errors: [{ code: 'LANGUAGE_IN_USE', message: 'has content', usage: { items: 2, strings: 1 } }] });
    expect(service.removeLanguage).toHaveBeenCalledWith({}, 'site-a', 'vi', { confirm: false });
  });

  it('passes confirm=true through and returns the usage in meta', async () => {
    siteAdmin.allowed = true;
    service.removeLanguage.mockResolvedValue({ registry, usage: { items: 2, strings: 0 } });
    const res = await app().request('/languages/vi?confirm=true', { method: 'DELETE' });
    expect(await res.json()).toEqual({ data: registry, meta: { usage: { items: 2, strings: 0 } } });
    expect(service.removeLanguage).toHaveBeenCalledWith({}, 'site-a', 'vi', { confirm: true });
  });
});
