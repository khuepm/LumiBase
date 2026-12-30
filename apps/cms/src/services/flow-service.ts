/**
 * Flow service — POST-GA3 Operations engine.
 *
 * Executes a flow graph: a set of operation nodes connected by `next` /
 * `onError` edges. Each operation gets the running context (input, all
 * prior step outputs, environment) and returns its own output.
 *
 * Built-in operation handlers live in this file; external handlers can
 * be registered via `registerHandler()` (used by extensions).
 */

import { isConditionPathValid, resolveFlowDataPath } from '@lumibase/contracts/schemas';
import type { CacheProvider, KeyProvider } from '@lumibase/runtime';
import { guardedFetch, OutboundBlockedError, type HostnameResolver } from './ssrf-guard';
import { readCappedText } from './read-capped-body';

export interface FlowNode {
  id: string;
  /** Operation key; resolved against the registry. */
  key: string;
  options?: Record<string, unknown>;
  next?: string | null;
  onError?: string | null;
  /**
   * Explicit branches (J10, #517): branch key → next node id, `null` ends the
   * run. When set, the runner follows the `branch` the operation returned
   * instead of `next`; a returned branch with no entry is a run error.
   */
  branches?: Record<string, string | null>;
}

export interface FlowGraph {
  /** Entry node id. Defaults to first node if omitted. */
  entry?: string;
  nodes: FlowNode[];
}

export interface FlowRunContext {
  input: Record<string, unknown>;
  steps: Record<string, unknown>;
  env: Record<string, unknown>;
}

/**
 * `node` is the node being executed. Most handlers ignore it; a branching
 * operation reads `node.branches` (to know whether an `error` branch is
 * mapped) and `node.id` (for a per-node idempotency key).
 */
export type OperationHandler = (
  ctx: FlowRunContext,
  options: Record<string, unknown>,
  /** Always passed by `runFlow`; optional so direct callers and older handlers keep compiling. */
  node?: FlowNode,
) => Promise<unknown>;

const handlers = new Map<string, OperationHandler>();

export function registerHandler(key: string, handler: OperationHandler): void {
  handlers.set(key, handler);
}

export function getHandler(key: string): OperationHandler | undefined {
  return handlers.get(key);
}

/**
 * Palette metadata for built-in operations. Extensions registered at runtime
 * appear in `listOperations()` with just their key; the registry (not this
 * map) stays the source of truth for which keys are runnable.
 */
