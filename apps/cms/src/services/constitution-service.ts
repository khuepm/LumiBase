import { activity, agentRuns, constitutions } from '@lumibase/database';
import type { Database } from '@lumibase/database';
import { and, desc, eq } from 'drizzle-orm';
import { GenerationQuotaError } from './generation-quota';
import {
  completeWithInstructions,
  UNTRUSTED_CONTENT_RULE,
  untrustedBlock,
  type ConfiguredLLM,
} from './llm-provider';

/**
 * Constitution service (content-os task 16; Req 15.1-15.6).
 *
 * A constitution is a versioned set of evaluators that gate publishing:
 * - `rule` evaluators are a small deterministic DSL over content fields;
 * - `llm_judge` evaluators delegate the verdict to a configured LLM and
 *   fail loudly when none is configured (no silent stub).
 *
 * Identity is the sha256 of the canonicalized evaluator list. Runs pin the
 * active hash once at start; every later evaluation of that run uses the
 * pinned hash even if the active version changes mid-run (Property 12).
 */

/**
 * What a blocking failure of an evaluator does to a governed external action
 * (see `external-action-policy.ts`):
 * - `block` (default): the action is refused;
 * - `require_approval`: the action is not refused but can only run once a
 *   human approves it, at any autonomy level.
 *
 * The publish gate treats both as blocking: publishing already has its own
 * audited human override.
 */
export type ConstitutionViolationAction = 'block' | 'require_approval';

export interface RuleEvaluator {
  id: string;
  type: 'rule';
  /** Blocking failures veto publish; non-blocking ones only report. */
  blocking?: boolean;
  /** See {@link ConstitutionViolationAction}. Default `block`. */
  onViolation?: ConstitutionViolationAction;
  description?: string;
  rule: {
    field: string;
    op: 'required' | 'equals' | 'max_length' | 'min_length' | 'regex' | 'contains' | 'not_contains';
    value?: unknown;
  };
}

export interface LlmJudgeEvaluator {
  id: string;
  type: 'llm_judge';
  blocking?: boolean;
  /** See {@link ConstitutionViolationAction}. Default `block`. */
  onViolation?: ConstitutionViolationAction;
  description?: string;
  /** Judge instruction; the content sample is appended as context. */
  prompt: string;
}

export type ConstitutionEvaluator = RuleEvaluator | LlmJudgeEvaluator;

/**
 * Baseline constitution seeded as a DRAFT at setup (Setup Impact Registry
 * #4). Every evaluator is report-only (`blocking: false`) so even after a
 * conscious activation it observes without vetoing — enforcing a rule is a
 * per-evaluator human decision in Mission Control. Rules are schema-safe:
 * a missing field passes `max_length`/`not_contains`, and only
 * `title-required` reports on content without a title.
 */
export const BASELINE_CONSTITUTION_TEMPLATE: readonly ConstitutionEvaluator[] = [
  {
    id: 'title-required',
    type: 'rule',
    blocking: false,
    description: 'Published content should have a non-empty title.',
    rule: { field: 'title', op: 'required' },
  },
  {
    id: 'title-max-length',
    type: 'rule',
    blocking: false,
    description: 'Titles should stay scannable (≤ 120 characters).',
    rule: { field: 'title', op: 'max_length', value: 120 },
  },
  {
    id: 'no-placeholder-text',
    type: 'rule',
    blocking: false,
    description: 'Content should not ship with placeholder text.',
    rule: { field: 'content', op: 'not_contains', value: 'lorem ipsum' },
  },
] as const;

export interface EvaluatorResult {
  evaluatorId: string;
  type: 'rule' | 'llm_judge';
  blocking: boolean;
  status: 'pass' | 'fail' | 'error';
  message?: string;
}

export class ConstitutionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'ConstitutionError';
  }
}

/** Stable stringify (sorted object keys) so hashing is order-insensitive. */
export function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 over the canonical form — Workers-compatible via WebCrypto. */
export async function computeConstitutionHash(
  evaluators: readonly ConstitutionEvaluator[],
): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalize(evaluators));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

