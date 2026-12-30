import { hasAgentToolSchema, validateAgentToolInput } from '@lumibase/contracts';

/**
 * Builds a minimal set of arguments that SATISFIES a skill's canonical input
 * schema (`@lumibase/contracts` → `AgentToolSchemas`).
 *
 * Why this exists. Several property tests drive `harness.execute()` with
 * randomly generated argument dictionaries because their subject is something
 * else entirely — risk classification, error propagation, approval bookkeeping.
 * Once the harness started enforcing the input contract (#454), random keys made
 * those probes bounce off validation before ever reaching the behaviour under
 * test. Handing them valid arguments keeps each property testing what it claims
 * to test, instead of accidentally re-testing validation.
 *
 * It is derived, not hand-maintained: values are proposed from a small candidate
 * list and accepted only when the real validator stops complaining about that
 * field. So a schema added later needs no edit here — and if none of the
 * candidates fit it, `g2-agent-tool-schemas.test.ts` fails loudly rather than
 * silently producing junk.
 */

/**
 * Candidate values, most specific first. `'posts'` satisfies the snake_case slug
 * pattern and any plain non-empty string; `'a@b.co'` covers email; `{}` covers
 * free-form record fields.
 *
 * The tail covers fields no earlier candidate can satisfy: a URL (webhook `url`,
 * extension `bundleUrl`), a 5-field cron (intent `schedule`), a non-empty list of
 * records (intent `rules`), and one member of each required enum
 * (`createFlow.triggerType`, `createCdcSubscription.kind`,
 * `installExtension.type`). Appended rather than interleaved, so every field an
 * earlier candidate already satisfied keeps the value it had.
 */
const CANDIDATES: unknown[] = [
  'posts',
  'a@b.co',
  {},
  'x',
  1,
  true,
  [],
  'https://example.com/hook',
  '0 * * * *',
  [{}],
  'manual',
  'pull',
  'interface',
  // ISO datetime (`replayCdcSubscription.occurredAfter`, #585).
  '2026-01-01T00:00:00.000Z',
  // Migration source (`planContentMigration.source`, #728).
  'contentful',
  // A non-empty list of names (`captureBackendTemplate.collections`, #906).
  ['posts'],
  // Template source (`getBackendTemplate.source`, #906).
  'official',
  // Backend template reference (`planBackendTemplate.template`, #906).
  { source: 'official', slug: 'wordpress-alike', version: '1.0.0' },
  // Plan binding (`instantiateBackendTemplate.expect`, #906).
  {
    targetSiteId: 'site_a',
    source: 'official',
    sourceSiteId: null,
    slug: 'wordpress-alike',
    templateVersion: '1.0.0',
    digest: `sha256:${'0'.repeat(64)}`,
    seedPack: null,
    namespaceMap: {},
    targetFingerprint: 'sha256:x',
  },
  // Flow change (`updateFlow.change`, E06).
  { patch: { name: 'x' } },
  // `proposeFeatureChange.reason` / `.fingerprint`, `rollbackFeatureChange.changeId` (feature-lifecycle).
  'a reason for it',
  '0'.repeat(64),
  '00000000-0000-7000-8000-000000000000',
];

/**
 * @returns arguments accepted by the skill's canonical schema, or `{}` when the
 * skill has no canonical schema (nothing to satisfy).
 * @throws when no candidate can satisfy a required field — that is a signal to
 * extend `CANDIDATES`, not to loosen the schema.
 */
export function validArgsFor(skillName: string): Record<string, unknown> {
  if (!hasAgentToolSchema(skillName)) return {};

  const args: Record<string, unknown> = {};
  // Bounded: each pass fixes at least one top-level field or throws.
  for (let pass = 0; pass <= CANDIDATES.length * 32; pass += 1) {
    const verdict = validateAgentToolInput(skillName, args);
    if (verdict.ok) return args;

    const pending = verdict.issues.find((issue) => issue.path !== '' && !issue.path.includes('.'));
    if (pending === undefined) {
      throw new Error(
        `validArgsFor(${skillName}): cannot resolve issues ${JSON.stringify(verdict.issues)}`,
      );
    }

    const accepted = CANDIDATES.find((candidate) => {
      const probe = { ...args, [pending.path]: candidate };
      const result = validateAgentToolInput(skillName, probe);
      return result.ok || !result.issues.some((issue) => issue.path === pending.path || issue.path.startsWith(`${pending.path}.`));
    });
    if (accepted === undefined) {
      throw new Error(
        `validArgsFor(${skillName}): no candidate satisfies "${pending.path}" (${pending.message})`,
      );
    }
    args[pending.path] = accepted;
  }

  throw new Error(`validArgsFor(${skillName}): did not converge`);
}

/**
 * Arguments to send for a skill in a test that does not care about input shape:
 * the canonical-valid set when the skill has a schema, otherwise whatever the
 * caller generated.
 */
export function argsForProperty(
  skillName: string,
  generated: Record<string, unknown>,
): Record<string, unknown> {
  return hasAgentToolSchema(skillName) ? validArgsFor(skillName) : generated;
}
