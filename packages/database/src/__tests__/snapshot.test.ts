import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkSnapshot, expectedName, writeSnapshot } from '../../scripts/snapshot';
import * as schema from '../schema';

const run = promisify(execFile);
const pkg = fileURLToPath(new URL('../../', import.meta.url));

describe('drizzle snapshot', () => {
  let work: string;
  let meta: string;

  beforeEach(() => {
    // Inside the package: drizzle-kit wants `out` relative to it.
    work = fs.mkdtempSync(path.join(pkg, '.snapshot-test-'));
    meta = path.join(work, 'meta');
    fs.cpSync(path.join(pkg, 'drizzle'), work, { recursive: true });
  });
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

  it('is committed, alone and current', () => {
    expect(checkSnapshot(path.join(pkg, 'drizzle', 'meta'), schema)).toEqual([]);
  });

  it('is written with the same bytes every time', () => {
    const file = path.join(meta, expectedName(meta));
    const committed = fs.readFileSync(file, 'utf8');
    writeSnapshot(meta, schema);
    expect(fs.readFileSync(file, 'utf8')).toBe(committed);
  });

  it('makes the real `drizzle-kit generate` find nothing to do', async () => {
    const before = fs.readdirSync(work, { recursive: true }).sort();
    const kit = path.join(pkg, 'node_modules', '.bin', 'drizzle-kit');
    const args = ['generate', '--dialect', 'postgresql', '--schema', './src/schema.ts', '--out', `./${path.basename(work)}`];
    const { stdout } = await run(kit, args, { cwd: pkg });
    expect(stdout).toContain('No schema changes');
    expect(fs.readdirSync(work, { recursive: true }).sort()).toEqual(before);
  }, 60_000);

  it('names what changed in schema.ts', () => {
    const changed = { ...schema, probe: pgTable('lumibase_e11_probe', { id: text('id') }) };
    expect(checkSnapshot(meta, changed)).toEqual(['tables > public.lumibase_e11_probe: only in schema.ts']);
  });

  it('refuses a second snapshot, a stale number and a hand edit', () => {
    const file = path.join(meta, expectedName(meta));
    fs.copyFileSync(file, path.join(meta, '0000_snapshot.json'));
    expect(checkSnapshot(meta, schema)[0]).toContain('found: 0000_snapshot.json,');
    fs.rmSync(file);
    expect(checkSnapshot(meta, schema)[0]).toContain('found: 0000_snapshot.json');

    writeSnapshot(meta, schema);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"id": "\w/, '"id": "x'));
    expect(checkSnapshot(meta, schema)).toEqual(['the id does not match the content (edited by hand?)']);
  });
});