const OPERATION_DOCS: Record<string, { description: string; options?: Record<string, string> }> = {
  log: { description: 'Log a message', options: { message: 'string' } },
  condition: {
    description: "Compare a context path against a value; the result carries { pass, branch: 'true' | 'false' }",
    options: { path: "string — e.g. 'input.event.action'", operator: "'==' | '!=' | '>' | '<' | 'contains'", value: 'any' },
  },
  transform: { description: 'Merge fixed fields into the previous step output', options: { set: 'object — fields to set' } },
  http: {
    description:
      'Call an external HTTP endpoint (SSRF-guarded, 30s timeout, response body capped at 1 MiB). Redirects are followed up to 5 hops, each hop SSRF-checked; a cross-origin hop (any change of scheme, host or port, including http to https and apex to www.) drops Authorization, Cookie and Proxy-Authorization while other headers follow, exactly as in fetch, and 303 (or 301/302 after POST) becomes a GET without a body. A blocked hop or a 6th redirect fails the step.',
    options: { url: 'string', method: 'GET|POST|PATCH|PUT|DELETE', headers: 'object', body: 'object' },
  },
  sleep: {
    description: 'Pause the flow. Sleep time does not count against the run\'s active-execution budget.',
    options: { ms: 'number — milliseconds (max 60000)' },
  },
  mail: {
    description:
      'Send an operational email to users of this site or addresses the site allows (setting `flowsMail`). Sends nothing until the site switches on `flows.mail`: the step then reports `skipped` and the run goes on. Set templateKey, or subject with text and/or html.',
    options: {
      to: "string | string[] — addresses, or a whole reference such as '{{input.event.payload.email}}'",
      templateKey: 'string — key of an email template of this site',
      subject: 'string — inline mail only',
      text: 'string — inline plain text; insert variables as {{name}}',
      html: 'string — inline HTML; insert variables as {{name}}',
      variables: "object — name → constant, or { path: 'input.…' | 'steps.…' }",
    },
  },
  'drift-scan': {
    description: 'Scan one intent for content drift and open reconciler goals',
    options: { intentId: 'string', maxSemanticItems: 'number' },
  },
  'trust-promote-check': { description: 'Check trust score for autonomy promotion' },
  'deploy:trigger': {
    description: 'Trigger a deployment target',
    options: { targetId: 'string — deployment target id', coalesceWindowMs: 'number — reuse a deploy created within this window' },
  },
  'deploy:status': { description: 'Fetch latest deployment status', options: { targetId: 'string — deployment target id' } },
  'members:enroll': {
    description:
      'Enrol a member into an active email sequence (welcome / onboarding / win-back). Idempotent: a member is enrolled once per sequence.',
    options: {
      sequenceKey: 'string — key of an active sequence on this site',
      memberId: 'string — member id (defaults to input.event.itemId, i.e. the member that fired a lumibase_members event)',
    },
  },
  'ai:decision': {
    description:
      "Governed AI decision on one item with a pinned review profile version; branches 'true' | 'false' | 'unknown' | 'error' (or a choice key). Needs aiDecisions.flows and ai:decide.",
    options: {
      profileKey: 'string — review profile key',
      profileVersion: 'number — pinned profile version (required)',
      collection: 'string — collection of the item',
      itemId: 'string — item id (defaults to input.itemId)',
      questionKey: 'string — profile question that decides the branch',
      noulThreshold: "number 0.5–1 — noul questions: 'true' when ≥ t, 'false' when ≤ 1 − t, else 'unknown'",
      minConfidence: "number 0–1 — choice questions: below it the branch is 'unknown'",
    },
  },
  translate: {
    description:
      "Translate an item's translatable fields into other languages of the site. Output only: it returns `translations` and never writes the item. Branches 'translated' | 'error'.",
    options: {
      collection: 'string — collection of the item (defaults to the trigger event)',
      itemId: 'string — item id (defaults to input.itemId or the trigger event)',
      from: "string — source language (defaults to the site's default language)",
      to: 'string | string[] — target languages (defaults to every other language of the site)',
      fields: 'string[] — only these fields (defaults to every translatable field with a source value)',
      provider: "string — 'llm' or 'deepl' (defaults to the site's language model, then DeepL)",
    },
  },
  'ai:apply-tags': {
    description:
      'Propose adding the decided category to a tags field. Shadow by default (records only); live needs aiDecisions.automation with a gate and matching thresholds, and still becomes an approval (L1 cap).',
    options: {
      decisionNode: 'string — step id of the ai:decision node (defaults to the previous step)',
      collection: 'string — collection of the item',
      itemId: 'string — item id (defaults to input.itemId)',
      tagField: 'string — array-of-strings field to add the tag to',
      tagMap: 'object — choice key → tag (unmapped keys use the choice key)',
      locale: 'string — item locale for the threshold (defaults to input.locale)',
    },
  },
  'editorial:route': {
    description:
      'Propose a review queue for the item from a decision. Shadow by default; live needs the automation gate and becomes an approval (L1 cap). Never publishes; the submit_review transition is proposed only.',
    options: {
      decisionNode: 'string — step id of the ai:decision node (defaults to the previous step)',
      collection: 'string — collection of the item',
      itemId: 'string — item id (defaults to input.itemId)',
      queueField: 'string — field that holds the queue name',
      queues: "object — decision branch → queue name",
      manualQueue: "string — queue suggested when the decision is 'unknown' (never live)",
      submitForReview: 'boolean — propose the submit_review transition when the editorial state allows it',
      locale: 'string — item locale for the threshold (defaults to input.locale)',
    },
  },
};

export interface OperationInfo {
  key: string;
  description: string;
  options?: Record<string, string>;
}

/** Registered operations (built-ins + extensions), for the editor palette + validateGraph knownKeys. */
export function listOperations(): OperationInfo[] {
  return [...handlers.keys()].sort().map((key) => ({
    key,
    description: OPERATION_DOCS[key]?.description ?? '',
    ...(OPERATION_DOCS[key]?.options ? { options: OPERATION_DOCS[key]!.options } : {}),
  }));
}

// ---------------------------------------------------------------------------
// Built-in handlers
// ---------------------------------------------------------------------------

registerHandler('log', async (ctx, options) => {
  // eslint-disable-next-line no-console
  console.log('[flow:log]', options['message'] ?? '', { steps: ctx.steps });
  return { logged: true };
});

