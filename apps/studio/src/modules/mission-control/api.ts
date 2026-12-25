import { studioFetch } from '@/lib/api';
import type {
  AgentReceipts,
  AgentReceiptsAlertThresholds,
  AgentReceiptsExportKind,
} from '@lumibase/contracts';
import type { SloReport } from '@lumibase/contracts/site-doctor';

export type { AgentReceipts, AgentReceiptsAlertThresholds, AgentReceiptsExportKind };

/**
 * Mission Control API access (content-os tasks 17-18).
 * Thin typed fetchers over the Agent API. Every call goes through
 * `studioFetch`, so an expired access token is refreshed and the request
 * retried instead of failing with 401, and the Studio client signal
 * (`X-Lumi-Client: studio`) makes withStudioAccess enforce appAccess/TFA.
 */

/** `?since=…&until=…` for the receipts endpoints (#713). */
function receiptsQuery(window: { since: string; until: string }, extra: Record<string, string> = {}): string {
  return `?${new URLSearchParams({ since: window.since, until: window.until, ...extra }).toString()}`;
}

/**
 * Downloads a receipts CSV (#713). Not JSON, so not `agentFetch`; same
 * headers, and the server's error envelope is surfaced verbatim.
 */
async function receiptsCsv(kind: AgentReceiptsExportKind, window: { since: string; until: string }): Promise<{ blob: Blob; truncated: boolean }> {
  const res = await studioFetch(`/api/v1/agent/receipts/export${receiptsQuery(window, { kind })}`);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { errors?: Array<{ message: string }> };
    throw new Error(body.errors?.[0]?.message ?? `Request failed: ${res.status}`);
  }
  return { blob: await res.blob(), truncated: res.headers.get('X-Export-Truncated') === 'true' };
}

async function agentFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await studioFetch(path, init);
  const body = (await res.json().catch(() => ({}))) as {
    data?: T;
    errors?: Array<{ code: string; message: string }>;
  };
  if (!res.ok) {
    throw new Error(body.errors?.[0]?.message ?? `Request failed: ${res.status}`);
  }
  return body.data as T;
}

export interface AgentApproval {
  id: string;
  runId: string;
  subjectType: string;
  subjectId: string;
  status: string;
  kind: string;
  autoCommitAt: string | null;
  requestedByAgent: string;
  approverType: string;
  /** `human_required`: only a signed-in person may approve it. */
  approvalPolicy?: string;
  /** Null when the approval has no deadline. */
  expiresAt?: string | null;
  createdAt: string;
}

/** How long approvals wait on this site (`/agent/approvals/policy`). */
export interface ApprovalPolicy {
  ttlHours: number | null;
  source: 'default' | 'site';
  bounds: { minHours: number; maxHours: number; defaultHours: number };
  findings: Array<{ code: string; message: string }>;
}

/**
 * An `askUser` clarification question (#710): the run is parked in
 * `waiting_user` until a human answers, the deadline passes or it is cancelled.
 */
export interface AgentQuestion {
  id: string;
  runId: string;
  goalId: string | null;
  toolCallId: string;
  agentName: string;
  question: string;
  /** Choices the agent offered; empty for an open question. */
  options: string[];
  /** False when the answer must be one of `options`. */
  allowFreeText: boolean;
  context: string | null;
  /** `pending` | `answered` | `expired` | `cancelled`. */
  status: string;
  expiresAt: string | null;
  createdAt: string;
  answer: string | null;
  answeredAt: string | null;
  answeredBy: string | null;
}

