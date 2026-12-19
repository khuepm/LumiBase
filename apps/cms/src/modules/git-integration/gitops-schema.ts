/**
 * GitOps schema apply (#348) — the schema half of the repo config
 * (`lumibase/schema.json`, the `config:export` manifest format) reaches the
 * site only through the HITL gate.
 *
 * Flow:
 *   1. `planSchemaFromRepo` reads the file at a ref and dry-runs it against the
 *      site (schema scope only: collections, fields, relations). No writes.
 *   2. `GitOpsSchemaService.propose` parks a non-empty diff as a pending row in
 *      the site's approval table (`lumibase_ai_approvals`, CLAUDE.md rule 4),
 *      with the manifest, the diff and its hash. Nothing is applied here — ever.
 *   3. A signed-in person decides it (`decide`). Approval re-runs the dry run
 *      against the *current* site and refuses (`PLAN_STALE`) unless the diff is
 *      byte-identical to the one that was shown, re-resolves the requester's
 *      rights, then applies in one transaction and writes a `schema` provenance
 *      row per touched collection, keyed to the commit sha.
 *
 * Safety rules:
 *   - No autonomy level auto-applies a schema change: every apply is a human
 *     decision. Destructive entries (drop collection/field, type change,
 *     widening a relation to cascade — `risk: 'high'`) additionally need
 *     `confirmDestructive: true` on the decision, so they can never ride along
 *     with an ordinary approval click.
 *   - Webhooks and settings in the repo file are ignored (reported in
 *     `ignored`), so the schema gate cannot be used to point a webhook at an
 *     attacker or flip a setting.
 *   - Idempotent: a clean diff is a no-op; re-syncing the same content while an
 *     approval is pending returns that approval instead of creating another;
 *     a newer proposal supersedes older pending ones for the same integration.
 *
 * These rows carry `agentName = 'lumibase-gitops'` and the non-AI skill name
 * `gitops:schema-apply`, so the AI approval inbox never lists or decides them
 * (same arrangement as deploy approvals, #743).
 */
import { aiApprovals, type Database } from '@lumibase/database';
import { stableKey, type ConfigManifest } from '@lumibase/contracts/schemas';
import { and, desc, eq } from 'drizzle-orm';
import {
  parseApprovalRequester,
  type ApprovalRequester,
} from '../../services/approval-requester';
import type { ApplyMode, ConfigDiff, DiffEntry } from '../../services/config-diff';
import type {
  ConfigApplyResult,
  ConfigDryRunResult,
  ImportScopeOptions,
} from '../../services/config-import-service';
import { canonicalize } from '../../services/config-serialize';
import { ConfigExportService } from '../../services/config-export-service';
import { ConfigImportService } from '../../services/config-import-service';
import type { CacheProvider } from '@lumibase/runtime';
import { GITOPS_SCHEMA_PATH } from './constants';
import { parseConfigText, readConfigFile } from './config-file';
import type { GitProvider, RepoRef } from './providers/types';

export { GITOPS_SCHEMA_PATH };

export const GITOPS_APPROVAL_AGENT = 'lumibase-gitops';
export const GITOPS_SCHEMA_SKILL = 'gitops:schema-apply';
/** How long a parked schema apply may wait for a decision. */
export const GITOPS_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type GitOpsApprovalStatus =
  | 'pending'
  | 'deciding'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'failed';

// ── Pure helpers ──────────────────────────────────────────────────────────

/** SHA-256 hex of the canonical JSON of `value` (Workers + Node: WebCrypto). */
export async function stableHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalize(value)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Every `high`-risk entry of a diff, prefixed with its resource kind. */
export function destructiveEntries(diff: ConfigDiff): DiffEntry[] {
  const out: DiffEntry[] = [];
  for (const kind of ['collections', 'fields', 'relations'] as const) {
    for (const e of diff[kind].entries) {
      if (e.risk === 'high') out.push({ ...e, key: `${kind}:${e.key}` });
    }
  }
  return out;
}

