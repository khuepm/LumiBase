#!/usr/bin/env tsx
/**
 * The Drizzle snapshot: what `drizzle-kit generate` compares `schema.ts` with.
 *
 *   pnpm db:snapshot         rewrite it from schema.ts
 *   pnpm db:snapshot:check   fail when it does not match schema.ts
 *
 * Exactly one is kept, numbered like the last journal entry: drizzle-kit only
 * reads the newest one, and a chain of them conflicts whenever two branches
 * generate. After a merge conflict, take either side and run `pnpm db:snapshot`.
 * Needs no database, and writes the same bytes for the same schema.
 *
 * This says nothing about the SQL files: that they build the schema of
 * schema.ts is what schema-parity.integration.test.ts checks.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDrizzleJson } from 'drizzle-kit/api';
import * as schema from '../src/schema';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const META = fileURLToPath(new URL('../drizzle/meta', import.meta.url));
const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const SNAPSHOT = /_snapshot\.json$/;

/** The snapshot of a set of Drizzle tables, with an id derived from its content. */
export function buildSnapshot(tables: Record<string, unknown>): { [key: string]: Json } {
  const { id: _random, prevId: _previous, ...content } = JSON.parse(
    JSON.stringify(generateDrizzleJson(tables)),
  ) as { [key: string]: Json };
  // The order of a module's exports depends on the loader (tsx, vitest); the
  // order inside a table comes from the source and stays.
  content.tables = Object.fromEntries(
    Object.entries(content.tables as { [key: string]: Json }).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const hash = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
  // A well-formed version 8 (custom) UUID: drizzle-kit validates the shape.
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  return { id, prevId: NO_PARENT, ...content };
}

/** Paths at which two JSON values differ. */
export function diffPaths(a: Json | undefined, b: Json | undefined, at = ''): string[] {
  if (a === b) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const left = a as { [key: string]: Json };
    const right = b as { [key: string]: Json };
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
    return keys.flatMap((key) => diffPaths(left[key], right[key], at ? `${at} > ${key}` : key));
  }
  return [`${at}: ${a === undefined ? 'only in schema.ts' : b === undefined ? 'only in the snapshot' : 'changed'}`];
}

export function expectedName(meta: string): string {
  const { entries } = JSON.parse(fs.readFileSync(path.join(meta, '_journal.json'), 'utf8')) as {
    entries: { idx: number }[];
  };
  return `${String(entries.at(-1)?.idx ?? 0).padStart(4, '0')}_snapshot.json`;
}

const snapshotFiles = (meta: string) => fs.readdirSync(meta).filter((name) => SNAPSHOT.test(name)).sort();

export function writeSnapshot(meta: string, tables: Record<string, unknown>): string {
  const name = expectedName(meta);
  for (const file of snapshotFiles(meta)) fs.rmSync(path.join(meta, file));
  fs.writeFileSync(path.join(meta, name), `${JSON.stringify(buildSnapshot(tables), null, 2)}\n`);
  return name;
}

/** What is wrong with the committed snapshot; empty when it is current. */
export function checkSnapshot(meta: string, tables: Record<string, unknown>): string[] {
  const name = expectedName(meta);
  const files = snapshotFiles(meta);
  if (files.length !== 1 || files[0] !== name) {
    return [`expected exactly ${name} in drizzle/meta, found: ${files.join(', ') || 'none'}`];
  }
  const committed = JSON.parse(fs.readFileSync(path.join(meta, name), 'utf8')) as { [key: string]: Json };
  const { id: a, ...current } = buildSnapshot(tables);
  const { id: b, ...stored } = committed;
  const differences = diffPaths(stored, current);
  if (differences.length === 0 && a !== b) return ['the id does not match the content (edited by hand?)'];
  return differences;
}

function main(): void {
  if (!process.argv.includes('--check')) {
    console.log(`[db:snapshot] wrote drizzle/meta/${writeSnapshot(META, schema)}`);
    return;
  }
  const problems = checkSnapshot(META, schema);
  if (problems.length === 0) {
    console.log('[db:snapshot] OK: the snapshot matches schema.ts.');
    return;
  }
  console.error('[db:snapshot] The snapshot is stale:');
  for (const problem of problems.slice(0, 20)) console.error(`  ${problem}`);
  if (problems.length > 20) console.error(`  … and ${problems.length - 20} more`);
  console.error('Add the migration for a schema change (`pnpm db:generate`), then run `pnpm db:snapshot`.');
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
