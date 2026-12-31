import { describe, expect, it } from 'vitest';
import { AgentToolSchemas } from '../index';

describe('createFlow contract', () => {
  const flow = (position?: unknown) => ({
    name: 'F',
    triggerType: 'manual',
    graph: { nodes: [{ id: 'n1', key: 'log', position }] },
  });

  it('keeps editor coordinates (B116)', () => {
    const parsed = AgentToolSchemas.createFlow.parse(flow({ x: 1, y: 2 }));
    expect(parsed.graph.nodes?.[0]?.position).toEqual({ x: 1, y: 2 });
  });

  it('refuses coordinates that are not finite or out of range', () => {
    for (const x of [Number.NaN, Number.POSITIVE_INFINITY, 1e7, '1']) {
      expect(AgentToolSchemas.createFlow.safeParse(flow({ x, y: 0 })).success).toBe(false);
    }
  });
});
