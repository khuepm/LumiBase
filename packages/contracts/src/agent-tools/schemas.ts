import { AGENT_SCOPE_PATTERN, AgentRunToolSchemas } from '../agent-runs';
import { z } from 'zod';
import { CdcOperationSchema, CdcSubscriptionKindSchema } from '../schemas/cdc-feed';
import { CONDITION_UPGRADE_ACTIONS } from '../schemas/flow-upgrade';
import { DeploymentStatusSchema } from '../schemas/deployment';
import { BackendTemplateToolSchemas } from '../backend-templates/tools';
import { FormToolSchemas } from './forms';
import { FeatureLifecycleToolSchemas } from '../feature-catalog/tools';
import { SiteDoctorToolSchemas } from '../site-doctor/tools';
import { ThemeOverridesSchema } from '../schemas/site-config';

/**
 * Nguồn schema **chuẩn duy nhất** cho agent tool (governed MCP contract, #454).
 *
 * Vì sao tồn tại: trước đây `tools/list` quảng bá `{type:'object'}` cho mọi tool
 * và harness **không validate gì**, nên `createItem {}` vẫn tới được
 * `ItemService.create(undefined, …)` và `deleteItem {}` vẫn park được một
 * approval không thể thực thi. Hai transport lại có hai bộ schema rời nhau —
 * stdio validate bằng Zod riêng, HTTP MCP không validate.
 *
 * File này là **một** định nghĩa cho cả hai:
 *   - harness CMS validate `args` trước mọi side effect (`AgentToolSchemas`);
 *   - `tools/list` quảng bá JSON Schema suy ra từ đúng Zod đó (`jsonSchemaFor`).
 *
 * Nguyên tắc khi thêm schema mới:
 *   1. Chỉ khai field mà **handler thật sự đọc**. Khai rộng hơn handler là hứa
 *      một contract không được tôn trọng (xem ca `create_collection` quảng bá 18
 *      property nhưng handler đọc 2).
 *   2. `.strict()` để field lạ bị **từ chối** thay vì rụng âm thầm — chính lớp
 *      lỗi của `update_item` (REST strip key ngoài envelope ⇒ 200 OK, patch rỗng).
 *   3. Giữ nguyên tên key mà handler đọc. Cần đổi tên thì làm ở tầng alias
 *      mapping, không phải ở đây.
 */

/** Tên collection/field: snake_case, khớp validator của REST. */
const slug = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z][a-z0-9_]{0,62}$/, 'phải là snake_case bắt đầu bằng chữ thường');

const id = z.string().min(1);
const record = z.record(z.string(), z.unknown());

/**
 * Content migration input (#728): the content model part of a
 * `contentful space export` (content types + locales). Entries and assets are
 * not sent to the agent; they are imported by `lumibase migrate --apply`.
 */
const contentMigrationInput = z
  .object({
    source: z.literal('contentful'),
    contentTypes: z.array(record).min(1).max(200),
    locales: z.array(record).max(100).optional(),
    collectionPrefix: z.string().regex(/^[a-z][a-z0-9_]{0,20}$/).optional(),
    localeMap: z.record(z.string(), z.string()).optional(),
  })
  .strict();

/**
 * Outbound webhook fields, mirroring `webhookSchema` in `apps/cms/src/routes/webhooks.ts`.
 *
 * The route's `.default()`s are written as `.optional()` here on purpose: the
 * harness validates but forwards the caller's own `args`, so a default would only
 * describe what REST does, not what the skill receives. The columns carry the
 * same defaults (`[]`, `[]`, `{}`, `'active'`) at the DB level.
 */
