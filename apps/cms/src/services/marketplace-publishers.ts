/**
 * Marketplace publisher self-service rules (#649, epic #643 M06) — pure
 * helpers, no I/O. Enforced by `routes/marketplace-publishers.ts` (accounts,
 * keys, namespaces, slugs) and by publish/lifecycle ownership checks in
 * `routes/marketplace.ts`.
 *
 *  - Keys: only Ed25519 SPKI PUBLIC keys are accepted. Anything that looks like
 *    a private key is refused before it is parsed or stored. Registration needs
 *    a proof of possession (a signature over {@link keyRegistrationMessage}), so
 *    a publisher cannot register somebody else's public key and re-publish that
 *    party's signed bundles as its own.
 *  - Namespaces: a publisher claims `ns`; once a moderator verifies it, slugs
 *    `ns` and `ns-*` may be claimed by that publisher only.
 *  - Slugs: stored lower-case (case-insensitive uniqueness), never reserved,
 *    and checked against other publishers' slugs for look-alikes.
 */

import { OFFICIAL_NAMESPACE_PREFIX } from '@lumibase/contracts/extensions';

/** Roles on a publisher account. `owner`/`admin` manage, `member` reads. */
export const PUBLISHER_ROLES = ['owner', 'admin', 'member'] as const;
export type PublisherRole = (typeof PUBLISHER_ROLES)[number];

export function canManage(role: PublisherRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

/** Namespace: 2–32 chars, lower-case letters/digits, single inner hyphens. */
export const NAMESPACE_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,31}$/;
/** Key ids are referenced by signatures and CLI flags. */
export const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,99}$/;

/**
 * Words no publisher may take as a namespace or slug (nor a look-alike of
 * them): platform names and words that would read as an official endorsement.
 */
export const RESERVED_WORDS: readonly string[] = [
  'lumibase',
  'lumi',
  'official',
  'admin',
  'api',
  'core',
  'system',
  'root',
  'marketplace',
  'security',
  'support',
  'studio',
  'cms',
  'verified',
];

/**
 * Fold a name to its visual skeleton: characters commonly swapped to imitate
 * another name collapse to one form (`1umibase` → `lumibase`, `acrne` →
 * `acme`) and separators are dropped (`ac-me` → `acme`).
 */
export function skeleton(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-_.]/g, '')
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w')
    .replace(/cl/g, 'd')
    .replace(/[01i|!]/g, (ch) => (ch === '0' ? 'o' : 'l'))
    .replace(/5/g, 's')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/7/g, 't')
    .replace(/8/g, 'b')
    .replace(/9/g, 'g');
}

/** Levenshtein distance, bounded work for the short names used here. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/**
 * Whether `name` is reserved: in the official `lumibase-` namespace, equal to
 * a reserved word, or a look-alike of one (`1umibase-x`, `0fficial`).
 */
export function isReservedName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith(OFFICIAL_NAMESPACE_PREFIX)) return true;
  const sk = skeleton(lower);
  const first = skeleton(lower.split('-')[0] ?? lower);
  return RESERVED_WORDS.some((w) => {
    const ws = skeleton(w);
    return sk === ws || first === ws || (w === 'lumibase' && sk.startsWith(ws));
  });
}

export type Similarity = 'confusable' | 'similar' | null;

/**
 * How close `candidate` is to `existing`. `confusable`: same skeleton (an
 * imitation — always refused). `similar`: one edit apart (could be a
 * legitimate sibling — refused unless acknowledged). Names under 4 chars are
 * only compared by skeleton, where one edit is the whole name.
 */
export function similarity(candidate: string, existing: string): Similarity {
  const a = candidate.toLowerCase();
  const b = existing.toLowerCase();
  if (a === b) return null;
  if (skeleton(a) === skeleton(b)) return 'confusable';
  if (Math.min(a.length, b.length) >= 4 && editDistance(a, b) <= 1) return 'similar';
  return null;
}