registerHandler('condition', async (ctx, options) => {
  // Very simple expression: { path: 'steps.x.value', operator: '==', value: 1 }
  const path = String(options['path'] ?? '');
  const expected = options['value'];
  const op = String(options['operator'] ?? '==');

  // Graph authors may inspect data, never trusted runtime dependencies (env).
  // Resolve against a separate data view, and never traverse prototypes.
  // The rule is shared with the upgrade report, which must know when this throws.
  if (!isConditionPathValid(path)) {
    throw new Error('Condition path must reference input or steps without prototype access');
  }
  const actual = resolveFlowDataPath({ input: ctx.input, steps: ctx.steps }, path);

  let pass = false;
  switch (op) {
    case '==': pass = actual === expected; break;
    case '!=': pass = actual !== expected; break;
    case '>':  pass = (actual as number) > (expected as number); break;
    case '<':  pass = (actual as number) < (expected as number); break;
    case 'contains':
      pass = typeof actual === 'string' && actual.includes(String(expected));
      break;
    default:
      pass = false;
  }

  // `branch` drives a node with explicit branches; `pass` stays for graphs
  // that read it (legacy `next`-only graphs ignore `branch`).
  return { pass, branch: pass ? 'true' : 'false', actual };
});

registerHandler('transform', async (ctx, options) => {
  // Pass-through transform: merges options into a `data` object.
  return { ...(ctx.steps['previous'] ?? {}), ...(options['set'] as Record<string, unknown>) };
});

/** Largest response body the `http` operation reads (bytes). */
export const FLOW_HTTP_MAX_BODY_BYTES = 1024 * 1024;
/** Redirect hops the `http` operation follows, each one SSRF-checked. */
export const FLOW_HTTP_MAX_REDIRECTS = 5;
/** Most nodes one flow graph may have; each node runs at most once per run. */
export const FLOW_MAX_NODES = 200;
/**
 * Default active-execution budget of one run (ms): time spent in nodes other
 * than `sleep`. `FLOW_RUN_MAX_ACTIVE_MS` overrides it (1 000 – 3 600 000).
 * Sleeps are bounded on their own: at most 60 s per node and FLOW_MAX_NODES
 * nodes, so a run's total wall-clock time stays finite without this budget
 * cutting off a flow that legitimately waits.
 */
export const FLOW_RUN_MAX_MS = 300_000;
const FLOW_RUN_MAX_ACTIVE_MS_CEILING = 3_600_000;

/** `FLOW_RUN_MAX_ACTIVE_MS` from the run's process env; an invalid value falls back with a warning. */
export function flowRunActiveBudgetMs(processEnv: unknown): number {
  const raw = processEnv && typeof processEnv === 'object'
    ? (processEnv as Record<string, unknown>)['FLOW_RUN_MAX_ACTIVE_MS']
    : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return FLOW_RUN_MAX_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1_000 || value > FLOW_RUN_MAX_ACTIVE_MS_CEILING) {
    console.warn(`[flow] ignoring FLOW_RUN_MAX_ACTIVE_MS=${raw}; expected an integer in 1000..${FLOW_RUN_MAX_ACTIVE_MS_CEILING}`);
    return FLOW_RUN_MAX_MS;
  }
  return value;
}

registerHandler('http', async (ctx, options) => {
  const url = String(options['url'] ?? '');
  const method = String(options['method'] ?? 'GET').toUpperCase();
  const headers = (options['headers'] as Record<string, string>) ?? {};
  const body = options['body'];
  if (!url) throw new Error('http operation requires url');

  const parentSignal = ctx.env['_signal'] as AbortSignal | undefined;
  const timeoutSignal = AbortSignal.timeout(30_000);
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutSignal])
    : timeoutSignal;

  // Flow URLs are user-supplied. `guardedFetch` checks the URL and the
  // addresses its hostname resolves to (connecting to the checked address on
  // Node), and follows redirects by hand with the same check on every hop, so
  // a public URL that answers 302 to an internal address is never fetched.
  // `_resolveHost` is a server-side test seam.
  let res: Response;
  try {
    res = await guardedFetch(
      url,
      { method, headers, body: body ? JSON.stringify(body) : undefined, signal, redirect: 'follow' },
      {
        resolve: ctx.env['_resolveHost'] as HostnameResolver | undefined,
        maxRedirects: FLOW_HTTP_MAX_REDIRECTS,
      },
    );
  } catch (err) {
    if (err instanceof OutboundBlockedError) throw new Error(`http operation blocked: ${err.message}`);
    throw err;
  }

  // The body is returned to the caller and stored in `flow_runs.steps`: cap it
  // while streaming, so a huge or endless answer is never buffered.
  const text = await readCappedText(res.body, FLOW_HTTP_MAX_BODY_BYTES);
  return {
    status: res.status,
    ok: res.ok,
    body: text ?? '',
    ...(text === null ? { truncated: true } : {}),
  };
});

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error('Flow aborted'));
        },
        { once: true },
      );
    }
  });
}

