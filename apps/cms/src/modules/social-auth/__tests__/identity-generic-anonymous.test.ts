import { describe, expect, it } from 'vitest';
import { SocialAuthError } from '../errors';
import { linkIdentityToUser, resolveSocialLogin, toIdentityView, unlinkIdentity } from '../identity-service';
import { isPlaceholderEmail } from '../../../services/auth/placeholder-email';
import { MemoryIdentityRepo, profile } from './memory-repo';

/**
 * Account rules for generic providers and guest (anonymous) accounts, on the
 * in-memory oracle: the existing linking rules hold for configured providers,
 * an email-less provider never links by email, and a guest is upgraded in
 * place (same id) or refused without revealing who owns an address.
 */

async function errCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SocialAuthError);
    return (err as SocialAuthError).code;
  }
  throw new Error('expected a SocialAuthError');
}

const acme = (over: Parameters<typeof profile>[0] = {}) =>
  profile({ provider: 'acme', issuer: 'https://idp.acme.test', subject: 'acme-1', ...over });

describe('generic providers follow the existing linking rules', () => {
  it('never auto-links by email: a site admin controls what a generic IdP asserts (sign in, then link)', async () => {
    const repo = new MemoryIdentityRepo();
    repo.addUser({ email: 'ann@example.com', passwordHash: 'h' });
    expect(await errCode(resolveSocialLogin(repo, { siteId: 's', profile: acme({ emailVerified: false }) }))).toBe('SOCIAL_EMAIL_UNVERIFIED');
    // Even a "verified" assertion (the claim, or trustEmail) is the IdP's word,
    // and the IdP is whatever this site's admin configured: no automatic link
    // into an account another site (sharing the pool) may own.
    expect(await errCode(resolveSocialLogin(repo, { siteId: 's', profile: acme() }))).toBe('LINK_REQUIRES_SIGN_IN');
    expect(repo.identities).toHaveLength(0);
  });

  it('an account whose address only a generic IdP vouched for is never auto-linked by a built-in provider', async () => {
    const repo = new MemoryIdentityRepo();
    // A generic IdP creates an account asserting someone else's address…
    const squat = await resolveSocialLogin(repo, { siteId: 's', profile: acme({ email: 'victim@example.com' }) });
    expect(squat.via).toBe('created');
    // …the real owner later signs in with Google: refused, not linked into the squatted account.
    const google = profile({ email: 'victim@example.com', subject: 'g-victim' });
    expect(await errCode(resolveSocialLogin(repo, { siteId: 's', profile: google }))).toBe('LINK_REQUIRES_SIGN_IN');
    expect(repo.identities.filter((i) => i.userId === squat.user.id)).toHaveLength(1);
  });

  it('an emailOptional provider creates an account with a placeholder address and never links by email', async () => {
    const repo = new MemoryIdentityRepo();
    const ann = repo.addUser({ email: 'ann@example.com', passwordHash: 'h' });
    // Even an asserted-but-unverified address that matches Ann is ignored.
    const out = await resolveSocialLogin(repo, {
      siteId: 's',
      profile: acme({ provider: 'zalo', issuer: 'https://oauth.zaloapp.com', email: 'ann@example.com', emailVerified: false, emailOptional: true }),
    });
    expect(out.via).toBe('created');
    expect(out.user.id).not.toBe(ann.id);
    expect(isPlaceholderEmail(out.user.email)).toBe(true);
    // Returning sign-in: the identity, not an address, finds the account.
    const again = await resolveSocialLogin(repo, {
      siteId: 's',
      profile: acme({ provider: 'zalo', issuer: 'https://oauth.zaloapp.com', email: null, emailVerified: false, emailOptional: true }),
    });
    expect(again).toMatchObject({ via: 'existing', user: { id: out.user.id } });
  });

  it('a generic identity is listed under its provider id and may be unlinked like a built-in one', async () => {
    const repo = new MemoryIdentityRepo();
    const u = repo.addUser({ email: 'a@x.io', passwordHash: 'hash' });
    const idn = repo.addIdentity(u.id, 'https://idp.acme.test', 'acme-1', 'acme');
    expect(toIdentityView(idn)).toMatchObject({ provider: 'acme', unlinkable: true });
    await unlinkIdentity(repo, { userId: u.id, identityId: idn.id });
    expect(repo.identities).toHaveLength(0);
  });

  it('signed-in linking of several identities: each attaches once, never to two accounts', async () => {
    const repo = new MemoryIdentityRepo();
    const u = repo.addUser({ email: 'a@x.io', passwordHash: 'hash' });
    const other = repo.addUser({ email: 'b@x.io', passwordHash: 'hash' });
    expect((await linkIdentityToUser(repo, { userId: u.id, profile: acme() })).status).toBe('linked');
    expect((await linkIdentityToUser(repo, { userId: u.id, profile: profile() })).status).toBe('linked');
    expect((await linkIdentityToUser(repo, { userId: u.id, profile: acme() })).status).toBe('already_linked');
    expect(await errCode(linkIdentityToUser(repo, { userId: other.id, profile: acme() }))).toBe('IDENTITY_ALREADY_LINKED');
    expect(repo.identities.filter((i) => i.userId === u.id).map((i) => i.provider)).toEqual(['acme', 'google']);
  });
});

