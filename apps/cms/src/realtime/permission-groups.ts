/**
 * Permission groups for realtime fan-out (#353).
 *
 * The hub that holds the sockets (SiteRoom Durable Object, Node hub) has no
 * database and no `PermissionService`, so it cannot decide per subscriber what
 * a mutation may reveal. This module moves that decision to the two places
 * that do have the context:
 *
 *   1. Ticket issuance — the principal's read permissions are frozen into a
 *      *permission group* (`groupPermissionsOf`), fingerprinted
 *      (`fingerprintGroup`) and stored (`RealtimePermissionGroupStore`). The
 *      signed ticket carries only the fingerprint and the permission version.
 *   2. The mutation — the publisher loads the collection's groups and builds
 *      one variant per distinct outcome (`buildMaskedVariants`): the row rule
 *      is evaluated against the item before and after the write, and the
 *      payload is masked with the same helper REST reads use
 *      (`maskItemForPermission`).
 *
 * The hub then only looks up `groups[session.group]`: a session whose group
 * has no variant receives nothing. Every decision here fails closed — an
 * unknown group, an unresolvable magic variable, a missing row image or a
 * store error all end in "not delivered", never in "delivered unmasked".
 */

import { and, eq, gte, lt, or, sql } from 'drizzle-orm';
import type { PolicyRule } from '@lumibase/contracts';
import { realtimePermissionGroups, type Database } from '@lumibase/database';
import { UNKNOWN_MAGIC, evaluate, resolveMagic, type MagicContext } from '../services/permission-dsl';
import { maskItemForPermission, type PermissionBundle } from '../services/permission-service';

/** Group of an admin-bypass principal: every row, every readable field. */
export const ADMIN_GROUP = '*';

/** A value no magic variable resolves to, so `evaluate` fails closed on it. */
const UNRESOLVED = '$__UNRESOLVED__';

/** Groups evaluated per mutation; beyond it the oldest-seen are skipped (and logged). */
export const MAX_GROUPS_PER_COLLECTION = 2000;

/** Groups not seen (no ticket issued) for this long are pruned. */
const GROUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One collection's read permission as a group stores it. */
export interface GroupReadPermission {
  collection: string;
  /** Frozen row rule (see {@link freezeRule}); `null` = every row. */
  rule: PolicyRule | null;
  /** Field whitelist as compiled (`*`, names, `-name` exclusions). */
  fields: string[];
}

/** A group as the publisher sees it for one collection. */
export interface CollectionGroup {
  groupKey: string;
  rule: PolicyRule | null;
  fields: string[];
}

/** The image of an item the row rule is evaluated against. */
export interface RealtimeItemImage {
  id: string;
  data: Record<string, unknown>;
  status: string;
  sort?: number | null;
  userCreated?: string | null;
  userUpdated?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

export type RealtimeAction = 'create' | 'update' | 'delete';

export interface MaskedVariant {
  action: RealtimeAction;
  /** Masked item for `create`/`update`; always `null` for `delete`. */
  payload: { id: string; status: string; data: Record<string, unknown> } | null;
}

/** The per-group part of a publish envelope (`RealtimeEvent.masked`). */
export interface MaskedFanout {
  /** Permission version the variants were computed under. */
  pv: number;
  variants: MaskedVariant[];
  /** Group fingerprint → index into `variants`. Absent = nothing delivered. */
  groups: Record<string, number>;
}

// ─── Freezing rules ─────────────────────────────────────────────────────────

/**
 * Resolve every principal-bound magic variable in a rule to its current value,
 * so the rule can later be evaluated without the subscriber's request context.
 *
 * `$NOW` / `$NOW(...)` stay as written: they do not depend on the principal
 * and must be evaluated at delivery time. A variable that cannot be resolved,
 * or one that resolves to a string that itself looks like a magic variable
 * (a user attribute set to `"$CURRENT_SITE"`), becomes a marker `evaluate`
 * rejects — so the condition fails closed instead of being re-resolved later
 * under the publisher's context.
 */
export function freezeRule(rule: PolicyRule | null | undefined, ctx: MagicContext): PolicyRule | null {
  if (!rule) return null;
  return freezeNode(rule as Record<string, unknown>, ctx) as PolicyRule;
}

function freezeNode(node: Record<string, unknown>, ctx: MagicContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === '_and' || key === '_or') && Array.isArray(value)) {
      out[key] = value.map((child) =>
        child && typeof child === 'object' ? freezeNode(child as Record<string, unknown>, ctx) : child,
      );
    } else if (key === '_not' && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = freezeNode(value as Record<string, unknown>, ctx);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      // `{ field: { _op: operand } }`
      const ops: Record<string, unknown> = {};
      for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
        ops[op] = Array.isArray(operand) ? operand.map((x) => freezeOperand(x, ctx)) : freezeOperand(operand, ctx);
      }
      out[key] = ops;
    } else {
      // Malformed condition: keep it, `evaluate` fails closed on it.
      out[key] = value;
    }
  }
  return out;
}

