// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import axe from 'axe-core';
import { LumiError } from '@lumibase/sdk';
import type { RichTextBlock, RichTextDocument } from '@lumibase/contracts/richtext';
import RichTextEditor, { buildExtensions } from '../rich-text-editor';
import { editorJsonToRichText, richTextToEditorJson, type PmNode } from '../convert';

vi.mock('@/modules/files/media-picker', () => ({ useMediaPicker: () => undefined }));

const SECRET = 'internal policy rule P42 denied user U9';

const api = {
  filesGet: vi.fn(),
  itemDetail: vi.fn(),
  getCollection: vi.fn(),
  rawFetch: vi.fn(),
};

vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    files: { get: api.filesGet },
    items: (collection: string) => ({ detail: (id: string) => api.itemDetail(collection, id) }),
    schema: { getCollection: api.getCollection },
    rawFetch: api.rawFetch,
  }),
}));

const deny = (status: number) => new LumiError(status, { errors: [{ code: 'X', message: SECRET }] });

const embed = (kind: 'file' | 'item', id: string, collection?: string, alt?: string): RichTextBlock => ({
  type: 'embed',
  ref: { kind, id, ...(collection ? { collection } : {}) },
  ...(alt ? { alt } : {}),
});
const doc = (...content: RichTextBlock[]): RichTextDocument => ({ type: 'doc', version: 1, content });

