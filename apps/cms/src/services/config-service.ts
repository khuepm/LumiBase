import {
  scopeSite,
  settings,
  translations,
  webhooks,
  type Database,
} from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import type { EnvironmentLimits } from './environments/limits';
import { RELEASE_FLAGS, siteSettingsKeysOf } from '../modules/release-flags/registry';
import { assertSettingWritable, SettingWriteError } from './settings-write-guard';

/** Keys that hold release-flag choices: refused even when a caller passes no `managedKeys`. */
const FLAG_SETTINGS_KEYS: ReadonlySet<string> = new Set(siteSettingsKeysOf(RELEASE_FLAGS));

/**
 * Thin, tenant-scoped service over delivery-configuration tables (settings,
 * translations, webhooks), used by the governed AI harness so config skills are
 * audited + autonomy-gated like any other tool. Mirrors the REST route logic.
 */
export interface ConfigServiceDeps {
  db: Database;
  siteId: string;
  /** Platform ceilings a limit setting may only tighten (defaults when omitted). */
  environmentLimits?: EnvironmentLimits;
  /** Instance env (Worker bindings / process env): checks a captcha secret's site binding on write. */
  env?: Record<string, unknown>;
  /**
   * Settings keys the feature catalog manages. Agents may read them but not
   * write them here: this service replaces the whole object, so one approved
   * `upsertSetting` could switch on agent review along with whatever the
   * approver thought they were approving. Keys holding release-flag choices
   * are always refused; this adds the config keys of catalog features.
   */
  managedKeys?: ReadonlySet<string>;
  /**
   * Called after a setting is written or deleted, with the value as written.
   * The caller publishes the Change Feed event; this service stays free of the
   * feed. Must not throw. Awaited before the write returns, so consecutive
   * writes are reported in the order they were made (#1317).
   */
  onSettingChange?: (change: {
    key: string;
    operation: 'create' | 'update' | 'delete';
    value?: Record<string, unknown>;
    scope?: string | null;
  }) => void | Promise<void>;
}

export class ConfigService {
  constructor(private readonly deps: ConfigServiceDeps) {}

  /** Refuse a key that has its own governed way of being changed. */
  assertNotManaged(key: string): void {
    if (FLAG_SETTINGS_KEYS.has(key) || this.deps.managedKeys?.has(key)) {
      throw new SettingWriteError(
        'SETTING_MANAGED',
        `The setting "${key}" is managed by the feature catalog. Use preflightFeature, then proposeFeatureChange.`,
        403,
      );
    }
  }

  // ── Settings (keyed KV, POST = upsert) ────────────────────────────────────
  listSettings(scope?: string) {
    return this.deps.db
      .select()
      .from(settings)
      .where(and(scopeSite(settings.siteId, this.deps.siteId), scope ? eq(settings.scope, scope) : undefined));
  }

  async upsertSetting(input: { key: string; value: Record<string, unknown>; scope?: string }) {
    this.assertNotManaged(input.key);
    // Same rule as `POST /settings`: no platform-owned key, no raised limit.
    assertSettingWritable(input.key, input.value, {
      limits: this.deps.environmentLimits,
      captchaBinding: this.deps.env ? { siteId: this.deps.siteId, env: this.deps.env } : undefined,
    });
    const [existing] = this.deps.onSettingChange
      ? await this.deps.db
          .select({ id: settings.id })
          .from(settings)
          .where(and(eq(settings.key, input.key), scopeSite(settings.siteId, this.deps.siteId)))
          .limit(1)
      : [];
    const [row] = await this.deps.db
      .insert(settings)
      .values({ siteId: this.deps.siteId, key: input.key, value: input.value, scope: input.scope })
      .onConflictDoUpdate({
        target: [settings.siteId, settings.key],
        set: { value: input.value, scope: input.scope, updatedAt: new Date() },
      })
      .returning();
    await this.deps.onSettingChange?.({
      key: input.key,
      operation: existing ? 'update' : 'create',
      value: input.value,
      scope: row?.scope ?? input.scope,
    });
    return row;
  }

  async deleteSetting(key: string) {
    this.assertNotManaged(key);
    assertSettingWritable(key, undefined, { deleting: true });
    const removed = await this.deps.db
      .delete(settings)
      .where(and(eq(settings.key, key), scopeSite(settings.siteId, this.deps.siteId)))
      .returning({ id: settings.id });
    if (removed.length > 0) await this.deps.onSettingChange?.({ key, operation: 'delete' });
    return { deleted: true, key };
  }

  // ── Translations ──────────────────────────────────────────────────────────
  listTranslations(filter?: { namespace?: string; language?: string }) {
    return this.deps.db
      .select()
      .from(translations)
      .where(
        and(
          scopeSite(translations.siteId, this.deps.siteId),
          filter?.namespace ? eq(translations.namespace, filter.namespace) : undefined,
          filter?.language ? eq(translations.language, filter.language) : undefined,
        ),
      );
  }

  async createTranslation(input: { language: string; namespace: string; key: string; value: string; status?: string }) {
    const [row] = await this.deps.db
      .insert(translations)
      .values({ siteId: this.deps.siteId, ...input })
      .returning();
    return row;
  }

  async updateTranslation(id: string, patch: Partial<{ language: string; namespace: string; key: string; value: string; status: string }>) {
    const [row] = await this.deps.db
      .update(translations)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(translations.id, id), scopeSite(translations.siteId, this.deps.siteId)))
      .returning();
    if (!row) throw new Error('TRANSLATION_NOT_FOUND');
    return row;
  }

  async deleteTranslation(id: string) {
    await this.deps.db
      .delete(translations)
      .where(and(eq(translations.id, id), scopeSite(translations.siteId, this.deps.siteId)));
    return { deleted: true, id };
  }

  // ── Webhooks ──────────────────────────────────────────────────────────────
  listWebhooks() {
    return this.deps.db.select().from(webhooks).where(eq(webhooks.siteId, this.deps.siteId));
  }

  async createWebhook(input: {
    name: string;
    url: string;
    actions?: string[];
    collections?: string[];
    headers?: Record<string, string>;
    status?: 'active' | 'inactive';
    secret?: string | null;
  }) {
    const [row] = await this.deps.db
      .insert(webhooks)
      .values({ siteId: this.deps.siteId, ...input })
      .returning();
    return row;
  }

  async updateWebhook(id: string, patch: Record<string, unknown>) {
    const [row] = await this.deps.db
      .update(webhooks)
      .set(patch)
      .where(and(eq(webhooks.siteId, this.deps.siteId), eq(webhooks.id, id)))
      .returning();
    if (!row) throw new Error('WEBHOOK_NOT_FOUND');
    return row;
  }

  async deleteWebhook(id: string) {
    await this.deps.db
      .delete(webhooks)
      .where(and(eq(webhooks.siteId, this.deps.siteId), eq(webhooks.id, id)));
    return { deleted: true, id };
  }
}
