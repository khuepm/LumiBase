/**
 * `mountComments(target, options)` — the comment thread of one item (#725).
 *
 * Shows approved comments (and the reader's own ones awaiting review), a
 * reply link one level deep, and a form: for a signed-in member, or for
 * anyone with a name when the site's comments are `open` (the server decides;
 * a refused post shows its message). The session is the one `<lumi-portal>`
 * stored after the member's magic link. Same robustness rules as the Portal:
 * bad options render nothing, every server string goes through `textContent`.
 */

import { PortalApi, normalizeBaseUrl, type PortalComment } from './api';
import { loadSession } from './session';
import { PORTAL_CSS } from './styles';

export interface CommentsOptions {
  url: string;
  siteId: string;
  collection: string;
  itemId: string;
  /** UI strings; defaults are English. */
  labels?: Partial<typeof DEFAULT_LABELS>;
  fetcher?: typeof fetch;
}

export const DEFAULT_LABELS = {
  heading: 'Comments',
  empty: 'No comments yet.',
  placeholder: 'Write a comment…',
  name: 'Your name',
  submit: 'Post comment',
  reply: 'Reply',
  cancelReply: 'Cancel reply',
  delete: 'Delete',
  pending: 'Awaiting approval',
  held: 'Thanks — your comment will appear once it is approved.',
  signIn: 'Sign in as a member to comment.',
};

export interface CommentsHandle {
  refresh(): Promise<void>;
  destroy(): void;
}

const NOOP: CommentsHandle = { refresh: async () => undefined, destroy: () => undefined };

