import { describe, expect, it } from 'vitest';
import { followerDomain } from '../service';

/**
 * The domain a follower is counted under for the per-domain cap: the
 * registrable domain from the Public Suffix List, private (shared-hosting)
 * section included, so the customers of one hosting suffix are separate
 * domains and the subdomains of one registrable domain count together.
 */
describe('followerDomain', () => {
  it('groups subdomains under their registrable domain', () => {
    expect(followerDomain('a.b.farm.example')).toBe('farm.example');
    expect(followerDomain('mastodon.social')).toBe('mastodon.social');
    expect(followerDomain('x.y.mastodon.social')).toBe('mastodon.social');
  });

  it('follows multi-label public suffixes', () => {
    expect(followerDomain('x.example.co.uk')).toBe('example.co.uk');
    expect(followerDomain('social.example.com.au')).toBe('example.com.au');
    expect(followerDomain('a.example.co.jp')).toBe('example.co.jp');
    // Regional suffixes the two-label approximation grouped as one domain.
    expect(followerDomain('a.school-one.k12.ca.us')).toBe('school-one.k12.ca.us');
    expect(followerDomain('a.school-two.k12.ca.us')).toBe('school-two.k12.ca.us');
  });

  it('keeps the customers of a shared-hosting suffix apart (PSL private section)', () => {
    const pages = ['alice', 'bob'].map((u) => followerDomain(`${u}.github.io`));
    expect(pages).toEqual(['alice.github.io', 'bob.github.io']);
    expect(followerDomain('x.y.blogspot.com')).toBe('y.blogspot.com');
    expect(followerDomain('foo.bar.netlify.app')).toBe('bar.netlify.app');
  });

  it('normalises case, a port and a trailing dot; a host that is itself a suffix counts as itself', () => {
    expect(followerDomain('A.B.Farm.Example:8443')).toBe('farm.example');
    expect(followerDomain('a.farm.example.')).toBe('farm.example');
    expect(followerDomain('github.io')).toBe('github.io');
    expect(followerDomain('localhost')).toBe('localhost');
    expect(followerDomain('[2001:db8::1]')).toBe('2001:db8::1');
    expect(followerDomain('192.0.2.1')).toBe('192.0.2.1');
  });
});
