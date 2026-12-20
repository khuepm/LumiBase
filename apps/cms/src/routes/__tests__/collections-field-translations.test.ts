import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../env';

/**
 * QA 2026-12-19, LM-09: per-language field labels were dropped. Studio sends
 * `translations` with the field, but the field input schema did not list the
 * key, so zod stripped it and the stored value stayed `{}`. The route must
 * hand `translations` to the service unchanged, as it already does for a
 * collection.
 */

const upsertField = vi.fn();

vi.mock('../schema-permissions', () => ({
  requireSchemaPermission: async () => null,
}));

vi.mock('../../services/schema-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/schema-service')>();
  return {
    ...actual,
    SchemaService: class {
      upsertField = upsertField;
    },
  };
});

const { collectionsRouter, fieldInputSchema } = await import('../collections');

function app() {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('siteId' as never, 'site_1' as never);
    c.set('db' as never, {} as never);
    c.set('runtime' as never, { cache: {}, queue: { enqueue: vi.fn() } } as never);
    await next();
  });
  a.route('/collections', collectionsRouter);
  return a;
}

const translations = { vi: { label: 'Tiêu đề', note: 'Tên bài viết' }, fr: { label: 'Titre' } };

beforeEach(() => {
  vi.clearAllMocks();
  upsertField.mockImplementation(async (_collection: string, input: unknown) => input);
});

describe('field translations', () => {
  it('PUT /collections/:name/fields/:field passes translations to the service', async () => {
    const res = await app().request('/collections/posts/fields/title', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'string', interface: 'input', label: 'Title', translations }),
    });
    expect(res.status).toBe(200);
    expect(upsertField).toHaveBeenCalledWith('posts', expect.objectContaining({ translations }));
  });

  it('the field input schema keeps translations (used by POST and schema apply too)', () => {
    const parsed = fieldInputSchema.parse({ name: 'title', type: 'string', interface: 'input', translations });
    expect(parsed.translations).toEqual(translations);
  });

  it('rejects translations that are not an object', () => {
    const parsed = fieldInputSchema.safeParse({ name: 'title', type: 'string', interface: 'input', translations: 'vi' });
    expect(parsed.success).toBe(false);
  });
});
