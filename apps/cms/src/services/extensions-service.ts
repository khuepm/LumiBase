import { extensions, type Database } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { CacheProvider } from '@lumibase/runtime';
import type { Bindings } from '../env';
import type { MagicContext } from './permission-dsl';
import { PermissionService, type PermissionAction } from './permission-service';
import { ExtensionVerifierService } from './extension-verifier';
import { ExtensionSandbox } from '../extensions/sandbox';
import { patchSchema } from '../utils/patch-schema';
import { extensionMcpManifestSchema } from '@lumibase/contracts/extensions';

export interface ExtensionsServiceDeps {
  db: Database;
  siteId: string;
  userId?: string | null;
  cache?: CacheProvider;
  env?: Bindings;
  permissionCtx?: MagicContext;
}
export class ExtensionMutationError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 502 | 504) {
    super(message);
  }
}

/**
 * Allowed extension slot types. Constrained to an enum so an arbitrary `type`
 * string can never reach the loader's dynamic-mount path.
 */
const EXTENSION_TYPES = [
  'interface', 'display', 'layout', 'panel', 'module',
  'hook', 'endpoint',
] as const;

/**
 * Shallow protocol gate for `bundleUrl` at the API boundary. The runtime
 * `validateExtensionBundleUrl` + `EXTENSION_BUNDLE_ORIGINS` allowlist remain the
 * authoritative SSRF/trust check at load time; this just rejects obviously
 * dangerous schemes (javascript:, vbscript:, file:, blob:) before they are ever
 * persisted. `data:text/javascript` stays permitted to match the loader.
 */
const bundleUrlSchema = z
  .string()
  .min(1)
  .refine(
    (raw) => {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return false;
      }
      if (url.protocol === 'https:' || url.protocol === 'http:') return true;
      if (url.protocol === 'data:') return url.pathname.startsWith('text/javascript');
      return false;
    },
    { message: 'bundleUrl must be an https:, http:, or data:text/javascript URL.' },
  );

export const extensionSchema = z.object({
  key: z.string().regex(/^[a-z0-9_:-]+$/).optional(),
  name: z.string(),
  version: z.string(),
  type: z.enum(EXTENSION_TYPES),
  enabled: z.boolean().default(false),
  bundleUrl: bundleUrlSchema,
  // Signature metadata for the bundle (B228): what the install and every later
  // load verify against. Without it, a direct install could never pass the
  // default `require` policy, and a row stored without it could never be
  // verified at load time.
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/i).transform((v) => v.toLowerCase()).optional(),
  signature: z.string().min(1).max(4096).optional(),
  publisherKeyId: z.string().min(1).max(200).optional(),
  signatureAlg: z.enum(['ed25519']).optional(),
  // Free-form string metadata, plus the structured `mcp` block (#715), which
  // is validated here so a malformed declaration is refused at install time
  // instead of being skipped silently at request time.
  manifest: z
    .record(z.string(), z.unknown())
    .default({})
    .superRefine((manifest, ctx) => {
      for (const [key, value] of Object.entries(manifest)) {
        if (key === 'mcp') {
          const parsed = extensionMcpManifestSchema.safeParse(value);
          if (!parsed.success) {
            for (const issue of parsed.error.issues) {
              ctx.addIssue({ code: 'custom', path: ['mcp', ...issue.path.map(String)], message: issue.message });
            }
          }
        } else if (typeof value !== 'string') {
          ctx.addIssue({ code: 'custom', path: [key], message: 'manifest values must be strings (except "mcp")' });
        }
      }
    }),
  capabilities: z.array(z.string()).default([]),
});

function extensionKey(input: { key?: string | null; name: string }): string {
  return (
    input.key?.trim() ||
    input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  );
}

function createActions(input: z.infer<typeof extensionSchema>): PermissionAction[] {
  const actions = new Set<PermissionAction>(['install']);
  if (input.enabled) actions.add('enable');
  if (input.capabilities.length > 0) actions.add('grant_capability');
  return [...actions];
}

function patchActions(input: Partial<z.infer<typeof extensionSchema>>): PermissionAction[] {
  const actions = new Set<PermissionAction>();
  if (Object.prototype.hasOwnProperty.call(input, 'enabled')) actions.add('enable');
  if (Object.prototype.hasOwnProperty.call(input, 'capabilities')) actions.add('grant_capability');
  if (
    ['key', 'name', 'version', 'type', 'bundleUrl', 'manifest', 'bundleSha256', 'signature', 'publisherKeyId', 'signatureAlg'].some((field) =>
      Object.prototype.hasOwnProperty.call(input, field),
    )
  ) {
    actions.add('configure');
  }
  if (!actions.size) actions.add('configure');
  return [...actions];
}

export type ExtensionInput = z.input<typeof extensionSchema>;

