import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv } from '../../env';

/**
 * Final review: `decide-bulk` approves up to 200 suggestions by filter without
 * showing their text (also by API key). Such approvals must not turn raw
 * machine output into a fuzzy translation-memory candidate, so the bulk route
 * marks its decisions as bulk; the single-suggestion route does not.
 */
const decideSuggestion = vi.fn();
vi.mock('../../services/locale-generation-service', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    decideSuggestion: (...args: unknown[]) => decideSuggestion(...args),
    pendingSuggestionIds: async () => ['s1', 's2'],
  };
});

vi.mock('../../services/item-service-factory', () => ({
  itemServiceForRequest: () => ({ detail: async () => null, patch: async () => undefined }),
}));

const { localeGenerationRouter } = await import('../locale-generation');

function app() {
  const root = new Hono<AppEnv>();
  root.use('*', async (c, next) => {
    c.set('siteId', 'site_x');
    c.set('db', {} as never);
    await next();
  });
  root.route('/', localeGenerationRouter);
  return root;
}
const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('bulk suggestion review is marked as bulk', () => {
  beforeEach(() => {
    decideSuggestion.mockReset();
    decideSuggestion.mockImplementation(async (_db: unknown, _site: string, id: string) => ({ id, status: 'approved' }));
  });

  it('decide-bulk approves by filter with { bulk: true }', async () => {
    const res = await app().request('/suggestions/decide-bulk', post({ decision: 'approve', locale: 'ja' }));
    expect(res.status).toBe(200);
    expect(decideSuggestion).toHaveBeenCalledTimes(2);
    for (const call of decideSuggestion.mock.calls) expect(call[6]).toEqual({ bulk: true });
  });

  it('decide-bulk with explicit ids is still bulk (no text was shown)', async () => {
    await app().request('/suggestions/decide-bulk', post({ decision: 'approve', locale: 'ja', ids: ['a'] }));
    expect(decideSuggestion).toHaveBeenCalledTimes(1);
    expect(decideSuggestion.mock.calls[0]![6]).toEqual({ bulk: true });
  });

  it('the single-suggestion route is an individual review', async () => {
    const res = await app().request('/suggestions/s9/decide', post({ decision: 'approve' }));
    expect(res.status).toBe(200);
    expect(decideSuggestion.mock.calls[0]![6]).toBeUndefined();
  });
});
