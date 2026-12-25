import { z } from 'zod';
import { FEATURE_KEY_PATTERN, FEATURE_MEMBER_ID_PATTERN } from './descriptor';

/**
 * Release flags only a signed-in person may change, so an agent cannot even
 * name one in a change. Mirrors `humanOnly` in the CMS registry, which this
 * package cannot import; a CMS test keeps the two equal.
 */
export const HUMAN_ONLY_FLAG_KEYS = ['agent-runs.scoped-credentials', 'content-os.agent-review', 'content-os.veto-window', 'feature-lifecycle.agent-writes'] as const;

const MAX_ENTRIES = 20;
const key = z.string().max(100).regex(FEATURE_KEY_PATTERN).describe('Feature key from listFeatures.');
const member = z.string().max(100).regex(FEATURE_MEMBER_ID_PATTERN);

const change = z
  .object({
    flags: z
      .record(z.string().min(1).max(200), z.boolean().nullable())
      .refine((value) => Object.keys(value).length <= MAX_ENTRIES, `At most ${MAX_ENTRIES} flags.`)
      .refine(
        (value) => !HUMAN_ONLY_FLAG_KEYS.some((flag) => Object.hasOwn(value, flag)),
        'HUMAN_ONLY_SWITCH: this switch can only be changed by a signed-in person.',
      )
      .optional()
      .describe('Release-flag key to true, false, or null to forget the choice of the site.'),
    config: z
      .record(member, z.unknown())
      .refine((value) => Object.keys(value).length <= MAX_ENTRIES, `At most ${MAX_ENTRIES} fields.`)
      .optional()
      .describe('Config field id to its new value; getFeature returns the schema of each.'),
    unset: z.array(member).max(MAX_ENTRIES).optional().describe('Config field ids to reset to their default.'),
  })
  .strict();

const reason = z.string().trim().min(10).max(500);

/** Agent tools of the feature catalog, for site admins, and of upgrades, for the bootstrap admin. */
export const FeatureLifecycleToolSchemas = {
  getUpgradeStatus: z.object({}).strict(),
  preflightUpgrade: z.object({}).strict(),
  listFeatures: z.object({}).strict(),
  getFeature: z.object({ key }).strict(),
  preflightFeature: z.object({ key, change: change.optional() }).strict(),
  verifyFeature: z.object({ key }).strict(),
  listFeatureChanges: z
    .object({
      feature: key.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.uuid().optional().describe('Id of the last change you have: continues after it.'),
    })
    .strict(),
  proposeFeatureChange: z
    .object({
      key,
      change,
      reason: reason.describe('Why, for the person who decides.'),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/).describe('From preflightFeature for this same change.'),
    })
    .strict(),
  rollbackFeatureChange: z
    .object({ changeId: z.uuid().describe('Id of the change to undo, from listFeatureChanges.'), reason })
    .strict(),
} as const satisfies Record<string, z.ZodType>;

export type FeatureLifecycleToolName = keyof typeof FeatureLifecycleToolSchemas;
export const FEATURE_LIFECYCLE_TOOL_NAMES = Object.keys(FeatureLifecycleToolSchemas) as FeatureLifecycleToolName[];
