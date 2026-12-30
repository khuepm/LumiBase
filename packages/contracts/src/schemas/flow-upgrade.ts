/**
 * Flow upgrade analysis (flows-reliability, B117 / B243). Pure functions shared
 * by the CMS (doctor, upgrade route, `updateFlow`) and the Studio editor.
 *
 * Editors before v2.7.0 stored the NO handle of a Condition node as `onError`.
 * The runner follows `next` for a false result and `onError` only when the
 * node throws, so such a node does not do what it draws. A stored graph cannot
 * say whether its author meant "when false" or "when it fails", so nothing here
 * guesses: it reports what the node does today and applies one explicit choice.
 */
import type { FlowGraph, FlowNode } from './flow-graph';

export type FlowUpgradeFindingCode =
  /** Condition without `branches` that has an `onError` edge. */
  | 'CONDITION_LEGACY_NO_EDGE'
  /** Condition without `branches` and without `onError`. */
  | 'CONDITION_UNBRANCHED'
  /** Mail node without a body source. */
  | 'MAIL_LEGACY_NODE'
  /** Graph stored in the ReactFlow shape `{ nodes, edges }`, which the runner cannot run. */
  | 'LEGACY_CANVAS_GRAPH';

/**
 * - `no-branch`: false goes where `onError` pointed.
 * - `error-edge`: exactly today's behaviour, written as explicit branches.
 * - `end-on-false`: false ends the run; `onError` stays the error edge.
 */
export const CONDITION_UPGRADE_ACTIONS = ['no-branch', 'error-edge', 'end-on-false'] as const;
export type ConditionUpgradeAction = (typeof CONDITION_UPGRADE_ACTIONS)[number];

export interface FlowUpgradeFinding {
  code: FlowUpgradeFindingCode;
  nodeId?: string;
  /** Condition only. `false`: the node throws on every run today, so it always takes `onError`. */
  pathValid?: boolean;
  /** Condition only: where the run goes today (`null` ends it). */
  today?: { onTrue: string | null; onFalse: string | null; onThrow: string | null };
  /** Condition only: the choices that apply, each with the node it would produce. */
  actions?: Partial<Record<ConditionUpgradeAction, FlowNode>>;
}

export interface FlowUpgradeChoice {
  nodeId: string;
  action: ConditionUpgradeAction;
}

export interface FlowUpgradeChoiceError {
  code: 'FLOW_UPGRADE_CHOICE_INVALID';
  nodeId: string;
  message: string;
}

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The path rule of flow data: `input` or `steps` first, no empty segment, no
 * prototype access. `env` (credentials, runtime objects) is never readable.
 */
export function isConditionPathValid(path: unknown): boolean {
  const segments = String(path ?? '').split('.');
  return (segments[0] === 'input' || segments[0] === 'steps') && segments.every((key) => key !== '' && !PROTOTYPE_KEYS.has(key));
}

/** Read a valid path through own properties only; anything else is `undefined`. */
export function resolveFlowDataPath(data: { input: unknown; steps: unknown }, path: unknown): unknown {
  if (!isConditionPathValid(path)) return undefined;
  return String(path)
    .split('.')
    .reduce<unknown>(
      (acc, key) =>
        acc && typeof acc === 'object' && Object.prototype.hasOwnProperty.call(acc, key)
          ? (acc as Record<string, unknown>)[key]
          : undefined,
      { input: data.input, steps: data.steps },
    );
}

/** A condition that still runs with the old `next` / `onError` meaning. */
export function isLegacyCondition(node: FlowNode): boolean {
  return node.key === 'condition' && Object.keys(node.branches ?? {}).length === 0;
}

/** A mail node that names no body: it can never send, whatever the flag says. */
export function isLegacyMailNode(node: FlowNode): boolean {
  if (node.key !== 'mail') return false;
  const options = node.options ?? {};
  return !['templateKey', 'text', 'html'].some((key) => typeof options[key] === 'string' && options[key] !== '');
}

/** The node after `action`, or why the action does not apply. */
function upgradeCondition(node: FlowNode, action: ConditionUpgradeAction): FlowNode | string {
  if (!isLegacyCondition(node)) return `Node "${node.id}" is not a condition without branches.`;
  if (action === 'no-branch' && !node.onError) return `Node "${node.id}" has no onError edge to turn into the false branch.`;
  if (action !== 'error-edge' && !isConditionPathValid(node.options?.['path'])) {
    // The node throws on every run, so a false branch would never be taken and
    // the edge that runs today would stop running.
    return `Node "${node.id}" has an invalid path and fails on every run; fix the path first, or use "error-edge".`;
  }
  const { next, onError, branches: _branches, ...rest } = node;
  const whenTrue = next ?? null;
  switch (action) {
    case 'no-branch':
      return { ...rest, branches: { true: whenTrue, false: onError ?? null } };
    case 'error-edge':
      return { ...rest, ...(onError ? { onError } : {}), branches: { true: whenTrue, false: whenTrue } };
    case 'end-on-false':
      return { ...rest, ...(onError ? { onError } : {}), branches: { true: whenTrue, false: null } };
  }
}

function conditionFinding(node: FlowNode): FlowUpgradeFinding {
  const pathValid = isConditionPathValid(node.options?.['path']);
  const next = node.next ?? null;
  const onThrow = node.onError ?? null;
  const actions: Partial<Record<ConditionUpgradeAction, FlowNode>> = {};
  for (const action of CONDITION_UPGRADE_ACTIONS) {
    const result = upgradeCondition(node, action);
    if (typeof result !== 'string') actions[action] = result;
  }
  return {
    code: node.onError ? 'CONDITION_LEGACY_NO_EDGE' : 'CONDITION_UNBRANCHED',
    nodeId: node.id,
    pathValid,
    today: pathValid ? { onTrue: next, onFalse: next, onThrow } : { onTrue: onThrow, onFalse: onThrow, onThrow },
    actions,
  };
}

/** What an operator should look at in one stored graph. Accepts any stored value; never throws. */
export function analyzeFlowUpgrade(graph: unknown): FlowUpgradeFinding[] {
  if (!graph || typeof graph !== 'object') return [];
  const { nodes, edges } = graph as { nodes?: unknown; edges?: unknown };
  if (Array.isArray(edges)) return [{ code: 'LEGACY_CANVAS_GRAPH' }];
  if (!Array.isArray(nodes)) return [];
  const findings: FlowUpgradeFinding[] = [];
  for (const node of nodes as FlowNode[]) {
    if (!node || typeof node !== 'object') continue;
    if (isLegacyCondition(node)) findings.push(conditionFinding(node));
    else if (isLegacyMailNode(node)) findings.push({ code: 'MAIL_LEGACY_NODE', nodeId: node.id });
  }
  return findings;
}

/** Apply every choice, or none: the first choice that does not apply is returned as the error. */
export function applyConditionUpgrade(
  graph: FlowGraph,
  choices: readonly FlowUpgradeChoice[],
): { graph: FlowGraph; error?: undefined } | { graph?: undefined; error: FlowUpgradeChoiceError } {
  const nodes = [...graph.nodes];
  for (const { nodeId, action } of choices) {
    const index = nodes.findIndex((node) => node.id === nodeId);
    const result = index < 0 ? `The flow has no node "${nodeId}".` : upgradeCondition(nodes[index]!, action);
    if (typeof result === 'string') return { error: { code: 'FLOW_UPGRADE_CHOICE_INVALID', nodeId, message: result } };
    nodes[index] = result;
  }
  return { graph: { ...graph, nodes } };
}
