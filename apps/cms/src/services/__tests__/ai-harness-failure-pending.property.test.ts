import { describe, it, expect, afterEach } from 'vitest';
import * as fc from 'fast-check';
import { AISecureHarness, CORE_SKILLS } from '../ai-harness';
import { runErrorMessage } from '../agent-run-service';
import type { SkillDefinition } from '../ai-harness';
import type { Database } from '@lumibase/database';
import { validArgsFor } from '../../test-utils/agent-tool-args';
import { requesterProvenance } from '../../test-utils/approval-provenance';
import { vi } from 'vitest';

// Requester re-resolution reads RBAC from the database (#472); this suite models
// the DB with a shallow chainable mock, so the resolution is stubbed to "still
// allowed". See `test-utils/approval-provenance.ts` for where it is measured for real.
vi.mock('../approval-requester', async (importOriginal) => {
  const { approvalRequesterModuleMock } = await import('../../test-utils/approval-provenance');
  return approvalRequesterModuleMock(importOriginal);
});

/**
 * Feature: ai-first-cms-engine, Property 7: Execution failure preserves pending state
 *
 * With any Approval_Record in 'pending' state whose skill handler throws an exception
 * or times out, when calling harness.executeApproved(approvalId, userId, ['*']), the
 * Approval_Record must remain in 'pending' state and the result must have
 * status === 'denied' with an error message.
 *
 * **Validates: Requirements 3.5, 6.7**
 */

// Identify safe skills (not mutating schema capability, not delete*) from CORE_SKILLS
const SAFE_SKILL_NAMES = Object.entries(CORE_SKILLS)
  .filter(([name, skill]) => {
    const requiresSchemaWrite = skill.requiredCapabilities.some((capability) => capability.startsWith('schema:') && capability !== 'schema:read');
    const startsWithDelete = name.startsWith('delete');
    return !requiresSchemaWrite && !startsWithDelete;
  })
  .map(([name]) => name);

// All skill names from CORE_SKILLS (for broader coverage)
const ALL_SKILL_NAMES = Object.keys(CORE_SKILLS);

// Store original handlers so we can restore them
const originalHandlers = new Map<string, SkillDefinition['handler']>();

function saveOriginalHandlers(): void {
  for (const name of ALL_SKILL_NAMES) {
    const skill = CORE_SKILLS[name];
    if (skill) {
      originalHandlers.set(name, skill.handler);
    }
  }
}

function restoreOriginalHandlers(): void {
  for (const [name, handler] of originalHandlers.entries()) {
    const skill = CORE_SKILLS[name];
    if (skill) {
      skill.handler = handler;
    }
  }
  originalHandlers.clear();
}

// Save handlers before tests run
saveOriginalHandlers();

// Arbitrary: pick a skill name from CORE_SKILLS
const skillNameArb = fc.constantFrom(...ALL_SKILL_NAMES);

// Arbitrary: generate error messages (non-empty strings)
const errorMessageArb = fc.string({ minLength: 1, maxLength: 200 });

// Arbitrary: generate approval IDs
const approvalIdArb = fc.string({ minLength: 10, maxLength: 21 }).filter((s) => s.length > 0);

// Arbitrary: generate user IDs
const userIdArb = fc.string({ minLength: 5, maxLength: 21 }).filter((s) => s.length > 0);

// Arbitrary: generate arbitrary arguments for the skill
const argsArb = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 20 }).filter((s) => /^[a-zA-Z_]/.test(s)),
  fc.oneof(fc.string(), fc.integer(), fc.boolean()),
  { minKeys: 0, maxKeys: 5 },
);

// Arbitrary: generate a siteId
const siteIdArb = fc.string({ minLength: 5, maxLength: 30 }).filter((s) => s.length > 0);

/**
 * Creates a mock database that returns a pending approval record on select,
 * and tracks whether update was called.
 */
function createMockDbWithPendingApproval(
  approvalId: string,
  siteId: string,
  skillName: string,
  args: Record<string, unknown>,
) {
  const updateFn = vi.fn();

  // Build a chainable select mock that returns a pending approval record
  const selectResult = [
    {
      id: approvalId,
      siteId,
      agentName: 'lumibase-copilot',
      skillName,
      arguments: args,
      status: 'pending',
      context: null,
      createdAt: new Date(),
      decidedAt: null,
      decidedBy: null,
    },
  ];

  // `executeApproved` now makes two reads (R2/#472): the approval itself, and the
  // `agent_approvals` row carrying who requested it. The second one ends in
  // `.limit(1)`, which is how this shallow mock tells them apart.
  const whereFn = vi.fn().mockReturnValue(
    Object.assign(Promise.resolve(selectResult), {
      limit: vi.fn().mockResolvedValue([{ requestedByPrincipal: requesterProvenance(siteId) }]),
    }),
  );
  const fromFn = vi.fn().mockReturnValue({ where: whereFn });
  const selectFn = vi.fn().mockReturnValue({ from: fromFn });

  // Update mock — should NOT be called when skill fails
  const updateWhereFn = vi.fn().mockResolvedValue([]);
  const updateSetFn = vi.fn().mockReturnValue({ where: updateWhereFn });
  updateFn.mockReturnValue({ set: updateSetFn });

  const db = {
    select: selectFn,
    insert: vi.fn(),
    update: updateFn,
    delete: vi.fn(),
  };

  return { db: db as unknown as Database, updateFn };
}

