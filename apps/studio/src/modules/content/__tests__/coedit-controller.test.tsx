// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

/**
 * The item editor's co-editing controller (#854): a rich-text field whose
 * stored value is over the co-editing structure limits (`NOT_COEDITABLE`)
 * falls back to the normal save, without stopping the other fields; and
 * every field does when the realtime channel never opens (#917).
 */

const mocks = vi.hoisted(() => ({
  getState: vi.fn(),
  providers: [] as Array<{ opts: { doc: string; onNotCoEditable?: (reason: string) => void }; destroy: () => Promise<void>; stopCoEditing: (reason: string) => void }>,
  socket: {
    retain: vi.fn(),
    release: vi.fn(),
    session: 's-1' as string | null,
    openHandlers: new Set<() => void>(),
    sessionId(): string | null {
      return this.session;
    },
    onOpen(handler: () => void) {
      this.openHandlers.add(handler);
      return () => this.openHandlers.delete(handler);
    },
  },
}));

vi.mock('@/lib/api', () => ({ getActiveSite: () => 'site1', getActiveToken: () => 'x.e30.y' }));
vi.mock('@/lib/coedit/api', () => ({ coEditTransport: { getState: mocks.getState } }));
vi.mock('@/lib/coedit/runtime', () => ({
  coEditSocket: () => mocks.socket,
  CoEditProvider: class {
    destroy = vi.fn(async () => undefined);
    stopCoEditing = vi.fn((reason: string) => this.opts.onNotCoEditable?.(reason));
    constructor(public opts: { doc: string; onNotCoEditable?: (reason: string) => void }) {
      mocks.providers.push(this);
    }
  },
}));

const { useCoEditController, REALTIME_GRACE_MS } = await import('../coedit');

const notCoEditable = { status: 409, body: { errors: [{ code: 'NOT_COEDITABLE', message: 'too many nodes' }] } };

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  // The controller tears down on the next tick (StrictMode-safe): let it, so
  // its `release` is not counted by the next test.
  await new Promise((resolve) => setTimeout(resolve, 5));
  mocks.getState.mockReset();
  mocks.providers.length = 0;
  mocks.socket.session = 's-1';
  mocks.socket.openHandlers.clear();
  mocks.socket.retain.mockClear();
  mocks.socket.release.mockClear();
  vi.useRealTimers();
});

describe('useCoEditController', () => {
  it('keeps co-editing the other fields when the probed field is declined', async () => {
    mocks.getState.mockRejectedValue(notCoEditable);
    const { result } = renderHook(() => useCoEditController({ collection: 'posts', itemId: 'i1', richTextFields: ['body', 'intro'] }));
    await waitFor(() => expect(result.current.enabled).toBe(true));
    expect([...result.current.fields]).toEqual(['intro']);
    expect(result.current.provider('body')).toBeNull();
    expect(result.current.provider('intro')).not.toBeNull();
  });

  it('a site without co-editing (404) co-edits nothing', async () => {
    mocks.getState.mockRejectedValue({ status: 404, body: { errors: [{ code: 'NOT_FOUND' }] } });
    const { result } = renderHook(() => useCoEditController({ collection: 'posts', itemId: 'i1', richTextFields: ['body'] }));
    await waitFor(() => expect(result.current.enabled).toBe(false));
    expect(result.current.fields.size).toBe(0);
  });

  it('a field declined later moves to the normal save and its provider is closed; the controller survives', async () => {
    mocks.getState.mockResolvedValue({});
    const { result } = renderHook(() => useCoEditController({ collection: 'posts', itemId: 'i1', richTextFields: ['body', 'intro'] }));
    await waitFor(() => expect(result.current.enabled).toBe(true));
    const controller = result.current;
    controller.provider('body');
    const intro = controller.provider('intro');
    const body = mocks.providers.find((p) => p.opts.doc.includes('/body/'))!;
    act(() => body.opts.onNotCoEditable?.('too many nodes'));
    // A new controller object (the editor recomputes what it saves); the other field's provider is the same.
    expect(result.current).not.toBe(controller);
    expect(result.current.provider('intro')).toBe(intro);
    expect(mocks.providers).toHaveLength(2);
    expect([...result.current.fields]).toEqual(['intro']);
    expect(result.current.notCoEditable?.has('body')).toBe(true);
    expect(body.destroy).toHaveBeenCalled();
    expect(result.current.provider('body')).toBeNull();
  });

  it('falls back to the normal save for every field when the realtime socket never opens (#917)', async () => {
    mocks.getState.mockResolvedValue({});
    mocks.socket.session = null; // WebSockets blocked: no `welcome`, ever
    const { result } = renderHook(() => useCoEditController({ collection: 'posts', itemId: 'i1', richTextFields: ['body', 'intro'] }));
    await waitFor(() => expect(result.current.enabled).toBe(true));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The editor opens `body`; `intro` is further down the form and not mounted yet.
    expect(result.current.provider('body')).not.toBeNull();
    expect(mocks.socket.retain).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(REALTIME_GRACE_MS - 1));
    expect(result.current.realtimeUnavailable).toBe(false);
    expect(result.current.fields.size).toBe(2);

    act(() => void vi.advanceTimersByTime(1));
    expect(result.current.realtimeUnavailable).toBe(true);
    expect(result.current.fields.size).toBe(0);
    expect(mocks.providers[0]!.stopCoEditing).toHaveBeenCalledTimes(1);
    expect(mocks.providers[0]!.destroy).toHaveBeenCalled();
    expect(mocks.socket.release).toHaveBeenCalledTimes(1);
    // Every field, opened or not, is now edited through the form.
    expect(result.current.provider('body')).toBeNull();
    expect(result.current.provider('intro')).toBeNull();
    expect(mocks.providers).toHaveLength(1);
  });

  it('keeps co-editing when the socket opens within the grace, and when it drops later', async () => {
    mocks.getState.mockResolvedValue({});
    mocks.socket.session = null;
    const { result } = renderHook(() => useCoEditController({ collection: 'posts', itemId: 'i1', richTextFields: ['body'] }));
    await waitFor(() => expect(result.current.enabled).toBe(true));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const provider = result.current.provider('body');
    act(() => void vi.advanceTimersByTime(REALTIME_GRACE_MS / 2));
    // `welcome` arrives …
    mocks.socket.session = 's-2';
    for (const handler of mocks.socket.openHandlers) handler();
    // … and the connection drops again before the grace would have ended: a
    // disconnect, not an unavailable channel. The provider keeps merging over HTTP.
    mocks.socket.session = null;
    act(() => void vi.advanceTimersByTime(REALTIME_GRACE_MS));
    expect(result.current.realtimeUnavailable).toBe(false);
    expect(result.current.provider('body')).toBe(provider);
    expect(mocks.providers[0]!.stopCoEditing).not.toHaveBeenCalled();
    expect(mocks.socket.release).not.toHaveBeenCalled();
  });
});
