/**
 * Extension signature verification service — the single choke point every
 * install/load path uses so signing is enforced consistently (marketplace
 * install, generic CRUD, sandbox load, hook dispatch).
 *
 * Key resolution merges two sources:
 *   1. the `MARKETPLACE_PUBLIC_KEYS` env var (JSON `{ keyId: pem }`) — env keys
 *      are treated as third-party (`official: false`, `revoked: false`);
 *   2. the `lumibase_publisher_keys` DB table — a DB row OVERRIDES env for the
 *      `official` and `revoked` flags, so a tampered env var can neither mark a
 *      key official nor un-revoke it.
 *
 * `isOfficial` is derived here (name namespace + official-key signature) and is
 * never taken from a client or manifest claim.
 */

import { eq } from 'drizzle-orm';
import type { Database } from '@lumibase/database';
import { publisherKeys } from '@lumibase/database';
import {
  verifyBundle,
  deriveIsOfficial,
  OFFICIAL_NAMESPACE_PREFIX,
  type BundleSignature,
  type ResolvedKey,
  type SignatureAlg,
  type VerifyResult,
} from '@lumibase/contracts/extensions';
import type { Bindings } from '../env';
import {
  BundleFetchError,
  bundleFetchPolicyFromEnv,
  fetchBundle,
  type BundleFetchErrorCode,
  type FetchBundleOptions,
} from './bundle-fetch';

/** Signature metadata as stored on an `extensions` row. */
export interface ExtensionSignatureMeta {
  bundleUrl: string;
  bundleSha256: string | null;
  signature: string | null;
  publisherKeyId: string | null;
  signatureAlg: string | null;
}

/**
 * Why a bundle was refused before (or regardless of) signature policy (#647):
 * a download refusal, or bytes whose SHA-256 is not the one on the record.
 */
export type BundleVerifyCode = BundleFetchErrorCode | 'BUNDLE_DIGEST_MISMATCH';

export interface VerifyByMetadataResult extends VerifyResult {
  /** Server-derived official flag for the given extension name. */
  isOfficial: boolean;
  /**
   * Set when the bundle itself is unusable: it could not be downloaded under
   * the fetch policy, or its digest differs from the published record. Every
   * caller refuses on a `code`, whatever the signature policy — `warn` relaxes
   * a missing signature, never a bundle that is not the published one.
   */
  code?: BundleVerifyCode;
  /** HTTP status the API answers with for `code`. */
  status?: 400 | 409 | 413 | 415 | 502 | 504;
  /** Human-readable detail for `code`. */
  detail?: string;
}

/** Whether the published listing must be flagged (`integrity_failed_at`) for this verdict. */
export function isIntegrityFailure(verdict: Pick<VerifyByMetadataResult, 'code'>): boolean {
  return verdict.code === 'BUNDLE_DIGEST_MISMATCH';
}

export class ExtensionVerifierService {
  constructor(
    private readonly db: Database,
    private readonly env: Bindings,
    /** Transport / resolver overrides (tests); the policy always comes from env. */
    private readonly fetchOptions: Omit<FetchBundleOptions, 'policy'> = {},
  ) {}