export interface StagedVeto {
  approvalId?: string;
  id?: string;
  revisionId?: string;
  autoCommitAt: string;
  collection?: string;
  itemId?: string;
  agentRole?: string;
  patch?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AgentIncident {
  id: string;
  agentRole: string;
  capability: string | null;
  source: string;
  severity: string;
  runId: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface AutonomyGrant {
  id: string;
  agentRole: string;
  capability: string;
  level: number;
  evidence: Record<string, unknown>;
  grantedAt: string;
}

export interface ContentIntent {
  id: string;
  name: string;
  collection: string;
  rules: unknown[];
  schedule: string;
  autonomyCap: number;
  status: string;
  statusReason: string | null;
}

export interface ContentDrift {
  id: string;
  intentId: string;
  itemId: string;
  ruleType: string;
  ruleKey: string;
  /** `open` | `assigned` | `resolved` | `stale` | `unevaluated` (semantic rules, J12). */
  status: string;
  /**
   * What the scan recorded. For semantic drift: rule/ruleVersion,
   * profileKey/profileVersion, questionKey, threshold, contentHash,
   * revisionId, runId, provider, model, calibrated, noul and, when
   * unevaluated, the reason code.
   */
  detail?: Record<string, unknown>;
}

export interface ConstitutionVersion {
  id: string;
  version: number;
  evaluators: Array<Record<string, unknown>>;
  hash: string;
  status: string;
  createdAt: string;
}

export interface FreezeRecord {
  id: string;
  scope: string;
  targetRole: string | null;
  reason: string | null;
  liftedAt: string | null;
  createdAt: string;
}

export interface AgentRunRow {
  id: string;
  goalId: string;
  agentName: string;
  model: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface AgentGoalRow {
  id: string;
  title: string;
  status: string;
  origin: string;
  parentGoalId: string | null;
  intentId: string | null;
  agentRole: string | null;
  assigneeAgent: string;
  createdAt: string;
  /**
   * Goal metadata. Reconciler goals (#455) carry `blockedReason` here when the
   * repair loop needs a human — without surfacing it, `blocked` in the UI would
   * give an operator no way to find out why.
   */
  metadata?: Record<string, unknown>;
}

export interface PromotionProposal {
  id: string;
  subjectType?: string;
  status: string;
  createdAt: string;
  [key: string]: unknown;
}

/** Agent role row (content-os-ui Req 16). */
export interface AgentRoleRow {
  id: string;
  name: string;
  description: string | null;
  systemPromptRef: string | null;
  model: string | null;
  capabilities: string[];
  enabled: boolean;
}

export interface AgentRoleInput {
  name: string;
  description?: string;
  systemPromptRef?: string;
  model?: string;
  capabilities: string[];
  enabled?: boolean;
}

/** Sub-goal input for planner decomposition (content-os-ui Req 18). */
export interface SubGoalInput {
  title: string;
  description?: string;
  agentRole: string;
}

/** Result of a manual reconciliation cycle (content-os-ui Req 17.1). */
export interface IntentScanResult {
  scan: Record<string, unknown>;
  reconcile: Record<string, unknown>;
}

/** Promotion eligibility check result (content-os-ui Req 20). */
export interface PromotionCheckResult {
  proposed: boolean;
  [key: string]: unknown;
}

/** Mirrors ContentOsFlags in apps/cms/src/services/feature-flags.ts. */
export interface ContentOsFlags {
  reconciler: boolean;
  vetoWindow: boolean;
  agentReview: boolean;
  mcp: boolean;
}

export interface ContentOsFlagsSnapshot {
  flags: ContentOsFlags;
  /**
   * Full value of the `contentOs` settings row. The row carries non-flag
   * keys too (e.g. `agentReviewMinConfidence`) — saves must merge the four
   * flags over this object so those keys survive a toggle.
   */
  raw: Record<string, unknown>;
}

// ── Site Skills (#712) ───────────────────────────────────────────────────
export type SiteSkillStatus = 'draft' | 'active' | 'archived';
export type SiteSkillRiskClass = 'low' | 'medium' | 'high';
export type SiteSkillSurface = 'copilot' | 'generation' | 'mcp';
/** Who an MCP prompt is offered to: control-plane admins, or callers holding its capabilities. */
export type SiteSkillAudience = 'admin' | 'capability';
/** One argument of an MCP prompt template; `{{name}}` in the body. */
export interface SiteSkillArgument {
  name: string;
  description: string;
  required: boolean;
}
/** One row of `POST /site-skills/starters`. */
export interface SiteSkillStarterResult {
  slug: string;
  action: 'created' | 'unchanged';
  version?: number;
  status?: SiteSkillStatus;
}

/** Mirrors the skill row of apps/cms/src/services/site-skill-service.ts. */
export interface SiteSkill {
  id: string;
  slug: string;
  name: string;
  description: string;
  status: SiteSkillStatus;
  riskClass: SiteSkillRiskClass;
  priority: number;
  triggers: string[];
  surfaces: SiteSkillSurface[];
  tools: string[];
  collections: string[];
  requiredCapabilities: string[];
  arguments: SiteSkillArgument[];
  audience: SiteSkillAudience;
  body: string;
  version: number;
  hash: string;
  source: string;
  sourceRef: string | null;
  activatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Versioned content of a skill — everything but the immutable slug. */
export interface SiteSkillContent {
  name: string;
  description: string;
  riskClass: SiteSkillRiskClass;
  priority: number;
  triggers: string[];
  surfaces: SiteSkillSurface[];
  tools: string[];
  collections: string[];
  requiredCapabilities: string[];
  arguments: SiteSkillArgument[];
  audience: SiteSkillAudience;
  body: string;
}

export interface SiteSkillWriteMeta {
  changeNote?: string;
}

/** Optimistic concurrency: a stale version answers 409 VERSION_MISMATCH. */
export interface SiteSkillPatchMeta extends SiteSkillWriteMeta {
  /** The version the editor loaded. */
  expectedVersion?: number;
}

export interface SiteSkillVersion {
  id: string;
  version: number;
  hash: string;
  snapshot: unknown;
  source: string;
  sourceRef: string | null;
  changeNote: string | null;
  authorId: string | null;
  authorLabel: string | null;
  createdAt: string;
}

export interface SiteSkillMatchInput {
  surface: SiteSkillSurface;
  tool?: string;
  collection?: string;
  text?: string;
}

export interface SiteSkillMatchResult {
  skills: Array<{ slug: string; version: number; hash: string }>;
  /** Slugs that matched but did not fit the injection budget. */
  skipped: string[];
  prompt: string;
}

const SKILLS = '/api/v1/agent/skills';

export const missionControlApi = {
  receipts: (window: { since: string; until: string }) =>
    agentFetch<AgentReceipts>(`/api/v1/agent/receipts${receiptsQuery(window)}`),
  receiptAlerts: () => agentFetch<AgentReceiptsAlertThresholds>('/api/v1/agent/receipts/alerts'),
  setReceiptAlerts: (thresholds: AgentReceiptsAlertThresholds) =>
    agentFetch<AgentReceiptsAlertThresholds>('/api/v1/agent/receipts/alerts', {
      method: 'PUT',
      body: JSON.stringify(thresholds),
    }),
  exportReceipts: receiptsCsv,
  approvals: () => agentFetch<AgentApproval[]>('/api/v1/agent/approvals'),
  decideApproval: (id: string, decision: 'approved' | 'rejected', reason?: string) =>
    agentFetch(`/api/v1/agent/approvals/${id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision, reason }),
    }),
  questions: () => agentFetch<AgentQuestion[]>('/api/v1/agent/questions?status=pending'),
  answerQuestion: (id: string, answer: string) =>
    agentFetch<AgentQuestion>(`/api/v1/agent/questions/${encodeURIComponent(id)}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer }),
    }),
  approvalPolicy: () => agentFetch<ApprovalPolicy>('/api/v1/agent/approvals/policy'),
  setApprovalTtl: (ttlHours: number | null) =>
    agentFetch<ApprovalPolicy>('/api/v1/agent/approvals/policy', {
      method: 'PUT',
      body: JSON.stringify({ ttlHours }),
    }),
  staged: () => agentFetch<StagedVeto[]>('/api/v1/agent/staged'),
  veto: (approvalId: string, reason?: string) =>
    agentFetch(`/api/v1/agent/staged/${approvalId}/veto`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  autonomy: () =>
    agentFetch<{ grants: AutonomyGrant[]; openIncidents: AgentIncident[] }>('/api/v1/agent/autonomy'),
  promotions: () => agentFetch<PromotionProposal[]>('/api/v1/agent/autonomy/promotions'),
  decidePromotion: (id: string, decision: 'approved' | 'rejected', reason?: string) =>
    agentFetch(`/api/v1/agent/autonomy/promotions/${id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision, reason }),
    }),
  runs: () => agentFetch<AgentRunRow[]>('/api/v1/agent/runs'),
  goals: () => agentFetch<AgentGoalRow[]>('/api/v1/agent/goals'),
  intents: () => agentFetch<ContentIntent[]>('/api/v1/agent/intents'),
  /** SLO health of every intent, counted by the server. */
  slo: () => agentFetch<SloReport>('/api/v1/agent/intents/slo'),
  drifts: (intentId: string) =>
    agentFetch<ContentDrift[]>(`/api/v1/agent/intents/${intentId}/drifts`),
  /** Contract: the compile route validates `{description, collection}` (Req 11.1). */
  compileIntent: (description: string, collection: string) =>
    agentFetch<{ rules: Array<Record<string, unknown>>; schedule: string; warnings: string[] }>(
      '/api/v1/agent/intents/compile',
      { method: 'POST', body: JSON.stringify({ description, collection }) },
    ),
  createIntent: (input: Record<string, unknown>) =>
    agentFetch<ContentIntent>('/api/v1/agent/intents', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  resumeIntent: (id: string) =>
    agentFetch(`/api/v1/agent/intents/${id}/resume`, { method: 'POST', body: '{}' }),
  constitution: () =>
    agentFetch<{ versions: ConstitutionVersion[]; active: ConstitutionVersion | null }>(
      '/api/v1/agent/constitution',
    ),
  compileConstitution: (text: string) =>
    agentFetch<{ evaluators: Array<Record<string, unknown>> }>('/api/v1/agent/constitution/compile', {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  createConstitutionDraft: (evaluators: unknown) =>
    agentFetch<ConstitutionVersion>('/api/v1/agent/constitution', {
      method: 'POST',
      body: JSON.stringify({ evaluators }),
    }),
  dryRunConstitution: (id: string, samples: Array<Record<string, unknown>>) =>
    agentFetch<Array<{ sample: number; results: Array<Record<string, unknown>> }>>(
      `/api/v1/agent/constitution/${id}/dry-run`,
      { method: 'POST', body: JSON.stringify({ samples }) },
    ),
  activateConstitution: (id: string) =>
    agentFetch<ConstitutionVersion>(`/api/v1/agent/constitution/${id}/activate`, {
      method: 'POST',
      body: '{}',
    }),
  killSwitch: () =>
    agentFetch<{ active: FreezeRecord[]; history: FreezeRecord[] }>('/api/v1/agent/kill-switch'),
  activateKillSwitch: (scope: string, targetId?: string, reason?: string) =>
    agentFetch('/api/v1/agent/kill-switch', {
      method: 'POST',
      body: JSON.stringify({ scope, targetId, reason }),
    }),
  liftKillSwitch: (scope: 'role' | 'site', targetId?: string) =>
    agentFetch('/api/v1/agent/kill-switch/lift', {
      method: 'POST',
      body: JSON.stringify({ scope, targetId }),
    }),
  // ── Agent roles (content-os-ui Req 16) ──────────────────────────────────
  roles: () => agentFetch<AgentRoleRow[]>('/api/v1/agent/roles'),
  createRole: (input: AgentRoleInput) =>
    agentFetch<AgentRoleRow>('/api/v1/agent/roles', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateRole: (name: string, patch: Partial<Omit<AgentRoleInput, 'name'>>) =>
    agentFetch<AgentRoleRow>(`/api/v1/agent/roles/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteRole: (name: string) =>
    agentFetch(`/api/v1/agent/roles/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  // ── Intent lifecycle (content-os-ui Req 17) ─────────────────────────────
  updateIntent: (id: string, patch: Record<string, unknown>) =>
    agentFetch<ContentIntent>(`/api/v1/agent/intents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteIntent: (id: string) =>
    agentFetch(`/api/v1/agent/intents/${id}`, { method: 'DELETE' }),
  scanIntent: (id: string) =>
    agentFetch<IntentScanResult>(`/api/v1/agent/intents/${id}/scan`, {
      method: 'POST',
      body: '{}',
    }),
  // ── Planner (content-os-ui Req 18) ──────────────────────────────────────
  decomposeGoal: (id: string, subGoals: SubGoalInput[]) =>
    agentFetch<AgentGoalRow[]>(`/api/v1/agent/goals/${id}/decompose`, {
      method: 'POST',
      body: JSON.stringify({ subGoals }),
    }),
  settleGoal: (id: string) =>
    agentFetch<AgentGoalRow>(`/api/v1/agent/goals/${id}/settle`, {
      method: 'POST',
      body: '{}',
    }),
  // ── Promotion eligibility (content-os-ui Req 20) ────────────────────────
  checkPromotion: (agentRole: string, capability: string) =>
    agentFetch<PromotionCheckResult>('/api/v1/agent/autonomy/promotions/check', {
      method: 'POST',
      body: JSON.stringify({ agentRole, capability }),
    }),
  // ── Site Skills (#712) ──────────────────────────────────────────────────
  skills: (status?: SiteSkillStatus) =>
    agentFetch<SiteSkill[]>(status ? `${SKILLS}?status=${status}` : SKILLS),
  skill: (id: string) =>
    agentFetch<SiteSkill & { document: string }>(`${SKILLS}/${encodeURIComponent(id)}`),
  /** New skills are always created as `draft`. */
  createSkill: (input: SiteSkillContent & { slug: string } & SiteSkillWriteMeta) =>
    agentFetch<SiteSkill>(SKILLS, {
      method: 'POST',
      body: JSON.stringify({ ...input, source: 'studio' }),
    }),
  /** `meta.changed` is dropped by agentFetch — callers refetch instead. */
  updateSkill: (id: string, patch: Partial<SiteSkillContent> & SiteSkillPatchMeta) =>
    agentFetch<SiteSkill>(`${SKILLS}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...patch, source: 'studio' }),
    }),
  /** Refused (409) for a skill that has ever been active — archive it instead. */
  /** Adds the starter MCP prompts the site does not have yet, as drafts (#345). */
  installStarterSkills: () =>
    agentFetch<SiteSkillStarterResult[]>(`${SKILLS}/starters`, { method: 'POST' }),
  deleteSkill: (id: string) =>
    agentFetch(`${SKILLS}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** `version` is the version on screen; the server refuses (409) if it moved on. */
  setSkillStatus: (id: string, action: 'activate' | 'archive' | 'draft', version?: number) =>
    agentFetch<SiteSkill>(`${SKILLS}/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      body: JSON.stringify(version === undefined ? {} : { version }),
    }),
  skillVersions: (id: string) =>
    agentFetch<SiteSkillVersion[]>(`${SKILLS}/${encodeURIComponent(id)}/versions`),
  restoreSkillVersion: (id: string, version: number) =>
    agentFetch<SiteSkill>(`${SKILLS}/${encodeURIComponent(id)}/versions/${version}/restore`, {
      method: 'POST',
      body: '{}',
    }),
  matchSkills: (input: SiteSkillMatchInput) =>
    agentFetch<SiteSkillMatchResult>(`${SKILLS}/match`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  /**
   * Rollout flags switchboard (content-os-ui Req 15). Reads the per-site
   * `contentOs` settings row; a 404 means the row was never materialised
   * (pre-seeding instance) and every flag reads OFF — the same semantics
   * as `getContentOsFlags` on the CMS side.
   */
  contentOsFlags: async (): Promise<ContentOsFlagsSnapshot> => {
    const res = await studioFetch('/api/v1/settings/contentOs');
    if (res.status === 404) {
      return {
        flags: { reconciler: false, vetoWindow: false, agentReview: false, mcp: false },
        raw: {},
      };
    }
    const body = (await res.json().catch(() => ({}))) as {
      data?: { value?: unknown };
      errors?: Array<{ code: string; message: string }>;
    };
    if (!res.ok) {
      throw new Error(body.errors?.[0]?.message ?? `Request failed: ${res.status}`);
    }
    const value =
      body.data?.value && typeof body.data.value === 'object' && !Array.isArray(body.data.value)
        ? (body.data.value as Record<string, unknown>)
        : {};
    return {
      flags: {
        reconciler: value.reconciler === true,
        vetoWindow: value.vetoWindow === true,
        agentReview: value.agentReview === true,
        mcp: value.mcp === true,
      },
      raw: value,
    };
  },
  /** Upserts the whole row value — callers pass `{...raw, ...flags}`. */
  saveContentOsFlags: (value: Record<string, unknown>) =>
    agentFetch('/api/v1/settings', {
      method: 'POST',
      body: JSON.stringify({ key: 'contentOs', value }),
    }),
};
