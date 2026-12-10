import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  editorJsonToRichText,
  richTextToEditorJson,
  sanitizeRichTextDocument,
  type RichTextBlock,
  type RichTextDocument,
  type RichTextInline,
} from '../../richtext/index';
import {
  COEDIT_FRAGMENT,
  checkFragmentShape,
  createCoEditDoc,
  decodeUpdateBase64,
  encodeUpdateBase64,
  formatCoEditDocKey,
  parseCoEditDocKey,
  richTextToYDoc,
  yDocToRichText,
} from '../index';

const doc = (...content: RichTextBlock[]): RichTextDocument => ({ type: 'doc', version: 1, content });

const p = (...content: RichTextInline[]): RichTextBlock => ({ type: 'paragraph', content });
const t = (text: string, marks?: string[]): RichTextInline =>
  (marks ? { type: 'text', text, marks } : { type: 'text', text }) as RichTextInline;

const KITCHEN_SINK = doc(
  { type: 'heading', level: 2, content: [t('Title')] },
  p(t('Plain, '), t('bold', ['bold']), t(' both', ['bold', 'italic']), t(' code', ['code']),
    { type: 'link', href: 'https://example.com/a?b=1', content: [t('a link')] },
    { type: 'break' }, t('after break')),
  { type: 'quote', content: [p(t('Quoted'))] },
  { type: 'list', ordered: false, items: [[p(t('one'))], [p(t('two')), { type: 'list', ordered: true, start: 3, items: [[p(t('nested'))]] }]] },
  { type: 'code', language: 'ts', text: 'const a = 1;\nconst b = 2;' },
  { type: 'rule' },
  {
    type: 'table',
    caption: 'Cap',
    align: ['left', null],
    rows: [{ header: true, cells: [[p(t('h1'))], [p(t('h2'))]] }, { cells: [[p(t('a'))], [p(t('b'))]] }],
  },
  { type: 'custom', name: 'callout', data: { tone: 'info', items: [1, 2] } },
);

/** What the editor itself stores for `value`: the baseline a co-edited field must match. */
const viaEditor = (value: RichTextDocument) => editorJsonToRichText(richTextToEditorJson(value));
/** Through Yjs and a binary update, as a document travels between server and Studio. */
const viaYjs = (value: RichTextDocument) => {
  const remote = new Y.Doc();
  Y.applyUpdate(remote, decodeUpdateBase64(encodeUpdateBase64(Y.encodeStateAsUpdate(richTextToYDoc(value))))!);
  return yDocToRichText(remote);
};

const MARKS = ['bold', 'italic', 'underline', 'strike', 'code'] as const;
const textArb = fc.stringMatching(/^[a-zA-Z0-9 ,.!?é]{1,12}$/);
const inlineArb: fc.Arbitrary<RichTextInline> = fc.record({
  text: textArb,
  marks: fc.subarray([...MARKS], { maxLength: 2 }),
}).map(({ text, marks }) => (marks.length ? { type: 'text', text, marks } : { type: 'text', text }) as RichTextInline);
const paragraphArb = fc.array(inlineArb, { minLength: 1, maxLength: 4 })
  .map((content) => ({ type: 'paragraph', content }) as RichTextBlock);
const blockArb: fc.Arbitrary<RichTextBlock> = fc.oneof(
  paragraphArb,
  fc.record({ level: fc.integer({ min: 1, max: 6 }), content: fc.array(inlineArb, { minLength: 1, maxLength: 2 }) })
    .map(({ level, content }) => ({ type: 'heading', level, content }) as RichTextBlock),
  fc.record({ ordered: fc.boolean(), items: fc.array(paragraphArb, { minLength: 1, maxLength: 2 }) })
    .map(({ ordered, items }) => ({ type: 'list', ordered, items: items.map((item) => [item]) }) as RichTextBlock),
  fc.array(paragraphArb, { minLength: 1, maxLength: 2 }).map((content) => ({ type: 'quote', content }) as RichTextBlock),
);
const docArb = fc.array(blockArb, { minLength: 0, maxLength: 5 }).map((content) => sanitizeRichTextDocument(doc(...content)).doc);