beforeEach(() => {
  api.filesGet.mockImplementation(async (id: string) => {
    if (id === 'cat') return { data: { id, mime: 'image/png', filesize: 10, version: 3, filenameDownload: 'cat.png', metadata: {} } };
    if (id === 'hero') return { data: { id, mime: 'image/jpeg', filesize: 10, version: 1, filenameDownload: 'hero.jpg', metadata: {} } };
    if (id === 'secret') throw deny(403);
    throw deny(404);
  });
  api.itemDetail.mockImplementation(async (collection: string, id: string) => {
    if (id === 'p1') return { data: { id, status: 'published', data: { title: 'Hello world', cover: 'hero' } } };
    if (id === 'locked') throw deny(403);
    throw deny(404);
  });
  api.getCollection.mockResolvedValue({ data: { fields: [{ name: 'title', type: 'string', interface: 'input' }, { name: 'cover', type: 'uuid', interface: 'file' }] } });
  // jsdom's Blob cannot back an undici Response, so return the Response shape the loader uses.
  api.rawFetch.mockImplementation(async () => ({ ok: true, blob: async () => new Blob(['png'], { type: 'image/png' }) }));
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview-${++n}`);
  URL.revokeObjectURL = vi.fn();
});

const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  for (const e of editors.splice(0)) e.destroy();
  vi.clearAllMocks();
});

function headless(value: RichTextDocument) {
  const editor = new Editor({ extensions: buildExtensions({}), content: richTextToEditorJson(value) });
  editors.push(editor);
  return editor;
}

const cards = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>('[data-ref-kind]')];

describe('embedded card previews (#1367)', () => {
  it('shows title, status and thumbnail for an item and an asset', async () => {
    render(<RichTextEditor value={doc(embed('item', 'p1', 'posts'), embed('file', 'cat', undefined, 'A cat'))} onChange={() => undefined} label="Body" />);
    const item = await screen.findByRole('img', { name: 'Embedded item: Hello world (posts · Status: published)' });
    expect(item.textContent).toContain('Hello world');
    expect(item.textContent).toContain('Status: published');
    expect(item.querySelector('img')?.getAttribute('src')).toMatch(/^blob:preview-/);
    const file = await screen.findByRole('img', { name: 'Embedded file: cat.png (image/png) — A cat' });
    expect(file.querySelector('img')).not.toBeNull();
    // Thumbnails go through the API client, version-pinned.
    expect(api.rawFetch).toHaveBeenCalledWith('/api/v1/files/cat/content?v=3');
    expect(api.rawFetch).toHaveBeenCalledWith('/api/v1/files/hero/content?v=1');
  });

  it('403: a no-access placeholder that shows only the reference, never the error', async () => {
    render(<RichTextEditor value={doc(embed('item', 'locked', 'posts'), embed('file', 'secret'))} onChange={() => undefined} label="Body" />);
    await screen.findByRole('img', { name: 'Embedded item posts/locked: you do not have access' });
    await screen.findByRole('img', { name: 'Embedded file secret: you do not have access' });
    const editorEl = document.querySelector('.ProseMirror')!;
    expect(editorEl.textContent).toContain('You do not have access to this content.');
    expect(editorEl.innerHTML).not.toContain(SECRET);
    expect(editorEl.querySelectorAll('img[src]').length).toBe(0);
    expect(api.rawFetch).not.toHaveBeenCalled();
  });

  it('cards in every state pass axe', async () => {
    const { container } = render(
      <RichTextEditor value={doc(embed('item', 'p1', 'posts'), embed('item', 'locked', 'posts'), embed('file', 'gone'))} onChange={() => undefined} label="Body" />,
    );
    await waitFor(() => expect(cards().map((c) => c.getAttribute('data-preview'))).toEqual(['ready', 'forbidden', 'missing']));
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  });

  it('404: a deleted target shows a not-found placeholder and keeps the document intact', async () => {
    const value = doc(embed('item', 'gone', 'posts'), embed('file', 'gone-file', undefined, 'Old'));
    const onChange = vi.fn();
    render(<RichTextEditor value={value} onChange={onChange} label="Body" />);
    await screen.findByRole('img', { name: 'Embedded item posts/gone: not found, it may have been deleted' });
    await screen.findByRole('img', { name: 'Embedded file gone-file: not found, it may have been deleted — Old' });
    expect(document.querySelector('.ProseMirror')!.innerHTML).not.toContain(SECRET);
    // Whatever the editor reports, the embeds are still the stored references.
    for (const [next] of onChange.mock.calls) expect(next).toEqual(value);
  });

  it('other failures degrade to "preview unavailable"', async () => {
    api.filesGet.mockRejectedValueOnce(new Error('network down'));
    render(<RichTextEditor value={doc(embed('file', 'cat'))} onChange={() => undefined} label="Body" />);
    await screen.findByRole('img', { name: 'Embedded file cat: preview unavailable' });
  });

  it('caches per editor: one request for a repeated reference, and object URLs are revoked on destroy', async () => {
    const e = headless(doc(embed('file', 'cat'), embed('file', 'cat'), embed('item', 'p1', 'posts')));
    await waitFor(() => expect(cards(e.view.dom).every((c) => c.getAttribute('data-preview') === 'ready')).toBe(true));
    expect(api.filesGet).toHaveBeenCalledTimes(2); // 'cat' once + the item's cover 'hero' once
    expect(api.itemDetail).toHaveBeenCalledTimes(1);
    e.destroy();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('stored format is unchanged: round trip and copy HTML are the same as before', async () => {
    const value = doc(
      embed('item', 'p1', 'posts'),
      { type: 'paragraph', content: [{ type: 'text', text: 'see ' }, { type: 'embed', ref: { kind: 'file', id: 'cat' }, alt: 'inline' }] },
    );
    const e = headless(value);
    await waitFor(() => expect(cards(e.view.dom).every((c) => c.getAttribute('data-preview') === 'ready')).toBe(true));
    expect(editorJsonToRichText(e.getJSON() as PmNode)).toEqual(value);
    const html = e.getHTML();
    expect(html).toContain('data-ref-collection="posts"');
    expect(html).toContain('Item: posts/p1');
    expect(html).not.toContain('Hello world');
    expect(html).not.toContain('blob:');
  });

  it('keyboard: the card stays an atom — select, Backspace deletes, undo restores', async () => {
    const value = doc({ type: 'paragraph', content: [{ type: 'text', text: 'before' }] }, embed('item', 'p1', 'posts'));
    const e = headless(value);
    await waitFor(() => expect(cards(e.view.dom)[0]?.getAttribute('data-preview')).toBe('ready'));
    const pos = e.state.doc.child(0).nodeSize;
    e.commands.setNodeSelection(pos);
    expect(e.state.selection.toJSON()).toMatchObject({ type: 'node', anchor: pos });
    expect(cards(e.view.dom)[0]!.classList.contains('ProseMirror-selectednode')).toBe(true);
    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    e.view.someProp('handleKeyDown', (f) => f(e.view, event));
    expect(editorJsonToRichText(e.getJSON() as PmNode).content).toEqual([value.content[0]]);
    e.commands.undo();
    expect(editorJsonToRichText(e.getJSON() as PmNode)).toEqual(value);
    // The restored card gets its preview again from the cache, without a new request.
    await waitFor(() => expect(cards(e.view.dom)[0]?.getAttribute('data-preview')).toBe('ready'));
    expect(api.itemDetail).toHaveBeenCalledTimes(1);
  });

  it('changing the reference reloads the preview', async () => {
    const e = headless(doc(embed('file', 'cat')));
    await waitFor(() => expect(cards(e.view.dom)[0]?.getAttribute('data-preview')).toBe('ready'));
    e.commands.setNodeSelection(0);
    e.commands.updateAttributes('lbEmbed', { id: 'secret' });
    await waitFor(() => expect(cards(e.view.dom)[0]?.getAttribute('data-preview')).toBe('forbidden'));
    expect(cards(e.view.dom)[0]!.getAttribute('data-ref-id')).toBe('secret');
  });
});
