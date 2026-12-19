import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { items } from '@lumibase/database';
import { containsPattern, endsWithPattern, startsWithPattern } from './like-pattern';
import { sqlInList } from './sql-in-list';
import type { PolicyRule } from '@lumibase/contracts';

/**
 * Permission rule DSL → SQL where-clause + in-memory predicate.
 *
 * The same AST is evaluated twice:
 *   - `compileWhere(rule)` injects a clause into ItemService SELECT/UPDATE so
 *     forbidden rows never come back.
 *   - `evaluate(rule, item)` is a JS mirror used for create/update post-checks
 *     and unit tests so we don't need to round-trip to Postgres.
 *
 * Magic vars (`$CURRENT_USER`, `$NOW`, `$HEADERS.*`, ...) resolve through
 * `MagicContext` so requests can plug in their auth + IP + headers without
 * hard-coding env access into the evaluator.
 */

export interface MagicContext {
  userId: string | null;
  siteId: string;
  roleId: string | null;
  ip: string | null;
  headers: Record<string, string>;
  /** Current user attributes made available to `$CURRENT_USER.*`. */
  user?: Record<string, unknown> | null;
  /** Role ids assigned to the current principal for this site. */
  roles?: string[];
  /** Active policy ids for the current principal after IP/time filtering. */
  policies?: string[];
  /** API key metadata for API-key principals. Never includes plaintext/hash. */
  apiKey?: Record<string, unknown> | null;
  /** Override for `$NOW`; defaults to `new Date()`. Useful for tests. */
  now?: Date;
}

export const UNKNOWN_MAGIC = Symbol('UNKNOWN_MAGIC');

const STRUCTURAL_FIELDS: Record<string, string> = {
  id: 'id',
  status: 'status',
  sort: 'sort',
  user_created: 'user_created',
  user_updated: 'user_updated',
  created_at: 'created_at',
  updated_at: 'updated_at',
};

const KNOWN_OPERATORS = new Set([
  '_eq',
  '_neq',
  '_in',
  '_nin',
  '_gt',
  '_gte',
  '_lt',
  '_lte',
  '_contains',
  '_starts_with',
  '_ends_with',
  '_icontains',
  '_istarts_with',
  '_iends_with',
  '_between',
  '_null',
  '_nnull',
  '_empty',
  '_nempty',
  '_regex',
]);

/** Resolve a single PolicyValue, expanding magic vars to a concrete value. */
export function resolveMagic(value: unknown, ctx: MagicContext): unknown {
  if (typeof value !== 'string') return value;
  if (!value.startsWith('$')) return value;

  if (value === '$CURRENT_USER') return ctx.userId;
  if (value.startsWith('$CURRENT_USER.')) {
    return getPath(ctx.user ?? {}, value.slice('$CURRENT_USER.'.length));
  }
  if (value === '$CURRENT_SITE') return ctx.siteId;
  if (value === '$CURRENT_ROLE') return ctx.roleId;
  if (value === '$CURRENT_ROLES') return ctx.roles ?? [];
  if (value === '$CURRENT_POLICIES') return ctx.policies ?? [];
  if (value === '$CURRENT_API_KEY') return ctx.apiKey?.id ?? null;
  if (value.startsWith('$CURRENT_API_KEY.')) {
    return getPath(ctx.apiKey ?? {}, value.slice('$CURRENT_API_KEY.'.length));
  }
  if (value === '$IP') return ctx.ip;
  if (value === '$NOW') return (ctx.now ?? new Date()).toISOString();
  if (value.startsWith('$NOW(') && value.endsWith(')')) {
    const shifted = shiftNow(ctx.now ?? new Date(), value.slice('$NOW('.length, -1));
    return shifted ? shifted.toISOString() : UNKNOWN_MAGIC;
  }
  if (value.startsWith('$HEADERS.')) {
    return ctx.headers[value.slice('$HEADERS.'.length).toLowerCase()] ?? null;
  }
  return UNKNOWN_MAGIC;
}

/** ---------- SQL compilation ---------- */

/** The items table, or an alias of it (a related collection read in a subquery, #1256). */
export type ItemsTable = typeof items;