registerHandler('sleep', async (ctx, options) => {
  const ms = Math.min(60_000, Number(options['ms'] ?? 0));
  const signal = ctx.env['_signal'] as AbortSignal | undefined;
  await abortableSleep(ms, signal);
  return { slept: ms };
});

registerHandler('mail', async (ctx, options, node) => {
  // E06: lazy like the AI operations, the email stack loads when a flow uses it.
  const { runFlowMailNode } = await import('./flow-mail');
  return runFlowMailNode(ctx, options, node!);
});

registerHandler('drift-scan', async (ctx, options) => {
  // Content OS reconciliation cycle (task 6.3; Req 6.1): scan one intent's
  // collection for drift, then turn open drift into reconciler goals.
  // Schedule a flow per intent with the intent's cron in `triggerOptions`.
  // `db`/`siteId` arrive via the run environment (see routes/flows.ts).
  const db = ctx.env['db'];
  const siteId = ctx.env['siteId'];
  const intentId = options['intentId'] ?? ctx.input['intentId'];
  if (!db || typeof siteId !== 'string' || typeof intentId !== 'string') {
    throw new Error('drift-scan requires env.db, env.siteId and an intentId option');
  }

  // Lazy imports keep the generic flow engine decoupled from Content OS.
  const { DriftService } = await import('./drift-service');
  const { ReconcilerService } = await import('./reconciler-service');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const deps = { db: db as any, siteId };

  // Semantic rules (J12) need the decision path: cache (quota), keys and the
  // provider config. Manual runs and the Docker/Node event/schedule worker
  // (B121) carry them; a runner without them reports the semantic pass
  // `unavailable` and changes nothing.
  const { semanticDriftRuntimeFromEnv } = await import('./semantic-drift-scan');
  const semantic = semanticDriftRuntimeFromEnv({
    ...deps,
    cache: ctx.env['cache'] as CacheProvider | undefined,
    keys: ctx.env['keys'] as KeyProvider | undefined,
    processEnv: (ctx.env['processEnv'] ?? undefined) as Record<string, string | undefined> | undefined,
  });
  const maxSemanticItems = Number(options['maxSemanticItems']);
  const scan = await new DriftService({ ...deps, semantic }).scanIntent(intentId, {
    timeBudgetMs: Math.min(60_000, Number(options['timeBudgetMs'] ?? 10_000)),
    ...(Number.isFinite(maxSemanticItems) && maxSemanticItems > 0 ? { maxSemanticItems } : {}),
  });
  const reconcile = await new ReconcilerService(deps).reconcileIntent(intentId);
  return { scan, reconcile };
});

registerHandler('trust-promote-check', async (ctx) => {
  // Content OS trust ledger sweep (task 13.1; Req 12.5): evaluates every
  // grant below L4 and creates promotion proposals for eligible candidates.
  // Proposals only become effective through a human decision.
  const db = ctx.env['db'];
  const siteId = ctx.env['siteId'];
  if (!db || typeof siteId !== 'string') {
    throw new Error('trust-promote-check requires env.db and env.siteId');
  }
  const { TrustLedgerService } = await import('./trust-ledger-service');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new TrustLedgerService({ db: db as any, siteId }).sweepPromotions();
});

