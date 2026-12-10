import { describe, expect, it, vi } from 'vitest';
import { createLumiClient, legacyRest } from '@lumibase/sdk';

/**
 * Studio's co-editing transport goes through the typed SDK commands (#854), on
 * `getApiClient()`. The client is built as Studio builds it (`.with(legacyRest())`,
 * whose `request` takes a path), so running a command through `request` fails here.
 */

const calls: Array<{ url: string; init: RequestInit }> = [];
const client = createLumiClient({
  url: 'https://cms.test',
  token: 't',
  siteId: 'site1',
  fetcher: (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ data: { ok: url } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch,
}).with(legacyRest());
const rawRequest = vi.spyOn(client, 'rawRequest');
vi.mock('@/lib/api', () => ({ getApiClient: () => client }));

const { coEditTransport } = await import('../api');

describe('coEditTransport', () => {
  it('calls every co-editing route through the SDK client', async () => {
    await coEditTransport.getState('posts/i/~/body/~', 'AQI=');
    await coEditTransport.postUpdate({ doc: 'posts/i/~/body/~', generation: 2, updateId: 'u1', update: 'AA==' }, 's7');
    await coEditTransport.checkpoint('posts/i/~/body/~');
    await coEditTransport.reset('posts/i/~/body/~');
    expect(calls.map((c) => `${c.init.method ?? 'GET'} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/v1/coedit/state',
      'POST /api/v1/coedit/updates',
      'POST /api/v1/coedit/checkpoint',
      'POST /api/v1/coedit/reset',
    ]);
    expect(new URL(calls[0]!.url).searchParams.get('sv')).toBe('AQI=');
    expect(new Headers(calls[1]!.init.headers).get('x-lumi-realtime-session')).toBe('s7');
    expect(rawRequest).toHaveBeenCalledTimes(4);
  });
});