function fieldExpr(field: string, t: ItemsTable): SQL {
  switch (STRUCTURAL_FIELDS[field]) {
    case 'id':
      return t.id as unknown as SQL;
    case 'status':
      return t.status as unknown as SQL;
    case 'sort':
      return t.sort as unknown as SQL;
    case 'user_created':
      return t.userCreated as unknown as SQL;
    case 'user_updated':
      return t.userUpdated as unknown as SQL;
    case 'created_at':
      return t.createdAt as unknown as SQL;
    case 'updated_at':
      return t.updatedAt as unknown as SQL;
    default:
      return sql`${t.data}->>${field}`;
  }
}

/**
 * Compile a PolicyRule subtree to a SQL clause. Empty rule (`{}`) returns
 * `undefined` so callers can short-circuit composition. `t` is the items
 * table the clause reads (an alias when it runs inside a correlated subquery).
 */
export function compileWhere(rule: PolicyRule | null | undefined, ctx: MagicContext, t: ItemsTable = items): SQL | undefined {
  if (!rule) return undefined;
  if (ruleHasFailClosedCondition(rule, ctx)) return sql`false`;
  const r = rule as Record<string, unknown>;
  if (Array.isArray(r._and)) {
    const sub = (r._and as PolicyRule[])
      .map((x) => compileWhere(x, ctx, t))
      .filter((c): c is SQL => !!c);
    if (!sub.length) return undefined;
    return sql.join(sub, sql` and `);
  }
  if (Array.isArray(r._or)) {
    const sub = (r._or as PolicyRule[])
      .map((x) => compileWhere(x, ctx, t))
      .filter((c): c is SQL => !!c);
    if (!sub.length) return undefined;
    return sql`(${sql.join(sub, sql` or `)})`;
  }
  if (r._not && typeof r._not === 'object') {
    const inner = compileWhere(r._not as PolicyRule, ctx, t);
    if (!inner) return undefined;
    return sql`(not (${inner}))`;
  }
  const clauses: SQL[] = [];
  for (const [field, op] of Object.entries(rule as Record<string, Record<string, unknown>>)) {
    const expr = fieldExpr(field, t);
    for (const [opKey, raw] of Object.entries(op)) {
      const v = Array.isArray(raw) ? raw.map((x) => resolveMagic(x, ctx)) : resolveMagic(raw, ctx);
      if (containsUnknownMagic(v)) {
        clauses.push(sql`false`);
        continue;
      }
      switch (opKey) {
        case '_eq':
          clauses.push(sql`${expr} = ${v}`);
          break;
        case '_neq':
          clauses.push(sql`${expr} <> ${v}`);
          break;
        case '_in':
          clauses.push(Array.isArray(v) ? sqlInList(expr, v, false) : sql`false`);
          break;
        case '_nin':
          clauses.push(Array.isArray(v) ? sqlInList(expr, v, true) : sql`false`);
          break;
        case '_gt':
          clauses.push(sql`${expr} > ${v}`);
          break;
        case '_gte':
          clauses.push(sql`${expr} >= ${v}`);
          break;
        case '_lt':
          clauses.push(sql`${expr} < ${v}`);
          break;
        case '_lte':
          clauses.push(sql`${expr} <= ${v}`);
          break;
        // Values are matched literally (#738): a magic var such as
        // `$CURRENT_USER.email` holding `%` or `_` must not widen the rule, and
        // the SQL must agree with the in-memory `evaluate` (plain substring).
        case '_contains':
          clauses.push(sql`${expr} ilike ${containsPattern(v)}`);
          break;
        case '_starts_with':
          clauses.push(sql`${expr} ilike ${startsWithPattern(v)}`);
          break;
        case '_ends_with':
          clauses.push(sql`${expr} ilike ${endsWithPattern(v)}`);
          break;
        case '_icontains':
          clauses.push(sql`lower(${expr}) like ${containsPattern(String(v).toLowerCase())}`);
          break;
        case '_istarts_with':
          clauses.push(sql`lower(${expr}) like ${startsWithPattern(String(v).toLowerCase())}`);
          break;
        case '_iends_with':
          clauses.push(sql`lower(${expr}) like ${endsWithPattern(String(v).toLowerCase())}`);
          break;
        case '_between': {
          if (!Array.isArray(v) || v.length !== 2) {
            clauses.push(sql`false`);
            break;
          }
          const [lo, hi] = v as [unknown, unknown];
          clauses.push(sql`${expr} between ${lo} and ${hi}`);
          break;
        }
        case '_null':
          clauses.push(v ? sql`${expr} is null` : sql`${expr} is not null`);
          break;
        case '_nnull':
          clauses.push(v ? sql`${expr} is not null` : sql`${expr} is null`);
          break;
        case '_empty':
          clauses.push(v ? sql`(${expr} is null or ${expr} = '')` : sql`(${expr} is not null and ${expr} <> '')`);
          break;
        case '_nempty':
          clauses.push(v ? sql`(${expr} is not null and ${expr} <> '')` : sql`(${expr} is null or ${expr} = '')`);
          break;
        case '_regex':
          clauses.push(sql`${expr} ~ ${String(v)}`);
          break;
        default:
          // Unknown operators are treated as `false` to fail closed.
          clauses.push(sql`false`);
      }
    }
  }
  if (!clauses.length) return undefined;
  return sql.join(clauses, sql` and `);
}

