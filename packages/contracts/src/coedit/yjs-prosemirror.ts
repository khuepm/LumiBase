import * as Y from 'yjs';
import {
  editorJsonToRichText,
  richTextToEditorJson,
  type PmMark,
  type PmNode,
  type RichTextDocument,
} from '../richtext/index';

/**
 * Rich text ⇄ Yjs (#854 CE2).
 *
 * A co-edited field is a `Y.XmlFragment` named {@link COEDIT_FRAGMENT} — the
 * name TipTap's Collaboration extension binds to by default. The encoding is
 * the one `y-prosemirror` (TipTap's `@tiptap/y-tiptap`) uses, so the server can
 * seed a document Studio binds to directly, and fold what Studio wrote back
 * into the portable `RichTextDocument`:
 *
 *  - a node is a `Y.XmlElement` named after its type, with every non-null attr
 *    as an attribute;
 *  - consecutive text nodes are one `Y.XmlText`; each run's marks are format
 *    attributes `{ [markType]: markAttrs }`;
 *  - the fragment holds the children of the `doc` node.
 *
 * ProseMirror JSON is the intermediate form; `richTextToEditorJson` /
 * `editorJsonToRichText` (shared with the editor) do the rest, so the stored
 * value goes through the same sanitiser as a normal save.
 */

export const COEDIT_FRAGMENT = 'default';

type Attrs = Record<string, unknown>;

function cleanAttrs(attrs: Attrs | undefined): Attrs {
  const out: Attrs = {};
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value !== null && value !== undefined && key !== 'ychange') out[key] = value;
  }
  return out;
}

function markAttributes(marks: readonly PmMark[] | undefined): Attrs | undefined {
  if (!marks?.length) return undefined;
  const out: Attrs = {};
  for (const mark of marks) out[mark.type] = cleanAttrs(mark.attrs);
  return out;
}

function toYNodes(nodes: readonly PmNode[]): Array<Y.XmlElement | Y.XmlText> {
  const out: Array<Y.XmlElement | Y.XmlText> = [];
  let text: Array<{ insert: string; attributes?: Attrs }> | null = null;
  const flush = () => {
    if (!text) return;
    const yText = new Y.XmlText();
    yText.applyDelta(text);
    out.push(yText);
    text = null;
  };
  for (const node of nodes) {
    if (node.type === 'text') {
      if (!node.text) continue;
      text ??= [];
      const attributes = markAttributes(node.marks);
      text.push(attributes ? { insert: node.text, attributes } : { insert: node.text });
      continue;
    }
    flush();
    const element = new Y.XmlElement(node.type);
    for (const [key, value] of Object.entries(cleanAttrs(node.attrs as Attrs | undefined))) {
      element.setAttribute(key, value as string);
    }
    const children = toYNodes(node.content ?? []);
    if (children.length) element.insert(0, children);
    out.push(element);
  }
  flush();
  return out;
}

function fromYNodes(children: ReadonlyArray<Y.XmlElement | Y.XmlText | Y.XmlHook>): PmNode[] {
  const out: PmNode[] = [];
  for (const child of children) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta() as Array<{ insert: unknown; attributes?: Record<string, Attrs> }>) {
        if (typeof op.insert !== 'string' || !op.insert) continue;
        const node: PmNode = { type: 'text', text: op.insert };
        if (op.attributes && Object.keys(op.attributes).length) {
          node.marks = Object.entries(op.attributes).map(([type, attrs]) => {
            // y-prosemirror suffixes overlapping marks of one type with `--hash`.
            const name = type.split('--')[0]!;
            const clean = cleanAttrs(attrs && typeof attrs === 'object' ? attrs : undefined);
            return Object.keys(clean).length ? { type: name, attrs: clean } : { type: name };
          });
        }
        out.push(node);
      }
    } else if (child instanceof Y.XmlElement) {
      const node: PmNode = { type: child.nodeName };
      const attrs = cleanAttrs(child.getAttributes() as Attrs);
      if (Object.keys(attrs).length) node.attrs = attrs;
      const content = fromYNodes(child.toArray() as Array<Y.XmlElement | Y.XmlText>);
      if (content.length) node.content = content;
      out.push(node);
    }
  }
  return out;
}

/**
 * Whether the fragment stays within `maxDepth` element nesting and `maxNodes`
 * elements + text nodes. Iterative, so a hostile document cannot overflow the
 * stack here; the projection ({@link yDocToRichText}) recurses and is only
 * safe on documents that pass this check.
 */