/** Collections an applied diff touched (for provenance rows). */
export function touchedCollections(diff: ConfigDiff): string[] {
  const names = new Set<string>();
  for (const e of diff.collections.entries) {
    if (e.status !== 'unchanged') names.add(e.key);
  }
  for (const e of diff.fields.entries) {
    if (e.status !== 'unchanged') names.add(e.key.split('.')[0]!);
  }
  for (const e of diff.relations.entries) {
    if (e.status !== 'unchanged') names.add(e.key.split('.')[0]!);
  }
  return [...names].sort();
}

/**
 * Which apply mode a repo manifest implies. A manifest that names
 * `managedScopes` claims ownership of those collections, so absentees inside
 * them are proposed for deletion (`replace-managed`); otherwise the repo can
 * only add and change (`merge`). `replace-all` is never used from Git.
 */
export function modeForManifest(manifest: Pick<ConfigManifest, 'managedScopes'>): ApplyMode {
  return manifest.managedScopes && manifest.managedScopes.length > 0
    ? 'replace-managed'
    : 'merge';
}

export interface ParsedSchemaFile {
  manifest: unknown;
  /** Top-level sections present in the file but ignored by the schema gate. */
  ignored: string[];
  errors: string[];
}

/**
 * Parse the raw schema file (JSON or YAML). Webhooks and settings are stripped and
 * reported so they never reach the importer.
 */
export function parseSchemaFile(raw: string, path = GITOPS_SCHEMA_PATH): ParsedSchemaFile {
  const text = parseConfigText(raw, path);
  if (!text.ok) return { manifest: null, ignored: [], errors: [text.error] };
  const parsed = text.value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { manifest: null, ignored: [], errors: [`${path} must be a config manifest object.`] };
  }
  const obj = { ...(parsed as Record<string, unknown>) };
  const ignored: string[] = [];
  for (const key of ['webhooks', 'settings'] as const) {
    if (Array.isArray(obj[key]) && (obj[key] as unknown[]).length > 0) ignored.push(key);
    obj[key] = [];
  }
  for (const key of ['collections', 'fields', 'relations'] as const) {
    if (obj[key] === undefined) obj[key] = [];
  }
  // `exportedAt` is a timestamp, not state: it must not perturb the hash.
  delete obj['exportedAt'];
  return { manifest: obj, ignored, errors: [] };
}

/**
 * Lay the repo's declared keys over the site's current entries.
 *
 * A hand-written `schema.json` declares only what its author cares about
 * (`{ collection, field, type, interface }`), while the site's canonical
 * serialization carries every stored property. Diffing the two directly would
 * report every undeclared default as a change forever, and applying it would
 * reset properties set in Studio. Overlaying makes the semantics "declared keys
 * win, everything else is kept": an entry is unchanged when every key the repo
 * declares already matches, and a new entry is created as declared.
 */
export function overlayOnCurrent(
  incoming: Record<string, unknown>,
  current: Pick<ConfigManifest, 'collections' | 'fields' | 'relations'>,
): Record<string, unknown> {
  const overlay = <T extends object>(items: unknown, existing: T[], key: (t: T) => string): unknown => {
    if (!Array.isArray(items)) return items;
    const byKey = new Map(existing.map((e) => [key(e), e]));
    return items.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const prev = byKey.get(key(item as T));
      return prev ? { ...prev, ...(item as object) } : item;
    });
  };
  return {
    ...incoming,
    collections: overlay(incoming['collections'], current.collections, stableKey.collection),
    fields: overlay(incoming['fields'], current.fields, stableKey.field),
    relations: overlay(incoming['relations'], current.relations, stableKey.relation),
  };
}

// ── Planning ──────────────────────────────────────────────────────────────

/** The subset of ConfigImportService the GitOps flow depends on. */
export interface SchemaImporter {
  /** The site's current schema as a canonical manifest (schema scope). */
  currentSchema(): Promise<Pick<ConfigManifest, 'collections' | 'fields' | 'relations'>>;
  dryRun(input: unknown, mode: ApplyMode, opts: ImportScopeOptions): Promise<ConfigDryRunResult>;
  apply(
    input: unknown,
    mode: ApplyMode,
    opts: { allowDestructive?: boolean } & ImportScopeOptions,
  ): Promise<ConfigApplyResult>;
}