/** ---------- In-memory evaluation ---------- */

function getValue(item: Record<string, unknown>, field: string): unknown {
  if (field in STRUCTURAL_FIELDS) return item[field];
  // For nested data/jsonb access we only support top-level keys at the moment.
  return (item.data as Record<string, unknown> | undefined)?.[field] ?? item[field];
}

/**
 * Evaluate a rule against an in-memory item snapshot. Used by post-write
 * hooks (e.g. enforce that a created row matches the user's `create` rule).
 */
export function evaluate(
  rule: PolicyRule | null | undefined,
  item: Record<string, unknown>,
  ctx: MagicContext,
): boolean {
  if (!rule) return true;
  if (ruleHasFailClosedCondition(rule, ctx)) return false;
  const r = rule as Record<string, unknown>;
  if (Array.isArray(r._and)) return (r._and as PolicyRule[]).every((x) => evaluate(x, item, ctx));
  if (Array.isArray(r._or)) return (r._or as PolicyRule[]).some((x) => evaluate(x, item, ctx));
  if (r._not && typeof r._not === 'object') return !evaluate(r._not as PolicyRule, item, ctx);

  for (const [field, op] of Object.entries(rule as Record<string, Record<string, unknown>>)) {
    const lhs = getValue(item, field);
    for (const [opKey, raw] of Object.entries(op)) {
      const v = Array.isArray(raw) ? raw.map((x) => resolveMagic(x, ctx)) : resolveMagic(raw, ctx);
      if (containsUnknownMagic(v)) return false;
      if (!matchOp(opKey, lhs, v)) return false;
    }
  }
  return true;
}

function matchOp(op: string, lhs: unknown, rhs: unknown): boolean {
  switch (op) {
    case '_eq':
      return lhs === rhs;
    case '_neq':
      return lhs !== rhs;
    case '_in':
      return Array.isArray(rhs) && rhs.includes(lhs);
    case '_nin':
      return Array.isArray(rhs) && !rhs.includes(lhs);
    case '_gt':
      return typeof lhs === 'number' && typeof rhs === 'number' ? lhs > rhs : String(lhs) > String(rhs);
    case '_gte':
      return typeof lhs === 'number' && typeof rhs === 'number' ? lhs >= rhs : String(lhs) >= String(rhs);
    case '_lt':
      return typeof lhs === 'number' && typeof rhs === 'number' ? lhs < rhs : String(lhs) < String(rhs);
    case '_lte':
      return typeof lhs === 'number' && typeof rhs === 'number' ? lhs <= rhs : String(lhs) <= String(rhs);
    case '_contains':
      return typeof lhs === 'string' && typeof rhs === 'string' && lhs.toLowerCase().includes(rhs.toLowerCase());
    case '_starts_with':
      return typeof lhs === 'string' && typeof rhs === 'string' && lhs.toLowerCase().startsWith(rhs.toLowerCase());
    case '_ends_with':
      return typeof lhs === 'string' && typeof rhs === 'string' && lhs.toLowerCase().endsWith(rhs.toLowerCase());
    case '_icontains':
      return typeof lhs === 'string' && typeof rhs === 'string' && lhs.toLowerCase().includes(rhs.toLowerCase());
    case '_istarts_with':
      return typeof lhs === 'string' && typeof rhs === 'string' && lhs.toLowerCase().startsWith(rhs.toLowerCase());
    case '_iends_with':
      return typeof lhs === 'string' && typeof rhs === 'string' && lhs.toLowerCase().endsWith(rhs.toLowerCase());
    case '_between': {
      if (!Array.isArray(rhs) || rhs.length !== 2) return false;
      const [lo, hi] = rhs as [number, number];
      return typeof lhs === 'number' && lhs >= lo && lhs <= hi;
    }
    case '_null':
      return rhs ? lhs === null || lhs === undefined : lhs !== null && lhs !== undefined;
    case '_nnull':
      return rhs ? lhs !== null && lhs !== undefined : lhs === null || lhs === undefined;
    case '_empty':
      return rhs ? isEmptyValue(lhs) : !isEmptyValue(lhs);
    case '_nempty':
      return rhs ? !isEmptyValue(lhs) : isEmptyValue(lhs);
    case '_regex':
      return typeof lhs === 'string' && typeof rhs === 'string' && safeRegexTest(rhs, lhs);
    default:
      return false;
  }
}