export function checkFragmentShape(
  fragment: Y.XmlFragment,
  limits: { readonly maxDepth: number; readonly maxNodes: number },
): { ok: true } | { ok: false; reason: 'depth' | 'nodes' } {
  const stack: Array<{ node: Y.XmlFragment | Y.XmlElement; depth: number }> = [{ node: fragment, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    // `toArray()`, not `firstChild`/`nextSibling`: a `Y.XmlHook` child has no
    // `nextSibling` and would end the walk early.
    for (const child of node.toArray()) {
      if (++nodes > limits.maxNodes) return { ok: false, reason: 'nodes' };
      if (child instanceof Y.XmlElement) {
        if (depth + 1 > limits.maxDepth) return { ok: false, reason: 'depth' };
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return { ok: true };
}

/** Replace the fragment's content with `doc` (ProseMirror JSON). */
export function writePmJsonToFragment(fragment: Y.XmlFragment, doc: PmNode): void {
  const run = () => {
    if (fragment.length) fragment.delete(0, fragment.length);
    const nodes = toYNodes(doc.content ?? []);
    if (nodes.length) fragment.insert(0, nodes);
  };
  if (fragment.doc) fragment.doc.transact(run);
  else run();
}

/** The fragment as ProseMirror JSON (`{ type: 'doc', content }`). */
export function readPmJsonFromFragment(fragment: Y.XmlFragment): PmNode {
  const content = fromYNodes(fragment.toArray() as Array<Y.XmlElement | Y.XmlText>);
  return content.length ? { type: 'doc', content } : { type: 'doc', content: [] };
}

/**
 * Yjs runs a "formatting cleanup" after every transaction that applied a
 * *remote* update to a `Y.Text` with formatting: it deletes format markers that
 * look redundant in this replica's current view. That view depends on the
 * order updates arrived in, and the deletions are local operations no update
 * delivered to the other replicas carries. Two replicas holding exactly the
 * same updates (same state vector) can therefore project different marks:
 * replica A receives a delete that empties a `code` run, the cleanup drops the
 * now-empty run's opening marker, and a concurrent insert into that run
 * arrives afterwards — plain text on A, `code` everywhere else (the CE2
 * convergence counterexample, seed -1877928536). On the server the cleanup
 * also differs per materialisation, so the checkpointed item value could
 * disagree with what every editor shows.
 *
 * A co-edited document is only the union of the updates the server stored, so
 * this cleanup is switched off for every replica that takes part (server
 * materialisation, Studio provider, seeds): marks are then a pure function of
 * the item set and converge for any delivery order. Local edits still clean
 * up their own gap inside the update they produce, which every replica
 * receives, so nothing accumulates beyond concurrent formatting (bounded by
 * `maxDocBytes` and compaction).
 *
 * `_needFormattingCleanup` is internal to yjs (pinned at 13.6.27 in every
 * package that bundles it); `afterTransaction` fires before yjs reads it. The
 * pinned convergence regression test fails if a yjs upgrade moves it.
 */
function suppressRemoteFormattingCleanup(transaction: Y.Transaction): void {
  (transaction as unknown as { _needFormattingCleanup: boolean })._needFormattingCleanup = false;
}

/**
 * A Yjs document for a co-edited field. Every replica (server, Studio) must be
 * created here so they all converge on the same rich text — see
 * {@link suppressRemoteFormattingCleanup}.
 */
export function createCoEditDoc(opts: { gc?: boolean; clientID?: number } = {}): Y.Doc {
  const ydoc = new Y.Doc({ gc: opts.gc ?? true });
  if (opts.clientID !== undefined) ydoc.clientID = opts.clientID;
  ydoc.on('afterTransaction', suppressRemoteFormattingCleanup);
  return ydoc;
}

/**
 * A fresh Yjs document holding `value` (an empty paragraph-free doc for `null`).
 * With `clientID`, the content is written under that id, so equal values give
 * byte-identical states (a server seed served without storing it).
 */
export function richTextToYDoc(value: RichTextDocument | null | undefined, opts: { clientID?: number } = {}): Y.Doc {
  const ydoc = createCoEditDoc({ clientID: opts.clientID });
  writePmJsonToFragment(ydoc.getXmlFragment(COEDIT_FRAGMENT), richTextToEditorJson(value));
  return ydoc;
}

/** Project a Yjs document to the portable, sanitised `RichTextDocument`. */
export function yDocToRichText(ydoc: Y.Doc): RichTextDocument {
  return editorJsonToRichText(readPmJsonFromFragment(ydoc.getXmlFragment(COEDIT_FRAGMENT)));
}

/** `Uint8Array` ⇄ base64, for JSON frames and HTTP bodies (no Buffer on Workers). */
export function encodeUpdateBase64(update: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < update.length; i += 0x8000) {
    binary += String.fromCharCode(...update.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function decodeUpdateBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