const webhookInput = z.object({
  name: z.string().min(1).max(255),
  url: z.string().url(),
  actions: z.array(z.string()).optional(),
  collections: z.array(z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  secret: z.string().nullable().optional(),
});

/** Extension slot types, matching `EXTENSION_TYPES` in `apps/cms/src/routes/extensions.ts`. */
const EXTENSION_TYPES = ['interface', 'display', 'layout', 'panel', 'module', 'hook', 'endpoint'] as const;

/**
 * Same protocol gate as `bundleUrlSchema` in `apps/cms/src/routes/extensions.ts`:
 * `https:`/`http:`, or `data:text/javascript`. Without it the skill would persist a
 * `javascript:` bundle URL that `POST /extensions` refuses.
 */
const extensionBundleUrl = z
  .string()
  .min(1)
  .refine(
    (raw) => {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return false;
      }
      if (url.protocol === 'https:' || url.protocol === 'http:') return true;
      if (url.protocol === 'data:') return url.pathname.startsWith('text/javascript');
      return false;
    },
    { message: 'bundleUrl must be an https:, http:, or data:text/javascript URL.' },
  );

/** Fields `ExtensionsService.installExtension` writes (`ExtensionInput`). */
const extensionInput = z.object({
  key: z
    .string()
    .regex(/^[a-z0-9_:-]+$/)
    .optional(),
  name: z.string().min(1),
  version: z.string().min(1),
  type: z.enum(EXTENSION_TYPES),
  enabled: z.boolean().optional(),
  bundleUrl: extensionBundleUrl,
  manifest: z.record(z.string(), z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
});

/** Editor coordinates of a flow node; the runner ignores them (B116). */
export const flowNodePosition = z.object({
  x: z.number().finite().min(-1_000_000).max(1_000_000),
  y: z.number().finite().min(-1_000_000).max(1_000_000),
});

/** `updatedAt` of a flow exactly as it was read: the version a change is based on. */
const flowVersion = z.iso.datetime({ offset: true }).describe('The updatedAt you read on the flow.');

/** Canonical flow node, the runtime `FlowNode` shape (`schemas/flow-graph.ts`). */
const flowNode = z.object({
  id: z.string(),
  key: z.string(),
  options: record.optional(),
  next: z.string().nullable().optional(),
  onError: z.string().nullable().optional(),
  // Explicit branches (J10, #517), as `flowSchema` in `apps/cms` accepts them.
  // Without the key this object stripped them, so a governed `createFlow`
  // saved a branching node without its branches (#716 review).
  branches: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().nullable()).optional(),
  // Editor coordinates (B116): stripped before, so every save moved the nodes.
  position: flowNodePosition.optional(),
});

/**
 * Bounds for the `askUser` clarification tool (#710), shared by the harness
 * (question), the answer route (answer) and Studio (input `maxLength`).
 * `timeoutMinutes` defaults to {@link ASK_USER_DEFAULT_TIMEOUT_MINUTES}.
 */
export const ASK_USER_LIMITS = {
  question: 1000,
  option: 200,
  options: 10,
  context: 2000,
  answer: 2000,
  /** Seven days. */
  timeoutMinutes: 10_080,
} as const;

/** One day: long enough for a person to see it, short enough not to hold a goal for a week. */
export const ASK_USER_DEFAULT_TIMEOUT_MINUTES = 1440;

/** Standard 5-field cron — the same pattern `intentInputSchema` enforces. */
const CRON_5_FIELD = /^(\S+\s+){4}\S+$/;

/**
 * Schema theo **tên skill** trong `CORE_SKILLS`.
 *
 * Phủ mọi skill ghi và, từ B204 (#716), cả các skill đọc từng quảng bá
 * `{type:"object"}`. Skill nào còn thiếu schema thì harness bỏ qua validation
 * (fail-open có chủ ý cho skill đọc mới chưa được khai).
 */