registerHandler('deploy:trigger', async (ctx, options) => {
  // Deployment integrations (deployment-integrations Req 5.2): auto-deploy on
  // content events. Triggers a deploy for a target via the shared
  // DeploymentService — the same path as the manual API trigger — so it reuses
  // every guard (SSRF, encrypted token, audit). `db`/`siteId`/`keys` arrive via
  // the run environment (see routes/flows.ts); `runId` links the deployment to
  // the flow run for provenance.
  const db = ctx.env['db'];
  const siteId = ctx.env['siteId'];
  const keys = ctx.env['keys'];
  const targetId = String(options['targetId'] ?? ctx.input['targetId'] ?? '');
  if (!db || typeof siteId !== 'string' || !keys) {
    throw new Error('deploy:trigger requires env.db, env.siteId and env.keys');
  }
  if (!targetId) throw new Error('deploy:trigger requires a targetId option');

  const { DeploymentService } = await import('./deployment/deployment-service');
  const service = new DeploymentService({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    db: db as any,
    siteId,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    keys: keys as any,
  });
  const row = await service.trigger(targetId, {
    branch: options['branch'] ? String(options['branch']) : undefined,
    reason: options['reason'] ? String(options['reason']) : 'flow auto-deploy',
    source: 'auto',
    triggeredBy: ctx.env['runId'] ? String(ctx.env['runId']) : undefined,
    // Req 5.4: bursts of content events within the window collapse into one
    // build instead of one deploy per event.
    coalesceWindowMs: Number(options['coalesceWindowMs'] ?? 0) || undefined,
  });
  return { deploymentId: row.id, status: row.status, provider: row.provider };
});

registerHandler('deploy:status', async (ctx, options) => {
  // Refresh and return one deployment's status so a flow can branch on it.
  const db = ctx.env['db'];
  const siteId = ctx.env['siteId'];
  const keys = ctx.env['keys'];
  const deploymentId = String(options['deploymentId'] ?? ctx.input['deploymentId'] ?? '');
  if (!db || typeof siteId !== 'string' || !keys) {
    throw new Error('deploy:status requires env.db, env.siteId and env.keys');
  }
  if (!deploymentId) throw new Error('deploy:status requires a deploymentId option');

  const { DeploymentService } = await import('./deployment/deployment-service');
  const service = new DeploymentService({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    db: db as any,
    siteId,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    keys: keys as any,
  });
  const row = await service.syncDeployment(deploymentId);
  return { deploymentId, status: row?.status ?? 'unknown' };
});

registerHandler('members:enroll', async (ctx, options) => {
  // Epic #672 N04: a flow triggered by a member event (collection
  // `lumibase_members`) branches first, then enrols into a sequence; the
  // members tick sends the steps over days.
  const db = ctx.env['db'];
  const siteId = ctx.env['siteId'];
  if (!db || typeof siteId !== 'string') throw new Error('members:enroll requires env.db and env.siteId');
  const sequenceKey = String(options['sequenceKey'] ?? '');
  const event = ctx.input['event'] as { collection?: unknown; itemId?: unknown } | undefined;
  const fromEvent = event && event.collection === 'lumibase_members' && typeof event.itemId === 'string' ? event.itemId : '';
  const memberId = String(options['memberId'] ?? ctx.input['memberId'] ?? fromEvent);
  if (!sequenceKey || !memberId) throw new Error('members:enroll requires a sequenceKey option and a member id');
  const { enrollMemberByKey } = await import('../modules/members/sequences');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const enrolled = await enrollMemberByKey(db as any, siteId, sequenceKey, memberId);
  return { enrolled, sequenceKey, memberId };
});

registerHandler('ai:decision', async (ctx, options, node) => {
  // Jev J10 (#517): a governed decision that picks the next branch. The
  // module is lazy-imported like drift-scan so the generic engine does not
  // load the review/decision stack until a flow uses it.
  const { runAiDecisionNode } = await import('./flow-ai-decision');
  return runAiDecisionNode(ctx, options, node);
});

registerHandler('translate', async (ctx, options) => {
  // #1164 LM11: lazy like the other AI operations.
  const { runTranslateNode } = await import('./flow-translate');
  return runTranslateNode(ctx, options);
});

registerHandler('ai:apply-tags', async (ctx, options, node) => {
  // Jev J11 (#518): shadow-first metadata automation, lazy like ai:decision.
  const { runAutomationNode } = await import('./ai-automation-ops');
  return runAutomationNode('tag', ctx, options, node);
});

