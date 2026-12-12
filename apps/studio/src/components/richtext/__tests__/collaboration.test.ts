// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { richTextToYDoc, yDocToRichText } from '@lumibase/contracts/coedit';
import { editorJsonToRichText, type RichTextDocument } from '@lumibase/contracts/richtext';
import { buildExtensions } from '../rich-text-editor';
import type { PmNode } from '../convert';

/**
 * The TipTap Collaboration binding (y-prosemirror) and the CMS read and write
 * the same Yjs encoding (#854): a document the server seeds shows up intact in
 * the editor, and what the editor writes projects back to what the editor
 * itself would have saved.
 */

const SEED: RichTextDocument = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'heading', level: 2, content: [{ type: 'text', text: 'Title' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Plain ' }, { type: 'text', text: 'bold', marks: ['bold'] }, { type: 'link', href: 'https://example.com/', content: [{ type: 'text', text: 'link' }] }] },
    { type: 'list', ordered: true, start: 2, items: [[{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }]] },
    { type: 'quote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'q' }] }] },
    { type: 'code', language: 'ts', text: 'let a = 1;' },
  ],
};

const editors: Editor[] = [];
function editorFor(ydoc: Y.Doc) {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: buildExtensions({}, { ydoc, awareness: new Awareness(ydoc), user: { name: 'T', color: '#000000' } }),
  });
  editors.push(editor);
  return editor;
}
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

describe('co-editing binding ⇄ server projection (#854)', () => {
  it('renders a server-seeded document unchanged', () => {
    const editor = editorFor(richTextToYDoc(SEED));
    expect(editorJsonToRichText(editor.getJSON() as PmNode)).toEqual(SEED);
  });

  it('projects editor edits exactly as the editor would save them, and two editors converge', () => {
    const server = richTextToYDoc(SEED);
    const a = new Y.Doc();
    const b = new Y.Doc();
    Y.applyUpdate(a, Y.encodeStateAsUpdate(server));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(server));
    a.on('update', (u: Uint8Array, origin: unknown) => { if (origin !== 'net') { Y.applyUpdate(server, u); Y.applyUpdate(b, u, 'net'); } });
    b.on('update', (u: Uint8Array, origin: unknown) => { if (origin !== 'net') { Y.applyUpdate(server, u); Y.applyUpdate(a, u, 'net'); } });
    const ea = editorFor(a);
    const eb = editorFor(b);

    ea.chain().setTextSelection(3).insertContent('X').run();
    eb.chain().setTextSelection(1).insertContent('Y').run();
    eb.chain().focus('end').insertContent({ type: 'paragraph', content: [{ type: 'text', text: 'new', marks: [{ type: 'italic' }] }] }).run();

    const fromEditor = editorJsonToRichText(ea.getJSON() as PmNode);
    expect(editorJsonToRichText(eb.getJSON() as PmNode)).toEqual(fromEditor);
    expect(yDocToRichText(server)).toEqual(fromEditor);
    expect(JSON.stringify(fromEditor)).toContain('YTiXtle');
  });
});