export const AgentToolSchemas = {
  aiContentAssist: z.object({
    collection: z.string().min(1), itemId: id.optional(), fieldName: z.string().optional(),
    instruction: z.string().optional(), currentContent: z.string().optional(), grounded: z.boolean().optional(),
  }).strict(),
  // ── items ────────────────────────────────────────────────────────────────
  createItem: z
    .object({
      collection: slug,
      data: record,
      status: z.enum(['draft', 'published']).optional(),
    })
    .strict(),
  updateItem: z
    .object({
      collection: slug,
      id,
      data: record,
      status: z.enum(['draft', 'published', 'archived']).optional(),
      // Precondition: field → the value the item must still hold when the
      // update runs (also when it runs after an approval). Any difference
      // refuses the update with ITEM_PRECONDITION_FAILED before it writes.
      expect: z.record(slug, z.unknown()).optional(),
    })
    .strict(),
  deleteItem: z.object({ collection: slug, id }).strict(),

  // ── content versions (#585) ──────────────────────────────────────────────
  // These skills advertised a hand-written schema on `tools/list` but had no
  // canonical entry, so the harness never validated them: `deleteVersion {}`
  // parked an approval that could never execute, and `updateVersion` accepted
  // a non-object `data`. Same fields and required lists as the old hand-written
  // schemas (and the `@lumibase/ai-skills` descriptors).
  createVersion: z.object({ collection: id, itemId: id, key: id, name: z.string().min(1) }).strict(),
  updateVersion: z
    .object({ collection: id, itemId: id, key: id, data: record.optional(), name: z.string().min(1).optional() })
    .strict(),
  deleteVersion: z.object({ collection: id, itemId: id, key: id }).strict(),
  promoteVersion: z.object({ collection: id, itemId: id, key: id }).strict(),
  /** The reconciler's draft step (`goal-dispatch-service.ts`) sends exactly these keys. */
  repairTranslation: z
    .object({
      collection: id,
      itemId: id,
      field: z.string().min(1).describe('Item field holding a locale-keyed object.'),
      locale: z.string().min(1).describe('Locale to fill in.'),
      versionKey: id.describe('Deterministic draft branch key for this drift.'),
      sourceLocale: z.string().min(1).optional().describe('Locale to translate from; inferred when omitted.'),
    })
    .strict(),

  // ── deployments (#585) ───────────────────────────────────────────────────
  /**
   * `targetId` is required: without it the dangerous skill parked an approval
   * for `trigger('')`, which can never run. Strict also refuses `__runId`, a key
   * the handler read into `triggeredBy` although no caller is meant to set it.
   */
  triggerDeployment: z
    .object({ targetId: id, branch: z.string().optional(), reason: z.string().optional() })
    .strict(),

  // ── schema ───────────────────────────────────────────────────────────────
  planContentMigration: contentMigrationInput,
  applyContentMigrationSchema: contentMigrationInput,
  createCollection: z.object({ name: slug, singleton: z.boolean().optional() }).strict(),
  deleteCollection: z.object({ name: slug }).strict(),
  createField: z
    .object({
      collection: slug,
      name: slug,
      type: z.string().min(1),
      required: z.boolean().optional(),
      /** Forwarded to `FieldInput.interface`; defaults to `'input'`. */
      interface: z.string().min(1).optional(),
      note: z.string().nullable().optional(),
    })
    .strict(),
  deleteField: z
    .object({
      collection: slug,
      name: slug,
      /**
       * Forwarded to `SchemaService.deleteField`'s `FieldDeleteOptions.force`,
       * which is what `DELETE …/fields/:field?force=true` uses. Declared because
       * the handler honours it — omitting it would have made the governed path
       * reject an argument REST accepts.
       */
      force: z.boolean().optional(),
    })
    .strict(),
  /**
   * The handler passes `args` straight to `SchemaService.createRelation`, which
   * takes the whole `RelationInput`; this mirrors `relationInputSchema` in
   * `routes/relations.ts` field for field. Strict matters beyond hygiene here: the
   * service spreads its input into the insert, so an unlisted key such as `id`
   * would otherwise reach the row.
   */
  createRelation: z
    .object({
      manyCollection: z.string().min(1),
      manyField: z.string().min(1),
      oneCollection: z.string().min(1),
      oneField: z.string().nullable().optional(),
      junctionCollection: z.string().nullable().optional(),
      type: z.enum(['m2o', 'o2m', 'm2m', 'm2a']).optional(),
      aliasField: z.string().nullable().optional(),
      relatedDisplayTemplate: z.string().nullable().optional(),
      junctionManyField: z.string().nullable().optional(),
      junctionOneField: z.string().nullable().optional(),
      sortField: z.string().nullable().optional(),
      onDelete: z.enum(['restrict', 'cascade', 'set null', 'no action']).optional(),
      meta: record.optional(),
    })
    .strict(),
  deleteRelation: z.object({ id }).strict(),

  // ── access ───────────────────────────────────────────────────────────────
  createRole: z
    .object({
      name: z.string().min(1).max(128),
      key: z.string().min(1).optional(),
      description: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      parentId: z.string().nullable().optional(),
      adminAccess: z.boolean().optional(),
      appAccess: z.boolean().optional(),
    })
    .strict(),
  deleteRole: z.object({ id }).strict(),
  createPolicy: z
    .object({
      name: z.string().min(1).max(128),
      key: z.string().min(1).optional(),
      description: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      adminAccess: z.boolean().optional(),
      appAccess: z.boolean().optional(),
      rules: z.unknown().optional(),
    })
    .strict(),
  deletePolicy: z.object({ id }).strict(),

  // ── automation ───────────────────────────────────────────────────────────
  /**
   * The six columns the handler inserts, with the shapes of `flowSchema` in
   * `services/flow-management.ts`. `graph` and its nodes stay non-strict like the
   * route's: an unknown key is dropped, not refused. The editor's `position` is a
   * declared key and is kept.
   *
   * The shared flow-management service also validates active graphs and schedule
   * cron, and computes nextRunAt for both REST and governed calls.
   */
  createFlow: z
    .object({
      name: z.string().min(1),
      description: z.string().optional(),
      status: z.enum(['active', 'inactive', 'draft']).optional(),
      triggerType: z.enum(['webhook', 'event', 'schedule', 'manual']),
      triggerOptions: record.optional(),
      graph: z.object({
        entry: z.string().optional(),
        nodes: z.array(flowNode).optional(),
      }),
    })
    .strict(),
  deleteFlow: z.object({ id }).strict(),
  runFlow: z.object({ id, input: record.optional() }).strict(),
  // Flow checks, history and changes (E06). `baseUpdatedAt` is required here and
  // optional over REST: an approval can be decided long after it was asked for.
  checkFlows: z.object({}).strict(),
  listFlowRevisions: z.object({ id, limit: z.number().int().min(1).max(50).optional() }).strict(),
  // `change` is a union so that "exactly one of the two" is part of the
  // advertised JSON Schema, not a rule an agent finds out by being refused.
  updateFlow: z
    .object({
      id,
      baseUpdatedAt: flowVersion,
      change: z.union([
        z
          .object({
            patch: z
              .object({
                name: z.string().min(1).optional(),
                description: z.string().optional(),
                status: z.enum(['active', 'inactive', 'draft']).optional(),
                triggerType: z.enum(['webhook', 'event', 'schedule', 'manual']).optional(),
                triggerOptions: record.optional(),
                graph: z.object({ entry: z.string().optional(), nodes: z.array(flowNode).optional() }).optional(),
              })
              .strict(),
          })
          .strict(),
        z
          .object({
            conditionUpgrade: z
              .array(z.object({ nodeId: z.string().min(1), action: z.enum(CONDITION_UPGRADE_ACTIONS) }).strict())
              .min(1)
              .max(200),
          })
          .strict(),
      ]),
    })
    .strict(),
  revertFlow: z.object({ id, baseUpdatedAt: flowVersion, revisionId: id }).strict(),
  /**
   * Top-level constraints of `intentInputSchema` (`services/intent-service.ts`).
   * `IntentService.create` re-parses with that schema, so the rule union, `budget`
   * and `maintenanceWindow` internals are checked there; this layer refuses what
   * can be refused without duplicating the rule DSL — unknown keys, a missing or
   * empty rule list, a malformed cron — before an approval can be parked for it.
   */
  createIntent: z
    .object({
      name: z.string().min(1).max(120),
      collection: z.string().min(1).max(120),
      rules: z.array(record).min(1).max(50),
      schedule: z.string().regex(CRON_5_FIELD, 'schedule must be a 5-field cron expression'),
      budget: record.optional(),
      autonomyCap: z.number().int().min(0).max(4).optional(),
      maintenanceWindow: record.nullable().optional(),
    })
    .strict(),
  deleteIntent: z.object({ id }).strict(),

  // ── config ───────────────────────────────────────────────────────────────
  upsertSetting: z.object({ key: z.string().min(1), value: z.unknown(), scope: z.string().optional() }).strict(),
  deleteSetting: z.object({ key: z.string().min(1) }).strict(),
  /** A/B experiments (#763): read the report / propose promoting the winner (HITL). */
  analyzeExperiment: z.object({ experimentId: z.string().min(1) }).strict(),
  promoteExperimentWinner: z
    .object({ experimentId: z.string().min(1), arm: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), rationale: z.string().max(2000).optional() })
    .strict(),
  /**
   * Figma design tokens → Studio theme (#758). `tokens` is the `tokens` object a
   * Figma preview returns; the handler checks its shape.
   */
  mapDesignTokens: z.object({ tokens: record }).strict(),
  /** Replaces the site's Studio theme overrides; values use the Studio token whitelist. */
  applyThemeOverrides: z.object({ themeOverrides: ThemeOverridesSchema }).strict(),
  createTranslation: z
    .object({
      language: z.string().min(1),
      namespace: z.string().min(1),
      key: z.string().min(1),
      value: z.string(),
      status: z.string().optional(),
    })
    .strict(),
  /**
   * `ConfigService.updateTranslation` spreads the patch into `.set()`, so without
   * `.strict()` a `siteId` key would reach the UPDATE.
   */
  updateTranslation: z
    .object({
      id,
      language: z.string().min(1).optional(),
      namespace: z.string().min(1).optional(),
      key: z.string().min(1).optional(),
      value: z.string().optional(),
      status: z.string().optional(),
    })
    .strict(),
  deleteTranslation: z.object({ id }).strict(),
  createWebhook: webhookInput.strict(),
  /**
   * `ConfigService.updateWebhook` hands the patch to `.set()` verbatim — the same
   * `siteId` exposure as `updateTranslation`, closed the same way.
   */
  updateWebhook: webhookInput.partial().extend({ id }).strict(),
  deleteWebhook: z.object({ id }).strict(),

  // ── api keys / users / teams ──────────────────────────────────────────────
  createApiKey: z
    .object({
      name: z.string().min(1).max(96),
      description: z.string().max(512).optional(),
      expiresAt: z.string().nullable().optional(),
      metadata: record.optional(),
      /** Binds the key to one external agent (#1116). Accepted while the site has that feature on. */
      agentScope: z.string().regex(AGENT_SCOPE_PATTERN).optional(),
    })
    .strict(),
  rotateApiKey: z.object({ id, expiresAt: z.string().nullable().optional() }).strict(),
  revokeApiKey: z.object({ id }).strict(),
  inviteUser: z.object({ email: z.string().email(), roleId: z.string().optional() }).strict(),
  updateUser: z
    .object({ id, roleId: z.string().nullable().optional(), status: z.string().optional() })
    .strict(),
  removeUser: z.object({ id }).strict(),
  createTeam: z.object({ name: z.string().min(1).max(128), description: z.string().nullable().optional() }).strict(),
  deleteTeam: z.object({ id }).strict(),
  addTeamMember: z.object({ teamId: id, userId: id }).strict(),
  removeTeamMember: z.object({ teamId: id, userId: id }).strict(),

  // ── extensions ───────────────────────────────────────────────────────────
  /**
   * ExtensionsService applies the same signature, reserved namespace and
   * per-action permission checks to REST and governed calls.
   */
  installExtension: extensionInput.strict(),
  /**
   * `ExtensionsService.updateExtension` hands the patch to `.set()` verbatim, so
   * before this schema `siteId` (null means "global"), `isOfficial` or
   * `verifiedAt` could reach the UPDATE. Strict closes that.
   */
  updateExtension: extensionInput.partial().extend({ id }).strict(),
  uninstallExtension: z.object({ id }).strict(),

  // ── cdc ──────────────────────────────────────────────────────────────────
  createCdcSubscription: z
    .object({
      name: z.string().min(1).max(128),
      kind: CdcSubscriptionKindSchema,
      collections: z.array(z.string().min(1)).optional(),
      operations: z.array(CdcOperationSchema).optional(),
      webhookId: z.string().min(1).optional(),
      extensionName: z.string().min(1).optional(),
      payload_mode: z.enum(['reference', 'snapshot']).optional(),
    })
    .strict()
    .superRefine((sub, ctx) => {
      // Same conditional requirements as `CdcSubscriptionCreateSchema`, raised
      // here so the call is refused before an approval is parked for it.
      if (sub.kind === 'webhook' && !sub.webhookId) {
        ctx.addIssue({ code: 'custom', path: ['webhookId'], message: 'webhookId is required for kind=webhook' });
      }
      if (sub.kind === 'extension' && !sub.extensionName) {
        ctx.addIssue({
          code: 'custom',
          path: ['extensionName'],
          message: 'extensionName is required for kind=extension',
        });
      }
    }),
  /**
   * The handler only rewinds by time (`replay(id, { occurredAfter })`), so
   * `occurredAfter` is required, with the same `datetime` check as REST's
   * `occurred_after` (#585). Optional, a call without it parked an approval for
   * `new Date('')`, which can never execute.
   */
  replayCdcSubscription: z
    .object({ subscriptionId: id, occurredAfter: z.string().datetime() })
    .strict(),
  deleteCdcSubscription: z.object({ subscriptionId: id }).strict(),

  // ── clarification (#710) ─────────────────────────────────────────────────
  /**
   * Pauses the run and asks a human. The harness intercepts this skill: it
   * never reaches a handler, it parks the run in `waiting_user` and records a
   * `kind = 'question'` row in `agent_approvals`. The limits bound what a run
   * can push into the Studio inbox and into a notification.
   */
  askUser: z
    .object({
      question: z.string().min(1).max(ASK_USER_LIMITS.question),
      // Trimmed, like the answer the API and Studio compare against them: an
      // untrimmed `"yes "` could never be matched by a choice-only answer.
      options: z
        .array(z.string().trim().min(1).max(ASK_USER_LIMITS.option))
        .min(2)
        .max(ASK_USER_LIMITS.options)
        .optional(),
      allowFreeText: z.boolean().optional(),
      context: z.string().max(ASK_USER_LIMITS.context).optional(),
      timeoutMinutes: z.number().int().min(1).max(ASK_USER_LIMITS.timeoutMinutes).optional(),
    })
    .strict()
    .superRefine((input, ctx) => {
      // "Choose one of these" with nothing to choose from could never be answered.
      if (input.allowFreeText === false && !input.options) {
        ctx.addIssue({ code: 'custom', path: ['options'], message: 'options are required when allowFreeText is false' });
      }
      // Two options that read the same after trimming are one choice offered twice.
      const seen = new Set<string>();
      input.options?.forEach((option, index) => {
        if (seen.has(option)) {
          ctx.addIssue({ code: 'custom', path: ['options', index], message: 'options must be unique' });
        }
        seen.add(option);
      });
    }),
  /**
   * An agent proposes a new Site Skill (#712, B201). Always parked for a human
   * (the skill is `dangerous`) and, once approved, created as a **draft**: an
   * admin still has to activate it. Limits mirror the site-skill API.
   */
  proposeSiteSkill: z
    .object({
      slug: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug must be lowercase letters, digits and single hyphens')
        .refine((slug) => !['import', 'export', 'match'].includes(slug), 'slug is reserved'),
      name: z.string().trim().min(1).max(120),
      description: z.string().trim().max(500).optional(),
      body: z.string().min(1).max(12_000).describe('The playbook in Markdown.'),
      triggers: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
      surfaces: z.array(z.enum(['copilot', 'generation', 'mcp'])).max(3).optional(),
      tools: z.array(z.string().trim().min(1).max(120)).max(64).optional(),
      collections: z.array(z.string().trim().min(1).max(120)).max(64).optional(),
      rationale: z.string().trim().min(1).max(1000).describe('Why the agent proposes this playbook; shown to the approver.'),
    })
    .strict(),
  // ── read skills (B204, #716) ─────────────────────────────────────────────
  // These advertised `{type:"object"}`, so a client could not learn that
  // `listItems` needs `collection`. Each schema lists exactly the keys the
  // handler reads; one source for what `tools/list` advertises and what the
  // harness validates. Collection names stay `id` (not `slug`): a read must
  // reach a legacy collection whose name predates the snake_case rule.
  listItems: z
    .object({
      collection: id.describe('Collection to read.'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size (default 25, at most 200).'),
      offset: z.number().int().min(0).optional(),
    })
    .strict(),
  listCollections: z.object({}).strict(),
  // Single-object reads behind the `lumibase://` MCP resources (#344).
  getCollection: z.object({ collection: id.describe('Collection to read.') }).strict(),
  getItem: z.object({ collection: id.describe('Collection the item belongs to.'), id: id.describe('Item id.') }).strict(),
  getActiveConstitution: z.object({}).strict(),
  listRelations: z.object({}).strict(),
  listRoles: z.object({}).strict(),
  listPolicies: z.object({}).strict(),
  listUsers: z.object({}).strict(),
  listTeams: z.object({}).strict(),
  listApiKeys: z.object({}).strict(),
  listFlows: z.object({}).strict(),
  listIntents: z.object({}).strict(),
  listExtensions: z.object({}).strict(),
  listWebhooks: z.object({}).strict(),
  listCdcSubscriptions: z.object({}).strict(),
  listDeploymentTargets: z.object({}).strict(),
  listSettings: z.object({ scope: z.string().min(1).optional() }).strict(),
  listTranslations: z
    .object({ namespace: z.string().min(1).optional(), language: z.string().min(1).optional() })
    .strict(),
  listDeployments: z
    .object({ targetId: id.optional(), status: DeploymentStatusSchema.optional() })
    .strict(),
  getDeploymentStatus: z.object({ deploymentId: id }).strict(),
  getCdcSubscriptionStatus: z.object({ subscriptionId: id }).strict(),
  aiSuggestField: z
    .object({
      collection: id,
      description: z.string().min(1),
      maxSuggestions: z.number().int().min(1).max(20).optional(),
    })
    .strict(),
  generateApiDocs: z.object({ collections: z.array(id).optional() }).strict(),
  generateSeedData: z
    .object({ collection: id, count: z.number().int().min(1).max(20).optional() })
    .strict(),
  listVersions: z.object({ collection: id, itemId: id }).strict(),
  compareVersion: z.object({ collection: id, itemId: id, key: id }).strict(),
  generateAppSpec: z
    .object({ collections: z.array(id).optional(), targetApp: z.string().min(1).optional() })
    .strict(),
  /** Reads the outcome of an `askUser` question this caller asked. */
  getUserAnswer: z.object({ questionId: id }).strict(),

  // ── Files as model input (#709) ────────────────────────────────────────
  /** Alt text for a media-library image. Read-only: nothing is written. */
  describeImage: z
    .object({
      fileId: id,
      /** Character cap of the alt text (default 125, the common screen-reader guidance). */
      maxLength: z.number().int().min(20).max(500).optional(),
      /** BCP 47 tag of the language to write in; default English. */
      language: z.string().min(2).max(35).optional(),
    })
    .strict(),
  /**
   * Proposed field values for a new item of `collection`, read from a PDF.
   * Read-only: creating the item is a separate `createItem` call, which goes
   * through the usual capability check and HITL.
   */
  extractFieldsFromPdf: z
    .object({
      fileId: id,
      collection: slug,
      /** Extra guidance, e.g. "the invoice total is on page 2". */
      instruction: z.string().max(1000).optional(),
    })
    .strict(),
  // ── backend templates (#906) ─────────────────────────────────────────────
  ...BackendTemplateToolSchemas,
  // ── approval policy (v2.7.0) ─────────────────────────────────────────────
  getApprovalPolicy: z.object({}).strict(),
  setApprovalTtl: z
    .object({
      /** Hours a new approval waits; `null` for no deadline. */
      ttlHours: z.number().int().min(1).max(2160).nullable(),
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),

  // ── Agent runs (#1116) ───────────────────────────────────────────────────
  ...AgentRunToolSchemas,
  // ── forms (#870) ─────────────────────────────────────────────────────────
  ...FormToolSchemas,
  // ── feature catalog ──────────────────────────────────────────────────────
  ...FeatureLifecycleToolSchemas,
  // ── site doctor ──────────────────────────────────────────────────────────
  ...SiteDoctorToolSchemas,
} as const satisfies Record<string, z.ZodType>;

export type AgentToolName = keyof typeof AgentToolSchemas;

/** Có schema chuẩn cho skill này không? */
export function hasAgentToolSchema(name: string): name is AgentToolName {
  return Object.hasOwn(AgentToolSchemas, name);
}

/**
 * Validate `args` của một skill.
 *
 * Trả `{ ok: true, data }` hoặc `{ ok: false, issues }` — **không throw**, để
 * caller quyết định biến nó thành `denied` có cấu trúc thay vì để lỗi rò ra
 * client dưới dạng stack trace.
 */
export function validateAgentToolInput(
  name: string,
  args: unknown,
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; issues: Array<{ path: string; message: string }> } {
  if (!hasAgentToolSchema(name)) return { ok: true, data: (args ?? {}) as Record<string, unknown> };
  const parsed = AgentToolSchemas[name].safeParse(args ?? {});
  if (parsed.success) return { ok: true, data: parsed.data as Record<string, unknown> };
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => ({
      path: i.path.map(String).join('.'),
      message: i.message,
    })),
  };
}

