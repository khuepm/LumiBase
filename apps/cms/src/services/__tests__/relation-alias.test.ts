import { describe, expect, it } from 'vitest';
import { relationAlias } from '../item-service';

/**
 * Where `deep` / `fields` expansions land. The Studio's collection table
 * mirrors this rule (apps/studio/src/modules/content/relation-columns.ts,
 * #1256 TB06) and its test asserts the same cases: change both together.
 */
describe('relationAlias', () => {
  it('names the key an expanded relation is written under', () => {
    const cases = [
      { manyCollection: 'posts', manyField: 'author_id', oneCollection: 'users', type: 'm2o' },
      { manyCollection: 'posts', manyField: 'author', oneCollection: 'users', type: 'm2o' },
      { manyCollection: 'posts', manyField: 'author', oneCollection: 'users', type: 'm2o', aliasField: 'writer' },
      { manyCollection: 'comments', manyField: 'post', oneCollection: 'posts', type: 'o2m' },
      { manyCollection: 'posts', manyField: 'tags', oneCollection: 'tags', type: 'm2m' },
    ];
    expect(cases.map(relationAlias)).toEqual(['author', 'users', 'writer', 'comments', 'tags']);
  });
});
