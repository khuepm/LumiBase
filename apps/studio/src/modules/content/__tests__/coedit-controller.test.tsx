// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

/**
 * The item editor's co-editing controller (#854): a rich-text field whose
 * stored value is over the co-editing structure limits (`NOT_COEDITABLE`)
 * falls back to the normal save, without stopping the other fields.
 */

const mocks = vi.hoisted(() => ({
  getState: vi.fn(),
  providers: [] as Array<{ opts: { doc: string; onNotCoEditable?: (reason: string) => void }; destroy: () => Promise<void> }>,
  socket: { retain: vi.fn(), release: vi.fn() },
}));

vi.mock('@/lib/api', () => ({ getActiveSite: () => 'site1', getActiveToken: () => 'x.e30.y' }));
vi.mock('@/lib/coedit/api', () => ({ coEditTransport: { getState: mocks.getState } }));
vi.mock('@/lib/coedit/runtime', () => ({
  coEditSocket: () => mocks.socket,
  CoEditProvider: class {
    destroy = vi.fn(async () => undefined);
    constructor(public opts: { doc: string; onNotCoEditable?: (reason: string) => void }) {
      mocks.providers.push(this);
    }
  },
}));

const { useCoEditController } = await import('../coedit');

const notCoEditable = { status: 409, body: { errors: [{ code: 'NOT_COEDITABLE', message: 'too many nodes' }] } };

afterEach(() => {
  cleanup();
  mocks.getState.mockReset();
  mocks.providers.length = 0;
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
    controller.provider('intro');
    const body = mocks.providers.find((p) => p.opts.doc.includes('/body/'))!;
    act(() => body.opts.onNotCoEditable?.('too many nodes'));
    expect(result.current).toBe(controller);
    expect([...result.current.fields]).toEqual(['intro']);
    expect(result.current.notCoEditable?.has('body')).toBe(true);
    expect(body.destroy).toHaveBeenCalled();
    expect(result.current.provider('body')).toBeNull();
  });
});
