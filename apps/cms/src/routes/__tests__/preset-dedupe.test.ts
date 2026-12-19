import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { olderUserDefaults } from '../presets';

const dialect = new PgDialect();
const base = {
  id: 'p_new',
  siteId: 's1',
  collection: 'posts',
  bookmark: null,
  userId: 'u1',
  roleId: null,
  createdAt: new Date('2026-12-19T00:00:00Z'),
};

describe('older user defaults (#1256 cleanup)', () => {
  it('targets only older default views of the same user, site and collection', () => {
    const where = olderUserDefaults(base);
    expect(where).not.toBeNull();
    const q = dialect.sqlToQuery(where!);
    expect(q.sql).toBe(
      '("lumibase_presets"."site_id" = $1 and "lumibase_presets"."collection" = $2 and "lumibase_presets"."bookmark" is null and "lumibase_presets"."user_id" = $3 and "lumibase_presets"."role_id" is null and "lumibase_presets"."created_at" < $4)',
    );
    expect(q.params.slice(0, 3)).toEqual(['s1', 'posts', 'u1']);
  });

  it('never touches bookmarks, role or global defaults', () => {
    expect(olderUserDefaults({ ...base, bookmark: 'Mine' })).toBeNull();
    expect(olderUserDefaults({ ...base, userId: null, roleId: 'r1' })).toBeNull();
    expect(olderUserDefaults({ ...base, userId: null })).toBeNull();
  });
});
