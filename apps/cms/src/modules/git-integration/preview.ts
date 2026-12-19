/**
 * PreviewEnvManager — ephemeral preview sites for pull requests.
 *
 * Each open PR gets a derived site (`${baseSiteId}__pr-${number}`) seeded with a
 * copy of the base site's collections/fields/items/pages. The preview is served
 * by the existing public delivery route `GET /api/v1/deliver/page/:site_id/:slug`.
 * Teardown is a cascade-delete of the ephemeral `sites` row.
 *
 * Guards (#352):
 *   - **Quota:** at most `sync_config.previewMaxConcurrent` (default 5, max 50)
 *     live previews per base site; a PR over the limit gets no site and a
 *     `quota_exceeded` row, and the caller posts a failing status saying so.
 *   - **Hard expiry:** `expiresAt` is set once at creation (7 days) and is not
 *     extended by later pushes; {@link sweepPreviews} (hourly cron) destroys
 *     expired previews, previews whose PR is closed or merged (a missed
 *     webhook), and ephemeral sites whose lifecycle row says they are gone.
 *   - **Failure path:** a provisioning error deletes the half-built site,
 *     marks the row `error` and is reported to the caller, which posts a
 *     failing `lumibase/preview` status on the PR head.
 *   - **Seed:** `sync_config.previewSeed` — `snapshot` (default: schema, every
 *     non-deleted item, pages), `subset` (schema, the newest
 *     `previewSeedLimit` items per collection — default 50 — and pages) or
 *     `schema` (collections and fields only, no content).
 *
 * RLS note: provisioning is a *cross-site* operation — it reads the base site
 * then writes a different (ephemeral) site, which the `site_isolation` RLS
 * policy would reject under one scope. Each query therefore runs on
 * `deps.scopedDb(<the site it acts on>)` (B130): base-site reads and the
 * lifecycle rows on the base site, ephemeral writes/deletes on the ephemeral
 * site, so the WITH CHECK passes. With `LUMIBASE_DB_RLS` off, `scopedDb`
 * returns the request db unchanged. See `.kiro/specs/git-integration/design.md`
 * §11 and `.kiro/specs/rls-request-scope/`.
 */
import type { Database } from '@lumibase/database';
import {
  collections as collectionsTable,
  fields as fieldsTable,
  items as itemsTable,
  pages as pagesTable,
  sites as sitesTable,
  gitPreviewEnvs,
  gitPullRequests,
} from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { and, desc, eq, inArray, isNull, like, lt, ne, notInArray, or } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { inSiteScope, siteScopeWhere, type SiteScope } from '../../platform/site-scope';

/** Default lifetime of a preview environment. */
export const PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PREVIEW_MAX_CONCURRENT_DEFAULT = 5;
const PREVIEW_MAX_CONCURRENT_CEILING = 50;
export const PREVIEW_SEED_LIMIT_DEFAULT = 50;
const COPY_BATCH = 500;
/** Lifecycle states that hold (or are building) an ephemeral site. */
const LIVE_STATUSES = ['pending', 'updating', 'ready'] as const;

export type PreviewSeed = 'snapshot' | 'subset' | 'schema';

export interface PreviewPolicy {
  maxConcurrent: number;
  seed: PreviewSeed;
  seedLimit: number;
}

const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback;

/** Quota and seed settings from an integration's `sync_config` (pure). */
export function previewPolicyFrom(syncConfig: Record<string, unknown> | null | undefined): PreviewPolicy {
  const cfg = syncConfig ?? {};
  const seed = cfg['previewSeed'];
  return {
    maxConcurrent: clampInt(cfg['previewMaxConcurrent'], 1, PREVIEW_MAX_CONCURRENT_CEILING, PREVIEW_MAX_CONCURRENT_DEFAULT),
    seed: seed === 'subset' || seed === 'schema' ? seed : 'snapshot',
    seedLimit: clampInt(cfg['previewSeedLimit'], 1, 10_000, PREVIEW_SEED_LIMIT_DEFAULT),
  };
}

export const PREVIEW_STATUS_CONTEXT = 'lumibase/preview';

