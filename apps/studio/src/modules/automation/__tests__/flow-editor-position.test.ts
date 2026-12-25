// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api', () => ({ getActiveToken: () => null, getActiveSite: () => null, studioFetch: vi.fn() }));

import { canvasToCanonical, graphToCanvas } from '../flow-editor';

describe('node coordinates (B116)', () => {
  it('survive canvas → request body → canvas', () => {
    const nodes = [
      { id: 'a', type: 'log', position: { x: 10, y: 20 }, data: { key: 'log', options: {} } },
      { id: 'b', type: 'log', position: { x: -5.5, y: 300 }, data: { key: 'log', options: {} } },
    ];
    const body = JSON.parse(JSON.stringify(canvasToCanonical(nodes as never, []))) as Record<string, unknown>;
    expect(graphToCanvas(body).nodes.map((n) => n.position)).toEqual([{ x: 10, y: 20 }, { x: -5.5, y: 300 }]);
  });
});