/** JSON Schema để quảng bá trên `tools/list`, suy ra từ đúng Zod ở trên. */
export function jsonSchemaFor(name: string): Record<string, unknown> | undefined {
  if (!hasAgentToolSchema(name)) return undefined;
  const json = z.toJSONSchema(AgentToolSchemas[name], { io: 'input' }) as Record<string, unknown>;
  // Bỏ `$schema` — MCP `tools/list` chỉ cần bản thân object schema.
  const { $schema: _drop, ...rest } = json;
  return rest;
}

/** Mọi tên skill đã có schema chuẩn. */
export function agentToolNamesWithSchema(): AgentToolName[] {
  return Object.keys(AgentToolSchemas) as AgentToolName[];
}

const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/**
 * Whether a JSON Schema is one the harness can both advertise and enforce
 * with its closed argument validator: an object schema whose properties are objects with a known
 * `type` (or none), `required` names declared properties, `enum` is an array
 * and numeric bounds are numbers. Used for per-site `agent_tools` overrides
 * (B205) and extension tool declarations (#715): neither may put a schema on
 * `tools/list` that is invalid or that the harness would not enforce.
 */
export function isEnforceableObjectSchema(schema: unknown): schema is Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const root = schema as Record<string, unknown>;
  if (root['type'] !== 'object') return false;
  const properties = root['properties'] ?? {};
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return false;
  for (const spec of Object.values(properties as Record<string, unknown>)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
    const property = spec as Record<string, unknown>;
    const type = property['type'];
    if (type !== undefined) {
      const types = Array.isArray(type) ? type : [type];
      if (types.length === 0 || types.some((t) => typeof t !== 'string' || !JSON_TYPES.has(t))) return false;
    }
    if (property['enum'] !== undefined && !Array.isArray(property['enum'])) return false;
    for (const bound of ['minimum', 'maximum', 'maxLength', 'minLength']) {
      if (property[bound] !== undefined && typeof property[bound] !== 'number') return false;
    }
  }
  const required = root['required'] ?? [];
  if (!Array.isArray(required) || required.some((r) => typeof r !== 'string' || !Object.hasOwn(properties as object, r))) {
    return false;
  }
  return true;
}
