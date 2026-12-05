import type { ItemRow } from '@lumibase/sdk';
import { describe, expect, it, vi } from 'vitest';
import { isPreconditionFailed, saveMergingIndependentEdits, type SaveBase } from '../save-conflict';

/** The item editor shows the "changed by someone else" banner only for 412 PRECONDITION_FAILED. */
describe('isPreconditionFailed', () => {
  it('matches a 412 with the PRECONDITION_FAILED code', () => {
    expect(isPreconditionFailed({ status: 412, body: { errors: [{ code: 'PRECONDITION_FAILED' }] } })).toBe(true);
  });

  it('ignores other failures', () => {
    expect(isPreconditionFailed({ status: 412, body: { errors: [{ code: 'OTHER' }] } })).toBe(false);
    expect(isPreconditionFailed({ status: 409, body: { errors: [{ code: 'PRECONDITION_FAILED' }] } })).toBe(false);
    expect(isPreconditionFailed(new Error('network'))).toBe(false);
    expect(isPreconditionFailed(null)).toBe(false);
  });
});

describe('saveMergingIndependentEdits (#854)', () => {
  const stale = { status: 412, body: { errors: [{ code: 'PRECONDITION_FAILED' }] } };
  const row = (over: Partial<ItemRow>): ItemRow => ({
    status: 'draft', sort: 0, userCreated: null, userUpdated: null, createdAt: '2026-01-01', updatedAt: '2026-01-01',
    deletedAt: null, id: 'item', siteId: 'site', collectionId: 'posts', version: 3, publishAt: null, unpublishAt: null,
    data: { title: 'First', body: 'Original' }, ...over,
  });
  const base: SaveBase = { version: 3, data: { title: 'First', body: 'Original' }, publishAt: null, unpublishAt: null };
  const mine = { data: { title: 'New', body: 'Original' }, publishAt: null, unpublishAt: null };

  it('saves directly when nobody raced', async () => {
    const write = vi.fn().mockResolvedValue(row({ version: 4 }));
    const out = await saveMergingIndependentEdits(base, mine, vi.fn(), write);
    expect(out.merged).toBeNull();
    expect(write).toHaveBeenCalledWith(mine, 3);
  });

  it('folds in a concurrent edit of another field and its schedule, then retries on the newer version', async () => {
    const latest = row({ version: 4, publishAt: '2030-01-01T00:00:00.000Z', data: { title: 'First', body: 'Remote' } });
    const saved = row({ version: 5 });
    const write = vi.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(saved);
    const out = await saveMergingIndependentEdits(base, mine, async () => latest, write);
    expect(out.saved).toBe(saved);
    expect(out.merged).toMatchObject({ conflicts: [], fromTheirs: ['body'] });
    expect(write.mock.calls[1]).toEqual([
      { data: { title: 'New', body: 'Remote' }, publishAt: '2030-01-01T00:00:00.000Z', unpublishAt: null },
      4,
    ]);
  });

  it('surfaces a same-field conflict, a schedule conflict and a missing version without retrying', async () => {
    for (const [latest, b] of [
      [row({ version: 4, data: { title: 'Remote', body: 'Original' } }), base],
      [row({ version: 4, publishAt: '2031-01-01T00:00:00.000Z' }), base],
      [row({ version: 4 }), { ...base, version: undefined }],
      [row({ version: 3 }), base],
    ] as const) {
      const write = vi.fn().mockRejectedValue(stale);
      const changes = latest.publishAt ? { ...mine, publishAt: '2030-06-01T00:00:00.000Z' } : mine;
      await expect(saveMergingIndependentEdits(b, changes, async () => latest, write)).rejects.toBe(stale);
      expect(write).toHaveBeenCalledTimes(1);
    }
  });

  it('surfaces a second race and never retries other errors', async () => {
    const write = vi.fn().mockRejectedValue(stale);
    await expect(
      saveMergingIndependentEdits(base, mine, async () => row({ version: 4 }), write),
    ).rejects.toBe(stale);
    expect(write).toHaveBeenCalledTimes(2);

    const boom = new Error('network');
    const read = vi.fn();
    await expect(saveMergingIndependentEdits(base, mine, read, vi.fn().mockRejectedValue(boom))).rejects.toBe(boom);
    expect(read).not.toHaveBeenCalled();
  });
});