/** Pure rule-DSL evaluation — exported for tests. */
export function evaluateRuleEvaluator(
  evaluator: RuleEvaluator,
  content: Record<string, unknown>,
): EvaluatorResult {
  const base = {
    evaluatorId: evaluator.id,
    type: 'rule' as const,
    blocking: evaluator.blocking !== false,
  };
  const raw = content[evaluator.rule.field];
  const text = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : JSON.stringify(raw);
  const { op, value } = evaluator.rule;

  const fail = (message: string): EvaluatorResult => ({ ...base, status: 'fail', message });
  const pass = (): EvaluatorResult => ({ ...base, status: 'pass' });

  switch (op) {
    case 'required':
      return raw !== undefined && raw !== null && text.trim().length > 0
        ? pass()
        : fail(`Field "${evaluator.rule.field}" is required.`);
    case 'equals':
      return raw === value ? pass() : fail(`Field "${evaluator.rule.field}" must equal ${JSON.stringify(value)}.`);
    case 'max_length':
      return text.length <= Number(value)
        ? pass()
        : fail(`Field "${evaluator.rule.field}" exceeds ${value} characters.`);
    case 'min_length':
      return text.length >= Number(value)
        ? pass()
        : fail(`Field "${evaluator.rule.field}" is shorter than ${value} characters.`);
    case 'regex':
      try {
        return new RegExp(String(value)).test(text)
          ? pass()
          : fail(`Field "${evaluator.rule.field}" does not match ${value}.`);
      } catch {
        return { ...base, status: 'error', message: `Invalid regex: ${value}` };
      }
    case 'contains':
      return text.includes(String(value))
        ? pass()
        : fail(`Field "${evaluator.rule.field}" must contain "${value}".`);
    case 'not_contains':
      return text.includes(String(value))
        ? fail(`Field "${evaluator.rule.field}" must not contain "${value}".`)
        : pass();
    default:
      return { ...base, status: 'error', message: `Unknown rule op: ${String(op)}` };
  }
}

function validateEvaluators(input: unknown): ConstitutionEvaluator[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ConstitutionError('VALIDATION', 'evaluators must be a non-empty array.');
  }
  const ids = new Set<string>();
  for (const entry of input) {
    const e = entry as Partial<ConstitutionEvaluator>;
    if (!e || typeof e.id !== 'string' || e.id.length === 0) {
      throw new ConstitutionError('VALIDATION', 'Every evaluator needs a string id.');
    }
    if (ids.has(e.id)) {
      throw new ConstitutionError('VALIDATION', `Duplicate evaluator id "${e.id}".`);
    }
    ids.add(e.id);
    if (e.onViolation !== undefined && e.onViolation !== 'block' && e.onViolation !== 'require_approval') {
      throw new ConstitutionError('VALIDATION', `Evaluator "${e.id}": onViolation must be "block" or "require_approval".`);
    }
    if (e.type === 'rule') {
      const rule = (e as RuleEvaluator).rule;
      if (!rule || typeof rule.field !== 'string' || typeof rule.op !== 'string') {
        throw new ConstitutionError('VALIDATION', `Evaluator "${e.id}": rule needs field and op.`);
      }
    } else if (e.type === 'llm_judge') {
      if (typeof (e as LlmJudgeEvaluator).prompt !== 'string' || (e as LlmJudgeEvaluator).prompt.length === 0) {
        throw new ConstitutionError('VALIDATION', `Evaluator "${e.id}": llm_judge needs a prompt.`);
      }
    } else {
      throw new ConstitutionError('VALIDATION', `Evaluator "${e.id}": unknown type.`);
    }
  }
  return input as ConstitutionEvaluator[];
}

export interface ConstitutionServiceDeps {
  db: Database;
  siteId: string;
  /** Configured LLM for llm_judge evaluators; absent/null fails loudly. */
  llm?: ConfiguredLLM | null;
}

