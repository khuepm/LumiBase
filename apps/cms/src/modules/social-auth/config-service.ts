/**
 * Per-site social login provider configuration (#736), built-in and generic.
 *
 * Built-in providers (Google, Apple, GitHub) have their endpoints in code; a
 * generic provider (any OIDC or OAuth 2.0 IdP: Microsoft, Facebook, LINE,
 * Zalo…) is a row whose `generic_config` holds endpoints, scopes and the claim
 * mapping — adding one is configuration only.
 *
 * Public values are columns; the client secret and the Apple `.p8` signing
 * key are sealed with the KeyProvider (`sealSecret`, AES-GCM, AAD = site +
 * provider + field — the same vault the TOTP seeds use) and are write-only
 * through the API: reads report `hasClientSecret` / `hasApplePrivateKey`,
 * never the value. Instead of a stored secret, a provider may name a SECRET
 * REFERENCE, `env:LUMIBASE_OAUTH_<NAME>`, read from the deployment
 * environment at sign-in. Only that prefix is accepted: a site admin chooses
 * the token endpoint the secret is sent to, so a reference to any other
 * variable (`JWT_SECRET`, a database URL…) would be a way to exfiltrate it.
 * For the same reason a reference is bound to sites: the operator lists the
 * sites that may use `LUMIBASE_OAUTH_<NAME>` in `LUMIBASE_OAUTH_<NAME>_SITES`
 * (or `*`), so one tenant cannot name another tenant's variable.
 */

import { and, eq } from 'drizzle-orm';
import { importPKCS8 } from 'jose';
import { z } from 'zod';
import { socialAuthProviders, type Database } from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import { openSecret, sealSecret } from '../../services/crypto/sealed-secret';
import { SocialAuthError } from './errors';
import {
  checkGenericConfig,
  genericConfigInputSchema,
  genericNeedsSecret,
  parseStoredGenericConfig,
  type GenericConfigBase,
  type GenericProviderConfig,
} from './generic';
import { genericPreset } from './generic-presets';
import { isGenericProviderId, isSocialProvider, SOCIAL_PROVIDERS, type ProviderRuntimeConfig } from './providers';
import { validateRedirectUri } from './redirect';

type Row = typeof socialAuthProviders.$inferSelect;

export type ProviderKind = 'builtin' | 'oidc' | 'oauth2';

export interface ProviderConfigView {
  provider: string;
  kind: ProviderKind;
  displayName: string | null;
  configured: boolean;
  enabled: boolean;
  clientId: string | null;
  hasClientSecret: boolean;
  /** The reference NAME (`env:LUMIBASE_OAUTH_…`), never its value. */
  clientSecretRef: string | null;
  appleTeamId: string | null;
  appleKeyId: string | null;
  hasApplePrivateKey: boolean;
  allowedRedirectUris: string[];
  /** Generic providers only: endpoints, scopes, claim mapping. Holds no secret. */
  generic: GenericProviderConfig | null;
  updatedAt: string | null;
}

/** `env:LUMIBASE_OAUTH_<NAME>` — the only form of secret reference. */
export const SECRET_REF_RE = /^env:(LUMIBASE_OAUTH_[A-Z0-9_]{1,64})$/;

const secretRef = z
  .string()
  .trim()
  .regex(SECRET_REF_RE, 'must be env:LUMIBASE_OAUTH_<NAME> (upper-case letters, digits, underscores)');

export const providerConfigInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    clientId: z.string().trim().min(1).max(512),
    /** Write-only. Omit (or send empty) to keep the stored secret. */
    clientSecret: z.string().max(4096).optional(),
    /** Secret reference instead of a stored secret; `null` removes the reference. */
    clientSecretRef: secretRef.nullable().optional(),
    appleTeamId: z.string().trim().max(64).optional(),
    appleKeyId: z.string().trim().max(64).optional(),
    /** Write-only PKCS#8 PEM of the `.p8` key. Omit to keep the stored key. */
    applePrivateKey: z.string().max(8192).optional(),
    allowedRedirectUris: z.array(z.string()).max(20).default([]),
    /** Generic providers: button label. */
    displayName: z.string().trim().min(1).max(64).optional(),
    /** Generic providers: start from a preset (`microsoft`, `facebook`, `line`, `zalo`). */
    preset: z.string().trim().max(32).optional(),
    /** Generic providers: protocol configuration, merged over the preset / stored config. */
    config: genericConfigInputSchema.partial().optional(),
  })
  .strict();

export type ProviderConfigInput = z.infer<typeof providerConfigInputSchema>;

const secretAad = (siteId: string, provider: string, field: 'client-secret' | 'apple-key') =>
  `social-provider|${siteId}|${provider}|${field}`;

