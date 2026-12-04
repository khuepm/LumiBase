import { describe, expect, it } from 'vitest';
import { generateActorKeyPair, signRequest } from '../http-signature';
import { handleInbox, resolveSigner, type Fetcher } from '../federation';
import type { ActivityPubService } from '../service';

/**
 * The inbox trusts a signature only when keyId ⇄ key ⇄ actor are bound
 * together by documents served from the actor's own origin. A host must not
 * be able to serve a document claiming someone else's actor id with its own
 * key and then act (Follow / Undo / Delete) as that actor.
 */

const ALICE = 'https://social.example/users/alice';
const EVIL = 'https://evil.example/actor';
const BASE = 'https://blog.example.com';

describe('resolveSigner / inbox actor binding', async () => {
  const alice = await generateActorKeyPair();
  const mallory = await generateActorKeyPair();

  const docs: Record<string, unknown> = {
    [ALICE]: { id: ALICE, inbox: `${ALICE}/inbox`, publicKey: { id: `${ALICE}#main-key`, owner: ALICE, publicKeyPem: alice.publicKeyPem } },
    // Hosted at evil.example, claims to be Alice, carries Mallory's key.
    [EVIL]: { id: ALICE, inbox: `${ALICE}/inbox`, publicKey: { id: `${EVIL}#main-key`, publicKeyPem: mallory.publicKeyPem } },
    // Same, but the key is labelled as Alice's key id.
    'https://evil.example/actor2': { id: ALICE, inbox: `${ALICE}/inbox`, publicKey: { id: `${ALICE}#main-key`, publicKeyPem: mallory.publicKeyPem } },
    // Owner field pointing elsewhere.
    'https://evil.example/actor3': { id: 'https://evil.example/actor3', inbox: 'https://evil.example/inbox', publicKey: { id: 'https://evil.example/actor3#main-key', owner: ALICE, publicKeyPem: mallory.publicKeyPem } },
    // Standalone key document (GoToSocial-style) for a legitimate actor.
    'https://gts.example/users/bob/main-key': { id: 'https://gts.example/users/bob', inbox: 'https://gts.example/users/bob/inbox', publicKey: { id: 'https://gts.example/users/bob/main-key', owner: 'https://gts.example/users/bob', publicKeyPem: alice.publicKeyPem } },
    'https://gts.example/users/bob': { id: 'https://gts.example/users/bob', inbox: 'https://gts.example/users/bob/inbox', publicKey: { id: 'https://gts.example/users/bob/main-key', owner: 'https://gts.example/users/bob', publicKeyPem: alice.publicKeyPem } },
  };
  const fetcher: Fetcher = async (url) => (docs[url] ? Response.json(docs[url]) : new Response('nf', { status: 404 }));

  it('accepts an actor that declares the signing key at its own URL', async () => {
    expect((await resolveSigner(`${ALICE}#main-key`, { fetcher }))?.id).toBe(ALICE);
  });

  it('follows a standalone key document to an owner that vouches for it', async () => {
    expect((await resolveSigner('https://gts.example/users/bob/main-key', { fetcher }))?.id).toBe('https://gts.example/users/bob');
  });

  it('refuses a document on another host claiming the actor id', async () => {
    expect(await resolveSigner(`${EVIL}#main-key`, { fetcher })).toBeNull();
    expect(await resolveSigner('https://evil.example/actor2#main-key', { fetcher })).toBeNull();
  });

  it('refuses a key whose owner is another actor', async () => {
    expect(await resolveSigner('https://evil.example/actor3#main-key', { fetcher })).toBeNull();
  });

  it('inbox: a forged Undo for Alice signed by a foreign document touches nothing and answers like an ignored one', async () => {
    const removed: string[] = [];
    const service = {
      siteId: 'site_x',
      getFollower: async () => ({ keyId: `${ALICE}#main-key` }),
      removeFollower: async (a: string) => void removed.push(a),
    } as unknown as ActivityPubService;
    const body = JSON.stringify({ id: 'x', type: 'Undo', actor: ALICE, object: { type: 'Follow', object: `${BASE}/api/ap/actor` } });
    const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: `${EVIL}#main-key`, privateKeyPem: mallory.privateKeyPem });
    const out = await handleInbox({
      service, baseUrl: BASE, method: 'POST', path: '/api/ap/inbox',
      getHeader: (n) => (headers as Record<string, string>)[n.toLowerCase()] ?? null, body, fetcher,
    });
    // 202 as for an actor that does not follow: the answer must not reveal followers.
    expect(out).toEqual({ status: 202, handled: 'ignored' });
    expect(removed).toEqual([]);
  });
});
