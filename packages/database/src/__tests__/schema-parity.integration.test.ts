/**
 * Do the SQL migrations build the schema that schema.ts describes?
 *
 * Builds one database from the migrations and one from schema.ts, then compares
 * their catalogs. The differences must be exactly the ones listed in
 * `schema-drift.json`: a new one fails, and so does a listed one that is gone.
 *
 * Not compared: RLS policies (migrations/rls-policies.sql, applied by hand),
 * grants, comments, column order, and the bodies of functions and triggers.
 *
 * Skips without DATABASE_URL; with one it fails if the database cannot be
 * reached. The role needs CREATEDB. The ledger is for a server without pgvector,
 * like the one in CI.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { nanoid } from 'nanoid';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../schema';

const url = process.env.DATABASE_URL;
const file = (relative: string) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));

interface Ledger {
  classes: { id: string; disposition: string; reason: string; objects: string[] }[];
}
const ledger = JSON.parse(fs.readFileSync(file('schema-drift.json'), 'utf8')) as Ledger;

interface Named {
  key: string;
  name: string;
}

/** Columns, indexes, triggers and functions as text lines; constraints by definition. */
async function catalog(sql: Sql) {
  const lines = async (query: string) => (await sql.unsafe<{ line: string }[]>(query)).map((row) => row.line);
  const columns = await lines(`
    SELECT format('column %s.%s %s%s%s%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod),
      CASE WHEN a.attnotnull THEN ' not null' ELSE '' END,
      CASE WHEN a.attgenerated <> '' THEN ' generated ' WHEN d.oid IS NOT NULL THEN ' default ' ELSE '' END,
      coalesce(pg_get_expr(d.adbin, d.adrelid), '')) AS line
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`);
  // Indexes behind a constraint are compared as that constraint.
  const indexes = await lines(`
    SELECT 'index ' || pg_get_indexdef(i.indexrelid) AS line
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))`);
  const triggers = await lines(`
    SELECT format('trigger %s.%s', c.relname, t.tgname) AS line
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal`);
  const functions = await lines(`
    SELECT format('function %s(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) AS line
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`);
  const constraints = await sql.unsafe<Named[]>(`
    SELECT format('%s %s', c.relname, pg_get_constraintdef(k.oid)) AS key, k.conname AS name
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
    WHERE c.relnamespace = 'public'::regnamespace AND k.contype IN ('p', 'u', 'f', 'c', 'x')`);
  return { lines: [...columns, ...indexes, ...triggers, ...functions], constraints: [...constraints] };
}
type Catalog = Awaited<ReturnType<typeof catalog>>;

/** One line per difference; equal constraints under two names are one `renamed` line. */
function compare(migrations: Catalog, declared: Catalog): string[] {
  const minus = (a: string[], b: string[]) => a.filter((line) => !b.includes(line));
  const out = [
    ...minus(migrations.lines, declared.lines).map((line) => `only in migrations: ${line}`),
    ...minus(declared.lines, migrations.lines).map((line) => `only in schema.ts: ${line}`),
  ];
  const same = (a: Named) => (b: Named) => a.key === b.key && a.name === b.name;
  const left = migrations.constraints.filter((c) => !declared.constraints.some(same(c)));
  const right = declared.constraints.filter((c) => !migrations.constraints.some(same(c)));
  for (const constraint of left) {
    const twin = right.findIndex((other) => other.key === constraint.key);
    if (twin < 0) out.push(`only in migrations: constraint ${constraint.name} on ${constraint.key}`);
    else out.push(`renamed: ${constraint.key}: ${constraint.name} -> ${right.splice(twin, 1)[0]!.name}`);
  }
  for (const constraint of right) out.push(`only in schema.ts: constraint ${constraint.name} on ${constraint.key}`);
  return out.sort();
}

/** The constraint an `ALTER TABLE` adds, to tell its lines apart. */
const nameIn = (sql: string) => /ADD CONSTRAINT "([^"]+)"/.exec(sql)?.[1] ?? '';

describe.skipIf(!url)('schema.ts and the SQL migrations describe the same schema', () => {
  const admin = url ? postgres(url, { max: 1, onnotice: () => {} }) : null;
  const names = ['migrations', 'declared'].map((side) => `lb_parity_${side}_${nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, '_')}`);
  const clients: Sql[] = [];

  beforeAll(async () => {
    for (const name of names) {
      await admin!.unsafe(`CREATE DATABASE "${name}"`);
      const target = new URL(url!);
      target.pathname = `/${name}`;
      clients.push(postgres(target.toString(), { max: 1, onnotice: () => {} }));
    }
  });
  afterAll(async () => {
    for (const client of clients) await client.end();
    for (const name of names) await admin!.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.end();
  });

  it('differs only where schema-drift.json says so', async () => {
    const [fromMigrations, fromSchema] = clients as [Sql, Sql];
    await migrate(drizzle(fromMigrations), { migrationsFolder: file('drizzle') });

    // drizzle-kit orders one foreign key before the unique index it needs, so
    // retry what failed once everything else exists.
    let statements = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
    for (let round = 0; round < 2; round += 1) {
      const failed: string[] = [];
      for (const statement of statements) await fromSchema.unsafe(statement).catch(() => failed.push(statement));
      statements = failed;
    }

    const differences = [
      ...compare(await catalog(fromMigrations), await catalog(fromSchema)),
      ...statements.map((sql) => `not created: ${sql.replace(/\s+/g, ' ').split(/ \(| ADD | USING /)[0]!.trim()} ${nameIn(sql)}`.trim()),
    ];
    if (process.env.PRINT_SCHEMA_DRIFT) fs.writeFileSync(process.env.PRINT_SCHEMA_DRIFT, JSON.stringify(differences, null, 2));
    const listed = ledger.classes.flatMap((entry) => entry.objects);
    const report = {
      'not in schema-drift.json (add the migration or fix schema.ts)': differences.filter((d) => !listed.includes(d)),
      'gone, remove from schema-drift.json': listed.filter((d) => !differences.includes(d)),
    };
    expect(report).toEqual(Object.fromEntries(Object.keys(report).map((key) => [key, []])));
  }, 120_000);

  it('gives every listed difference a reason and a disposition', () => {
    for (const entry of ledger.classes) {
      expect(['by-design', 'not-expressible', 'backlog'], entry.id).toContain(entry.disposition);
      expect(entry.reason.length, entry.id).toBeGreaterThan(20);
      expect(entry.objects.length, entry.id).toBeGreaterThan(0);
    }
    const all = ledger.classes.flatMap((entry) => entry.objects);
    expect(new Set(all).size).toBe(all.length);
  });
});