function containsUnknownMagic(value: unknown): boolean {
  return Array.isArray(value) ? value.some(containsUnknownMagic) : value === UNKNOWN_MAGIC;
}

function ruleHasFailClosedCondition(rule: PolicyRule, ctx: MagicContext): boolean {
  const r = rule as Record<string, unknown>;
  if (Array.isArray(r._and)) return (r._and as PolicyRule[]).some((x) => ruleHasFailClosedCondition(x, ctx));
  if (Array.isArray(r._or)) return (r._or as PolicyRule[]).some((x) => ruleHasFailClosedCondition(x, ctx));
  if (r._not && typeof r._not === 'object') return ruleHasFailClosedCondition(r._not as PolicyRule, ctx);

  for (const [field, op] of Object.entries(r)) {
    if (field === '_and' || field === '_or' || field === '_not') continue;
    if (!op || typeof op !== 'object' || Array.isArray(op)) return true;
    for (const [opKey, raw] of Object.entries(op as Record<string, unknown>)) {
      if (!KNOWN_OPERATORS.has(opKey)) return true;
      const v = Array.isArray(raw) ? raw.map((x) => resolveMagic(x, ctx)) : resolveMagic(raw, ctx);
      if (containsUnknownMagic(v)) return true;
      if ((opKey === '_in' || opKey === '_nin') && !Array.isArray(v)) return true;
      if (opKey === '_between' && (!Array.isArray(v) || v.length !== 2)) return true;
    }
  }
  return false;
}

function getPath(source: Record<string, unknown>, path: string): unknown {
  if (!path) return UNKNOWN_MAGIC;
  let current: unknown = source;
  for (const part of path.split('.')) {
    if (!part || !current || typeof current !== 'object' || !(part in current)) {
      return UNKNOWN_MAGIC;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function shiftNow(now: Date, expression: string): Date | null {
  const match = expression.trim().match(/^([+-])\s*(\d+)\s*(ms|millisecond|milliseconds|s|sec|second|seconds|m|min|minute|minutes|h|hour|hours|d|day|days|w|week|weeks)$/i);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  const amount = Number(match[2]);
  const unit = match[3]!.toLowerCase();
  const multiplier =
    unit === 'ms' || unit.startsWith('millisecond') ? 1 :
    unit === 's' || unit === 'sec' || unit.startsWith('second') ? 1_000 :
    unit === 'm' || unit === 'min' || unit.startsWith('minute') ? 60_000 :
    unit === 'h' || unit.startsWith('hour') ? 3_600_000 :
    unit === 'd' || unit.startsWith('day') ? 86_400_000 :
    unit === 'w' || unit.startsWith('week') ? 604_800_000 :
    0;
  if (!multiplier) return null;
  return new Date(now.getTime() + sign * amount * multiplier);
}

function isEmptyValue(value: unknown): boolean {
  return value === null ||
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && value.length === 0);
}

function safeRegexTest(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

/** ---------- Field mask helpers ---------- */

/**
 * Resolve the effective field whitelist from a permissions row's `fields`
 * array. Supports `["*"]` (all) and `-prefix` exclusions.
 */
export function applyFieldMask(allFieldNames: string[], whitelist: string[]): string[] {
  if (whitelist.length === 0) return [];
  const excludes = whitelist.filter((f) => f.startsWith('-')).map((f) => f.slice(1));
  const includes = whitelist.filter((f) => !f.startsWith('-'));
  const base = includes.includes('*') ? allFieldNames : includes;
  return base.filter((f) => !excludes.includes(f));
}

/** Apply a whitelist to an item by mutating `data` in place. */
export function maskItemData<T extends { data?: Record<string, unknown> }>(
  item: T,
  effectiveFields: string[],
): T {
  if (!item.data) return item;
  const allowed = new Set(effectiveFields);
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item.data)) {
    if (allowed.has(k)) next[k] = v;
  }
  item.data = next;
  return item;
}
