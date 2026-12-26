import { describe, it, expect, vi } from 'vitest';
import * as fc from 'fast-check';
import { AISecureHarness, CORE_SKILLS } from '../ai-harness';
import type { Database } from '@lumibase/database';
import { argsForProperty } from '../../test-utils/agent-tool-args';
import { requesterProvenance } from '../../test-utils/approval-provenance';

// The requester's rights are re-resolved from RBAC at decision time (#472). This
// suite models the database with a shallow mock, so that resolution is stubbed to
// "still allowed" and the intersection rule itself stays real — the property under
// test here is the decision flow, not the resolver.
vi.mock('../approval-requester', async (importOriginal) => {
  const { approvalRequesterModuleMock } = await import('../../test-utils/approval-provenance');
  return approvalRequesterModuleMock(importOriginal);
});

/**
 * Feature: ai-first-cms-engine, Property 5: Approval execution flow — phê duyệt thực thi đúng
 *
 * With any Approval_Record in 'pending' status belonging to the current siteId,
 * when calling harness.executeApproved(approvalId, userId, ['*']) and the skill executes
 * successfully, then:
 * (a) result has status === 'executed'
 * (b) Approval_Record is updated to status === 'approved'
 * (c) decidedAt is recorded
 * (d) decidedBy === userId
 *
 * **Validates: Requirements 3.1, 3.2, 6.1**
 */

/**
 * Skills with no offline behaviour: their handler requires a service that this
 * serviceless harness does not have, so it throws `*_NOT_CONFIGURED` rather
 * than returning a success-shaped stub (#453 — an unwired dependency must never
 * be indistinguishable from a real side effect).
 *
 * Derived by probing the handler rather than by name, so a newly added write
 * skill is classified by what it actually does. The missing-service contract
 * itself is asserted in g1-missing-service.test.ts.
 */
async function hasNoOfflineBehaviour(name: string): Promise<boolean> {
  try {
    await CORE_SKILLS[name]!.handler({});
    return false;
  } catch (err) {
    return /NOT_CONFIGURED/.test(err instanceof Error ? err.message : String(err));
  }
}

const NO_OFFLINE_SKILLS = new Set<string>(
  (await Promise.all(
    Object.keys(CORE_SKILLS).map(async (name) => ((await hasNoOfflineBehaviour(name)) ? name : '')),
  )).filter(Boolean),
);

function isOfflineWriteSkill(name: string): boolean {
  return NO_OFFLINE_SKILLS.has(name);
}

// Safe skills that will execute successfully (not dangerous, handlers return data)
const SAFE_SKILL_NAMES = Object.entries(CORE_SKILLS)
  .filter(([name, skill]) => {
    const requiresSchemaWrite = skill.requiredCapabilities.some((capability) => capability.startsWith('schema:') && capability !== 'schema:read');
    const startsWithDelete = name.startsWith('delete');
    // Deployment/cdc-feed skills have no offline handler behaviour (they
    // require a runtime KeyProvider / real tenant db, absent here) and
    // deliberately error instead of stubbing — they are covered by
    // deployment/__tests__ and cdc-feed-skills-hitl.test.ts instead.
    // Since #453 every WRITE handler behaves the same way: without its service
    // it throws `*_NOT_CONFIGURED` rather than returning a success-shaped stub,
    // so a serviceless harness can only exercise read handlers. The
    // missing-service contract itself is covered by g1-missing-service.test.ts.
    const noOffline = ['deployments', 'cdc-feed'].includes(skill.service) || isOfflineWriteSkill(name);
    return !requiresSchemaWrite && !startsWithDelete && !noOffline;
  })
  .map(([name]) => name);

// All skill names (including dangerous ones) — the executeApproved method
// runs any skill stored in the approval record regardless of risk
// classification. Deployment/cdc-feed skills are excluded: they have no
// offline handler behaviour (require a runtime KeyProvider / real tenant db),
// so they can't be executed in this mock harness; their approval/execution
// paths are covered in deployment tests and cdc-feed-skills-hitl.test.ts.
const ALL_SKILL_NAMES = Object.entries(CORE_SKILLS)
  .filter(([name, skill]) =>
    !['deployments', 'cdc-feed'].includes(skill.service) && !isOfflineWriteSkill(name))
  .map(([name]) => name);

