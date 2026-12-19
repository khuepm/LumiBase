// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FilterBuilder } from '../filter-builder';

afterEach(() => cleanup());

describe('filter builder empty state (#1256 AC11)', () => {
  it('shows a designed message instead of an empty field dropdown when nothing can be filtered', () => {
    render(<FilterBuilder options={[]} value={[]} onChange={vi.fn()} />);
    expect(screen.getByTestId('filters-empty').textContent).toBe('No field of this collection can be filtered by you.');
    expect(screen.queryByRole('button', { name: 'Add filter' })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('offers "Add filter" once a field can be filtered', () => {
    const onChange = vi.fn();
    render(<FilterBuilder options={[{ name: 'title', label: 'Title', kind: 'text' }]} value={[]} onChange={onChange} />);
    expect(screen.queryByTestId('filters-empty')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    expect(onChange).toHaveBeenCalledWith([{ field: 'title', op: expect.any(String), value: '' }]);
  });
});