describe('Feature: ai-first-cms-engine, Property 7: Execution failure preserves pending state', () => {
  afterEach(() => {
    restoreOriginalHandlers();
    saveOriginalHandlers();
  });

  it('should return status "denied" and NOT update approval when skill handler throws an Error', async () => {
    await fc.assert(
      fc.asyncProperty(
        skillNameArb,
        errorMessageArb,
        approvalIdArb,
        userIdArb,
        argsArb,
        siteIdArb,
        async (skillName, errorMsg, approvalId, userId, args, siteId) => {
          // Arrange: override the skill handler to throw
          const skill = CORE_SKILLS[skillName];
          if (!skill) return;

          skill.handler = async () => {
            throw new Error(errorMsg);
          };

          const { db, updateFn } = createMockDbWithPendingApproval(
            approvalId,
            siteId,
            skillName,
            args,
          );

          const harness = new AISecureHarness({ db, siteId });

          // Act
          const result = await harness.executeApproved(approvalId, userId, ['*'], { kind: 'human', userId: userId });

          // Assert: result has status 'denied'
          expect(result.status).toBe('denied');

          // Assert: result has an error message
          expect(result.message).toBeDefined();
          expect(typeof result.message).toBe('string');
          expect(result.message!.length).toBeGreaterThan(0);

          // Assert: db.update() is NOT called (record stays 'pending')
          expect(updateFn).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 100 },
    );
  });

  it('should return status "denied" and NOT update approval when skill handler throws a non-Error value', async () => {
    await fc.assert(
      fc.asyncProperty(
        skillNameArb,
        approvalIdArb,
        userIdArb,
        argsArb,
        siteIdArb,
        async (skillName, approvalId, userId, args, siteId) => {
          // Arrange: override the skill handler to throw a non-Error value
          const skill = CORE_SKILLS[skillName];
          if (!skill) return;

          skill.handler = async () => {
            throw 'non-error-thrown-value'; // eslint-disable-line no-throw-literal
          };

          const { db, updateFn } = createMockDbWithPendingApproval(
            approvalId,
            siteId,
            skillName,
            args,
          );

          const harness = new AISecureHarness({ db, siteId });

          // Act
          const result = await harness.executeApproved(approvalId, userId, ['*'], { kind: 'human', userId: userId });

          // Assert: result has status 'denied'
          expect(result.status).toBe('denied');

          // Assert: result has an error message
          expect(result.message).toBeDefined();
          expect(typeof result.message).toBe('string');
          expect(result.message!.length).toBeGreaterThan(0);

          // Assert: db.update() is NOT called (record stays 'pending')
          expect(updateFn).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 100 },
    );
  });

  it('should preserve pending state with arbitrary error messages from skill handler', async () => {
    await fc.assert(
      fc.asyncProperty(
        skillNameArb,
        errorMessageArb,
        approvalIdArb,
        userIdArb,
        siteIdArb,
        async (skillName, errorMsg, approvalId, userId, siteId) => {
          // Arrange: override the skill handler to throw with the generated error message
          const skill = CORE_SKILLS[skillName];
          if (!skill) return;

          skill.handler = async () => {
            throw new Error(errorMsg);
          };

          // Stored arguments must satisfy the canonical schema (#454); `{}` would
          // now be refused by `runSkill` before the throwing handler runs, and
          // this property is about the *handler's* error reaching the caller.
          const { db, updateFn } = createMockDbWithPendingApproval(
            approvalId,
            siteId,
            skillName,
            validArgsFor(skillName),
          );

          const harness = new AISecureHarness({ db, siteId });

          // Act
          const result = await harness.executeApproved(approvalId, userId, ['*'], { kind: 'human', userId: userId });

          // Assert: status is 'denied'
          expect(result.status).toBe('denied');

          // Assert: the handler's error reaches the caller through the same
          // redaction every tool error gets (`runErrorMessage` →
          // `redactTraceText`), not verbatim: an arbitrary string can be
          // email- or token-shaped (fast-check found `+@-.AA`), and those are
          // masked on purpose. Comparing against the raw string made this
          // property fail on whichever seed generated such a value.
          expect(result.message).toBe(runErrorMessage(new Error(errorMsg)));

          // Assert: db.update() is NOT called — approval stays 'pending'
          expect(updateFn).not.toHaveBeenCalled();
        },
      ),
      {
        numRuns: 100,
        // Pin the counterexample from seed 1125324672 so the redacted case is
        // exercised on every run, not only when the seed happens to hit it.
        examples: [['listCollections', '+@-.AA', 'approval-0001', 'user-0001', 'site-0001']],
      },
    );
  });

  it('masks an email-shaped handler error but passes a plain one through unchanged', async () => {
    const skillName = 'listCollections';
    const cases: Array<[thrown: string, expected: string]> = [
      ['+@-.AA', '[masked]'],
      ['contact ops@example.com for access', 'contact [masked] for access'],
      ['collection "posts" is locked', 'collection "posts" is locked'],
    ];
    for (const [thrown, expected] of cases) {
      CORE_SKILLS[skillName]!.handler = async () => {
        throw new Error(thrown);
      };
      const { db, updateFn } = createMockDbWithPendingApproval(
        'approval-0001',
        'site-0001',
        skillName,
        validArgsFor(skillName),
      );
      const result = await new AISecureHarness({ db, siteId: 'site-0001' }).executeApproved(
        'approval-0001',
        'user-0001',
        ['*'],
        { kind: 'human', userId: 'user-0001' },
      );
      expect(result.status).toBe('denied');
      expect(result.message).toBe(expected);
      expect(updateFn).not.toHaveBeenCalled();
    }
  });
});