/** The real importer: ConfigImportService + ConfigExportService, site-scoped. */
export function gitopsSchemaImporter(
  db: Database,
  siteId: string,
  cache?: CacheProvider,
): SchemaImporter {
  const importer = new ConfigImportService({ db, siteId, ...(cache ? { cache } : {}) });
  return {
    currentSchema: () => new ConfigExportService({ db, siteId }).export({ scope: 'schema' }),
    dryRun: (input, mode, opts) => importer.dryRun(input, mode, opts),
    apply: (input, mode, opts) => importer.apply(input, mode, opts),
  };
}

export interface SchemaPlan {
  found: boolean;
  path: string;
  ref: string | null;
  valid: boolean;
  errors: string[];
  ignored: string[];
  mode: ApplyMode;
  diff: ConfigDiff | null;
  clean: boolean;
  destructive: DiffEntry[];
  manifest: Record<string, unknown> | null;
  manifestHash: string | null;
  diffHash: string | null;
}

/** Read + dry-run the repo's schema file. Never writes. */
export async function planSchemaFromRepo(
  provider: Pick<GitProvider, 'getFileContents'>,
  repo: RepoRef,
  importer: Pick<SchemaImporter, 'dryRun' | 'currentSchema'>,
  ref?: string,
  readFile?: (raw: string, path: string) => ParsedSchemaFile,
): Promise<SchemaPlan> {
  const empty: SchemaPlan = {
    found: false,
    path: GITOPS_SCHEMA_PATH,
    ref: ref ?? null,
    valid: false,
    errors: [],
    ignored: [],
    mode: 'merge',
    diff: null,
    clean: true,
    destructive: [],
    manifest: null,
    manifestHash: null,
    diffHash: null,
  };
  const file = await readConfigFile(provider, repo, GITOPS_SCHEMA_PATH, ref);
  if (!file.found) return empty;
  if ('error' in file) return { ...empty, found: true, path: file.path, errors: [file.error] };
  return planSchemaFromText(file.raw, file.path, importer, ref, readFile);
}

/** Dry-run already-fetched file text (shared by the repo reader and tests). */
export async function planSchemaFromText(
  raw: string,
  path: string,
  importer: Pick<SchemaImporter, 'dryRun' | 'currentSchema'>,
  ref?: string,
  readFile: (raw: string, path: string) => ParsedSchemaFile = parseSchemaFile,
): Promise<SchemaPlan> {
  const parsed = readFile(raw, path);
  const base: SchemaPlan = {
    found: true,
    path,
    ref: ref ?? null,
    valid: false,
    errors: parsed.errors,
    ignored: parsed.ignored,
    mode: 'merge',
    diff: null,
    clean: true,
    destructive: [],
    manifest: null,
    manifestHash: null,
    diffHash: null,
  };
  if (parsed.errors.length > 0 || !parsed.manifest) return base;

  const declared = parsed.manifest as Record<string, unknown>;
  const mode = modeForManifest(declared as Pick<ConfigManifest, 'managedScopes'>);
  const manifest = overlayOnCurrent(declared, await importer.currentSchema());
  const dry = await importer.dryRun(manifest, mode, { scope: 'schema' });
  if (!dry.valid || !dry.diff) {
    return {
      ...base,
      mode,
      errors: dry.errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)),
    };
  }
  return {
    ...base,
    valid: true,
    mode,
    diff: dry.diff,
    clean: dry.diff.clean,
    destructive: destructiveEntries(dry.diff),
    manifest,
    // Hash what the repo declares, not the overlay: the same file is the same
    // proposal whatever the site's undeclared properties are.
    manifestHash: await stableHash(declared),
    diffHash: await stableHash(dry.diff),
  };
}

// ── Approval store ────────────────────────────────────────────────────────

/** What a parked schema apply will do. Server-built; never from a request body. */
export interface GitOpsSchemaPlanRecord {
  integrationId: string;
  commitSha: string;
  prNumber?: number | null;
  path: string;
  mode: ApplyMode;
  manifest: Record<string, unknown>;
  manifestHash: string;
  diff: ConfigDiff;
  diffHash: string;
  destructive: DiffEntry[];
  ignored: string[];
  requestedBy: ApprovalRequester;
  expiresAt: string;
}

type Row = typeof aiApprovals.$inferSelect;