/** The commit status a provisioning outcome (or error) is reported as. Pure. */
export function previewCommitStatus(
  outcome: EnsurePreviewOutcome | { status: 'error' },
): { state: 'success' | 'failure'; context: string; description: string; targetUrl?: string } {
  if (outcome.status === 'ready') {
    return { state: 'success', context: PREVIEW_STATUS_CONTEXT, description: 'Preview environment ready', targetUrl: outcome.url };
  }
  if (outcome.status === 'quota_exceeded') {
    return {
      state: 'failure',
      context: PREVIEW_STATUS_CONTEXT,
      description: `No preview: ${outcome.limit} preview environment(s) already running (limit ${outcome.limit}). Close a PR to free one.`,
    };
  }
  return {
    state: 'failure',
    context: PREVIEW_STATUS_CONTEXT,
    description: 'Preview provisioning failed; nothing was left behind. Push again to retry.',
  };
}

export type EnsurePreviewOutcome =
  | { status: 'ready'; url: string; ephemeralSiteId: string }
  | { status: 'quota_exceeded'; limit: number };

/** Deterministic ephemeral site id for a PR (pure). */
export function ephemeralSiteId(baseSiteId: string, prNumber: number): string {
  return `${baseSiteId}__pr-${prNumber}`;
}

/** Build an old-id → new-id remap from a list of source rows (pure). */
export function remapIds(rows: { id: string }[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of rows) map.set(r.id, nanoid());
  return map;
}

export interface PreviewEnvDeps {
  db: Database;
  /**
   * The db scoped to a given site (B130); the webhook handler passes
   * `(id) => scopedDbFor(c, id)`. Defaults to `db` for every site.
   */
  scopedDb?: (siteId: string) => Database;
  runtime: RuntimeContext;
  siteId: string;
  integrationId: string;
  publicBaseUrl: string;
  isDev: boolean;
  /** Defaults to {@link previewPolicyFrom}(undefined). */
  policy?: PreviewPolicy;
  now?: () => Date;
}

export interface PreviewPrInput {
  prId: string;
  number: number;
  state: string;
}