/** Shared REST/agent write boundary. Missing permission context fails closed. */
export class ExtensionsService {
  constructor(private readonly deps: ExtensionsServiceDeps) {}

  withPermissionContext(ctx: MagicContext | undefined): ExtensionsService {
    if (ctx && ctx.siteId !== this.deps.siteId) throw new Error('PRINCIPAL_SITE_MISMATCH');
    return new ExtensionsService({ ...this.deps, permissionCtx: ctx, userId: ctx?.userId });
  }

  private async require(actions: PermissionAction[]): Promise<void> {
    const ctx = this.deps.permissionCtx;
    if (!ctx || ctx.siteId !== this.deps.siteId) {
      throw new ExtensionMutationError('FORBIDDEN', 'Extension operations require a tenant-bound principal.', 403);
    }
    const permissions = new PermissionService({ db: this.deps.db, cache: this.deps.cache, ctx });
    for (const action of actions) {
      if (!await permissions.canAccess('extensions', action)) {
        throw new ExtensionMutationError('FORBIDDEN', `Action "extensions:${action}" is not allowed.`, 403);
      }
    }
  }

  async listExtensions() {
    await this.require(['read']);
    return this.deps.db.select().from(extensions).where(eq(extensions.siteId, this.deps.siteId));
  }

  async installExtension(raw: ExtensionInput) {
    const input = extensionSchema.parse(raw);
    await this.require(createActions(input));
    const verifier = new ExtensionVerifierService(this.deps.db, this.deps.env ?? { LUMIBASE_ENV: 'production' });
    const verdict = await verifier.verifyByMetadata(input.name, {
      bundleUrl: input.bundleUrl,
      bundleSha256: input.bundleSha256 ?? null,
      signature: input.signature ?? null,
      publisherKeyId: input.publisherKeyId ?? null,
      signatureAlg: input.signatureAlg ?? null,
    });
    // A bundle that could not be fetched safely, or whose bytes are not the
    // declared SHA-256, is refused whatever the signature policy (#647).
    if (verdict.code) {
      throw new ExtensionMutationError(verdict.code, verdict.detail ?? 'Bundle could not be verified.', verdict.status ?? 502);
    }
    const reserved = ExtensionVerifierService.isReservedName(input.name);
    if (reserved && !verdict.isOfficial) {
      throw new ExtensionMutationError('RESERVED_NAMESPACE', 'lumibase-* requires an official signature.', 400);
    }
    if ((reserved || (this.deps.env?.LUMIBASE_EXT_SIGNATURE_POLICY ?? 'require') !== 'warn') && !verdict.ok) {
      throw new ExtensionMutationError(
        'SIGNATURE_REQUIRED',
        verdict.reason === 'missing-fields'
          ? 'This site requires signed extensions: include bundleSha256, signature, publisherKeyId and signatureAlg, or install from the marketplace.'
          : `Signature check failed: ${verdict.reason}`,
        400,
      );
    }
    const [row] = await this.deps.db.insert(extensions).values({
      ...input, key: extensionKey(input), siteId: this.deps.siteId,
      installedBy: this.deps.userId ?? undefined,
      isOfficial: verdict.isOfficial, verifiedAt: verdict.ok ? new Date() : null,
    }).returning();
    if (row) await this.sync(row);
    return row;
  }