describe('doc keys', () => {
  it('round-trips and refuses malformed keys', () => {
    const key = { collection: 'posts', itemId: 'abc_123', field: 'body', version: null, locale: 'vi' };
    expect(formatCoEditDocKey(key)).toBe('posts/abc_123/~/body/vi');
    expect(parseCoEditDocKey(formatCoEditDocKey(key))).toEqual(key);
    expect(parseCoEditDocKey(formatCoEditDocKey({ ...key, version: 'draft-2', locale: null }))).toEqual({
      ...key, version: 'draft-2', locale: null,
    });
    // nanoid ids may start with `-` or `_`.
    for (const itemId of ['-Xy3', '_k9']) {
      expect(parseCoEditDocKey(`posts/${itemId}/~/body/~`)).toMatchObject({ itemId });
    }
    for (const bad of ['posts/a/~/body', 'posts/a/~/body/vi/x', '../a/~/b/~', 'posts/.a/~/b/~', 'posts//~/b/~', 42, null]) {
      expect(parseCoEditDocKey(bad)).toBeNull();
    }
  });
});

describe('rich text ⇄ Yjs (#854 CE2)', () => {
  it('is lossless for the kitchen sink', () => {
    expect(viaYjs(KITCHEN_SINK)).toEqual(viaEditor(KITCHEN_SINK));
    expect(viaYjs(KITCHEN_SINK)).toEqual(sanitizeRichTextDocument(KITCHEN_SINK).doc);
  });

  it('maps null and empty documents to an empty document', () => {
    expect(viaYjs(doc())).toEqual(viaEditor(doc()));
    expect(yDocToRichText(richTextToYDoc(null))).toEqual(viaEditor(doc()));
  });

  it('is lossless for generated documents (property)', () => {
    fc.assert(fc.property(docArb, (value) => {
      expect(viaYjs(value)).toEqual(viaEditor(value));
    }), { numRuns: 200 });
  });

  // Two collaborators start from the same seed, edit concurrently, and only
  // exchange updates afterwards, in random order and with duplicates. Both
  // must project to the same stored value.
  const opArb = fc.record({
    who: fc.constantFrom(0, 1),
    kind: fc.constantFrom('insert', 'delete', 'format', 'paragraph'),
    block: fc.nat(),
    at: fc.nat(),
    len: fc.integer({ min: 1, max: 4 }),
    text: textArb,
    mark: fc.constantFrom(...MARKS),
  });
  const convergence = fc.property(docArb, fc.array(opArb, { maxLength: 25 }), fc.boolean(), (seed, ops, reverse) => {
    const origin = richTextToYDoc(seed);
    const peers = [createCoEditDoc(), createCoEditDoc()];
    for (const peer of peers) Y.applyUpdate(peer, Y.encodeStateAsUpdate(origin));
    const outbox: Uint8Array[][] = [[], []];
    peers.forEach((peer, i) => peer.on('update', (update: Uint8Array) => outbox[i]!.push(update)));

    for (const op of ops) {
      const fragment = peers[op.who]!.getXmlFragment(COEDIT_FRAGMENT);
      const blocks = fragment.toArray().filter((n): n is Y.XmlElement => n instanceof Y.XmlElement && n.nodeName === 'paragraph');
      if (op.kind === 'paragraph' || blocks.length === 0) {
        const p = new Y.XmlElement('paragraph');
        p.insert(0, [new Y.XmlText(op.text)]);
        fragment.insert(Math.min(op.at, fragment.length), [p]);
        continue;
      }
      const block = blocks[op.block % blocks.length]!;
      let text = block.toArray().find((n): n is Y.XmlText => n instanceof Y.XmlText);
      if (!text) {
        text = new Y.XmlText();
        block.insert(0, [text]);
      }
      const at = op.at % (text.length + 1);
      if (op.kind === 'insert') text.insert(at, op.text);
      else if (op.kind === 'delete' && text.length > at) text.delete(at, Math.min(op.len, text.length - at));
      else if (op.kind === 'format' && text.length > at) text.format(at, Math.min(op.len, text.length - at), { [op.mark]: {} });
    }

    const deliver = (from: number, to: number) => {
      const updates = reverse ? [...outbox[from]!].reverse() : outbox[from]!;
      for (const update of [...updates, ...updates]) Y.applyUpdate(peers[to]!, update);
    };
    deliver(0, 1);
    deliver(1, 0);
    expect(yDocToRichText(peers[0]!)).toEqual(yDocToRichText(peers[1]!));
    expect(Y.encodeStateVector(peers[0]!)).toEqual(Y.encodeStateVector(peers[1]!));
    // A replica that took both sides at once (the server materialising the
    // op-log) agrees with the peers.
    const server = createCoEditDoc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(origin));
    for (const update of [...outbox[1]!, ...outbox[0]!]) Y.applyUpdate(server, update);
    expect(yDocToRichText(server)).toEqual(yDocToRichText(peers[0]!));
  });

  it('converges for concurrent edits in any delivery order (property)', () => {
    fc.assert(convergence, { numRuns: 150 });
  });

  // Regression: this seed used to fail (Yjs' remote formatting cleanup, see
  // `createCoEditDoc`). Pinned so it runs on every build, not only when the
  // random seed happens to hit it.
  it('converges for the pinned counterexample seed -1877928536', () => {
    fc.assert(convergence, { numRuns: 150, seed: -1877928536 });
  });

  // The shrunk counterexample, spelled out: in a `code` run "aa,", peer B
  // deletes the first character while peer A deletes the last two; B then
  // types "0" inside the run. Receiving B's delete empties the run on A.
  it('keeps a mark on text typed into a run a concurrent delete emptied', () => {
    const run = (makeDoc: () => Y.Doc) => {
      const origin = richTextToYDoc(doc(p(t('aa,', ['code']))));
      const [a, b] = [makeDoc(), makeDoc()];
      for (const peer of [a, b]) Y.applyUpdate(peer, Y.encodeStateAsUpdate(origin));
      const sent: Array<[Y.Doc, Uint8Array]> = [];
      for (const peer of [a, b]) peer.on('update', (u: Uint8Array) => sent.push([peer, u]));
      const text = (peer: Y.Doc) => (peer.getXmlFragment(COEDIT_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text(b).delete(0, 1);
      text(a).delete(1, 2);
      text(b).insert(1, '0');
      // A → B first, then B → A: what each holds once both sides' edits are exchanged.
      for (const [from, u] of sent.filter(([from]) => from === a)) Y.applyUpdate(b, u);
      for (const [from, u] of sent.filter(([from]) => from === b)) Y.applyUpdate(a, u);
      return [yDocToRichText(a), yDocToRichText(b)] as const;
    };
    // Positive control: a plain `Y.Doc` replica drops the mark on A only.
    const [plainA, plainB] = run(() => new Y.Doc());
    expect(plainA).not.toEqual(plainB);
    const [a, b] = run(() => createCoEditDoc());
    expect(a).toEqual(b);
    expect(a).toEqual(doc(p(t('0', ['code']))));
  });
});

describe('checkFragmentShape (#854 hardening)', () => {
  const limits = { maxDepth: 64, maxNodes: 20_000 };

  it('accepts ordinary documents', () => {
    const ydoc = richTextToYDoc(doc(p(t('one')), p(t('two', ['bold']))));
    expect(checkFragmentShape(ydoc.getXmlFragment(COEDIT_FRAGMENT), limits)).toEqual({ ok: true });
  });

  it('refuses nesting past the limit without recursing (no stack overflow at any depth)', () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment(COEDIT_FRAGMENT);
    fragment.insert(0, [new Y.XmlElement('blockquote')]);
    let el = fragment.get(0) as Y.XmlElement;
    for (let i = 0; i < 5_000; i++) {
      el.insert(0, [new Y.XmlElement('blockquote')]);
      el = el.get(0) as Y.XmlElement;
    }
    expect(checkFragmentShape(fragment, limits)).toEqual({ ok: false, reason: 'depth' });
    expect(checkFragmentShape(fragment, { maxDepth: 10_000, maxNodes: 1_000_000 })).toEqual({ ok: true });
  }, 30_000); // 5,000 nested inserts: slow on a loaded CI runner, not stuck.

  it('refuses more nodes than the limit, hooks included in the walk', () => {
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment(COEDIT_FRAGMENT);
    ydoc.transact(() => {
      fragment.insert(0, [new Y.XmlHook('h') as unknown as Y.XmlElement]);
      for (let i = 0; i < 30; i++) fragment.insert(fragment.length, [new Y.XmlElement('hardBreak')]);
    });
    expect(checkFragmentShape(fragment, { maxDepth: 64, maxNodes: 20 })).toEqual({ ok: false, reason: 'nodes' });
  });
});
