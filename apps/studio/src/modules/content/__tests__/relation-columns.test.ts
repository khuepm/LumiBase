/** Relation columns (#1256 TB06): sources, alias rule and the `deep` request. */
import { describe, expect, it } from 'vitest';
import type { RelationResource } from '@lumibase/sdk';
import { relationAlias, relationDeep, relationSources, splitRelationKey, toManyCount } from '../relation-columns';

const rel = (r: Partial<RelationResource>) =>
  ({ id: 'r', siteId: 's', oneField: null, junctionCollection: null, ...r }) as RelationResource;

describe('relation columns', () => {
  // Same cases and answers as the CMS's `relationAlias` test
  // (apps/cms/src/services/__tests__/relation-alias.test.ts).
  it('uses the same alias rule as the API', () => {
    const cases = [
      rel({ manyCollection: 'posts', manyField: 'author_id', oneCollection: 'users', type: 'm2o' }),
      rel({ manyCollection: 'posts', manyField: 'author', oneCollection: 'users', type: 'm2o' }),
      rel({ manyCollection: 'posts', manyField: 'author', oneCollection: 'users', type: 'm2o', aliasField: 'writer' }),
      rel({ manyCollection: 'comments', manyField: 'post', oneCollection: 'posts', type: 'o2m' }),
      rel({ manyCollection: 'posts', manyField: 'tags', oneCollection: 'tags', type: 'm2m', junctionCollection: 'pt' }),
    ];
    expect(cases.map(relationAlias)).toEqual(['author', 'users', 'writer', 'comments', 'tags']);
  });

  it('lists the relations a table can show through', () => {
    const sources = relationSources('posts', [
      rel({ manyCollection: 'posts', manyField: 'author_id', oneCollection: 'users', type: 'm2o' }),
      rel({ manyCollection: 'comments', manyField: 'post', oneCollection: 'posts', type: 'o2m', aliasField: 'comments' }),
      rel({ manyCollection: 'posts', manyField: 'x', oneCollection: 'y', type: 'm2a' }),
      rel({ manyCollection: 'other', manyField: 'z', oneCollection: 'users', type: 'm2o' }),
    ]);
    expect(sources).toEqual([
      { base: 'author_id', alias: 'author', related: 'users', many: false },
      { base: 'comments', alias: 'comments', related: 'comments', many: true },
    ]);
  });

  it('builds one deep entry per relation, always with the id', () => {
    const sources = relationSources('posts', [
      rel({ manyCollection: 'posts', manyField: 'author_id', oneCollection: 'users', type: 'm2o' }),
      rel({ manyCollection: 'comments', manyField: 'post', oneCollection: 'posts', type: 'o2m', aliasField: 'comments' }),
    ]);
    expect(relationDeep(['id', 'title'], sources)).toBeUndefined();
    expect(
      relationDeep(['author_id.name', 'author_id.email', 'comments.body', 'author_id'], sources, new Map([['author_id', 'name']])),
    ).toEqual({ author: { fields: ['email', 'id', 'name'] }, comments: { fields: ['body', 'id'], limit: 26 } });
  });

  it('splits keys and formats counts', () => {
    expect(splitRelationKey('author.name')).toEqual({ base: 'author', field: 'name' });
    expect(splitRelationKey('title')).toBeNull();
    expect(toManyCount(3)).toBe('3');
    expect(toManyCount(26)).toBe('25+');
  });
});
