import i18next from 'i18next';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { LumiError } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import enContent from '@/locales/en/content.json';
import { itemTitle } from '@/modules/content/item-breadcrumbs';

/**
 * Previews of embedded items and assets in the rich-text editor (#1367).
 *
 * The document still stores only `{ kind, collection, id, alt }`: previews are
 * an editor-only node view, so `renderHTML` (copy, paste, `getHTML`) and the
 * portable model are unchanged. Each editor keeps one cache, keyed by
 * reference, so the same embed used twice loads once; thumbnails are fetched
 * through the Studio API client (bearer + API base URL, native-host contract
 * C2) and kept as object URLs that are revoked when the editor is destroyed.
 *
 * A reader who may not read the target (403) or a target that was deleted
 * (404) gets a placeholder that shows only what the document already holds
 * (the reference), never any part of the error response.
 */

export interface EmbedRef {
  kind: 'file' | 'item';
  collection: string | null;
  id: string;
}

export type EmbedPreview =
  | { state: 'ready'; title: string; status: string | null; mime: string | null; thumbnail: string | null }
  | { state: 'forbidden' }
  | { state: 'missing' }
  | { state: 'error' };

export type EmbedPreviewLoader = (ref: EmbedRef, cache: EmbedPreviewCache) => Promise<EmbedPreview>;

type Vars = Record<string, string>;

function lookup(path: string): string | undefined {
  let node: unknown = enContent.richTextEmbed;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/** `content:richTextEmbed.*` in the active language; the English bundle when i18next is not ready. */
export function embedT(key: string, vars: Vars = {}): string {
  const full = `richTextEmbed.${key}`;
  if (i18next.isInitialized && i18next.exists(full, { ns: 'content' })) {
    return i18next.t(full, { ...vars, ns: 'content' });
  }
  const template = lookup(key) ?? key;
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => (Object.hasOwn(vars, name) ? vars[name]! : m));
}

const refKey = (ref: EmbedRef) => `${ref.kind}\u0000${ref.collection ?? ''}\u0000${ref.id}`;

function statusOf(err: unknown): number | null {
  if (err instanceof LumiError) return err.status;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

function failure(err: unknown): EmbedPreview {
  const status = statusOf(err);
  if (status === 401 || status === 403) return { state: 'forbidden' };
  if (status === 404 || status === 410) return { state: 'missing' };
  return { state: 'error' };
}

/** Per-editor cache of preview requests and the thumbnail object URLs they created. */
export class EmbedPreviewCache {
  private readonly entries = new Map<string, Promise<EmbedPreview>>();
  private readonly objectUrls = new Set<string>();
  private disposed = false;

  constructor(private readonly loader: EmbedPreviewLoader = defaultLoader) {}

  get(ref: EmbedRef): Promise<EmbedPreview> {
    const key = refKey(ref);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = this.loader(ref, this).catch(failure);
      this.entries.set(key, entry);
    }
    return entry;
  }

  /** Wrap thumbnail bytes in an object URL owned by this cache. */
  objectUrl(blob: Blob): string | null {
    if (this.disposed || typeof URL.createObjectURL !== 'function') return null;
    const url = URL.createObjectURL(blob);
    this.objectUrls.add(url);
    return url;
  }

  dispose(): void {
    this.disposed = true;
    for (const url of this.objectUrls) URL.revokeObjectURL?.(url);
    this.objectUrls.clear();
    this.entries.clear();
  }
}

const caches = new WeakMap<Editor, EmbedPreviewCache>();
let loaderOverride: EmbedPreviewLoader | null = null;

/** Replace the loader for caches created afterwards (tests, Storybook). `null` restores the API loader. */
export function setEmbedPreviewLoader(loader: EmbedPreviewLoader | null): void {
  loaderOverride = loader;
}

export function previewCacheFor(editor: Editor): EmbedPreviewCache {
  let cache = caches.get(editor);
  if (!cache) {
    const created = new EmbedPreviewCache(loaderOverride ?? defaultLoader);
    cache = created;
    caches.set(editor, created);
    editor.on('destroy', () => {
      created.dispose();
      caches.delete(editor);
    });
  }
  return cache;
}

const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|avif|svg\+xml|bmp)$/i;
/** Thumbnails larger than this are not downloaded into the editor. */
const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;

