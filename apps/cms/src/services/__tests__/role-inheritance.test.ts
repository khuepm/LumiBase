import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ROLE_INHERITANCE_MAX_DEPTH,
  ancestorChain,
  checkParentAssignment,
  resolveRoleAncestry,
  type RoleNode,
} from '../role-inheritance';

const tree = (edges: Array<[string, string | null, string?]>): Map<string, RoleNode> =>
  new Map(edges.map(([id, parentId, systemKey]) => [id, { id, parentId, systemKey: systemKey ?? null }]));

describe('role inheritance — tree walk (ADR-357)', () => {
  it('returns ancestors nearest first', () => {
    const nodes = tree([['c', 'b'], ['b', 'a'], ['a', null]]);
    expect(ancestorChain('c', nodes)).toEqual({ ok: true, chain: ['b', 'a'] });
  });

  it('refuses a cycle instead of returning part of it', () => {
    const nodes = tree([['a', 'b'], ['b', 'c'], ['c', 'a']]);
    expect(ancestorChain('a', nodes)).toEqual({ ok: false, reason: 'cycle' });
    expect(resolveRoleAncestry(['a'], nodes).inherited).toEqual([]);
  });

  it('refuses a self-parent', () => {
    expect(ancestorChain('a', tree([['a', 'a']]))).toEqual({ ok: false, reason: 'cycle' });
  });

  it('refuses a chain that reaches a cycle further up', () => {
    const nodes = tree([['leaf', 'x'], ['x', 'y'], ['y', 'x']]);
    expect(ancestorChain('leaf', nodes)).toEqual({ ok: false, reason: 'cycle' });
  });

  it('refuses a chain deeper than the limit, whole', () => {
    const edges: Array<[string, string | null]> = [];
    for (let i = 0; i <= ROLE_INHERITANCE_MAX_DEPTH + 1; i += 1) edges.push([`r${i}`, i === 0 ? null : `r${i - 1}`]);
    const nodes = tree(edges);
    expect(ancestorChain(`r${ROLE_INHERITANCE_MAX_DEPTH}`, nodes).ok).toBe(true);
    expect(ancestorChain(`r${ROLE_INHERITANCE_MAX_DEPTH + 1}`, nodes)).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('ends the chain at a pointer that names no role of the site', () => {
    // `other_site_admin` is not in the map: the map holds one site only.
    const nodes = tree([['c', 'b'], ['b', 'other_site_admin']]);
    expect(ancestorChain('c', nodes)).toEqual({ ok: true, chain: ['b'] });
  });

  it('never lets the public role inherit', () => {
    const nodes = tree([['pub', 'editor', 'public'], ['editor', null]]);
    expect(ancestorChain('pub', nodes)).toEqual({ ok: false, reason: 'public_role' });
    expect(resolveRoleAncestry(['pub'], nodes)).toEqual({
      inherited: [],
      broken: [{ roleId: 'pub', reason: 'public_role' }],
    });
  });

  it('does not report a directly held role as inherited', () => {
    const nodes = tree([['child', 'parent'], ['parent', 'grand'], ['grand', null]]);
    expect(resolveRoleAncestry(['child', 'parent'], nodes).inherited).toEqual([
      { id: 'grand', depth: 1, via: 'parent' },
    ]);
  });

  it('a broken chain does not poison a healthy one', () => {
    const nodes = tree([['a', 'b'], ['b', 'a'], ['c', 'd'], ['d', null]]);
    const result = resolveRoleAncestry(['a', 'c'], nodes);
    expect(result.inherited).toEqual([{ id: 'd', depth: 1, via: 'c' }]);
    expect(result.broken).toEqual([{ roleId: 'a', reason: 'cycle' }]);
  });

  it('property: the walk terminates and never returns the start role or a duplicate', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    fc.assert(
      fc.property(
        fc.array(fc.option(fc.constantFrom(...ids, 'missing'), { nil: null }), { minLength: ids.length, maxLength: ids.length }),
        (parents) => {
          const nodes = tree(ids.map((id, i) => [id, parents[i] ?? null]));
          for (const id of ids) {
            const result = ancestorChain(id, nodes);
            if (!result.ok) continue;
            expect(result.chain).not.toContain(id);
            expect(new Set(result.chain).size).toBe(result.chain.length);
            expect(result.chain.length).toBeLessThanOrEqual(ROLE_INHERITANCE_MAX_DEPTH);
          }
        },
      ),
    );
  });
});

describe('role inheritance — write-time parent check', () => {
  const nodes = tree([['a', null], ['b', 'a'], ['c', 'b'], ['pub', null, 'public']]);

  it('accepts a sound parent', () => {
    expect(checkParentAssignment(null, 'c', nodes)).toBeNull();
    expect(checkParentAssignment('c', 'a', nodes)).toBeNull();
  });

  it('refuses self, unknown and cross-site parents', () => {
    expect(checkParentAssignment('a', 'a', nodes)).toBe('ROLE_PARENT_SELF');
    expect(checkParentAssignment('a', 'role_of_other_site', nodes)).toBe('ROLE_PARENT_NOT_FOUND');
  });

  it('refuses making a role a descendant of itself', () => {
    expect(checkParentAssignment('a', 'c', nodes)).toBe('ROLE_PARENT_CYCLE');
    expect(checkParentAssignment('a', 'b', nodes)).toBe('ROLE_PARENT_CYCLE');
  });

  it('refuses a parent on the public role, existing or being created', () => {
    expect(checkParentAssignment('pub', 'a', nodes)).toBe('ROLE_PARENT_PUBLIC');
    expect(checkParentAssignment(null, 'a', nodes, { systemKey: 'public' })).toBe('ROLE_PARENT_PUBLIC');
  });

  it('counts the descendants the role already has against the depth limit', () => {
    const edges: Array<[string, string | null]> = [['top', null]];
    // A chain of MAX roles hanging under `head`.
    edges.push(['head', null]);
    for (let i = 1; i < ROLE_INHERITANCE_MAX_DEPTH; i += 1) edges.push([`d${i}`, i === 1 ? 'head' : `d${i - 1}`]);
    const deep = tree(edges);
    // head has MAX-1 levels below it; adding a parent makes the leaf MAX deep: allowed.
    expect(checkParentAssignment('head', 'top', deep)).toBeNull();
    // One more level above `top` tips the leaf over the limit.
    deep.set('above', { id: 'above', parentId: null });
    deep.set('top', { id: 'top', parentId: 'above' });
    expect(checkParentAssignment('head', 'top', deep)).toBe('ROLE_PARENT_TOO_DEEP');
  });
});