export interface GitOpsApprovalRow {
  id: string;
  status: string;
  arguments: unknown;
  createdAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  result: unknown;
}

export function parseSchemaPlanRecord(args: unknown): GitOpsSchemaPlanRecord | null {
  if (!args || typeof args !== 'object') return null;
  const a = args as Record<string, unknown>;
  const requestedBy = parseApprovalRequester(a['requestedBy']);
  if (!requestedBy) return null;
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : null);
  const integrationId = str('integrationId');
  const commitSha = str('commitSha');
  const manifestHash = str('manifestHash');
  const diffHash = str('diffHash');
  const expiresAt = str('expiresAt');
  const mode = a['mode'];
  if (!integrationId || !commitSha || !manifestHash || !diffHash || !expiresAt) return null;
  if (mode !== 'merge' && mode !== 'replace-managed') return null;
  if (!a['manifest'] || typeof a['manifest'] !== 'object') return null;
  if (!a['diff'] || typeof a['diff'] !== 'object') return null;
  return {
    integrationId,
    commitSha,
    prNumber: typeof a['prNumber'] === 'number' ? a['prNumber'] : null,
    path: str('path') ?? GITOPS_SCHEMA_PATH,
    mode,
    manifest: a['manifest'] as Record<string, unknown>,
    manifestHash,
    diff: a['diff'] as ConfigDiff,
    diffHash,
    destructive: Array.isArray(a['destructive']) ? (a['destructive'] as DiffEntry[]) : [],
    ignored: Array.isArray(a['ignored']) ? (a['ignored'] as string[]) : [],
    requestedBy,
    expiresAt,
  };
}

/** Persistence port, so the decision logic is testable without a database. */
export interface GitOpsApprovalStorePort {
  create(plan: GitOpsSchemaPlanRecord, context: string | null): Promise<GitOpsApprovalRow>;
  get(id: string): Promise<GitOpsApprovalRow | undefined>;
  list(integrationId: string, status?: string): Promise<GitOpsApprovalRow[]>;
  transition(
    id: string,
    from: GitOpsApprovalStatus,
    to: GitOpsApprovalStatus,
    extra?: { decidedBy?: string | null; result?: unknown },
  ): Promise<GitOpsApprovalRow | undefined>;
}

/** `lumibase_ai_approvals`-backed store, every statement scoped by `site_id`. */
export class GitOpsApprovalStore implements GitOpsApprovalStorePort {
  constructor(private readonly deps: { db: Database; siteId: string }) {}

  private scoped(id: string) {
    return and(
      eq(aiApprovals.siteId, this.deps.siteId),
      eq(aiApprovals.id, id),
      eq(aiApprovals.agentName, GITOPS_APPROVAL_AGENT),
      eq(aiApprovals.skillName, GITOPS_SCHEMA_SKILL),
    );
  }

  async create(plan: GitOpsSchemaPlanRecord, context: string | null): Promise<Row> {
    const [row] = await this.deps.db
      .insert(aiApprovals)
      .values({
        siteId: this.deps.siteId,
        agentName: GITOPS_APPROVAL_AGENT,
        skillName: GITOPS_SCHEMA_SKILL,
        arguments: plan,
        status: 'pending',
        context,
      })
      .returning();
    return row!;
  }

  async get(id: string): Promise<Row | undefined> {
    const [row] = await this.deps.db.select().from(aiApprovals).where(this.scoped(id));
    return row;
  }

  async list(integrationId: string, status?: string): Promise<Row[]> {
    const conds = [
      eq(aiApprovals.siteId, this.deps.siteId),
      eq(aiApprovals.agentName, GITOPS_APPROVAL_AGENT),
      eq(aiApprovals.skillName, GITOPS_SCHEMA_SKILL),
    ];
    if (status) conds.push(eq(aiApprovals.status, status));
    const rows = await this.deps.db
      .select()
      .from(aiApprovals)
      .where(and(...conds))
      .orderBy(desc(aiApprovals.createdAt))
      .limit(100);
    return rows.filter(
      (r) => (r.arguments as Record<string, unknown> | null)?.['integrationId'] === integrationId,
    );
  }