async function thumbnailFor(fileId: string, cache: EmbedPreviewCache, known?: { mime: string; filesize: number; version?: number }) {
  try {
    const client = getApiClient();
    const file = known ?? (await client.files.get(fileId)).data;
    if (!IMAGE_MIME.test(file.mime) || file.filesize > MAX_THUMBNAIL_BYTES) return null;
    const v = file.version !== undefined ? `?v=${file.version}` : '';
    const res = await client.rawFetch(`/api/v1/files/${encodeURIComponent(fileId)}/content${v}`);
    return cache.objectUrl(await res.blob());
  } catch {
    return null; // A missing thumbnail never fails the preview.
  }
}

/** First file id in an item's file/image fields, when the reader may read the schema. */
async function itemImageId(collection: string, data: Record<string, unknown>): Promise<string | null> {
  try {
    const meta = (await getApiClient().schema.getCollection(collection)).data as { fields?: Array<{ name: string; type: string; interface: string }> };
    for (const field of meta.fields ?? []) {
      if (field.interface !== 'file' && field.interface !== 'image' && field.type !== 'file' && field.type !== 'image') continue;
      const v = data[field.name];
      const id = typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : null;
      // Storage keys (`site/…`) are not file ids; those fields show no thumbnail.
      if (id && !id.includes('/')) return id;
    }
  } catch {
    /* no schema access → no thumbnail */
  }
  return null;
}

export const defaultLoader: EmbedPreviewLoader = async (ref, cache) => {
  const client = getApiClient();
  if (ref.kind === 'file') {
    const file = (await client.files.get(ref.id)).data;
    const alt = typeof file.metadata?.title === 'string' && file.metadata.title ? file.metadata.title : null;
    return {
      state: 'ready',
      title: alt ?? file.filenameDownload ?? ref.id,
      status: null,
      mime: file.mime ?? null,
      thumbnail: await thumbnailFor(ref.id, cache, file),
    };
  }
  if (!ref.collection) return { state: 'missing' };
  const row = (await client.items(ref.collection).detail(ref.id)).data;
  const data = (row.data ?? {}) as Record<string, unknown>;
  const imageId = await itemImageId(ref.collection, data);
  return {
    state: 'ready',
    title: itemTitle(ref.id, data),
    status: typeof row.status === 'string' ? row.status : null,
    mime: null,
    thumbnail: imageId ? await thumbnailFor(imageId, cache) : null,
  };
};

function readRef(node: PmNode): EmbedRef {
  const a = node.attrs as { kind?: unknown; collection?: unknown; id?: unknown };
  return {
    kind: a.kind === 'item' ? 'item' : 'file',
    collection: typeof a.collection === 'string' && a.collection ? a.collection : null,
    id: String(a.id ?? ''),
  };
}

