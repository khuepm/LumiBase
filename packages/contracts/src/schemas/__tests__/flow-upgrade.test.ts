import { describe, expect, it } from 'vitest';
import { analyzeFlowUpgrade, applyConditionUpgrade, isConditionPathValid, validateGraph, type FlowGraph, type FlowNode } from '../index';

const condition = (extra: Partial<FlowNode> = {}): FlowNode => ({
  id: 'c1',
  key: 'condition',
  options: { path: 'input.ok', operator: '==', value: true },
  next: 'a',
  onError: 'b',
  position: { x: 1, y: 2 },
  ...extra,
});
const graph = (...nodes: FlowNode[]): FlowGraph => ({
  entry: nodes[0]!.id,
  nodes: [...nodes, { id: 'a', key: 'log' }, { id: 'b', key: 'log' }],
});
const codes = (g: FlowGraph) => validateGraph(g).warnings.map((w) => [w.code, w.nodeId]);

describe('analyzeFlowUpgrade', () => {
  it('reports a condition with an onError edge, what it does today and the choices', () => {
    const [finding, ...rest] = analyzeFlowUpgrade(graph(condition()));
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      code: 'CONDITION_LEGACY_NO_EDGE',
      nodeId: 'c1',
      pathValid: true,
      today: { onTrue: 'a', onFalse: 'a', onThrow: 'b' },
    });
    expect(finding!.actions!['no-branch']).toEqual({
      id: 'c1', key: 'condition', options: condition().options, position: { x: 1, y: 2 }, branches: { true: 'a', false: 'b' },
    });
    expect(finding!.actions!['error-edge']).toMatchObject({ onError: 'b', branches: { true: 'a', false: 'a' } });
    expect(finding!.actions!['end-on-false']).toMatchObject({ onError: 'b', branches: { true: 'a', false: null } });
  });

  it('a condition whose path is invalid always takes onError today; only error-edge applies', () => {
    const [finding] = analyzeFlowUpgrade(graph(condition({ options: { path: '' } })));
    expect(finding).toMatchObject({ pathValid: false, today: { onTrue: 'b', onFalse: 'b', onThrow: 'b' } });
    expect(Object.keys(finding!.actions!)).toEqual(['error-edge']);
  });

  it('a condition without onError is CONDITION_UNBRANCHED and offers no no-branch', () => {
    const [finding] = analyzeFlowUpgrade(graph(condition({ onError: null })));
    expect(finding!.code).toBe('CONDITION_UNBRANCHED');
    expect(Object.keys(finding!.actions!).sort()).toEqual(['end-on-false', 'error-edge']);
  });

  it('reports mail nodes without a body, and the old canvas shape', () => {
    expect(analyzeFlowUpgrade(graph({ id: 'm', key: 'mail', options: { to: 'a@b.c', subject: 's' } }))).toEqual([{ code: 'MAIL_LEGACY_NODE', nodeId: 'm' }]);
    expect(analyzeFlowUpgrade({ nodes: [{ id: 'x', type: 'log' }], edges: [] })).toEqual([{ code: 'LEGACY_CANVAS_GRAPH' }]);
  });

  it('reports nothing for an up-to-date graph, and never throws on odd stored values', () => {
    expect(
      analyzeFlowUpgrade(graph(condition({ branches: { true: 'a', false: null } }), { id: 'm', key: 'mail', options: { to: 'a@b.c', templateKey: 't' } })),
    ).toEqual([]);
    for (const value of [null, undefined, 1, 'x', {}, { nodes: null }, { nodes: [null, 3] }]) expect(analyzeFlowUpgrade(value)).toEqual([]);
  });
});

describe('applyConditionUpgrade', () => {
  it('applies every choice without touching the input', () => {
    const before = graph(condition(), condition({ id: 'c2', next: null }));
    const copy = structuredClone(before);
    const result = applyConditionUpgrade(before, [{ nodeId: 'c1', action: 'no-branch' }, { nodeId: 'c2', action: 'end-on-false' }]);
    expect(result.graph!.nodes[0]!.branches).toEqual({ true: 'a', false: 'b' });
    expect(result.graph!.nodes[1]!.branches).toEqual({ true: null, false: null });
    expect(before).toEqual(copy);
  });

  it.each([
    ['a missing node', graph(condition()), 'zz', 'error-edge'],
    ['a node that is not a condition', graph(condition()), 'a', 'error-edge'],
    ['a condition that already has branches', graph(condition({ branches: { true: 'a', false: null } })), 'c1', 'error-edge'],
    ['no-branch without onError', graph(condition({ onError: null })), 'c1', 'no-branch'],
    ['no-branch on an invalid path', graph(condition({ options: { path: 'env.secret' } })), 'c1', 'no-branch'],
    ['end-on-false on an invalid path', graph(condition({ options: {} })), 'c1', 'end-on-false'],
  ] as const)('refuses %s', (_name, g, nodeId, action) => {
    expect(applyConditionUpgrade(g, [{ nodeId, action }]).error).toMatchObject({ code: 'FLOW_UPGRADE_CHOICE_INVALID', nodeId });
  });

  it('refuses the same node twice instead of applying the second choice to the first result', () => {
    const twice = [{ nodeId: 'c1', action: 'no-branch' }, { nodeId: 'c1', action: 'error-edge' }] as const;
    expect(applyConditionUpgrade(graph(condition()), twice).error?.nodeId).toBe('c1');
  });
});

describe('isConditionPathValid', () => {
  it.each(['input', 'input.a.b', 'steps.previous.x'])('accepts %s', (path) => expect(isConditionPathValid(path)).toBe(true));
  it.each(['', undefined, 'env.x', 'input..a', 'input.__proto__.x', 'steps.constructor', 'input.prototype'])('refuses %s', (path) =>
    expect(isConditionPathValid(path)).toBe(false));
});

describe('validateGraph warnings', () => {
  it('warns without failing: `ok` still counts errors only', () => {
    const result = validateGraph(graph(condition()));
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings.map((w) => w.code)).toEqual(['CONDITION_LEGACY_NO_EDGE']);
  });

  it('each code has a case that raises it and one that does not', () => {
    const branched = condition({ next: undefined, onError: undefined, branches: { true: 'a', false: 'b' } });
    expect(codes(graph(branched))).toEqual([]);
    expect(codes(graph(condition({ onError: null })))).toEqual([['CONDITION_UNBRANCHED', 'c1'], ['UNREACHABLE_NODE', 'b']]);
    expect(codes(graph({ ...branched, branches: { true: 'a' } }))).toEqual([['BRANCH_MISSING', 'c1'], ['UNREACHABLE_NODE', 'b']]);
    const mail = (options: Record<string, unknown>) => ({ entry: 'm', nodes: [{ id: 'm', key: 'mail', options }] });
    expect(codes(mail({ to: 'a@b.c', subject: 's' }))).toEqual([['MAIL_BODY_MISSING', 'm']]);
    expect(codes(mail({ to: 'a@b.c', subject: 's', text: 'hi' }))).toEqual([]);
  });

  it('no valid entry is an error, not a warning about every node', () => {
    const result = validateGraph({ nodes: [{ id: 'a', key: 'log' }] });
    expect(result.errors.map((e) => e.code)).toEqual(['NO_ENTRY']);
    expect(result.warnings).toEqual([]);
  });
});
