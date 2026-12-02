import { beforeEach, describe, expect, it } from 'vitest';
import { defineCommentsElement, mountComments, saveSession } from '../index';

/** `<lumi-comments>` (#725): renders the thread safely and posts through the Portal API. */

type Handler = (url: URL, init: RequestInit) => { status: number; body?: unknown };
function fakeFetch(handler: Handler) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const { status, body } = handler(url, init);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fn, calls };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const shadow = (host: Element) => (host as HTMLElement).shadowRoot!;
const THREAD = [
  { id: 'c1', parentId: null, authorName: '<b>Alice</b>', body: '<img src=x onerror=alert(1)>', createdAt: '2026-12-01T00:00:00Z', editedAt: null, mine: false },
  { id: 'c2', parentId: 'c1', authorName: 'Bob', body: 'Reply', createdAt: '2026-12-01T01:00:00Z', editedAt: null, mine: false },
  { id: 'c3', parentId: null, authorName: 'Me', body: 'Mine', createdAt: '2026-12-01T02:00:00Z', editedAt: null, status: 'pending', mine: true },
];

beforeEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('mountComments', () => {
  it('renders the thread as text, replies nested, own held comments labelled', async () => {
    const { fn, calls } = fakeFetch(() => ({ status: 200, body: { data: THREAD } }));
    const host = document.createElement('div');
    document.body.append(host);
    mountComments(host, { url: 'https://cms.test', siteId: 's1', collection: 'posts', itemId: 'p1', fetcher: fn });
    await flush();
    const root = shadow(host);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[data-comment="c1"] .lumi-comment-body')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(root.querySelector('[data-comment="c2"]')!.hasAttribute('data-reply')).toBe(true);
    expect(root.querySelector('[data-comment="c3"]')!.textContent).toContain('Awaiting approval');
    expect(root.querySelector('[data-comment="c3"] [data-action="delete"]')).not.toBeNull();
    expect(calls[0]!.url.pathname).toBe('/api/v1/portal/comments');
    expect(calls[0]!.url.searchParams.get('item')).toBe('p1');
    // Signed out: a name field is offered (the server decides whether `open` allows it).
    expect(root.querySelector('input[name="name"]')).not.toBeNull();
  });

  it('posts a reply with the member session and says when it is held', async () => {
    saveSession('s1', { token: 'tok' });
    let posted: Record<string, unknown> | null = null;
    const { fn, calls } = fakeFetch((url, init) => {
      if (init.method === 'POST') {
        posted = JSON.parse(String(init.body));
        return { status: 201, body: { data: { ...THREAD[2], id: 'c4' } } };
      }
      return { status: 200, body: { data: THREAD } };
    });
    const host = document.createElement('div');
    document.body.append(host);
    mountComments(host, { url: 'https://cms.test', siteId: 's1', collection: 'posts', itemId: 'p1', fetcher: fn });
    await flush();
    const root = shadow(host);
    expect(root.querySelector('input[name="name"]')).toBeNull();
    (root.querySelector('[data-comment="c1"] [data-action="reply"]') as HTMLButtonElement).click();
    (root.querySelector('textarea') as HTMLTextAreaElement).value = 'Agreed';
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    await flush();
    expect(posted).toEqual({ collection: 'posts', itemId: 'p1', body: 'Agreed', parentId: 'c1' });
    const post = calls.find((c) => c.init.method === 'POST')!;
    expect((post.init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(root.querySelector('[role="status"]')!.textContent).toContain('once it is approved');
  });

  it('renders nothing when comments are closed or options are missing', async () => {
    const { fn } = fakeFetch(() => ({ status: 404, body: { errors: [{ code: 'COMMENTS_DISABLED', message: 'closed' }] } }));
    const host = document.createElement('div');
    document.body.append(host);
    mountComments(host, { url: 'https://cms.test', siteId: 's1', collection: 'posts', itemId: 'p1', fetcher: fn });
    await flush();
    expect(shadow(host).querySelector('.lumi-comments')!.childElementCount).toBe(0);
    expect(mountComments(host, { url: 'javascript:alert(1)', siteId: 's1', collection: 'posts', itemId: 'p1' })).toBeTruthy();
  });

  it('defines <lumi-comments> from attributes', () => {
    defineCommentsElement();
    expect(customElements.get('lumi-comments')).toBeTruthy();
  });
});
