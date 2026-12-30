import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The feature change history is evidence of who changed a gate and when, so no
 * code may edit or delete a row. A rollback appends. Rows go away only with
 * their site (foreign key cascade).
 */
const srcRoot = resolve(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const REWRITE =
  /\.(?:update|delete)\(\s*(?:schema\.)?featureChanges\s*\)|(?:UPDATE|DELETE\s+FROM|TRUNCATE)\s+(?:TABLE\s+)?"?lumibase_feature_changes\b/i;

describe('lumibase_feature_changes', () => {
  it('is never updated or deleted by CMS code', () => {
    const offenders = sourceFiles(srcRoot)
      .filter((file) => REWRITE.test(readFileSync(file, 'utf8')))
      .map((file) => relative(srcRoot, file).split(sep).join('/'));
    expect(offenders).toEqual([]);
  });

  it('the pattern catches a rewrite', () => {
    for (const use of [
      'await tx.update(featureChanges).set({})',
      'db\n .delete( featureChanges )',
      'sql`DELETE FROM lumibase_feature_changes`',
      'sql`update "lumibase_feature_changes" set reason = null`',
    ]) {
      expect(REWRITE.test(use), use).toBe(true);
    }
    expect(REWRITE.test('await tx.insert(featureChanges).values(row)')).toBe(false);
  });
});