// Arbitrary: approvalId — nanoid-like string (21 alphanumeric chars)
const approvalIdArb = fc.string({ minLength: 21, maxLength: 21, unit: fc.constantFrom(
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'.split(''),
) });

// Arbitrary: userId — non-empty string
const userIdArb = fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0);

// Arbitrary: pick a skill name from CORE_SKILLS (all skills, since approval can store any)
const skillNameArb = fc.constantFrom(...ALL_SKILL_NAMES);

// Arbitrary: generate random arguments for the skill
const argsArb = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 20 }).filter((s) => /^[a-zA-Z_]/.test(s)),
  fc.oneof(fc.string(), fc.integer(), fc.boolean()),
  { minKeys: 0, maxKeys: 5 },
);

// Arbitrary: siteId — non-empty string
const siteIdArb = fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0);

/**
 * Creates a mock database that:
 * - db.select().from().where() returns a pending approval record
 * - db.update().set().where() captures the update call for verification
 */
function createMockDbForApproval(record: {
  id: string;
  siteId: string;
  skillName: string;
  arguments: Record<string, unknown>;
  status: string;
}) {
  // Track update calls
  const updateSetArgs: Record<string, unknown>[] = [];

  // Mock: db.select().from().where() → returns [record]. Since #472 there is a
  // second read for the approval's recorded requester, distinguished here by its
  // trailing `.limit(1)`.
  const mockWhere = vi.fn().mockImplementation(() =>
    Object.assign(Promise.resolve([record]), {
      limit: vi
        .fn()
        .mockResolvedValue([{ requestedByPrincipal: requesterProvenance(record.siteId) }]),
    }),
  );
  const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
  const mockSelect = vi.fn().mockReturnValue({ from: mockFrom });

  // Mock: db.update().set().where() → resolves; .where().returning() → [{id}]
  // (a successful status='pending' claim). The where() result is both awaitable
  // (for callers that don't chain .returning()) and exposes .returning().
  const mockReturning = vi.fn().mockResolvedValue([{ id: record.id }]);
  const mockUpdateWhere = vi.fn().mockImplementation(() => {
    const thenable = Promise.resolve(undefined) as Promise<undefined> & {
      returning: typeof mockReturning;
    };
    thenable.returning = mockReturning;
    return thenable;
  });
  const mockSet = vi.fn().mockImplementation((setData: Record<string, unknown>) => {
    updateSetArgs.push(setData);
    return { where: mockUpdateWhere };
  });
  const mockUpdate = vi.fn().mockReturnValue({ set: mockSet });

  const db = {
    select: mockSelect,
    update: mockUpdate,
    insert: vi.fn(),
    delete: vi.fn(),
  } as unknown as Database;

  return { db, updateSetArgs, mockSelect, mockUpdate, mockSet, mockUpdateWhere };
}