registerHandler('editorial:route', async (ctx, options, node) => {
  const { runAutomationNode } = await import('./ai-automation-ops');
  return runAutomationNode('route', ctx, options, node);
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface FlowRunResult {
  status: 'success' | 'error';
  steps: Record<string, unknown>;
  error?: string;
}

/** The `branch` an operation returned, or null when it returned none. */
function branchOf(output: unknown): string | null {
  if (!output || typeof output !== 'object') return null;
  const branch = (output as { branch?: unknown }).branch;
  return typeof branch === 'string' && branch.length > 0 ? branch : null;
}

/**
 * A deadline on ACTIVE execution: it runs while a node other than `sleep`
 * executes and pauses during a sleep, so a flow that waits on purpose is not
 * cut off while a run of slow requests still is.
 */
class ActiveDeadline {
  private remaining: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private since = 0;

  constructor(private readonly budgetMs: number, private readonly controller: AbortController) {
    this.remaining = budgetMs;
  }

  resume(): void {
    if (this.timer || this.controller.signal.aborted) return;
    this.since = Date.now();
    this.timer = setTimeout(() => this.expire(), Math.max(0, this.remaining));
  }

  pause(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.remaining -= Date.now() - this.since;
    if (this.remaining <= 0) this.expire();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private expire(): void {
    this.timer = null;
    this.controller.abort(new Error(`Flow run exceeded its active-execution budget of ${this.budgetMs} ms`));
  }
}

export async function runFlow(graph: FlowGraph, input: Record<string, unknown>, env: Record<string, unknown> = {}): Promise<FlowRunResult> {
  if (graph.nodes.length > FLOW_MAX_NODES) {
    return { status: 'error', steps: {}, error: `Flow graph has ${graph.nodes.length} nodes; at most ${FLOW_MAX_NODES} are allowed` };
  }
  const nodesById = new Map(graph.nodes.map((n) => [n.id, n]));
  const entry = graph.entry ?? graph.nodes[0]?.id;
  if (!entry) return { status: 'error', steps: {}, error: 'Empty flow graph' };

  // Every run has a deadline: the caller's (manual runs) and the platform's
  // active-execution budget, so an event or webhook run of slow requests
  // cannot hold a worker for as long as its graph is long.
  const controller = new AbortController();
  const deadline = new ActiveDeadline(flowRunActiveBudgetMs(env['processEnv']), controller);
  const parent = env['_signal'] as AbortSignal | undefined;
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  deadline.resume();
  try {
    return await executeGraph(nodesById, entry, input, { ...env, _signal: signal }, signal, deadline);
  } finally {
    deadline.stop();
  }
}

async function executeGraph(
  nodesById: Map<string, FlowNode>,
  entry: string,
  input: Record<string, unknown>,
  env: Record<string, unknown>,
  signal: AbortSignal,
  deadline: ActiveDeadline,
): Promise<FlowRunResult> {
  const ctx: FlowRunContext = { input, steps: {}, env };
  let cursor: string | null = entry;
  const visited = new Set<string>();

  while (cursor) {
    // A cancelled or timed-out run starts no further node, so no downstream
    // side effect runs after the caller gave up (J10, #517).
    if (signal.aborted) {
      return { status: 'error', steps: ctx.steps, error: `Flow cancelled before node ${cursor}` };
    }
    if (visited.has(cursor)) {
      return { status: 'error', steps: ctx.steps, error: `Cycle detected at node ${cursor}` };
    }
    visited.add(cursor);

    const node = nodesById.get(cursor);
    if (!node) return { status: 'error', steps: ctx.steps, error: `Unknown node: ${cursor}` };

    const handler = handlers.get(node.key);
    if (!handler) return { status: 'error', steps: ctx.steps, error: `Unknown operation: ${node.key}` };

    try {
      // Sleep time is not active execution (see ActiveDeadline).
      const waits = node.key === 'sleep';
      if (waits) deadline.pause();
      let output: unknown;
      try {
        output = await handler(ctx, node.options ?? {}, node);
      } finally {
        if (waits) deadline.resume();
      }
      ctx.steps[node.id] = output;
      ctx.steps['previous'] = output;
      const branches = node.branches;
      if (branches && Object.keys(branches).length > 0) {
        // Explicit branches never fall through to `next`: a missing or
        // unmapped branch ends the run as an error instead of guessing.
        const branch = branchOf(output);
        if (branch === null) {
          return {
            status: 'error',
            steps: ctx.steps,
            error: `Node ${node.id} has branches but operation ${node.key} returned no branch`,
          };
        }
        if (!Object.prototype.hasOwnProperty.call(branches, branch)) {
          return { status: 'error', steps: ctx.steps, error: `Unmapped branch "${branch}" at node ${node.id}` };
        }
        cursor = branches[branch] ?? null;
      } else {
        cursor = node.next ?? null;
      }
    } catch (err) {
      ctx.steps[node.id] = { error: err instanceof Error ? err.message : String(err) };
      cursor = node.onError ?? null;
      if (!cursor) {
        return {
          status: 'error',
          steps: ctx.steps,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  return { status: 'success', steps: ctx.steps };
}