/** About 12k tokens; longer content is refused, never judged in part. */
export const LLM_JUDGE_MAX_CONTENT_CHARS = 48_000;

export class ConstitutionService {
  constructor(private readonly deps: ConstitutionServiceDeps) {}

  async listVersions() {
    return this.deps.db
      .select()
      .from(constitutions)
      .where(eq(constitutions.siteId, this.deps.siteId))
      .orderBy(desc(constitutions.version));
  }

  async getActive() {
    const [row] = await this.deps.db
      .select()
      .from(constitutions)
      .where(and(eq(constitutions.siteId, this.deps.siteId), eq(constitutions.status, 'active')))
      .limit(1);
    return row;
  }

  /** Creates the next draft version (Req 15.1). */
  async createDraft(evaluatorsInput: unknown, createdBy: string | null) {
    const evaluators = validateEvaluators(evaluatorsInput);
    const hash = await computeConstitutionHash(evaluators);
    const versions = await this.listVersions();
    const nextVersion = (versions[0]?.version ?? 0) + 1;
    const [row] = await this.deps.db
      .insert(constitutions)
      .values({
        siteId: this.deps.siteId,
        version: nextVersion,
        evaluators,
        hash,
        status: 'draft',
        createdBy,
      })
      .returning();
    return row!;
  }

  /**
   * Runs a version's evaluators against content samples without activating
   * anything (Req 15.5).
   */
  async dryRun(
    constitutionId: string,
    samples: Array<Record<string, unknown>>,
  ): Promise<Array<{ sample: number; results: EvaluatorResult[] }>> {
    const row = await this.getById(constitutionId);
    if (!row) {
      throw new ConstitutionError('NOT_FOUND', 'Constitution version not found.', 404);
    }
    const evaluators = row.evaluators as ConstitutionEvaluator[];
    const out: Array<{ sample: number; results: EvaluatorResult[] }> = [];
    for (let i = 0; i < samples.length; i += 1) {
      const results: EvaluatorResult[] = [];
      for (const evaluator of evaluators) {
        results.push(
          evaluator.type === 'rule'
            ? evaluateRuleEvaluator(evaluator, samples[i]!)
            // A dry run is a request: a generation quota refusal (F3) is the
            // answer to the request (429/503 + Retry-After), not an evaluator result.
            : await this.runLlmJudge(evaluator, samples[i]!, { propagateQuota: true }),
        );
      }
      out.push({ sample: i, results });
    }
    return out;
  }

  /**
   * Activates a draft: the previous active version is archived, the change
   * is audited with an evaluator-level diff (Req 15.6).
   */
  async activate(constitutionId: string, actor: string | null) {
    const next = await this.getById(constitutionId);
    if (!next) {
      throw new ConstitutionError('NOT_FOUND', 'Constitution version not found.', 404);
    }
    if (next.status === 'active') {
      return next;
    }
    if (next.status === 'archived') {
      throw new ConstitutionError('CONFLICT', 'Archived versions cannot be re-activated; create a new draft.', 409);
    }

    const current = await this.getActive();
    if (current) {
      await this.deps.db
        .update(constitutions)
        .set({ status: 'archived', updatedAt: new Date() })
        .where(and(eq(constitutions.id, current.id), eq(constitutions.siteId, this.deps.siteId)));
    }
    const [activated] = await this.deps.db
      .update(constitutions)
      .set({ status: 'active', activatedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(constitutions.id, constitutionId), eq(constitutions.siteId, this.deps.siteId)))
      .returning();

    const beforeIds = new Set(
      ((current?.evaluators ?? []) as ConstitutionEvaluator[]).map((e) => e.id),
    );
    const afterIds = new Set((next.evaluators as ConstitutionEvaluator[]).map((e) => e.id));
    await this.deps.db.insert(activity).values({
      siteId: this.deps.siteId,
      action: 'constitution.activated',
      userId: actor,
      payload: {
        fromVersion: current?.version ?? null,
        toVersion: next.version,
        fromHash: current?.hash ?? null,
        toHash: next.hash,
        added: [...afterIds].filter((id) => !beforeIds.has(id)),
        removed: [...beforeIds].filter((id) => !afterIds.has(id)),
      },
    });
    return activated!;
  }

