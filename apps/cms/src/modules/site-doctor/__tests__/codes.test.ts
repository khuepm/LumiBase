import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { FEATURE_FINDING_CODE_PATTERN } from '@lumibase/contracts/feature-catalog';
import { describe, expect, it } from 'vitest';
import { CORE_SKILLS } from '../../../services/ai-harness';
import { SITE_DOCTOR_CODES } from '../sources/registry';

const SRC = join(__dirname, '../../..');

/** Codes the sources leave out on purpose. */
const LEFT_OUT = new Set([
  // Forms are on when their source runs; the address is about one request.
  'FORMS_NOT_RELEASED', 'FORMS_DISABLED', 'CLIENT_IP_UNKNOWN',
  // A switch that is off is no finding.
  'FLOW_MAIL_DISABLED',
  // Preflight of a change; `verify` never reports these.
  'UNKNOWN_TARGET', 'NO_CHANGE', 'HUMAN_ONLY_SWITCH', 'FLAG_NOT_SITE_TOGGLE', 'FLAG_NOT_RELEASED', 'DEPENDENT_ENABLED',
]);

const files = (dir: string, wanted: (path: string) => boolean): string[] =>
  readdirSync(join(SRC, dir), { recursive: true, encoding: 'utf8' }).map((name) => join(dir, name)).filter((path) => !path.includes('__tests__') && wanted(path));

describe('finding codes of the site doctor', () => {
  it('knows every code its sources can report', () => {
    const sources = [
      'services/flow-doctor.ts', 'services/flow-checks.ts', 'modules/forms/status.ts', 'modules/forms/status-checks.ts', 'modules/feature-catalog/checks.ts',
      ...files('modules', (path) => path.endsWith('descriptor.ts') && !path.endsWith('example-descriptor.ts')),
      ...files('modules/site-doctor', (path) => path.endsWith('.ts')),
    ];
    // `code: 'X'`, or the second argument of `add('blocker', 'X', …)` in the catalog engine.
    const reported = sources.flatMap((path) =>
      [...readFileSync(join(SRC, path), 'utf8').matchAll(/(?:\bcode: |\badd\((?:'\w+'|\w+(?: \|\| [^,]+| \? [^,]+)?), )'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1]!),
    );
    expect(reported).toEqual(expect.arrayContaining(['MIGRATION_PENDING', 'ENV_MISSING', 'CONFIG_INVALID', 'CONDITION_LEGACY', 'FORMS_ROUTING_BACKLOG', 'LLM_ECHO_ONLY']));
    expect([...new Set(reported)].filter((code) => !LEFT_OUT.has(code) && !(code in SITE_DOCTOR_CODES))).toEqual([]);
    expect(Object.keys(SITE_DOCTOR_CODES).filter((code) => !reported.includes(code))).toEqual([]);
  });

  it('gives every code a next step, and an agent a skill that exists', () => {
    for (const [code, { nextStep }] of Object.entries(SITE_DOCTOR_CODES)) {
      expect(code).toMatch(FEATURE_FINDING_CODE_PATTERN);
      expect(nextStep.hint, code).not.toBe('');
      expect(nextStep.actor === 'agent', code).toBe(nextStep.skill !== undefined);
      if (nextStep.skill) expect(CORE_SKILLS, code).toHaveProperty(nextStep.skill);
    }
  });
});
