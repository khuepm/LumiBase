// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as Y from 'yjs';
import { encodeUpdateBase64, richTextToYDoc, yDocToRichText } from '@lumibase/contracts/coedit';
import type { RichTextDocument } from '@lumibase/contracts/richtext';
import type { FieldResource } from '@lumibase/sdk';
import { CoEditProvider, type CoEditChannel, type CoEditTransport } from '@/lib/coedit/provider';
import { CoEditBoundary, type CoEditController } from '../coedit';
import { RichTextInterface } from '../interfaces/richtext';

vi.mock('@/modules/files/media-picker', () => ({ useMediaPicker: () => undefined }));

/**
 * A rich-text field inside a co-editing scope (#854 CE5): bound to the shared
 * document (not the form value), with a status line, and an explicit choice
 * when the field was replaced outside the session.
 */

const para = (text: string): RichTextDocument => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const field = { name: 'body', type: 'richtext', interface: 'richtext', label: 'Body' } as unknown as FieldResource;

function harness(initial: RichTextDocument) {
  let server = richTextToYDoc(initial);
  let generation = 1;
  const posts: string[] = [];
  const state = { failing: null as string | null, resets: 0 };
  const transport: CoEditTransport = {
    getState: async () => ({ generation, update: encodeUpdateBase64(Y.encodeStateAsUpdate(server)), stateVector: '', grant: 'g', grantExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
    postUpdate: async (body) => {
      if (state.failing) throw { status: 409, body: { errors: [{ code: 'CHECKPOINT_FAILING', message: 'x', reason: { code: 'VALIDATION', message: state.failing } }] } };
      posts.push(body.update);
      return { generation, duplicate: false, checkpointed: false };
    },
    checkpoint: async () => undefined,
    reset: async () => {
      state.resets += 1;
      state.failing = null;
      await replace(yDocToRichText(server));
    },
  };
  const handlers = new Set<(f: never) => void>();
  const channel: CoEditChannel = {
    sessionId: () => 's1',
    send: () => true,
    subscribe: (_doc, h) => { handlers.add(h as never); return () => handlers.delete(h as never); },
    onOpen: () => () => undefined,
  };
  const provider = new CoEditProvider({ doc: 'posts/i1/~/body/~', transport, channel, user: { name: 'Me', color: '#123456' }, flushDelayMs: 1, idleCheckpointMs: 0 });
  const controller: CoEditController = { enabled: true, fields: new Set(['body']), provider: () => provider, checkpointAll: async () => undefined };
  const replace = async (value: RichTextDocument) => {
    server = richTextToYDoc(value);
    generation += 1;
    for (const h of handlers) (h as (f: unknown) => void)({ type: 'doc.reset', doc: 'posts/i1/~/body/~', generation });
  };
  return { provider, controller, posts, replace, state };
}

afterEach(() => cleanup());

describe('co-edited rich-text field', () => {
  it('edits the shared document, shows its state, and reports it to the form', async () => {
    const h = harness(para('shared text'));
    const onChange = vi.fn();
    render(
      <CoEditBoundary controller={h.controller}>
        <RichTextInterface field={field} value={para('stale form value')} onChange={onChange} />
      </CoEditBoundary>,
    );
    await waitFor(() => expect(screen.getByTestId('coedit-status').textContent).toBe('Saved · editing together'));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Body' }).textContent).toBe('shared text'));

    await act(async () => {
      const text = (h.provider.ydoc.getXmlFragment('default').toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
      text.insert(0, 'more ');
    });
    await waitFor(() => expect(h.posts.length).toBe(1));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(para('more shared text')));
    await act(async () => h.provider.destroy());
  });

  it('offers to apply or drop text from before an outside replacement', async () => {
    const h = harness(para('one'));
    render(
      <CoEditBoundary controller={h.controller}>
        <RichTextInterface field={field} value={null} onChange={() => undefined} />
      </CoEditBoundary>,
    );
    await waitFor(() => expect(screen.getByTestId('coedit-status').textContent).toContain('Saved'));
    await act(async () => {
      const text = (h.provider.ydoc.getXmlFragment('default').toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
      text.insert(3, ' two');
      await h.replace(para('outside'));
    });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('replaced outside the editing session'));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Body' }).textContent).toBe('outside'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply my version' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(yDocToRichText(h.provider.ydoc)).toEqual(para('one two'));
    await act(async () => h.provider.destroy());
  });

  it('says why the field cannot be saved and offers to discard what was not saved', async () => {
    const h = harness(para('one'));
    render(
      <CoEditBoundary controller={h.controller}>
        <RichTextInterface field={field} value={null} onChange={() => undefined} />
      </CoEditBoundary>,
    );
    await waitFor(() => expect(screen.getByTestId('coedit-status').textContent).toContain('Saved'));
    h.state.failing = 'Body must be shorter.';
    await act(async () => {
      const text = (h.provider.ydoc.getXmlFragment('default').toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
      text.insert(3, ' two');
    });
    await waitFor(() => expect(screen.getByTestId('coedit-blocked').textContent).toContain('Body must be shorter.'));
    expect(screen.getByTestId('coedit-status').textContent).toBe('Not saved — the item refuses these edits');
    expect(h.provider.hasUnsavedEdits).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard unsaved changes for everyone' }));
    await waitFor(() => expect(screen.queryByTestId('coedit-blocked')).toBeNull());
    expect(h.state.resets).toBe(1);
    expect(yDocToRichText(h.provider.ydoc)).toEqual(para('one'));
    await act(async () => h.provider.destroy());
  });

  it('at the cap of undecided versions the editor stops taking input and says why', async () => {
    const h = harness(para('one'));
    render(
      <CoEditBoundary controller={h.controller}>
        <RichTextInterface field={field} value={null} onChange={() => undefined} />
      </CoEditBoundary>,
    );
    await waitFor(() => expect(screen.getByTestId('coedit-status').textContent).toContain('Saved'));
    await act(async () => {
      for (let i = 0; i < 10; i++) h.provider.staleTexts.push({ doc: para(`v${i}`), reason: null });
      (h.provider as unknown as { setStatus(status: string): void }).setStatus('locked');
    });
    await waitFor(() => expect(screen.getByTestId('coedit-status').textContent).toMatch(/decide on your unsaved versions/));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Body' }).getAttribute('contenteditable')).toBe('false'));
    await act(async () => h.provider.destroy());
  });
});