export interface SimilarMatch {
  name: string;
  similarity: Exclude<Similarity, null>;
}

/** Every name in `others` that `candidate` imitates or nearly matches. */
export function findSimilar(candidate: string, others: Iterable<string>): SimilarMatch[] {
  const out: SimilarMatch[] = [];
  for (const other of others) {
    const s = similarity(candidate, other);
    if (s) out.push({ name: other, similarity: s });
  }
  return out;
}

/** Whether `slug` falls in namespace `ns` (`ns` itself or `ns-*`). */
export function slugInNamespace(slug: string, ns: string): boolean {
  const s = slug.toLowerCase();
  return s === ns || s.startsWith(`${ns}-`);
}

/** Whether two namespaces overlap (one is the other or its `x-` prefix). */
export function namespacesOverlap(a: string, b: string): boolean {
  return slugInNamespace(a, b) || slugInNamespace(b, a);
}

// ── keys ─────────────────────────────────────────────────────────────────────

export type PemCheck =
  | { ok: true; pem: string }
  | { ok: false; code: 'PRIVATE_KEY' | 'INVALID_KEY'; message: string };

const PEM_BLOCK = /^-----BEGIN PUBLIC KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PUBLIC KEY-----$/;

/**
 * Accept only an Ed25519 SubjectPublicKeyInfo PEM. A private key (PKCS#8,
 * OpenSSH, PGP, …) is refused by its marker before anything is decoded, and
 * the caller must not log or echo the submitted text.
 */
export async function checkPublicKeyPem(input: string): Promise<PemCheck> {
  const text = input.trim();
  if (/PRIVATE KEY|PRIVATE-KEY|OPENSSH PRIVATE|BEGIN PGP PRIVATE/i.test(text)) {
    return {
      ok: false,
      code: 'PRIVATE_KEY',
      message: 'This is a private key. Never upload it — register the PUBLIC key (-----BEGIN PUBLIC KEY-----).',
    };
  }
  const m = PEM_BLOCK.exec(text);
  if (!m) {
    return { ok: false, code: 'INVALID_KEY', message: 'Expected an SPKI PEM block (-----BEGIN PUBLIC KEY-----).' };
  }
  const b64 = m[1]!.replace(/\s+/g, '');
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  } catch {
    return { ok: false, code: 'INVALID_KEY', message: 'The PEM body is not valid base64.' };
  }
  try {
    await crypto.subtle.importKey('spki', der as unknown as ArrayBuffer, { name: 'Ed25519' }, true, ['verify']);
  } catch {
    return { ok: false, code: 'INVALID_KEY', message: 'Only Ed25519 public keys are accepted.' };
  }
  const lines = b64.match(/.{1,64}/g) ?? [];
  return { ok: true, pem: `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----` };
}

/**
 * The exact UTF-8 bytes a publisher signs with the NEW key to prove it holds
 * the private half: `lumibase-publisher-key/v1\n<publisherId>\n<keyId>`.
 * Binding the publisher id stops a proof from being replayed onto another
 * account.
 */
export function keyRegistrationMessage(publisherId: string, keyId: string): string {
  return `lumibase-publisher-key/v1\n${publisherId}\n${keyId}`;
}

/** Verify a base64 Ed25519 signature over `message` with an SPKI PEM. */
export async function verifyEd25519(pem: string, message: string, signatureB64: string): Promise<boolean> {
  try {
    const b64 = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
    const der = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const key = await crypto.subtle.importKey('spki', der as unknown as ArrayBuffer, { name: 'Ed25519' }, false, ['verify']);
    const sig = Uint8Array.from(atob(signatureB64), (ch) => ch.charCodeAt(0));
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      sig as unknown as ArrayBuffer,
      new TextEncoder().encode(message) as unknown as ArrayBuffer,
    );
  } catch {
    return false;
  }
}

/** Canonical key material, so the same public key is detected under another key id. */
export function pemBody(pem: string): string {
  return pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
}