function freezeOperand(value: unknown, ctx: MagicContext): unknown {
  if (typeof value !== 'string' || !value.startsWith('$')) return value;
  if (value === '$NOW' || value.startsWith('$NOW(')) return value;
  const resolved = resolveMagic(value, ctx);
  if (resolved === UNKNOWN_MAGIC) return UNRESOLVED;
  if (Array.isArray(resolved)) return resolved.map(inertValue);
  return inertValue(resolved);
}

function inertValue(value: unknown): unknown {
  if (value === UNKNOWN_MAGIC || value === undefined) return UNRESOLVED;
  if (typeof value === 'string' && value.startsWith('$')) return UNRESOLVED;
  return value;
}

/** Context a frozen rule is evaluated under: nothing principal-bound is left. */
function frozenContext(siteId: string, now?: Date): MagicContext {
  return { userId: null, siteId, roleId: null, ip: null, headers: {}, now };
}

// ─── Groups ─────────────────────────────────────────────────────────────────

/**
 * The read permissions of a (non-admin) bundle, frozen for `ctx`. One entry per
 * collection the principal can `read`, sorted by collection.
 */
export function groupPermissionsOf(
  bundle: Pick<PermissionBundle, 'byKey'>,
  ctx: MagicContext,
): GroupReadPermission[] {
  const out: GroupReadPermission[] = [];
  for (const [key, perm] of Object.entries(bundle.byKey)) {
    if (!key.endsWith('::read')) continue;
    out.push({
      collection: key.slice(0, -'::read'.length),
      rule: freezeRule(perm.rule, ctx),
      fields: [...perm.fields].sort(),
    });
  }
  return out.sort((a, b) => (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : 0));
}

/** Stable JSON: object keys sorted, so equal permissions hash equally. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`;
}

/**
 * Fingerprint of a permission group: SHA-256 over the canonical form of its
 * frozen read permissions, as 32 hex characters. Two principals share a group
 * exactly when every readable collection has the same frozen rule and fields.
 */
export async function fingerprintGroup(perms: GroupReadPermission[]): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(perms));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * Storage of permission groups. Every statement is scoped to the store's site.
 */
export class RealtimePermissionGroupStore {
  constructor(
    private readonly db: Database,
    private readonly siteId: string,
  ) {}