function rowKind(row: Row | undefined, provider: string): ProviderKind {
  if (isSocialProvider(provider)) return 'builtin';
  return row?.kind === 'oauth2' ? 'oauth2' : 'oidc';
}

function toView(provider: string, row: Row | undefined): ProviderConfigView {
  const kind = rowKind(row, provider);
  return {
    provider,
    kind,
    displayName: row?.displayName ?? null,
    configured: !!row,
    enabled: row?.enabled ?? false,
    clientId: row?.clientId ?? null,
    hasClientSecret: !!row?.clientSecretCiphertext,
    clientSecretRef: row?.clientSecretRef ?? null,
    appleTeamId: row?.appleTeamId ?? null,
    appleKeyId: row?.appleKeyId ?? null,
    hasApplePrivateKey: !!row?.applePrivateKeyCiphertext,
    allowedRedirectUris: Array.isArray(row?.allowedRedirectUris) ? row.allowedRedirectUris : [],
    generic: kind === 'builtin' ? null : parseStoredGenericConfig(row?.genericConfig),
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

async function seal(keys: KeyProvider, aad: string, value: string): Promise<string> {
  try {
    return (await sealSecret(keys, aad, value)).ciphertext;
  } catch (err) {
    if (err instanceof Error && /no encryption key configured/i.test(err.message)) {
      throw new SocialAuthError(
        'ENCRYPTION_NOT_CONFIGURED',
        503,
        'Storing a provider secret requires ENCRYPTION_KEY to be configured on this deployment (or use a clientSecretRef).',
      );
    }
    throw err;
  }
}

function readEnv(name: string, env: Record<string, unknown> | undefined): string | null {
  const fromEnv = env?.[name];
  if (typeof fromEnv === 'string' && fromEnv) return fromEnv;
  const fromProcess = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return fromProcess ? fromProcess : null;
}

/** Suffix of the companion variable naming the sites a secret reference may serve. */
export const SECRET_REF_SITES_SUFFIX = '_SITES';

/**
 * Whether the deployment lets `siteId` use the variable `name`: its companion
 * `<name>_SITES` lists the site (comma-separated site ids), or is `*` (every
 * site — a single-tenant deployment). Absent → no site (fail closed).
 *
 * Every site admin can type any `env:LUMIBASE_OAUTH_*` name and chooses the
 * token endpoint the secret is POSTed to, so without this binding one tenant
 * could name another tenant's variable and receive its secret.
 */
export function secretRefAllowedForSite(name: string, siteId: string, env: Record<string, unknown> | undefined): boolean {
  const scope = readEnv(`${name}${SECRET_REF_SITES_SUFFIX}`, env);
  if (!scope) return false;
  const sites = scope.split(',').map((s) => s.trim()).filter(Boolean);
  return sites.includes('*') || sites.includes(siteId);
}

/**
 * Value of a secret reference in the deployment environment (Workers
 * bindings, then process env) — only for a site the operator bound it to
 * ({@link secretRefAllowedForSite}).
 */
export function readSecretRef(ref: string, env: Record<string, unknown> | undefined, siteId: string): string | null {
  const m = SECRET_REF_RE.exec(ref);
  if (!m) return null;
  const name = m[1]!;
  if (!secretRefAllowedForSite(name, siteId, env)) return null;
  return readEnv(name, env);
}

export interface EnabledProvider {
  provider: string;
  kind: ProviderKind;
  displayName: string | null;
}

export class SocialProviderConfigService {
  constructor(
    private readonly db: Database,
    private readonly keys: KeyProvider,
    private readonly siteId: string,
    /** Deployment environment, for `env:` secret references. */
    private readonly env?: Record<string, unknown>,
  ) {}

  private async rows(): Promise<Row[]> {
    return this.db.select().from(socialAuthProviders).where(eq(socialAuthProviders.siteId, this.siteId));
  }

  private async row(provider: string): Promise<Row | undefined> {
    const [row] = await this.db
      .select()
      .from(socialAuthProviders)
      .where(and(eq(socialAuthProviders.siteId, this.siteId), eq(socialAuthProviders.provider, provider)))
      .limit(1);
    return row;
  }

  /** Every built-in (configured or not), then the site's generic providers. */
  async list(): Promise<ProviderConfigView[]> {
    const rows = await this.rows();
    const builtins = SOCIAL_PROVIDERS.map((p) => toView(p, rows.find((r) => r.provider === p)));
    const generic = rows
      .filter((r) => isGenericProviderId(r.provider))
      .sort((a, b) => a.provider.localeCompare(b.provider))
      .map((r) => toView(r.provider, r));
    return [...builtins, ...generic];
  }

  /** Providers a visitor may use right now (public: id, kind and label only). */
  async enabledProviders(): Promise<EnabledProvider[]> {
    const rows = await this.rows();
    const out: EnabledProvider[] = [];
    for (const p of SOCIAL_PROVIDERS) {
      if (rows.some((r) => r.provider === p && r.enabled)) out.push({ provider: p, kind: 'builtin', displayName: null });
    }
    for (const r of rows) {
      if (!r.enabled || !isGenericProviderId(r.provider)) continue;
      if (!parseStoredGenericConfig(r.genericConfig)) continue;
      out.push({ provider: r.provider, kind: rowKind(r, r.provider), displayName: r.displayName ?? null });
    }
    return out;
  }

  async upsert(provider: string, raw: unknown): Promise<{ view: ProviderConfigView; changed: string[] }> {
    const parsed = providerConfigInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new SocialAuthError('VALIDATION', 400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const input = parsed.data;
    const builtin = isSocialProvider(provider);
    if (!builtin && !isGenericProviderId(provider)) {
      throw new SocialAuthError('UNKNOWN_PROVIDER', 404, 'Unknown sign-in provider.');
    }
    if (builtin && (input.config || input.preset || input.displayName)) {
      throw new SocialAuthError('VALIDATION', 400, `${provider} is a built-in provider: config, preset and displayName do not apply.`);
    }
    if (provider === 'apple' && input.clientSecretRef) {
      throw new SocialAuthError('VALIDATION', 400, 'apple signs its client secret with the .p8 key; clientSecretRef does not apply.');
    }

    const redirects: string[] = [];
    for (const entry of input.allowedRedirectUris) {
      const v = validateRedirectUri(entry);
      if (!v.ok) throw new SocialAuthError('INVALID_REDIRECT_URI', 400, `Redirect URI "${entry}" ${v.reason}.`);
      if (!redirects.includes(v.uri)) redirects.push(v.uri);
    }

    const existing = await this.row(provider);
    const changed: string[] = ['clientId', 'allowedRedirectUris'];

    // Generic protocol configuration: preset (when named) or the stored config, then the admin's values.
    let genericConfig: GenericProviderConfig | null = null;
    let displayName: string | null = null;
    if (!builtin) {
      const preset = input.preset !== undefined ? genericPreset(input.preset) : null;
      if (input.preset !== undefined && !preset) {
        throw new SocialAuthError('UNKNOWN_PRESET', 400, `Unknown preset "${input.preset}".`);
      }
      const stored = parseStoredGenericConfig(existing?.genericConfig);
      const base: GenericConfigBase = preset ? preset.config : stored ?? {};
      const kind = input.config?.kind ?? base.kind;
      if (!kind) {
        throw new SocialAuthError('INVALID_PROVIDER_CONFIG', 400, 'config.kind ("oidc" or "oauth2") or a preset is required.');
      }
      genericConfig = checkGenericConfig({ ...(input.config ?? {}), kind }, base);
      displayName = input.displayName ?? existing?.displayName ?? preset?.displayName ?? provider;
      changed.push('config');
    }

    let clientSecretCiphertext = existing?.clientSecretCiphertext ?? null;
    let clientSecretRef = existing?.clientSecretRef ?? null;
    let applePrivateKeyCiphertext = existing?.applePrivateKeyCiphertext ?? null;

    if (provider !== 'apple' && input.clientSecret?.trim()) {
      clientSecretCiphertext = await seal(this.keys, secretAad(this.siteId, provider, 'client-secret'), input.clientSecret.trim());
      // A stored secret replaces a reference: one source of truth.
      clientSecretRef = null;
      changed.push('clientSecret');
    } else if (input.clientSecretRef !== undefined) {
      clientSecretRef = input.clientSecretRef;
      if (clientSecretRef) clientSecretCiphertext = null;
      changed.push('clientSecretRef');
    }
    if (provider === 'apple' && input.applePrivateKey?.trim()) {
      const pem = input.applePrivateKey.trim();
      try {
        await importPKCS8(pem, 'ES256');
      } catch {
        throw new SocialAuthError('INVALID_APPLE_KEY', 400, 'applePrivateKey must be the PKCS#8 PEM content of the .p8 key file.');
      }
      applePrivateKeyCiphertext = await seal(this.keys, secretAad(this.siteId, provider, 'apple-key'), pem);
      changed.push('applePrivateKey');
    }

    const appleTeamId = provider === 'apple' ? input.appleTeamId || existing?.appleTeamId || null : null;
    const appleKeyId = provider === 'apple' ? input.appleKeyId || existing?.appleKeyId || null : null;
    const enabled = input.enabled ?? existing?.enabled ?? false;

    if (enabled) {
      const missing: string[] = [];
      const hasSecret = !!clientSecretCiphertext || !!clientSecretRef;
      if (provider === 'apple') {
        if (!appleTeamId) missing.push('appleTeamId');
        if (!appleKeyId) missing.push('appleKeyId');
        if (!applePrivateKeyCiphertext) missing.push('applePrivateKey');
      } else if (genericConfig) {
        if (genericNeedsSecret(genericConfig) && !hasSecret) missing.push('clientSecret');
      } else if (!hasSecret) {
        missing.push('clientSecret');
      }
      if (redirects.length === 0) missing.push('allowedRedirectUris');
      if (missing.length) {
        throw new SocialAuthError('PROVIDER_INCOMPLETE', 400, `Cannot enable ${provider}: missing ${missing.join(', ')}.`);
      }
    }
    if (enabled !== (existing?.enabled ?? false)) changed.push('enabled');

    const values = {
      enabled,
      kind: builtin ? 'builtin' : genericConfig!.kind,
      displayName,
      genericConfig: genericConfig as Record<string, unknown> | null,
      clientId: input.clientId,
      clientSecretCiphertext: provider === 'apple' ? null : clientSecretCiphertext,
      clientSecretRef: provider === 'apple' ? null : clientSecretRef,
      appleTeamId,
      appleKeyId,
      applePrivateKeyCiphertext: provider === 'apple' ? applePrivateKeyCiphertext : null,
      allowedRedirectUris: redirects,
      updatedAt: new Date(),
    };
    const [row] = await this.db
      .insert(socialAuthProviders)
      .values({ siteId: this.siteId, provider, ...values })
      .onConflictDoUpdate({ target: [socialAuthProviders.siteId, socialAuthProviders.provider], set: values })
      .returning();
    return { view: toView(provider, row), changed };
  }

  async remove(provider: string): Promise<boolean> {
    const removed = await this.db
      .delete(socialAuthProviders)
      .where(and(eq(socialAuthProviders.siteId, this.siteId), eq(socialAuthProviders.provider, provider)))
      .returning({ id: socialAuthProviders.id });
    return removed.length > 0;
  }

  private unavailable(provider: string, why: string): SocialAuthError {
    return new SocialAuthError('SOCIAL_PROVIDER_KEY_UNAVAILABLE', 503, `The ${provider} secret ${why}; re-enter it in the provider settings.`);
  }

  private async clientSecret(provider: string, row: Row): Promise<string | null> {
    if (row.clientSecretRef) {
      const value = readSecretRef(row.clientSecretRef, this.env, this.siteId);
      if (!value) {
        throw this.unavailable(provider, `reference ${row.clientSecretRef} is not set for this site on this deployment (it needs the value and ${row.clientSecretRef.slice(4)}${SECRET_REF_SITES_SUFFIX} listing this site)`);
      }
      return value;
    }
    if (!row.clientSecretCiphertext) return null;
    try {
      return await openSecret(this.keys, secretAad(this.siteId, provider, 'client-secret'), row.clientSecretCiphertext);
    } catch {
      // Key rotated away / tampered row: fail closed, but say why.
      throw this.unavailable(provider, 'cannot be decrypted');
    }
  }

  /**
   * Decrypted configuration for an ENABLED provider, plus its redirect
   * allow-list. Null when the provider is not set up or switched off.
   */
  async runtime(provider: string): Promise<{ config: ProviderRuntimeConfig; allowedRedirectUris: string[] } | null> {
    if (!isSocialProvider(provider) && !isGenericProviderId(provider)) return null;
    const row = await this.row(provider);
    if (!row?.enabled) return null;
    const allowedRedirectUris = Array.isArray(row.allowedRedirectUris) ? row.allowedRedirectUris : [];
    if (isSocialProvider(provider)) {
      if (provider === 'apple') {
        if (!row.appleTeamId || !row.appleKeyId || !row.applePrivateKeyCiphertext) return null;
        let privateKeyPem: string;
        try {
          privateKeyPem = await openSecret(this.keys, secretAad(this.siteId, provider, 'apple-key'), row.applePrivateKeyCiphertext);
        } catch {
          throw this.unavailable(provider, 'cannot be decrypted');
        }
        return {
          config: { provider, clientId: row.clientId, apple: { teamId: row.appleTeamId, keyId: row.appleKeyId, privateKeyPem } },
          allowedRedirectUris,
        };
      }
      const clientSecret = await this.clientSecret(provider, row);
      if (!clientSecret) return null;
      return { config: { provider, clientId: row.clientId, clientSecret }, allowedRedirectUris };
    }
    const generic = parseStoredGenericConfig(row.genericConfig);
    if (!generic) return null;
    const clientSecret = await this.clientSecret(provider, row);
    if (genericNeedsSecret(generic) && !clientSecret) return null;
    return { config: { provider, siteId: this.siteId, clientId: row.clientId, clientSecret, generic }, allowedRedirectUris };
  }
}