function refText(ref: EmbedRef): string {
  return ref.kind === 'item' ? `${ref.collection ?? '?'}/${ref.id}` : ref.id;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Visible card content and its accessible name for one preview state. */
export function describePreview(ref: EmbedRef, alt: string, preview: EmbedPreview | null): { label: string; title: string; detail: string; tone: 'loading' | 'ready' | 'warn' } {
  const kind = embedT(ref.kind === 'item' ? 'kindItem' : 'kindFile');
  const target = refText(ref);
  const altPart = alt ? embedT('altSuffix', { alt }) : '';
  if (!preview) return { tone: 'loading', title: target, detail: embedT('loading'), label: embedT('labelLoading', { kind, target }) + altPart };
  switch (preview.state) {
    case 'forbidden':
      return { tone: 'warn', title: target, detail: embedT('forbidden'), label: embedT('labelForbidden', { kind, target }) + altPart };
    case 'missing':
      return { tone: 'warn', title: target, detail: embedT('missing'), label: embedT('labelMissing', { kind, target }) + altPart };
    case 'error':
      return { tone: 'warn', title: target, detail: embedT('error'), label: embedT('labelError', { kind, target }) + altPart };
    case 'ready': {
      const parts = [ref.kind === 'item' ? (ref.collection ?? '') : (preview.mime ?? '')];
      if (preview.status) parts.push(embedT('status', { status: preview.status }));
      const detail = parts.filter(Boolean).join(' · ');
      return { tone: 'ready', title: preview.title, detail, label: embedT('labelReady', { kind, title: preview.title, detail: detail || target }) + altPart };
    }
  }
}

/**
 * ProseMirror node view for `lbEmbed` (block card) and `lbInlineEmbed`
 * (inline chip). Plain DOM, so it also works in headless editors; the node
 * stays an atom, so selection, delete, undo and drag behave as before.
 */
export function createEmbedNodeView(editor: Editor, initial: PmNode, inline: boolean): NodeView {
  const dom = el(inline ? 'span' : 'div', inline ? 'lb-rt-inline-embed' : 'lb-rt-embed');
  dom.setAttribute('contenteditable', 'false');
  dom.setAttribute('role', 'img');
  let node = initial;
  let generation = 0;
  let selected = false;
  // Selection ring (click or arrow keys select the atom); kept on re-render.
  const SELECTED = ['ring-2', 'ring-primary'];

  const render = (preview: EmbedPreview | null) => {
    const ref = readRef(node);
    const alt = String((node.attrs as { alt?: unknown }).alt ?? '');
    const view = describePreview(ref, alt, preview);
    dom.setAttribute('data-ref-kind', ref.kind);
    if (ref.collection) dom.setAttribute('data-ref-collection', ref.collection);
    else dom.removeAttribute('data-ref-collection');
    dom.setAttribute('data-ref-id', ref.id);
    dom.setAttribute('data-preview', preview?.state ?? 'loading');
    dom.setAttribute('aria-label', view.label);
    dom.setAttribute('aria-busy', preview ? 'false' : 'true');
    dom.replaceChildren();

    const thumb = el('span', inline ? 'lb-rt-embed-thumb inline-flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded bg-muted' : 'lb-rt-embed-thumb flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-xs text-muted-foreground');
    thumb.setAttribute('aria-hidden', 'true');
    if (preview?.state === 'ready' && preview.thumbnail) {
      const img = el('img', 'h-full w-full object-cover');
      img.src = preview.thumbnail;
      img.alt = '';
      img.draggable = false;
      thumb.append(img);
    } else {
      thumb.textContent = view.tone === 'warn' ? '!' : ref.kind === 'item' ? '#' : '▤';
    }

    if (inline) {
      dom.className = `lb-rt-inline-embed inline-flex max-w-full items-center gap-1 rounded border px-1 text-xs ${view.tone === 'warn' ? 'border-dashed text-muted-foreground' : 'bg-muted/40'}`;
      if (selected) dom.classList.add(...SELECTED);
      dom.title = view.label;
      const text = el('span', 'truncate', view.tone === 'ready' ? view.title : `${view.title} — ${view.detail}`);
      text.setAttribute('aria-hidden', 'true');
      dom.append(thumb, text);
      return;
    }
    dom.className = `lb-rt-embed mb-2 mt-2 flex items-center gap-3 rounded-md border p-2 text-sm ${view.tone === 'warn' ? 'border-dashed bg-muted/30' : 'bg-card'}`;
    if (selected) dom.classList.add(...SELECTED);
    const body = el('span', 'flex min-w-0 flex-col');
    body.setAttribute('aria-hidden', 'true');
    body.append(el('span', `truncate font-medium ${view.tone === 'warn' ? 'font-mono text-xs text-muted-foreground' : ''}`, view.title));
    if (view.detail) body.append(el('span', `truncate text-xs ${view.tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`, view.detail));
    if (alt) body.append(el('span', 'truncate text-xs italic text-muted-foreground', alt));
    dom.append(thumb, body);
  };

  const load = () => {
    const ref = readRef(node);
    const mine = ++generation;
    render(null);
    if (!ref.id) {
      render({ state: 'missing' });
      return;
    }
    void previewCacheFor(editor)
      .get(ref)
      .then((preview) => {
        if (mine === generation) render(preview);
      });
  };

  load();

  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      const before = refKey(readRef(node));
      const altBefore = node.attrs.alt;
      node = next;
      if (refKey(readRef(next)) !== before) load();
      else if (next.attrs.alt !== altBefore) void previewCacheFor(editor).get(readRef(next)).then((p) => render(p));
      return true;
    },
    selectNode() {
      selected = true;
      dom.classList.add('ProseMirror-selectednode', ...SELECTED);
    },
    deselectNode() {
      selected = false;
      dom.classList.remove('ProseMirror-selectednode', ...SELECTED);
    },
    // The view rewrites its own DOM when a preview arrives; that is not an edit.
    ignoreMutation: () => true,
    destroy() {
      generation++;
    },
  };
}