  /** Atomic `from` → `to`; undefined when the row was not in `from`. */
  async transition(
    id: string,
    from: GitOpsApprovalStatus,
    to: GitOpsApprovalStatus,
    extra: { decidedBy?: string | null; result?: unknown } = {},
  ): Promise<Row | undefined> {
    const terminal = to !== 'deciding';
    const [row] = await this.deps.db
      .update(aiApprovals)
      .set({
        status: to,
        ...(terminal ? { decidedAt: new Date() } : {}),
        ...(extra.decidedBy !== undefined ? { decidedBy: extra.decidedBy } : {}),
        ...(extra.result !== undefined ? { result: extra.result } : {}),
      })
      .where(and(this.scoped(id), eq(aiApprovals.status, from)))
      .returning();
    return row;
  }
}

// ── Service ───────────────────────────────────────────────────────────────

export class GitOpsSchemaError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'APPROVAL_ALREADY_DECIDED'
      | 'HUMAN_APPROVER_REQUIRED'
      | 'FORBIDDEN'
      | 'APPROVAL_EXPIRED'
      | 'DESTRUCTIVE_CONFIRMATION_REQUIRED'
      | 'REQUESTER_REVOKED'
      | 'PLAN_STALE'
      | 'APPLY_FAILED',
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 410 | 422 = 409,
  ) {
    super(message);
    this.name = 'GitOpsSchemaError';
  }
}

export interface GitOpsDecider {
  kind: 'human' | 'api_key' | 'agent';
  userId?: string | null;
  /** Decider's live capabilities (`admin` for a site admin). */
  capabilities: readonly string[];
}

export interface GitOpsSchemaServiceDeps {
  store: GitOpsApprovalStorePort;
  importer: SchemaImporter;
  /** Writes one provenance row; injected so tests need no DB. */
  recordProvenance: (row: {
    commitSha: string;
    prNumber: number | null;
    collection: string | null;
  }) => Promise<void>;
  /** Live capabilities of the stored requester, or null when revoked. */
  requesterCapabilities: (requester: ApprovalRequester) => Promise<string[] | null>;
  audit?: (event: string, metadata: Record<string, unknown>) => void;
  now?: () => Date;
}

export type ProposeOutcome =
  | { status: 'not_found' }
  | { status: 'invalid'; errors: string[] }
  | { status: 'clean' }
  | { status: 'pending_approval'; approvalId: string; duplicate: boolean };

export interface GitOpsApprovalView {
  id: string;
  status: string;
  commitSha: string;
  prNumber: number | null;
  path: string;
  mode: ApplyMode;
  diff: ConfigDiff;
  destructive: DiffEntry[];
  ignored: string[];
  requestedBy: { type: string; id: string | null };
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  result: unknown;
}

const SCHEMA_CAPS = new Set(['admin', '*', 'schema:write']);
const canWriteSchema = (caps: readonly string[]) => caps.some((c) => SCHEMA_CAPS.has(c));

function requesterView(r: ApprovalRequester): GitOpsApprovalView['requestedBy'] {
  if (r.kind !== 'principal') return { type: 'agent', id: r.role };
  if (r.ref.type === 'user') return { type: 'user', id: r.ref.userId };
  if (r.ref.type === 'api_key') return { type: 'api_key', id: r.ref.apiKeyId };
  return { type: 'dev', id: null };
}

export function toGitOpsApprovalView(row: GitOpsApprovalRow): GitOpsApprovalView | null {
  const plan = parseSchemaPlanRecord(row.arguments);
  if (!plan) return null;
  return {
    id: row.id,
    status: row.status,
    commitSha: plan.commitSha,
    prNumber: plan.prNumber ?? null,
    path: plan.path,
    mode: plan.mode,
    diff: plan.diff,
    destructive: plan.destructive,
    ignored: plan.ignored,
    requestedBy: requesterView(plan.requestedBy),
    createdAt: row.createdAt.toISOString(),
    expiresAt: plan.expiresAt,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    decidedBy: row.decidedBy,
    result: row.result ?? null,
  };
}