export function mountComments(target: Element | null | undefined, options: Partial<CommentsOptions> | null | undefined): CommentsHandle {
  if (!target || !options || !normalizeBaseUrl(options.url) || !options.siteId || !options.collection || !options.itemId) {
    if (typeof console !== 'undefined') console.warn('[lumibase-portal] comments not mounted: "url", "siteId", "collection" and "itemId" are required.');
    return NOOP;
  }
  const opts = options as CommentsOptions;
  const t = { ...DEFAULT_LABELS, ...opts.labels };
  const doc = target.ownerDocument;
  let root: ShadowRoot | Element = target;
  try {
    root = (target as HTMLElement).shadowRoot ?? (target as HTMLElement).attachShadow({ mode: 'open' });
  } catch {
    root = target;
  }
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string) => {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const box = el('div', { class: 'lumi-portal lumi-comments', part: 'comments' });
  root.replaceChildren(el('style', {}, PORTAL_CSS), box);

  const session = () => loadSession(opts.siteId);
  const api = new PortalApi({ url: opts.url, siteId: opts.siteId, fetcher: opts.fetcher, getToken: () => session()?.token ?? null });
  let destroyed = false;
  let replyTo: PortalComment | null = null;
  let note: { text: string; tone: 'info' | 'error' } | null = null;
  let thread: PortalComment[] = [];

  function renderComment(c: PortalComment, nested: boolean) {
    const li = el('li', { 'data-comment': c.id, ...(nested ? { 'data-reply': '' } : {}) });
    const meta = el('p', { class: 'lumi-comment-meta' });
    meta.append(el('strong', {}, c.authorName), doc.createTextNode(` · ${new Date(c.createdAt).toLocaleDateString()}`));
    if (c.status === 'pending') meta.append(doc.createTextNode(` · ${t.pending}`));
    li.append(meta, el('p', { class: 'lumi-comment-body' }, c.body));
    if (!nested && c.status !== 'pending') {
      const reply = el('button', { type: 'button', 'data-variant': 'ghost', 'data-action': 'reply' }, t.reply);
      reply.addEventListener('click', () => {
        replyTo = c;
        render();
      });
      li.append(reply);
    }
    if (c.mine) {
      const del = el('button', { type: 'button', 'data-variant': 'ghost', 'data-action': 'delete' }, t.delete);
      del.addEventListener('click', () => void api.deleteComment(c.id).then(() => refresh()));
      li.append(del);
    }
    return li;
  }

  function render() {
    box.replaceChildren(el('h2', {}, t.heading));
    const top = thread.filter((c) => !c.parentId);
    if (top.length === 0) box.append(el('p', {}, t.empty));
    const list = el('ul');
    for (const c of top) {
      list.append(renderComment(c, false));
      for (const r of thread.filter((x) => x.parentId === c.id)) list.append(renderComment(r, true));
    }
    box.append(list);

    const form = el('form', { novalidate: '' });
    const signedIn = !!session();
    let name: HTMLInputElement | null = null;
    if (!signedIn) {
      name = el('input', { type: 'text', name: 'name', autocomplete: 'name', placeholder: t.name, 'aria-label': t.name });
      form.append(name);
    }
    // Honeypot: hidden from people and assistive tech, filled by naive bots.
    const trap = el('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', 'aria-hidden': 'true', style: 'position:absolute;inset-inline-start:-10000px' });
    const body = el('textarea', { name: 'body', rows: '3', placeholder: replyTo ? `${t.reply}: ${replyTo.authorName}` : t.placeholder, 'aria-label': t.placeholder });
    const submit = el('button', { type: 'submit' }, t.submit);
    form.append(trap, body, submit);
    if (replyTo) {
      const cancel = el('button', { type: 'button', 'data-variant': 'ghost', 'data-action': 'cancel-reply' }, t.cancelReply);
      cancel.addEventListener('click', () => {
        replyTo = null;
        render();
      });
      form.append(cancel);
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = body.value.trim();
      if (!text) return;
      submit.disabled = true;
      void api
        .postComment({
          collection: opts.collection,
          itemId: opts.itemId,
          body: text,
          ...(replyTo ? { parentId: replyTo.id } : {}),
          ...(name?.value.trim() ? { name: name.value.trim() } : {}),
          ...(trap.value ? { website: trap.value } : {}),
        })
        .then((res) => {
          submit.disabled = false;
          if (!res.ok) {
            note = { text: res.status === 401 ? t.signIn : res.message, tone: 'error' };
            render();
            return;
          }
          replyTo = null;
          note = res.data.status === 'approved' ? null : { text: t.held, tone: 'info' };
          void refresh();
        });
    });
    box.append(form);
    if (note) box.append(el('p', { role: 'status', 'aria-live': 'polite', 'data-tone': note.tone }, note.text));
  }

  async function refresh(): Promise<void> {
    const res = await api.comments(opts.collection, opts.itemId);
    if (destroyed) return;
    if (!res.ok) {
      // Closed or not readable: render nothing rather than a broken thread.
      box.replaceChildren();
      return;
    }
    thread = res.data ?? [];
    render();
  }

  void refresh().catch(() => box.replaceChildren());
  return {
    refresh,
    destroy() {
      destroyed = true;
      root.replaceChildren();
    },
  };
}

export const COMMENTS_TAG = 'lumi-comments';

/** `<lumi-comments api="…" site="…" collection="posts" item="…">`. */
export function defineCommentsElement(registry: CustomElementRegistry | undefined = globalThis.customElements): void {
  if (!registry || registry.get(COMMENTS_TAG)) return;
  class LumiCommentsElement extends HTMLElement {
    static get observedAttributes() {
      return ['api', 'site', 'collection', 'item'];
    }
    private handle: CommentsHandle | null = null;
    connectedCallback() {
      this.mount();
    }
    disconnectedCallback() {
      this.handle?.destroy();
      this.handle = null;
    }
    attributeChangedCallback() {
      if (this.isConnected) this.mount();
    }
    private mount() {
      this.handle?.destroy();
      const attr = (n: string) => this.getAttribute(n) ?? this.getAttribute(`data-${n}`) ?? '';
      this.handle = mountComments(this, { url: attr('api'), siteId: attr('site'), collection: attr('collection'), itemId: attr('item') });
    }
  }
  registry.define(COMMENTS_TAG, LumiCommentsElement);
}