  async updateExtension(id: string, raw: Partial<ExtensionInput>) {
    const input = patchSchema(extensionSchema).parse(raw);
    await this.require(patchActions(input));
    const where = and(eq(extensions.siteId, this.deps.siteId), eq(extensions.id, id));
    const [current] = await this.deps.db.select().from(extensions).where(where).limit(1);
    if (!current) throw new ExtensionMutationError('NOT_FOUND', 'Extension not found.', 404);
    if (Object.keys(input).length === 0) return current;
    if (input.enabled === true && current.isOfficial && !current.verifiedAt) {
      throw new ExtensionMutationError('SIGNATURE_REQUIRED', 'Cannot enable an unverified official extension.', 400);
    }
    // A new bundle location or version is a new piece of code (#990). Verify
    // it the same way the sandbox will before it loads it — against the row's
    // signature metadata — and refuse the change when the policy requires a
    // signature, so the previous, verified bundle stays the active one instead
    // of being swapped silently (or replaced by one that will never load).
    // New signature metadata is checked like a new bundle: it is what every
    // later load verifies against (B228).
    const bundleChanged =
      (input.bundleUrl !== undefined && input.bundleUrl !== current.bundleUrl) ||
      (input.version !== undefined && input.version !== current.version) ||
      (input.bundleSha256 !== undefined && input.bundleSha256 !== current.bundleSha256) ||
      (input.signature !== undefined && input.signature !== current.signature) ||
      (input.publisherKeyId !== undefined && input.publisherKeyId !== current.publisherKeyId) ||
      (input.signatureAlg !== undefined && input.signatureAlg !== current.signatureAlg);
    let verifiedAt: Date | null | undefined;
    // Turning an extension ON is an install-time moment too (#647): the bundle
    // at its URL may have changed since it was installed. Re-download it and
    // check it against the row's recorded digest and signature before the
    // sandbox is allowed to load it.
    const enabling = input.enabled === true && !current.enabled && !bundleChanged;
    if (enabling) {
      const verifier = new ExtensionVerifierService(this.deps.db, this.deps.env ?? { LUMIBASE_ENV: 'production' });
      const verdict = await verifier.verifyByMetadata(current.name, {
        bundleUrl: current.bundleUrl,
        bundleSha256: current.bundleSha256 ?? null,
        signature: current.signature ?? null,
        publisherKeyId: current.publisherKeyId ?? null,
        signatureAlg: current.signatureAlg ?? null,
      });
      if (verdict.code) {
        throw new ExtensionMutationError(
          verdict.code,
          `${verdict.detail ?? 'The bundle could not be verified.'} The extension stays disabled.`,
          verdict.status ?? 502,
        );
      }
      const signatureRequired =
        current.isOfficial ||
        ExtensionVerifierService.isReservedName(current.name) ||
        (this.deps.env?.LUMIBASE_EXT_SIGNATURE_POLICY ?? 'require') !== 'warn';
      const ok = current.isOfficial ? verdict.ok && verdict.isOfficial : verdict.ok;
      if (signatureRequired && !ok) {
        throw new ExtensionMutationError(
          'SIGNATURE_REQUIRED',
          `The bundle failed signature verification (${verdict.reason}); the extension stays disabled.`,
          400,
        );
      }
      verifiedAt = ok ? new Date() : null;
    }
    if (bundleChanged) {
      const nextName = input.name ?? current.name;
      const verifier = new ExtensionVerifierService(this.deps.db, this.deps.env ?? { LUMIBASE_ENV: 'production' });
      const verdict = await verifier.verifyByMetadata(nextName, {
        bundleUrl: input.bundleUrl ?? current.bundleUrl,
        bundleSha256: input.bundleSha256 ?? current.bundleSha256 ?? null,
        signature: input.signature ?? current.signature ?? null,
        publisherKeyId: input.publisherKeyId ?? current.publisherKeyId ?? null,
        signatureAlg: input.signatureAlg ?? current.signatureAlg ?? null,
      });
      const signatureRequired =
        current.isOfficial ||
        ExtensionVerifierService.isReservedName(nextName) ||
        (this.deps.env?.LUMIBASE_EXT_SIGNATURE_POLICY ?? 'require') !== 'warn';
      if (verdict.code) {
        throw new ExtensionMutationError(
          verdict.code,
          `${verdict.detail ?? 'The new bundle could not be verified.'} The installed version stays active.`,
          verdict.status ?? 502,
        );
      }
      const ok = current.isOfficial ? verdict.ok && verdict.isOfficial : verdict.ok;
      if (signatureRequired && !ok) {
        throw new ExtensionMutationError(
          'SIGNATURE_REQUIRED',
          `The new bundle failed signature verification (${verdict.reason ?? 'invalid'}); the installed version stays active.`,
          400,
        );
      }
      verifiedAt = ok ? new Date() : null;
    }
    const [row] = await this.deps.db
      .update(extensions)
      .set(verifiedAt === undefined ? input : { ...input, verifiedAt })
      .where(where)
      .returning();
    if (!row) throw new ExtensionMutationError('NOT_FOUND', 'Extension not found.', 404);
    if (input.bundleUrl !== undefined || input.version !== undefined) {
      new ExtensionSandbox({ ...this.deps.env }).evict(row.name);
    }
    await this.sync(row);
    return row;
  }

  private async sync(row: typeof extensions.$inferSelect) {
    try {
      const { syncExtensionCdcSubscription } = await import('../modules/cdc/change-feed/extension-sender');
      await syncExtensionCdcSubscription(this.deps.db, this.deps.siteId, {
        name: row.name, type: row.type, enabled: row.enabled, capabilities: (row.capabilities as string[]) ?? [],
      }, this.deps.cache);
    } catch {
      console.error('[extensions] cdc subscription sync failed');
    }
  }

  async uninstallExtension(id: string) {
    await this.require(['delete']);
    const [row] = await this.deps.db.delete(extensions)
      .where(and(eq(extensions.siteId, this.deps.siteId), eq(extensions.id, id))).returning();
    if (!row) throw new ExtensionMutationError('NOT_FOUND', 'Extension not found.', 404);
    return { deleted: true, id };
  }
}