export class PreviewEnvManager {
  private readonly policy: PreviewPolicy;
  constructor(private readonly deps: PreviewEnvDeps) {
    this.policy = deps.policy ?? previewPolicyFrom(undefined);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private previewUrl(ephemeralId: string): string {
    const base = this.deps.publicBaseUrl.replace(/\/+$/, '');
    return `${base}/api/v1/deliver/page/${ephemeralId}/home`;
  }

  /** The db for queries that act on `siteId` (B130). */
  private at(siteId: string): Database {
    return this.deps.scopedDb?.(siteId) ?? this.deps.db;
  }

  /** The base site's db: lifecycle rows and reads of the source content. */
  private get base(): Database {
    return this.at(this.deps.siteId);
  }

  /** Live previews of the base site other than `exceptPrId`. */
  private async liveCount(exceptPrId: string): Promise<number> {
    const rows = await this.base
      .select({ id: gitPreviewEnvs.id })
      .from(gitPreviewEnvs)
      .where(
        and(
          eq(gitPreviewEnvs.siteId, this.deps.siteId),
          inArray(gitPreviewEnvs.status, [...LIVE_STATUSES]),
          ne(gitPreviewEnvs.prId, exceptPrId),
        ),
      );
    return rows.length;
  }

  /**
   * Create (or refresh) the preview environment for an opened/updated PR.
   * Throws after cleaning up when provisioning fails.
   */
  async ensureForPullRequest(pr: PreviewPrInput): Promise<EnsurePreviewOutcome> {
    const ephemeralId = ephemeralSiteId(this.deps.siteId, pr.number);
    const now = this.now();

    const [existing] = await this.base
      .select()
      .from(gitPreviewEnvs)
      .where(and(eq(gitPreviewEnvs.siteId, this.deps.siteId), eq(gitPreviewEnvs.prId, pr.prId)))
      .limit(1);

    const live = existing && (LIVE_STATUSES as readonly string[]).includes(existing.status);
    if (!live && (await this.liveCount(pr.prId)) >= this.policy.maxConcurrent) {
      const values = { status: 'quota_exceeded', url: null, updatedAt: now };
      if (existing) await this.base.update(gitPreviewEnvs).set(values).where(eq(gitPreviewEnvs.id, existing.id));
      else
        await this.base.insert(gitPreviewEnvs).values({
          siteId: this.deps.siteId,
          integrationId: this.deps.integrationId,
          prId: pr.prId,
          ephemeralSiteId: ephemeralId,
          ...values,
          expiresAt: new Date(now.getTime() + PREVIEW_TTL_MS),
        });
      return { status: 'quota_exceeded', limit: this.policy.maxConcurrent };
    }

    if (existing) {
      // A destroyed/expired/failed preview that comes back starts a new
      // lifetime; a live one keeps its hard expiry.
      await this.base
        .update(gitPreviewEnvs)
        .set({
          status: live ? 'updating' : 'pending',
          updatedAt: now,
          ...(live ? {} : { expiresAt: new Date(now.getTime() + PREVIEW_TTL_MS) }),
        })
        .where(eq(gitPreviewEnvs.id, existing.id));
      // Clear prior ephemeral content before re-seeding.
      await this.purgeEphemeral(ephemeralId);
    } else {
      await this.base.insert(gitPreviewEnvs).values({
        siteId: this.deps.siteId,
        integrationId: this.deps.integrationId,
        prId: pr.prId,
        ephemeralSiteId: ephemeralId,
        status: 'pending',
        expiresAt: new Date(now.getTime() + PREVIEW_TTL_MS),
      });
    }

    try {
      await this.provision(ephemeralId, pr.number);
      const url = this.previewUrl(ephemeralId);
      await this.base
        .update(gitPreviewEnvs)
        .set({ status: 'ready', url, updatedAt: this.now() })
        .where(and(eq(gitPreviewEnvs.siteId, this.deps.siteId), eq(gitPreviewEnvs.prId, pr.prId)));
      await this.base
        .update(gitPullRequests)
        .set({ previewUrl: url, updatedAt: this.now() })
        .where(and(eq(gitPullRequests.siteId, this.deps.siteId), eq(gitPullRequests.id, pr.prId)));
      return { status: 'ready', url, ephemeralSiteId: ephemeralId };
    } catch (err) {
      // Never leave a half-built site behind.
      await this.removeEphemeral(ephemeralId).catch(() => undefined);
      await this.base
        .update(gitPreviewEnvs)
        .set({ status: 'error', url: null, updatedAt: this.now() })
        .where(and(eq(gitPreviewEnvs.siteId, this.deps.siteId), eq(gitPreviewEnvs.prId, pr.prId)));
      throw err;
    }
  }

  /** Purge an ephemeral site's content and delete its `sites` row. */
  private async removeEphemeral(ephemeralId: string): Promise<void> {
    await this.purgeEphemeral(ephemeralId);
    await this.base.delete(sitesTable).where(eq(sitesTable.id, ephemeralId));
  }

  /** Tear down a preview when its PR closes or merges (idempotent). */
  async destroy(prId: string): Promise<void> {
    const [row] = await this.base
      .select()
      .from(gitPreviewEnvs)
      .where(and(eq(gitPreviewEnvs.siteId, this.deps.siteId), eq(gitPreviewEnvs.prId, prId)))
      .limit(1);
    if (!row) return;
    await this.removeEphemeral(row.ephemeralSiteId);
    await this.base
      .update(gitPreviewEnvs)
      .set({ status: 'destroyed', url: null, updatedAt: this.now() })
      .where(eq(gitPreviewEnvs.id, row.id));
  }

  /** Destroy any preview whose TTL has elapsed. */
  async cleanupExpired(): Promise<number> {
    const stale = await this.base
      .select()
      .from(gitPreviewEnvs)
      .where(
        and(
          eq(gitPreviewEnvs.siteId, this.deps.siteId),
          lt(gitPreviewEnvs.expiresAt, this.now()),
        ),
      );
    let destroyed = 0;
    for (const row of stale) {
      if (row.status === 'destroyed') continue;
      await this.destroy(row.prId);
      destroyed += 1;
    }
    return destroyed;
  }

  /** Create the ephemeral site row + copy base content into it. */
  private async provision(ephemeralId: string, prNumber: number): Promise<void> {
    const [base] = await this.base
      .select()
      .from(sitesTable)
      .where(eq(sitesTable.id, this.deps.siteId))
      .limit(1);

    if (!base) throw new Error('Preview base site no longer exists');

    // sites is excluded from RLS, so this insert is unaffected by context.
    await this.base
      .insert(sitesTable)
      .values({
        organizationId: base.organizationId,
        id: ephemeralId,
        name: `${base?.name ?? this.deps.siteId} (PR #${prNumber})`,
        defaultLanguage: base?.defaultLanguage ?? 'en',
      })
      .onConflictDoNothing();

    await this.copyContent(ephemeralId);
  }

  /** Copy collections → fields → items → pages from base into the ephemeral site. */
  private async copyContent(toSiteId: string): Promise<void> {
    const from = this.deps.siteId;
    const src = this.at(from);

    const cols = await src
      .select()
      .from(collectionsTable)
      .where(eq(collectionsTable.siteId, from));
    const flds = await src
      .select()
      .from(fieldsTable)
      .where(eq(fieldsTable.siteId, from));
    const { seed, seedLimit } = this.policy;
    const its =
      seed === 'schema'
        ? []
        : seed === 'subset'
          ? (
              await Promise.all(
                cols.map((c) =>
                  src
                    .select()
                    .from(itemsTable)
                    .where(
                      and(eq(itemsTable.siteId, from), eq(itemsTable.collectionId, c.id), isNull(itemsTable.deletedAt)),
                    )
                    .orderBy(desc(itemsTable.updatedAt))
                    .limit(seedLimit),
                ),
              )
            ).flat()
          : await src
              .select()
              .from(itemsTable)
              .where(and(eq(itemsTable.siteId, from), isNull(itemsTable.deletedAt)));
    const pgs =
      seed === 'schema'
        ? []
        : await src.select().from(pagesTable).where(eq(pagesTable.siteId, from));

    const colMap = remapIds(cols);


    await this.insertBatched(
      toSiteId,
      collectionsTable,
      cols.map((c) => ({ ...c, id: colMap.get(c.id)!, siteId: toSiteId })),
    );
    await this.insertBatched(
      toSiteId,
      fieldsTable,
      flds.map((f) => ({
        ...f,
        id: nanoid(),
        siteId: toSiteId,
        collectionId: colMap.get(f.collectionId) ?? f.collectionId,
      })),
    );
    await this.insertBatched(
      toSiteId,
      itemsTable,
      its.map((i) => ({
        ...i,
        id: nanoid(),
        siteId: toSiteId,
        collectionId: colMap.get(i.collectionId) ?? i.collectionId,
      })),
    );
    await this.insertBatched(
      toSiteId,
      pagesTable,
      pgs.map((p) => ({ ...p, id: nanoid(), siteId: toSiteId })),
    );

  }

  /** Delete all content rows for an ephemeral site (keeps the sites row). */
  private async purgeEphemeral(ephemeralId: string): Promise<void> {
    const db = this.at(ephemeralId);
    await db
      .delete(pagesTable)
      .where(eq(pagesTable.siteId, ephemeralId));
    await db
      .delete(itemsTable)
      .where(eq(itemsTable.siteId, ephemeralId));
    await db
      .delete(fieldsTable)
      .where(eq(fieldsTable.siteId, ephemeralId));
    await db
      .delete(collectionsTable)
      .where(eq(collectionsTable.siteId, ephemeralId));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async insertBatched(siteId: string, table: any, rows: any[]): Promise<void> {
    const db = this.at(siteId);
    for (let i = 0; i < rows.length; i += COPY_BATCH) {
      const chunk = rows.slice(i, i + COPY_BATCH);
      if (chunk.length > 0) await db.insert(table).values(chunk);
    }
  }
}

// ── Scheduled sweep (#352) ────────────────────────────────────────────────

export interface PreviewSweepDeps {
  db: Database;
  runtime?: RuntimeContext;
  scope?: SiteScope;
  now?: () => Date;
  publicBaseUrl?: string;
}

export interface PreviewSweepResult {
  expired: number;
  closed: number;
  orphans: number;
}

/**
 * Destroy previews past their hard expiry or whose PR is closed/merged, and
 * delete ephemeral sites whose lifecycle row is no longer live (a teardown
 * that failed half way). A `sites` row is only ever deleted when a preview
 * lifecycle row names it, so a site that merely looks like `x__pr-1` is safe.
 */
export async function sweepPreviews(deps: PreviewSweepDeps): Promise<PreviewSweepResult> {
  const { db } = deps;
  const now = deps.now?.() ?? new Date();
  const result: PreviewSweepResult = { expired: 0, closed: 0, orphans: 0 };
  const manager = (siteId: string, integrationId: string) =>
    new PreviewEnvManager({
      db,
      runtime: deps.runtime as RuntimeContext,
      siteId,
      integrationId,
      publicBaseUrl: deps.publicBaseUrl ?? '',
      isDev: false,
      now: () => now,
    });

  const due = await db
    .select({ env: gitPreviewEnvs, prState: gitPullRequests.state })
    .from(gitPreviewEnvs)
    .leftJoin(gitPullRequests, eq(gitPullRequests.id, gitPreviewEnvs.prId))
    .where(
      and(
        notInArray(gitPreviewEnvs.status, ['destroyed']),
        or(lt(gitPreviewEnvs.expiresAt, now), inArray(gitPullRequests.state, ['closed', 'merged'])),
        siteScopeWhere(gitPreviewEnvs.siteId, deps.scope),
      ),
    );
  for (const { env, prState } of due) {
    if (!inSiteScope(env.siteId, deps.scope)) continue;
    await manager(env.siteId, env.integrationId).destroy(env.prId);
    if (env.expiresAt && env.expiresAt < now) result.expired++;
    else if (prState === 'closed' || prState === 'merged') result.closed++;
  }

  // Ephemeral sites still present although their lifecycle row is not live.
  const leftovers = await db
    .select({ site: sitesTable.id, envSite: gitPreviewEnvs.siteId })
    .from(sitesTable)
    .innerJoin(gitPreviewEnvs, eq(gitPreviewEnvs.ephemeralSiteId, sitesTable.id))
    .where(
      and(
        like(sitesTable.id, '%\\_\\_pr-%'),
        notInArray(gitPreviewEnvs.status, [...LIVE_STATUSES]),
        siteScopeWhere(gitPreviewEnvs.siteId, deps.scope),
      ),
    );
  for (const { site, envSite } of leftovers) {
    if (!inSiteScope(envSite, deps.scope)) continue;
    // Another lifecycle row may have re-provisioned this site since.
    const [liveRow] = await db
      .select({ id: gitPreviewEnvs.id })
      .from(gitPreviewEnvs)
      .where(and(eq(gitPreviewEnvs.ephemeralSiteId, site), inArray(gitPreviewEnvs.status, [...LIVE_STATUSES])))
      .limit(1);
    if (liveRow) continue;
    await db.delete(sitesTable).where(eq(sitesTable.id, site));
    result.orphans++;
  }
  return result;
}

/** Scheduled entry (hourly, both runtimes). Best-effort: never throws. */
export async function runScheduledPreviewSweep(deps: PreviewSweepDeps): Promise<PreviewSweepResult | null> {
  try {
    const result = await sweepPreviews(deps);
    const total = result.expired + result.closed + result.orphans;
    if (total > 0) {
      console.log(
        `[lumibase-cms] preview sweep removed ${result.expired} expired, ${result.closed} closed-PR and ${result.orphans} orphaned preview site(s).`,
      );
    }
    return result;
  } catch (err) {
    console.error('[lumibase-cms] preview sweep failed', err instanceof Error ? err.message : String(err));
    return null;
  }
}