  /**
   * Record (or refresh) a group's permissions under `permVersion`, and prune
   * what can no longer be used: groups two or more versions behind, and groups
   * no ticket has named for 30 days.
   */
  async register(groupKey: string, permVersion: number, perms: GroupReadPermission[]): Promise<void> {
    const now = new Date();
    if (perms.length > 0) {
      await this.db
        .insert(realtimePermissionGroups)
        .values(
          perms.map((p) => ({
            siteId: this.siteId,
            groupKey,
            collection: p.collection,
            permVersion,
            rule: (p.rule ?? null) as Record<string, unknown> | null,
            fields: p.fields,
            lastSeenAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [
            realtimePermissionGroups.siteId,
            realtimePermissionGroups.groupKey,
            realtimePermissionGroups.collection,
            realtimePermissionGroups.permVersion,
          ],
          set: { lastSeenAt: now },
        });
    }
    await this.db
      .delete(realtimePermissionGroups)
      .where(
        and(
          eq(realtimePermissionGroups.siteId, this.siteId),
          or(
            lt(realtimePermissionGroups.permVersion, permVersion - 1),
            lt(realtimePermissionGroups.lastSeenAt, new Date(now.getTime() - GROUP_RETENTION_MS)),
          ),
        ),
      );
  }

  /**
   * Groups that can read `collection`, compiled under `minVersion` or later.
   * "Or later" covers a publisher whose view of the version pointer lags the
   * ticket issuer's (Workers KV is eventually consistent).
   */
  async forCollection(collection: string, minVersion: number): Promise<CollectionGroup[]> {
    const rows = await this.db
      .select({
        groupKey: realtimePermissionGroups.groupKey,
        rule: realtimePermissionGroups.rule,
        fields: realtimePermissionGroups.fields,
      })
      .from(realtimePermissionGroups)
      .where(
        and(
          eq(realtimePermissionGroups.siteId, this.siteId),
          eq(realtimePermissionGroups.collection, collection),
          gte(realtimePermissionGroups.permVersion, minVersion),
        ),
      )
      .orderBy(sql`${realtimePermissionGroups.lastSeenAt} desc`)
      .limit(MAX_GROUPS_PER_COLLECTION + 1);
    if (rows.length > MAX_GROUPS_PER_COLLECTION) {
      console.warn('[realtime] permission groups over the per-collection cap; the oldest are not served', {
        siteId: this.siteId,
        collection,
        cap: MAX_GROUPS_PER_COLLECTION,
      });
      rows.length = MAX_GROUPS_PER_COLLECTION;
    }
    return rows.map((r) => ({
      groupKey: r.groupKey,
      rule: (r.rule ?? null) as PolicyRule | null,
      fields: Array.isArray(r.fields) ? r.fields : [],
    }));
  }
}

// ─── Masking ────────────────────────────────────────────────────────────────

/** The snapshot shape `evaluate` reads (mirrors `buildPermissionSnapshot`). */
function snapshotOf(image: RealtimeItemImage): Record<string, unknown> {
  return {
    ...image.data,
    data: image.data,
    id: image.id,
    status: image.status,
    sort: image.sort ?? 0,
    user_created: image.userCreated ?? null,
    user_updated: image.userUpdated ?? null,
    created_at: image.createdAt ?? null,
    updated_at: image.updatedAt ?? null,
  };
}

/**
 * The payload a group may receive for an item: `data` reduced to the group's
 * field whitelist with the masking helper REST reads use, minus `withheld`
 * fields (encrypted ones — those are only ever served by the audited read
 * path). Never mutates `image`.
 *
 * Exported for other realtime paths (co-editing) that need the same mask.
 */
export function maskRealtimeItem(
  group: Pick<CollectionGroup, 'fields'>,
  image: RealtimeItemImage,
  knownFields: string[],
  withheld: ReadonlySet<string> = new Set(),
): { id: string; status: string; data: Record<string, unknown> } {
  const masked = maskItemForPermission({ fields: group.fields }, { data: { ...image.data } }, knownFields);
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(masked.data ?? {})) {
    if (!withheld.has(key)) data[key] = value;
  }
  return { id: image.id, status: image.status, data };
}

/** Whether a group's frozen row rule admits an item image. */
export function groupCanSeeRow(
  group: Pick<CollectionGroup, 'rule'>,
  image: RealtimeItemImage,
  siteId: string,
  now?: Date,
): boolean {
  if (!group.rule) return true;
  return evaluate(group.rule, snapshotOf(image), frozenContext(siteId, now));
}

export interface BuildVariantsInput {
  siteId: string;
  permVersion: number;
  action: RealtimeAction;
  /** Item before the write (`update` / `delete`). */
  before?: RealtimeItemImage | null;
  /** Item after the write (`create` / `update`). */
  after?: RealtimeItemImage | null;
  /** Every field of the collection (expands `*` and `-name` whitelists). */
  knownFields: string[];
  /** Fields never put on the wire, whatever the whitelist says. */
  withheldFields?: ReadonlySet<string>;
  groups: CollectionGroup[];
  now?: Date;
}

/**
 * Decide, per group, what a mutation looks like through that group's read
 * permission, and collapse equal outcomes into shared variants.
 *
 *   seen before | seen after | delivered
 *   ------------|------------|----------------------------------------------
 *   —           | yes        | `create`  (also an update that enters view)
 *   yes         | yes        | `update`
 *   yes         | no         | `delete`  (virtual: the row left the group's view)
 *   no          | no         | nothing
 *
 * A `delete` never carries data, so a "before" image is used only to decide
 * visibility and never reaches the wire. When an image the decision needs is
 * missing, only groups without a row rule get a (data-free) signal.
 *
 * The admin group is always present and is masked only by `withheldFields`.
 */
export function buildMaskedVariants(input: BuildVariantsInput): MaskedFanout {
  const { siteId, action, knownFields, now } = input;
  const withheld = input.withheldFields ?? new Set<string>();
  const before = input.before ?? null;
  const after = input.after ?? null;

  const variants: MaskedVariant[] = [];
  const index = new Map<string, number>();
  const groups: Record<string, number> = Object.create(null) as Record<string, number>;

  const assign = (groupKey: string, variant: MaskedVariant | null): void => {
    if (!variant) return;
    const key = canonical(variant);
    let i = index.get(key);
    if (i === undefined) {
      i = variants.push(variant) - 1;
      index.set(key, i);
    }
    groups[groupKey] = i;
  };

  const decide = (group: CollectionGroup): MaskedVariant | null => {
    // Without the images there is nothing to evaluate a row rule against.
    const needBefore = action !== 'create';
    const needAfter = action !== 'delete';
    const blind = (needBefore && !before) || (needAfter && !after);
    if (blind) {
      if (group.rule) return null;
      return { action, payload: null };
    }
    const sawBefore = needBefore && before ? groupCanSeeRow(group, before, siteId, now) : false;
    const seesAfter = needAfter && after ? groupCanSeeRow(group, after, siteId, now) : false;
    if (seesAfter && after) {
      return {
        action: action === 'update' && !sawBefore ? 'create' : action,
        payload: maskRealtimeItem(group, after, knownFields, withheld),
      };
    }
    if (sawBefore) return { action: 'delete', payload: null };
    return null;
  };

  assign(ADMIN_GROUP, decide({ groupKey: ADMIN_GROUP, rule: null, fields: ['*'] }));
  for (const group of input.groups) {
    if (group.groupKey === ADMIN_GROUP) continue; // never trust a stored admin row
    assign(group.groupKey, decide(group));
  }

  return { pv: input.permVersion, variants, groups };
}