describe('anonymous (guest) upgrade by linking an identity', () => {
  function guest(repo: MemoryIdentityRepo) {
    return repo.addUser({ email: 'anon-1@no-email.lumibase.invalid', isAnonymous: true, anonymousExpiresAt: new Date(Date.now() + 3600_000) });
  }

  it('keeps the same user id, takes the verified address and clears the guest flag', async () => {
    const repo = new MemoryIdentityRepo();
    const g = guest(repo);
    const out = await linkIdentityToUser(repo, { userId: g.id, profile: acme({ email: 'new@example.com' }) });
    expect(out).toMatchObject({ status: 'linked', upgraded: true });
    expect(repo.users.get(g.id)).toMatchObject({ id: g.id, email: 'new@example.com', isAnonymous: false, anonymousExpiresAt: null });
    expect(repo.identities[0]).toMatchObject({ userId: g.id, provider: 'acme' });
  });

  it('refuses an address that belongs to another account — UPGRADE_REFUSED, nothing changed (no merge)', async () => {
    const repo = new MemoryIdentityRepo();
    repo.addUser({ email: 'taken@example.com', passwordHash: 'h' });
    const g = guest(repo);
    expect(await errCode(linkIdentityToUser(repo, { userId: g.id, profile: acme({ email: 'taken@example.com' }) }))).toBe('UPGRADE_REFUSED');
    expect(repo.users.get(g.id)).toMatchObject({ isAnonymous: true });
    expect(repo.identities).toHaveLength(0);
  });

  it('refuses an unverified provider address unless the provider is email-optional', async () => {
    const repo = new MemoryIdentityRepo();
    const g = guest(repo);
    expect(await errCode(linkIdentityToUser(repo, { userId: g.id, profile: acme({ emailVerified: false }) }))).toBe('SOCIAL_EMAIL_UNVERIFIED');
    expect(await errCode(linkIdentityToUser(repo, { userId: g.id, profile: acme({ email: null, emailVerified: false }) }))).toBe('SOCIAL_EMAIL_MISSING');
    const out = await linkIdentityToUser(repo, { userId: g.id, profile: acme({ email: 'x@example.com', emailVerified: false, emailOptional: true }) });
    expect(out.upgraded).toBe(true);
    // The unverified address is NOT taken over: the placeholder stays.
    expect(isPlaceholderEmail(repo.users.get(g.id)!.email)).toBe(true);
    expect(repo.users.get(g.id)!.isAnonymous).toBe(false);
  });

  it('refuses an identity already linked to another account', async () => {
    const repo = new MemoryIdentityRepo();
    const owner = repo.addUser({ email: 'o@example.com', passwordHash: 'h' });
    repo.addIdentity(owner.id, 'https://idp.acme.test', 'acme-1', 'acme');
    const g = guest(repo);
    expect(await errCode(linkIdentityToUser(repo, { userId: g.id, profile: acme({ email: 'n@example.com' }) }))).toBe('IDENTITY_ALREADY_LINKED');
    expect(repo.users.get(g.id)!.isAnonymous).toBe(true);
  });
});