  /** Parse the env public-key map (JSON `{ keyId: pem }`). */
  private envKeys(): Record<string, string> {
    const raw = (this.env as unknown as Record<string, string | undefined>)
      .MARKETPLACE_PUBLIC_KEYS;
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return {};
    }
  }

  /** Resolve a keyId to its key material + trust flags (DB overrides env). */
  async resolveKey(keyId: string): Promise<ResolvedKey | null> {
    const [row] = await this.db
      .select()
      .from(publisherKeys)
      .where(eq(publisherKeys.keyId, keyId))
      .limit(1);
    if (row) {
      return {
        publicKeyPem: row.publicKeyPem,
        publisher: row.publisher,
        official: row.official,
        revoked: row.revoked,
      };
    }
    const pem = this.envKeys()[keyId];
    if (!pem) return null;
    // Env-only keys are never official and never pre-revoked.
    return { publicKeyPem: pem, publisher: keyId, official: false, revoked: false };
  }

  /**
   * Download the bundle through the hardened fetcher (#647) and verify it
   * against the published record: the SHA-256 first, then the signature.
   * Used at publish AND at every install-time path (marketplace install,
   * generic install, enable, official auto-install), so a bundle swapped at
   * its URL after publish is caught where it would be installed.
   */
  async verifyByMetadata(
    name: string,
    meta: ExtensionSignatureMeta,
  ): Promise<VerifyByMetadataResult> {
    // Nothing on the record to check bytes against: no download.
    if (!meta.bundleSha256) {
      return { ok: false, reason: 'missing-fields', isOfficial: false };
    }

    let bundleBytes: Uint8Array;
    try {
      const fetched = await fetchBundle(meta.bundleUrl, {
        ...this.fetchOptions,
        policy: bundleFetchPolicyFromEnv(this.env),
      });
      bundleBytes = fetched.bytes;
    } catch (err) {
      if (err instanceof BundleFetchError) {
        return { ok: false, reason: 'fetch-failed', isOfficial: false, code: err.code, status: err.status, detail: err.message };
      }
      return {
        ok: false,
        reason: 'fetch-failed',
        isOfficial: false,
        code: 'BUNDLE_UNREACHABLE',
        status: 502,
        detail: 'Bundle download failed.',
      };
    }

    const digest = await sha256Hex(bundleBytes);
    if (digest !== meta.bundleSha256.toLowerCase()) {
      return {
        ok: false,
        reason: 'hash-mismatch',
        isOfficial: false,
        keyId: meta.publisherKeyId ?? undefined,
        code: 'BUNDLE_DIGEST_MISMATCH',
        status: 409,
        detail: 'The bundle served at bundleUrl is not the bundle that was published (SHA-256 differs).',
      };
    }

    return this.verifyBytes(name, meta, bundleBytes);
  }

  /**
   * Verify the signature over bytes the caller already holds (#990 review):
   * the out-of-process host downloads a bundle once and must check the very
   * buffer it then executes, not a second response from the same URL.
   */
  async verifyBytes(
    name: string,
    meta: ExtensionSignatureMeta,
    bundleBytes: ArrayBuffer | Uint8Array,
  ): Promise<VerifyByMetadataResult> {
    const sig: BundleSignature = {
      sha256: meta.bundleSha256,
      signature: meta.signature,
      keyId: meta.publisherKeyId,
      alg: (meta.signatureAlg as SignatureAlg | null) ?? null,
    };
    if (!sig.sha256 || !sig.signature || !sig.keyId || !sig.alg) {
      return { ok: false, reason: 'missing-fields', isOfficial: false };
    }
    const result = await verifyBundle(bundleBytes, sig, (id) => this.resolveKey(id));
    return { ...result, isOfficial: deriveIsOfficial(name, result) };
  }

  /** Whether `name` is in the reserved official namespace. */
  static isReservedName(name: string): boolean {
    return name.startsWith(OFFICIAL_NAMESPACE_PREFIX);
  }
}

/** The subset of an `extensions` row the load gate needs. */
export interface LoadableExtensionRow {
  name: string;
  bundleUrl: string;
  bundleSha256: string | null;
  signature: string | null;
  publisherKeyId: string | null;
  signatureAlg: string | null;
  isOfficial: boolean;
}

/**
 * Build the `{ isOfficial, requireSignature, verify }` options a sandbox load
 * needs so signature enforcement is consistent across every load path (dynamic
 * endpoint mount, item-service, hook dispatcher). Official rows verify
 * fail-closed; third-party rows verify when the site policy requires it.
 */
export function buildSandboxVerifyOptions(
  row: LoadableExtensionRow,
  db: Database,
  env: Bindings,
): {
  isOfficial: boolean;
  requireSignature: boolean;
  verify: () => Promise<boolean>;
  verifyBytes: (bytes: Uint8Array) => Promise<boolean>;
  expectedSha256: string | null;
} {
  const requireSignature =
    row.isOfficial ||
    ExtensionVerifierService.isReservedName(row.name) ||
    (env.LUMIBASE_EXT_SIGNATURE_POLICY ?? 'require') !== 'warn';

  return {
    isOfficial: row.isOfficial,
    requireSignature,
    verify: async () => {
      const verifier = new ExtensionVerifierService(db, env);
      const verdict = await verifier.verifyByMetadata(row.name, {
        bundleUrl: row.bundleUrl,
        bundleSha256: row.bundleSha256,
        signature: row.signature,
        publisherKeyId: row.publisherKeyId,
        signatureAlg: row.signatureAlg,
      });
      // Official rows must be signed by an official key; third-party just valid.
      return row.isOfficial ? verdict.ok && verdict.isOfficial : verdict.ok;
    },
    verifyBytes: async (bytes) => {
      const verifier = new ExtensionVerifierService(db, env);
      const verdict = await verifier.verifyBytes(row.name, {
        bundleUrl: row.bundleUrl,
        bundleSha256: row.bundleSha256,
        signature: row.signature,
        publisherKeyId: row.publisherKeyId,
        signatureAlg: row.signatureAlg,
      }, bytes);
      return row.isOfficial ? verdict.ok && verdict.isOfficial : verdict.ok;
    },
    expectedSha256: row.bundleSha256,
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