export class GitOpsSchemaService {
  private readonly now: () => Date;
  constructor(private readonly deps: GitOpsSchemaServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private audit(event: string, metadata: Record<string, unknown>): void {
    try {
      this.deps.audit?.(event, metadata);
    } catch {
      // audit is best-effort
    }
  }

  /**
   * Park a plan for approval. Never applies anything, whatever the requester's
   * autonomy: schema changes from Git are always a human decision.
   */
  async propose(
    plan: SchemaPlan,
    input: {
      integrationId: string;
      commitSha: string;
      prNumber?: number | null;
      requestedBy: ApprovalRequester;
    },
  ): Promise<ProposeOutcome> {
    if (!plan.found) return { status: 'not_found' };
    if (!plan.valid || !plan.diff || !plan.manifest || !plan.manifestHash || !plan.diffHash) {
      return { status: 'invalid', errors: plan.errors };
    }
    if (plan.clean) return { status: 'clean' };

    const pending = await this.deps.store.list(input.integrationId, 'pending');
    for (const row of pending) {
      const existing = parseSchemaPlanRecord(row.arguments);
      if (existing && existing.manifestHash === plan.manifestHash && existing.diffHash === plan.diffHash) {
        return { status: 'pending_approval', approvalId: row.id, duplicate: true };
      }
    }
    // A newer repo state replaces what was waiting: approving an older diff
    // would apply a schema the repo no longer describes.
    for (const row of pending) {
      await this.deps.store.transition(row.id, 'pending', 'expired', {
        result: { code: 'SUPERSEDED', by: input.commitSha },
      });
    }

    const record: GitOpsSchemaPlanRecord = {
      integrationId: input.integrationId,
      commitSha: input.commitSha,
      prNumber: input.prNumber ?? null,
      path: plan.path,
      mode: plan.mode,
      manifest: plan.manifest,
      manifestHash: plan.manifestHash,
      diff: plan.diff,
      diffHash: plan.diffHash,
      destructive: plan.destructive,
      ignored: plan.ignored,
      requestedBy: input.requestedBy,
      expiresAt: new Date(this.now().getTime() + GITOPS_APPROVAL_TTL_MS).toISOString(),
    };
    const row = await this.deps.store.create(
      record,
      `Apply schema from ${plan.path} @ ${input.commitSha.slice(0, 12)}`,
    );
    this.audit('git_gitops_schema_proposed', {
      integrationId: input.integrationId,
      approvalId: row.id,
      commitSha: input.commitSha,
      destructive: plan.destructive.length,
    });
    return { status: 'pending_approval', approvalId: row.id, duplicate: false };
  }

  async list(integrationId: string, status?: string): Promise<GitOpsApprovalView[]> {
    const rows = await this.deps.store.list(integrationId, status);
    return rows.map(toGitOpsApprovalView).filter((v): v is GitOpsApprovalView => v !== null);
  }

  async decide(
    integrationId: string,
    approvalId: string,
    decision: 'approved' | 'rejected',
    decider: GitOpsDecider,
    opts: { confirmDestructive?: boolean; reason?: string } = {},
  ): Promise<GitOpsApprovalView> {
    const row = await this.deps.store.get(approvalId);
    const plan = row ? parseSchemaPlanRecord(row.arguments) : null;
    if (!row || !plan || plan.integrationId !== integrationId) {
      throw new GitOpsSchemaError('NOT_FOUND', 'Approval not found.', 404);
    }
    const meta = { integrationId, approvalId, commitSha: plan.commitSha, decision };
    if (row.status !== 'pending') {
      throw new GitOpsSchemaError('APPROVAL_ALREADY_DECIDED', `Approval is already ${row.status}.`);
    }
    if (decider.kind !== 'human' || !decider.userId) {
      throw new GitOpsSchemaError(
        'HUMAN_APPROVER_REQUIRED',
        'Schema changes from Git must be decided by a signed-in person, not an API key or agent.',
        403,
      );
    }
    if (!canWriteSchema(decider.capabilities)) {
      throw new GitOpsSchemaError('FORBIDDEN', 'Capability schema:write is required.', 403);
    }

    if (decision === 'rejected') {
      const done = await this.deps.store.transition(approvalId, 'pending', 'rejected', {
        decidedBy: decider.userId,
        result: { reason: opts.reason ?? null },
      });
      if (!done) throw new GitOpsSchemaError('APPROVAL_ALREADY_DECIDED', 'Approval was decided concurrently.');
      this.audit('git_gitops_schema_rejected', meta);
      return toGitOpsApprovalView(done)!;
    }

    if (Date.parse(plan.expiresAt) <= this.now().getTime()) {
      await this.deps.store.transition(approvalId, 'pending', 'expired');
      throw new GitOpsSchemaError('APPROVAL_EXPIRED', 'This approval has expired; sync again.', 410);
    }
    if (plan.destructive.length > 0 && opts.confirmDestructive !== true) {
      throw new GitOpsSchemaError(
        'DESTRUCTIVE_CONFIRMATION_REQUIRED',
        `This change is destructive (${plan.destructive.map((e) => e.key).join(', ')}); approve with confirmDestructive: true.`,
        422,
      );
    }

    // Approval does not launder a revoked requester.
    const requesterCaps = await this.deps.requesterCapabilities(plan.requestedBy);
    const requesterOk =
      requesterCaps !== null &&
      (plan.requestedBy.kind === 'agentRole' || canWriteSchema(requesterCaps));
    if (!requesterOk) {
      this.audit('git_gitops_schema_refused', { ...meta, code: 'REQUESTER_REVOKED' });
      throw new GitOpsSchemaError(
        'REQUESTER_REVOKED',
        'The requester no longer holds the grant this change needs.',
        403,
      );
    }

    const claimed = await this.deps.store.transition(approvalId, 'pending', 'deciding');
    if (!claimed) {
      throw new GitOpsSchemaError('APPROVAL_ALREADY_DECIDED', 'Approval was decided concurrently.');
    }

    // The site may have moved since the diff was shown. Apply only the exact
    // change the person approved.
    const fresh = await this.deps.importer.dryRun(plan.manifest, plan.mode, { scope: 'schema' });
    const freshHash = fresh.valid && fresh.diff ? await stableHash(fresh.diff) : null;
    if (freshHash !== plan.diffHash) {
      await this.deps.store.transition(approvalId, 'deciding', 'failed', {
        decidedBy: decider.userId,
        result: { code: 'PLAN_STALE' },
      });
      this.audit('git_gitops_schema_refused', { ...meta, code: 'PLAN_STALE' });
      throw new GitOpsSchemaError(
        'PLAN_STALE',
        'The site schema changed since this diff was computed; sync again to get a fresh diff.',
      );
    }

    let applied: ConfigApplyResult;
    try {
      applied = await this.deps.importer.apply(plan.manifest, plan.mode, {
        scope: 'schema',
        allowDestructive: plan.destructive.length > 0 && opts.confirmDestructive === true,
      });
    } catch (err) {
      await this.deps.store.transition(approvalId, 'deciding', 'failed', {
        decidedBy: decider.userId,
        result: { code: 'APPLY_FAILED', message: err instanceof Error ? err.message.slice(0, 500) : 'error' },
      });
      throw new GitOpsSchemaError('APPLY_FAILED', 'Applying the schema failed; nothing was changed.');
    }
    if (!applied.valid) {
      await this.deps.store.transition(approvalId, 'deciding', 'failed', {
        decidedBy: decider.userId,
        result: { code: 'APPLY_FAILED', errors: applied.errors },
      });
      throw new GitOpsSchemaError(
        'APPLY_FAILED',
        applied.errors.map((e) => e.message).join('; ') || 'Apply refused.',
      );
    }

    const collections = touchedCollections(plan.diff);
    for (const collection of collections.length > 0 ? collections : [null]) {
      try {
        await this.deps.recordProvenance({
          commitSha: plan.commitSha,
          prNumber: plan.prNumber ?? null,
          collection,
        });
      } catch {
        // provenance is advisory; the schema is already applied
      }
    }

    const done = await this.deps.store.transition(approvalId, 'deciding', 'approved', {
      decidedBy: decider.userId,
      result: { applied: applied.applied ?? null, collections },
    });
    this.audit('git_gitops_schema_applied', { ...meta, applied: applied.applied ?? null, collections });
    return toGitOpsApprovalView(done ?? { ...claimed, status: 'approved' })!;
  }
}