  /**
   * Pins the active constitution hash to a run, once (Req 15.3,
   * Property 12). Idempotent: a hash pinned at run start survives any
   * later activation — repeat calls return the original pin.
   */
  async pinToRun(runId: string): Promise<string | null> {
    const [run] = await this.deps.db
      .select({ metrics: agentRuns.metrics })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.siteId, this.deps.siteId)))
      .limit(1);
    if (!run) {
      throw new ConstitutionError('NOT_FOUND', 'Run not found.', 404);
    }
    const metrics = (run.metrics ?? {}) as Record<string, unknown>;
    const pinned = metrics['constitutionHash'];
    if (typeof pinned === 'string') {
      return pinned;
    }
    const active = await this.getActive();
    const hash = active?.hash ?? null;
    if (hash) {
      await this.deps.db
        .update(agentRuns)
        .set({ metrics: { ...metrics, constitutionHash: hash }, updatedAt: new Date() })
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.siteId, this.deps.siteId)));
    }
    return hash;
  }

  /**
   * Publish gate (Req 15.4): evaluates the ACTIVE constitution against the
   * content. A blocking fail (or blocking error — fail closed) blocks
   * publish; callers may override with an explicit reason, which is audited.
   */
  async publishGate(
    content: Record<string, unknown>,
    options: { propagateQuota?: boolean } = {},
  ): Promise<{
    allowed: boolean;
    hash: string | null;
    failures: EvaluatorResult[];
  }> {
    const active = await this.getActive();
    if (!active) {
      return { allowed: true, hash: null, failures: [] };
    }
    const results = await this.evaluate(active.evaluators as ConstitutionEvaluator[], content, options);
    const failures = results.filter((result) => result.status !== 'pass');
    const blockingFailure = failures.some((f) => f.blocking);
    return { allowed: !blockingFailure, hash: active.hash, failures };
  }

  /**
   * Runs every evaluator of a version against one record, in order. Never
   * throws for an evaluator: a broken regex or an unreachable judge is an
   * `error` result, which callers treat as a failure (fail closed). The one
   * exception is an exhausted generation quota under `propagateQuota`, for a
   * caller that can report it as such.
   */
  async evaluate(
    evaluators: readonly ConstitutionEvaluator[],
    record: Record<string, unknown>,
    options: { propagateQuota?: boolean } = {},
  ): Promise<EvaluatorResult[]> {
    const results: EvaluatorResult[] = [];
    for (const evaluator of evaluators) {
      results.push(
        evaluator.type === 'rule'
          ? evaluateRuleEvaluator(evaluator, record)
          : await this.runLlmJudge(evaluator, record, options),
      );
    }
    return results;
  }

  /**
   * The version of this site whose hash is `hash`, whatever its status. A run
   * pins a hash; this is how the evaluators behind that pin are found again.
   */
  async getByHash(hash: string) {
    const [row] = await this.deps.db
      .select()
      .from(constitutions)
      .where(and(eq(constitutions.siteId, this.deps.siteId), eq(constitutions.hash, hash)))
      .orderBy(desc(constitutions.version))
      .limit(1);
    return row;
  }

  /**
   * Compiles natural language into an evaluator list (Req 16.4). Returns a
   * proposal only — nothing is persisted or activated; the human confirms
   * by creating a draft. Fails loudly without a configured LLM.
   */
  async compileFromText(text: string): Promise<ConstitutionEvaluator[]> {
    if (!this.deps.llm) {
      throw new ConstitutionError(
        'LLM_NOT_CONFIGURED',
        'Compiling natural language requires a configured LLM provider.',
        503,
      );
    }
    // System slot + no tools (#579): see `completeWithInstructions`.
    const response = await completeWithInstructions(
      this.deps.llm.provider,
      [
        'Translate content-policy text into a JSON array of constitution evaluators.',
        'Allowed shapes:',
        '{"id":"<slug>","type":"rule","blocking":true|false,"description":"...","rule":{"field":"<field>","op":"required|equals|max_length|min_length|regex|contains|not_contains","value":<any>}}',
        '{"id":"<slug>","type":"llm_judge","blocking":true|false,"description":"...","prompt":"..."}',
        'Prefer deterministic rule evaluators; use llm_judge only for genuinely subjective judgements.',
        'Reply with the JSON array only.',
      ].join('\n'),
      text,
    );
    let parsed: unknown;
    try {
      const raw = (response.content ?? '').replace(/```(?:json)?/g, '').trim();
      parsed = JSON.parse(raw);
    } catch {
      throw new ConstitutionError('COMPILE_FAILED', 'The model did not return valid JSON evaluators.', 502);
    }
    return validateEvaluators(parsed);
  }

  private async getById(constitutionId: string) {
    const [row] = await this.deps.db
      .select()
      .from(constitutions)
      .where(and(eq(constitutions.id, constitutionId), eq(constitutions.siteId, this.deps.siteId)))
      .limit(1);
    return row;
  }

  private async runLlmJudge(
    evaluator: LlmJudgeEvaluator,
    content: Record<string, unknown>,
    options: { propagateQuota?: boolean } = {},
  ): Promise<EvaluatorResult> {
    const base = {
      evaluatorId: evaluator.id,
      type: 'llm_judge' as const,
      blocking: evaluator.blocking !== false,
    };
    if (!this.deps.llm) {
      // Explicit error, no stub fallback (design "Error Handling").
      return { ...base, status: 'error', message: 'LLM_NOT_CONFIGURED: llm_judge evaluators need a configured provider.' };
    }
    const review = JSON.stringify(content);
    if (review.length > LLM_JUDGE_MAX_CONTENT_CHARS) {
      // Judging a part and calling the whole thing reviewed would let a
      // violation past the cut through.
      return {
        ...base,
        status: 'error',
        message: `LLM_JUDGE_CONTENT_TOO_LARGE: the content is ${review.length} characters; the judge reads at most ${LLM_JUDGE_MAX_CONTENT_CHARS}.`,
      };
    }
    try {
      // Trust boundary (#579). The evaluator prompt is admin-authored policy, so
      // it goes in the system slot with the judge rules. The content under
      // review is the agent's output, possibly derived from untrusted text, so
      // it is the only thing in the user turn, inside an untrusted block. It
      // used to share one user turn with the policy (and on Gemini/Anthropic
      // with the demoted judge rules too), next to the Copilot prompt and tools.
      const response = await completeWithInstructions(
        this.deps.llm.provider,
        [
          'You are a content constitution judge. Reply with exactly PASS or FAIL followed by a one-line reason.',
          UNTRUSTED_CONTENT_RULE,
          'Policy to apply:',
          evaluator.prompt,
        ].join('\n'),
        untrustedBlock('content-under-review', review),
      );
      const verdict = (response.content ?? '').trim().toUpperCase();
      if (verdict.startsWith('PASS')) return { ...base, status: 'pass' };
      if (verdict.startsWith('FAIL')) {
        return { ...base, status: 'fail', message: (response.content ?? '').trim().slice(0, 500) };
      }
      return { ...base, status: 'error', message: `Unparseable judge verdict: ${verdict.slice(0, 120)}` };
    } catch (err) {
      // Elsewhere (automatic publish, external-action policy) a refusal stays an
      // `error` result, which those callers treat as a failure (fail closed).
      if (options.propagateQuota && err instanceof GenerationQuotaError) throw err;
      return { ...base, status: 'error', message: `Judge error: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}
