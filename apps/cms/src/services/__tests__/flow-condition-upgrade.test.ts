import { describe, expect, it } from 'vitest';
import { analyzeFlowUpgrade, applyConditionUpgrade, isConditionPathValid, type FlowGraph } from '@lumibase/contracts';
import { getHandler, runFlow } from '../flow-service';

/**
 * The upgrade report describes, and `error-edge` preserves, what the real
 * runner does with a condition stored by an editor before v2.7.0 (B117, D7).
 */

const legacy = (path: string, onError: string | null = 'b'): FlowGraph => ({
  entry: 'c1',
  nodes: [
    { id: 'c1', key: 'condition', options: { path, operator: '==', value: 1 }, next: 'a', onError },
    { id: 'a', key: 'log' },
    { id: 'b', key: 'log' },
  ],
});
/** Which of `a` / `b` ran, and how the run ended. */
async function outcome(graph: FlowGraph, input: Record<string, unknown>) {
  const run = await runFlow(graph as never, input);
  return { a: 'a' in run.steps, b: 'b' in run.steps, status: run.status };
}
const upgraded = (graph: FlowGraph, action: 'no-branch' | 'error-edge' | 'end-on-false') =>
  applyConditionUpgrade(graph, [{ nodeId: 'c1', action }]).graph!;

const TRUE = { n: 1 };
const FALSE = { n: 2 };

describe('legacy condition at runtime', () => {
  it('still continues to `next` when false, and to `onError` only when it throws', async () => {
    expect(await outcome(legacy('input.n'), TRUE)).toEqual({ a: true, b: false, status: 'success' });
    expect(await outcome(legacy('input.n'), FALSE)).toEqual({ a: true, b: false, status: 'success' });
    expect(await outcome(legacy(''), FALSE)).toEqual({ a: false, b: true, status: 'success' });
  });

  it.each([['input.n', TRUE], ['input.n', FALSE], ['', TRUE]] as const)('error-edge keeps every path of the run (path "%s", %o)', async (path, input) => {
    for (const onError of ['b', null]) {
      const graph = legacy(path, onError);
      expect(await outcome(upgraded(graph, 'error-edge'), input)).toEqual(await outcome(graph, input));
    }
  });

  it('no-branch runs the drawn NO node when false; end-on-false ends the run', async () => {
    expect(await outcome(upgraded(legacy('input.n'), 'no-branch'), FALSE)).toEqual({ a: false, b: true, status: 'success' });
    expect(await outcome(upgraded(legacy('input.n'), 'no-branch'), TRUE)).toEqual({ a: true, b: false, status: 'success' });
    expect(await outcome(upgraded(legacy('input.n'), 'end-on-false'), FALSE)).toEqual({ a: false, b: false, status: 'success' });
  });

  it.each(['input', 'input.n', 'steps.previous.x', '', 'env.x', 'input..n', 'input.__proto__', 'steps.constructor.name'])(
    'pathValid in the report matches whether the handler throws ("%s")',
    async (path) => {
      const ran = getHandler('condition')!({ input: TRUE, steps: {}, env: {} }, { path }).then(() => true, () => false);
      expect(await ran).toBe(isConditionPathValid(path));
      expect(analyzeFlowUpgrade(legacy(path))[0]!.pathValid).toBe(await ran);
    },
  );
});