describe('Feature: ai-first-cms-engine, Property 5: Approval execution flow — phê duyệt thực thi đúng', () => {
  it('pending approval with successful skill execution returns status "executed" and updates record to "approved"', async () => {
    await fc.assert(
      fc.asyncProperty(
        approvalIdArb,
        userIdArb,
        skillNameArb,
        argsArb,
        siteIdArb,
        async (approvalId, userId, skillName, args, siteId) => {
          // Arrange: create a pending approval record. Stored arguments go
          // through `runSkill`, which since #454 enforces the canonical input
          // schema — so the record has to hold arguments that could actually
          // execute. The subject of this property is the approval bookkeeping.
          const pendingRecord = {
            id: approvalId,
            siteId,
            skillName,
            arguments: argsForProperty(skillName, args),
            status: 'pending',
            agentName: 'lumibase-copilot',
            context: null,
            createdAt: new Date(),
            decidedAt: null,
            decidedBy: null,
          };

          const { db, updateSetArgs } = createMockDbForApproval(pendingRecord);
          const harness = new AISecureHarness({ db, siteId });

          // Act: execute the approved action
          const result = await harness.executeApproved(approvalId, userId, ['*'], { kind: 'human', userId: userId });

          // Assert (a): result has status === 'executed'
          expect(result.status).toBe('executed');

          // Assert: result has data from the skill handler
          expect(result.data).toBeDefined();

          // Assert (b), (c), (d): database update was called with correct values
          expect(updateSetArgs.length).toBe(1);
          const setData = updateSetArgs[0]!;

          // (b) status updated to 'approved'
          expect(setData['status']).toBe('approved');

          // (c) decidedAt is recorded (must be a Date)
          expect(setData['decidedAt']).toBeInstanceOf(Date);

          // (d) decidedBy === userId
          expect(setData['decidedBy']).toBe(userId);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('executeApproved returns data matching the skill handler output', async () => {
    await fc.assert(
      fc.asyncProperty(
        approvalIdArb,
        userIdArb,
        fc.constantFrom(...SAFE_SKILL_NAMES),
        argsArb,
        siteIdArb,
        async (approvalId, userId, skillName, args, siteId) => {
          // Arrange. Same reason as above: the stored arguments must satisfy the
          // canonical schema, otherwise `runSkill` refuses them and this property
          // would measure validation instead of the handler's output.
          const storedArgs = argsForProperty(skillName, args);
          const pendingRecord = {
            id: approvalId,
            siteId,
            skillName,
            arguments: storedArgs,
            status: 'pending',
            agentName: 'lumibase-copilot',
            context: null,
            createdAt: new Date(),
            decidedAt: null,
            decidedBy: null,
          };

          const { db } = createMockDbForApproval(pendingRecord);
          const harness = new AISecureHarness({ db, siteId });

          // Act
          const result = await harness.executeApproved(approvalId, userId, ['*'], { kind: 'human', userId: userId });

          // Assert: result data matches what the skill handler returns
          expect(result.status).toBe('executed');
          expect(result.data).toBeDefined();

          // The skill handler should have been called — verify data is not null/undefined
          // Each CORE_SKILLS handler returns a specific object shape
          const skill = CORE_SKILLS[skillName];
          if (skill) {
            const expectedData = await skill.handler(storedArgs);
            expect(result.data).toEqual(expectedData);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('denies pending approval execution when the approver lacks the stored skill capabilities', async () => {
    const pendingRecord = {
      id: 'approval-with-schema-write',
      siteId: 'site-with-approval',
      skillName: 'deleteCollection',
      arguments: { name: 'posts' },
      status: 'pending',
      agentName: 'lumibase-copilot',
      context: null,
      createdAt: new Date(),
      decidedAt: null,
      decidedBy: null,
    };

    const { db, updateSetArgs } = createMockDbForApproval(pendingRecord);
    const harness = new AISecureHarness({ db, siteId: pendingRecord.siteId });

    const result = await harness.executeApproved(
      pendingRecord.id,
      'low-privilege-user',
      ['items:read'],
      { kind: 'human', userId: 'low-privilege-user' },
    );

    // The message names both sides since #472: the check is against
    // requester ∩ decider, so "the approver lacks it" is only half the reason a
    // denial can happen, and an operator reading the message needs to know which
    // set was consulted.
    expect(result).toEqual({
      status: 'denied',
      message: 'Insufficient capabilities for requester ∩ decider',
    });
    expect(updateSetArgs).toHaveLength(0);
  });

  it('denies when a concurrent decision already claimed the approval (CWE-362/367)', async () => {
    // Simulate the race: the record reads as pending, but the guarded commit
    // UPDATE (status='pending') affects zero rows because another request won.
    const pendingRecord = {
      id: 'concurrent-approval-id-01',
      siteId: 'site-1',
      skillName: SAFE_SKILL_NAMES[0]!,
      arguments: {},
      status: 'pending' as const,
      agentName: 'lumibase-copilot',
      context: null,
      createdAt: new Date(),
      decidedAt: null,
      decidedBy: null,
    };

    const { db } = createMockDbForApproval(pendingRecord);
    // Override .returning() to report "no rows updated" (lost the race).
    (db as unknown as { update: ReturnType<typeof vi.fn> }).update = vi
      .fn()
      .mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

    const harness = new AISecureHarness({ db, siteId: pendingRecord.siteId });
    const result = await harness.executeApproved(pendingRecord.id, 'user-b', ['*'], { kind: 'human', userId: 'user-b' });

    expect(result.status).toBe('denied');
    expect(result.message).toMatch(/already processed/i);
  });
});
