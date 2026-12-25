// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterIconNames, iconNames, isIconName } from '../icons';
import { IconPicker } from '../index';
import { ICON_PICKER_BATCH } from '../panel';

afterEach(cleanup);

function Harness({ initial = '', onChange }: { initial?: string; onChange?: (v: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <span id="lbl">Icon</span>
      <IconPicker
        value={value}
        aria-labelledby="lbl"
        onChange={(v) => {
          setValue(v);
          onChange?.(v);
        }}
      />
      <button type="button">outside</button>
    </>
  );
}

const trigger = () => screen.getByRole('button', { name: /^icon$/i });
/** Open the picker and wait for its lazily loaded panel. */
async function open() {
  fireEvent.click(trigger());
  await screen.findByRole('dialog', { name: /choose an icon/i });
}
const search = () => screen.getByRole('searchbox', { name: /search icons/i });

describe('filterIconNames', () => {
  it('returns every lucide icon for an empty query', () => {
    expect(filterIconNames('  ')).toHaveLength(iconNames.length);
    expect(iconNames.length).toBeGreaterThan(1000);
  });

  it('ranks exact, then prefix, then substring matches', () => {
    const names = ['big-newspaper', 'newspaper-plus', 'newspaper', 'file'];
    expect(filterIconNames('newspaper', names)).toEqual(['newspaper', 'newspaper-plus', 'big-newspaper']);
  });

  it('treats spaces as hyphens and hyphens as optional', () => {
    const names = ['shopping-cart', 'shopping-bag'];
    expect(filterIconNames('Shopping Cart', names)).toEqual(['shopping-cart']);
    expect(filterIconNames('shoppingcart', names)).toEqual(['shopping-cart']);
  });

  it('knows which names are real icons', () => {
    expect(isIconName('newspaper')).toBe(true);
    expect(isIconName('not-an-icon-xyz')).toBe(false);
    expect(isIconName(null)).toBe(false);
  });
});

describe('IconPicker', () => {
  it('shows the placeholder, then a searchable grid of icons in batches', async () => {
    render(<Harness />);
    expect(trigger()).toHaveTextContent('Choose an icon');

    await open();
    await waitFor(() => expect(search()).toHaveFocus());
    expect(screen.getAllByRole('option')).toHaveLength(ICON_PICKER_BATCH);
    expect(screen.getByText(`${iconNames.length} icons`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /show more/i }));
    expect(screen.getAllByRole('option')).toHaveLength(ICON_PICKER_BATCH * 2);
  });

  it('filters by search and selects an icon by click', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await open();
    fireEvent.change(search(), { target: { value: 'newspaper' } });

    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveAccessibleName('newspaper');
    expect(options.every((o) => o.getAttribute('aria-label')?.includes('newspaper'))).toBe(true);

    fireEvent.click(screen.getByRole('option', { name: 'newspaper' }));
    expect(onChange).toHaveBeenCalledWith('newspaper');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger()).toHaveTextContent('newspaper');
    expect(trigger()).toHaveFocus();
  });

  it('selects the best match with Enter in the search box', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await open();
    fireEvent.change(search(), { target: { value: 'newspaper' } });
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('newspaper');
  });

  it('says when nothing matches', async () => {
    render(<Harness />);
    await open();
    fireEvent.change(search(), { target: { value: 'zzzz-nothing' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText(/no icon matches/i)).toBeInTheDocument();
  });

  it('marks the current icon as selected, closes on Escape and clears', async () => {
    const onChange = vi.fn();
    render(<Harness initial="newspaper" onChange={onChange} />);
    await open();
    fireEvent.change(search(), { target: { value: 'newspaper' } });
    expect(screen.getByRole('option', { name: 'newspaper' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(search(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: /clear icon/i }));
    expect(onChange).toHaveBeenCalledWith('');
    expect(trigger()).toHaveTextContent('Choose an icon');
  });

  it('keeps a legacy free-text value and flags it as unknown', async () => {
    render(<Harness initial="my-custom-icon" />);
    expect(trigger()).toHaveTextContent('my-custom-icon');
    expect(await screen.findByText(/unknown icon/i)).toBeInTheDocument();
  });

  it('moves focus through the grid with the arrow keys', async () => {
    render(<Harness />);
    await open();
    fireEvent.keyDown(search(), { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveFocus();
    fireEvent.keyDown(options[0]!, { key: 'ArrowRight' });
    expect(options[1]).toHaveFocus();
    fireEvent.keyDown(options[1]!, { key: 'ArrowDown' });
    expect(options[9]).toHaveFocus();
    fireEvent.keyDown(options[9]!, { key: 'ArrowUp' });
    fireEvent.keyDown(options[1]!, { key: 'ArrowUp' });
    expect(search()).toHaveFocus();
  });

  it('mirrors the left and right arrow keys in an RTL layout', async () => {
    render(
      <div dir="rtl" style={{ direction: 'rtl' }}>
        <Harness />
      </div>,
    );
    await open();
    fireEvent.keyDown(search(), { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    fireEvent.keyDown(options[0]!, { key: 'ArrowLeft' });
    expect(options[1]).toHaveFocus();
    fireEvent.keyDown(options[1]!, { key: 'ArrowRight' });
    expect(options[0]).toHaveFocus();
  });

  it('closes on a click outside', async () => {
    render(<Harness />);
    await open();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
