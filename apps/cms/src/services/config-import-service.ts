/**
 * config-import-service.ts — validate, diff, and transactionally apply a
 * {@link ConfigManifest} to a site. Symmetric with `access-import.ts`, but the
 * schema apply delegates to `SchemaService` (createCollection / updateSchema)
 * rather than re-implementing upserts.
 *
 * Transaction model: `SchemaService.updateSchema` already wraps each call in a
 * transaction by duck-typing `db.transaction` (schema-service.ts:774). To make a
 * whole multi-collection apply atomic, this service opens ONE outer transaction
 * and constructs tx-bound services inside it, so a failure anywhere rolls the
 * entire manifest back (Req 4.1, 4.3).
 *
 * `merge` semantics caveat: `updateSchema(name, { fields })` deletes fields
 * absent from the input (it diffs against current). For `merge` mode we must
 * therefore UNION incoming fields/relations with existing ones before calling
 * it, so merge never deletes (Req 4.6).
 */

import { and, eq } from 'drizzle-orm';
import {
  collections,
  relations as relationsTable,
  scopeSite,
  settings as settingsTable,
  webhooks as webhooksTable,
  type Database,
} from '@lumibase/database';
import {
  parseConfigManifest,
  CONFIG_MANIFEST_VERSION,
  type ConfigManifest,
  type FieldConfig,
  type RelationConfig,
  stableKey,
} from '@lumibase/contracts/schemas';
import type { CacheProvider } from '@lumibase/runtime';
import { SchemaService, type FieldInput, type RelationInput, type CollectionInput } from './schema-service';
import { ConfigExportService } from './config-export-service';
import { assertSettingWritable, isReservedSettingKey, SettingWriteError, type SettingWriteErrorCode } from './settings-write-guard';
import { stableStringify } from './agent-artifact-service';
import { HUMAN_ONLY_SETTINGS_KEYS, withoutLoosenings } from '../modules/release-flags/human-only';
import { RELEASE_FLAGS, SITE_RELEASE_FLAGS_SETTINGS_KEY } from '../modules/release-flags/registry';
import { invalidateSiteReleaseValues } from '../modules/release-flags/service';
import { lockFeatureChanges } from '../modules/feature-catalog/change-service';
import type { EnvironmentLimits } from './environments/limits';
import { FormError } from '../modules/forms/errors';
import { assertPublishable, FormService, type FormCapabilities } from '../modules/forms/service';
import { serializeConfig } from './config-serialize';
import {
  buildConfigDiff,
  hasDestructiveChange,
  validateManifestIntegrity,
  type ApplyMode,
  type ConfigDiff,
} from './config-diff';

export interface ConfigImportServiceDeps {
  db: Database;
  siteId: string;
  cache?: CacheProvider;
  /** Platform ceilings a limit setting may only tighten (defaults when omitted). */
  environmentLimits?: EnvironmentLimits;
  /** Instance env (Worker bindings / process env): checks a captcha secret's site binding on write. */
  env?: Record<string, unknown>;
  /** Whether the site's release flag `forms` is on. Off (the default): forms in the manifest are reported, not applied. */
  forms?: boolean;
  /** What an active form may rely on here; omitted = neither encryption nor a challenge. */
  formCapabilities?: FormCapabilities;
  /**
   * A signed-in person imports. Otherwise (the default) a flag only a person
   * may switch on keeps the value the site has.
   */
  humanPrincipal?: boolean;
  /**
   * That person signed in to LumiBase itself, not through an external issuer.
   * Otherwise the settings of `HUMAN_ONLY_SETTINGS_KEYS` keep their values, as
   * on the settings routes.
   */
  localHuman?: boolean;
}

export interface ConfigImportError {
  code: string;
  path?: string;
  message: string;
}

/** Something the manifest carried, or a field of a setting, that this import did not write. */
export interface ConfigImportWarning {
  code: SettingWriteErrorCode | 'FORMS_DISABLED' | 'SETTING_HUMAN_ONLY_FIELD';
  key: string;
  message: string;
}

export interface ConfigDryRunResult {
  dryRun: true;
  valid: boolean;
  errors: ConfigImportError[];
  diff: ConfigDiff | null;
  warnings?: ConfigImportWarning[];
}

export interface ConfigApplyResult {
  dryRun: false;
  valid: boolean;
  errors: ConfigImportError[];
  diff: ConfigDiff | null;
  applied?: { created: number; updated: number; deleted: number };
  warnings?: ConfigImportWarning[];
}

export class ConfigImportService {
  constructor(private readonly deps: ConfigImportServiceDeps) {}

  /**
   * Validate + diff without writing.
   *
   * `scope: 'schema'` restricts both sides of the diff to collections, fields
   * and relations: webhooks, settings and forms in the manifest are ignored, and the
   * site's current webhooks, settings and forms are neither compared nor deleted. The
   * GitOps schema apply (#348) uses it so a repo file can never touch
   * webhook URLs or settings through the schema gate.
   */
  async dryRun(input: unknown, mode: ApplyMode = 'merge', opts: ImportScopeOptions = {}): Promise<ConfigDryRunResult> {
    const parsed = parseConfigManifest(input);
    if (!parsed.ok) {
      return { dryRun: true, valid: false, errors: parsed.errors, diff: null };
    }
    const importable = this.importable(restrictToScope(parsed.manifest, opts.scope));
    if (importable.manifest.version !== CONFIG_MANIFEST_VERSION) {
      return {
        dryRun: true,
        valid: false,
        errors: [{ code: 'UNSUPPORTED_MANIFEST_VERSION', message: `Expected ${CONFIG_MANIFEST_VERSION}.` }],
        diff: null,
      };
    }

    const exporter = new ConfigExportService({ db: this.deps.db, siteId: this.deps.siteId, forms: this.deps.forms });
    const currentState = withoutReservedSettings(await exporter.loadState());
    const guarded = this.withoutLoosenings(importable.manifest, currentState.settings, opts.scope);
    const { manifest } = guarded;
    const warnings = [...importable.warnings, ...guarded.warnings];
    const existingCollections = new Set(currentState.collections.map((c) => c.name));

    const integrity = validateManifestIntegrity(manifest, existingCollections);
    if (integrity.length > 0) {
      return { dryRun: true, valid: false, errors: integrity, diff: null };
    }

    const formErrors = this.unpublishableForms(manifest);
    if (formErrors.length > 0) {
      return { dryRun: true, valid: false, errors: formErrors, diff: null };
    }

    const current = serializeConfig(currentState, opts.scope === 'schema' ? { scope: 'schema' } : {});
    const diff = buildConfigDiff(manifest, current, mode);
    return { dryRun: true, valid: true, errors: [], diff, ...(warnings.length ? { warnings } : {}) };
  }

  /** Validate, diff, and apply atomically. */
  async apply(
    input: unknown,
    mode: ApplyMode = 'merge',
    opts: { allowDestructive?: boolean } & ImportScopeOptions = {},
  ): Promise<ConfigApplyResult> {
    const pre = await this.dryRun(input, mode, { scope: opts.scope });
    if (!pre.valid || !pre.diff) {
      return { dryRun: false, valid: false, errors: pre.errors, diff: pre.diff };
    }
    if (pre.diff.clean) {
      return { dryRun: false, valid: true, errors: [], diff: pre.diff, applied: { created: 0, updated: 0, deleted: 0 }, ...(pre.warnings ? { warnings: pre.warnings } : {}) };
    }
    if (hasDestructiveChange(pre.diff) && !opts.allowDestructive) {
      return {
        dryRun: false,
        valid: false,
        diff: pre.diff,
        errors: [
          {
            code: 'DESTRUCTIVE_BLOCKED',
            message: 'Manifest contains high-risk destructive changes. Re-run with allowDestructive to proceed.',
          },
        ],
      };
    }

    const { manifest } = this.importable(
      restrictToScope((parseConfigManifest(input) as { ok: true; manifest: ConfigManifest }).manifest, opts.scope),
    );
    const db = this.deps.db as Database & {
      transaction?: <T>(cb: (tx: Database) => Promise<T>) => Promise<T>;
    };

    const run = (tx: Database) => this.applyWithin(tx, manifest, mode, opts.scope ?? 'all');
    if (typeof db.transaction === 'function') {
      await db.transaction(run);
    } else {
      await run(this.deps.db);
    }
    if (manifest.settings.length > 0 || mode === 'replace-all') await invalidateSiteReleaseValues(this.deps.cache, this.deps.siteId);

    return {
      dryRun: false,
      valid: true,
      errors: [],
      diff: pre.diff,
      applied: {
        created: sumStatus(pre.diff, 'create'),
        updated: sumStatus(pre.diff, 'update'),
        deleted: sumStatus(pre.diff, 'delete'),
      },
      ...(pre.warnings ? { warnings: pre.warnings } : {}),
    };
  }

  /** The body that runs inside the outer transaction. */
  private async applyWithin(
    tx: Database,
    incoming: ConfigManifest,
    mode: ApplyMode,
    scope: ImportScope,
  ): Promise<void> {
    // The values that decide whether an import loosens a gate must not change under it.
    if (!(this.deps.humanPrincipal && this.deps.localHuman) && incoming.settings.some((s) => HUMAN_ONLY_SETTINGS.has(s.key))) {
      await lockFeatureChanges(tx, this.deps.siteId);
    }
    const schema = new SchemaService({ db: tx, siteId: this.deps.siteId });

    // Current state inside the tx, for merge-union + replace deletion decisions.
    const exporter = new ConfigExportService({ db: tx, siteId: this.deps.siteId, forms: this.deps.forms });
    // Platform-owned keys are invisible to import: never written, never deleted.
    const currentState = withoutReservedSettings(await exporter.loadState());
    const { manifest } = this.withoutLoosenings(incoming, currentState.settings, scope);
    const existingCollectionNames = new Set(currentState.collections.map((c) => c.name));

    const managedScopes = manifest.managedScopes ? new Set(manifest.managedScopes) : null;

    // 1. Collections — create missing, patch changed.
    for (const col of manifest.collections) {
      const { name, ...patch } = toCollectionInput(col);
      if (existingCollectionNames.has(name)) {
        await schema.updateCollection(name, patch);
      } else {
        await schema.createCollection({ name, ...patch });
        existingCollectionNames.add(name);
      }
    }

    // 2. Fields + relations, applied per collection via updateSchema.
    const fieldsByCollection = groupBy(manifest.fields, (f) => f.collection);
    const relationsByCollection = groupBy(manifest.relations, (r) => r.manyCollection);
    const currentFieldsByCollection = groupBy(currentState.fields, (f) => f.collection);
    const currentRelationsByCollection = groupBy(currentState.relations, (r) => r.manyCollection);

    const collectionsToTouch = new Set<string>([
      ...fieldsByCollection.keys(),
      ...relationsByCollection.keys(),
      ...manifest.collections.map((c) => c.name),
    ]);

    for (const colName of collectionsToTouch) {
      const incomingFields = (fieldsByCollection.get(colName) ?? []).map(toFieldInput);
      const incomingRelations = (relationsByCollection.get(colName) ?? []).map(toRelationInput);

      let fields = incomingFields;
      let relations = incomingRelations;

      if (mode === 'merge') {
        // Union with existing so updateSchema's diff never deletes (Req 4.6).
        fields = unionByKey(
          incomingFields,
          (currentFieldsByCollection.get(colName) ?? []).map((f) =>
            toFieldInput({ ...f, field: f.name } as FieldConfig),
          ),
          (f) => f.name,
        );
        relations = unionByKey(
          incomingRelations,
          (currentRelationsByCollection.get(colName) ?? []).map((r) => toRelationInput(r as RelationConfig)),
          (r) => `${r.manyCollection}.${r.manyField}`,
        );
      } else if (mode === 'replace-managed' && managedScopes !== null && !managedScopes.has(colName)) {
        // Outside managed scope: union so we don't delete unmanaged fields.
        fields = unionByKey(
          incomingFields,
          (currentFieldsByCollection.get(colName) ?? []).map((f) =>
            toFieldInput({ ...f, field: f.name } as FieldConfig),
          ),
          (f) => f.name,
        );
        relations = unionByKey(
          incomingRelations,
          (currentRelationsByCollection.get(colName) ?? []).map((r) => toRelationInput(r as RelationConfig)),
          (r) => `${r.manyCollection}.${r.manyField}`,
        );
      }
      // replace-all (and managed-in-scope): pass incoming as-is → updateSchema
      // deletes absentees.

      if (fields.length === 0 && relations.length === 0 && !existingCollectionNames.has(colName)) {
        continue;
      }
      await schema.updateSchema(colName, { fields, relations });
    }

    if (scope === 'all') {
      // 3. Webhooks (upsert by name; delete per mode).
      await this.applyWebhooks(tx, manifest, currentState.webhooks, mode, managedScopes);

      // 4. Settings (upsert by key; delete per mode).
      await this.applySettings(tx, manifest, currentState.settings, mode, managedScopes);
      await this.applyForms(tx, manifest, mode);
    }

    // 5. replace-all / replace-managed (in scope): delete collections absent
    // from the manifest (relations for them were removed above when their
    // manyCollection was processed; we additionally clear relations
    // referencing them, then drop the collection). Before #348 replace-managed
    // reported these deletions in the diff but never performed them.
    if (mode === 'replace-all' || (mode === 'replace-managed' && managedScopes !== null)) {
      const manifestCollections = new Set(manifest.collections.map((c) => c.name));
      for (const existing of currentState.collections) {
        const inScope = mode === 'replace-all' || managedScopes!.has(existing.name);
        if (inScope && !manifestCollections.has(existing.name)) {
          await tx
            .delete(relationsTable)
            .where(
              and(
                scopeSite(relationsTable.siteId, this.deps.siteId),
                eq(relationsTable.manyCollection, existing.name),
              ),
            );
          await schema.deleteCollection(existing.name);
        }
      }
    }
  }

  private get formCapabilities(): FormCapabilities {
    return this.deps.formCapabilities ?? { encryption: false, challenge: false };
  }

  /** Active forms this deployment could not run, reported before anything is written. */
  private unpublishableForms(manifest: ConfigManifest): ConfigImportError[] {
    return (manifest.forms ?? []).flatMap((form, i) => {
      try {
        assertPublishable({ ...form, settings: { ...form.settings, notifyEmails: [] } }, this.formCapabilities);
        return [];
      } catch (err) {
        if (err instanceof FormError) return [{ code: err.code, path: `forms[${i}]`, message: err.message }];
        throw err;
      }
    });
  }

  /** Upsert by key. The recipients set on this instance are kept. */
  private async applyForms(tx: Database, manifest: ConfigManifest, mode: ApplyMode): Promise<void> {
    if (!manifest.forms) return;
    const svc = new FormService({ db: tx, siteId: this.deps.siteId, capabilities: this.formCapabilities });
    const current = new Map((await svc.list()).map((f) => [f.key, f.id]));
    for (const form of manifest.forms) {
      const id = current.get(form.key);
      if (id) await svc.update(id, form);
      else await svc.create({ ...form, settings: { ...form.settings, notifyEmails: [] } });
      current.delete(form.key);
    }
    if (mode === 'replace-all') for (const id of current.values()) await svc.remove(id);
  }

  private async applyWebhooks(
    tx: Database,
    manifest: ConfigManifest,
    current: Array<{ name: string }>,
    mode: ApplyMode,
    managedScopes: Set<string> | null,
  ): Promise<void> {
    const incomingByName = new Map(manifest.webhooks.map((w) => [w.name, w]));
    const currentNames = new Set(current.map((w) => w.name));

    for (const wh of manifest.webhooks) {
      if (currentNames.has(wh.name)) {
        await tx
          .update(webhooksTable)
          .set({ url: wh.url, actions: wh.actions, collections: wh.collections, headers: wh.headers, status: wh.status })
          .where(and(scopeSite(webhooksTable.siteId, this.deps.siteId), eq(webhooksTable.name, wh.name)));
      } else {
        await tx.insert(webhooksTable).values({
          siteId: this.deps.siteId,
          name: wh.name,
          url: wh.url,
          actions: wh.actions,
          collections: wh.collections,
          headers: wh.headers,
          status: wh.status,
        });
      }
    }

    if (mode === 'replace-all' || (mode === 'replace-managed' && managedScopes !== null)) {
      for (const name of currentNames) {
        if (!incomingByName.has(name)) {
          await tx
            .delete(webhooksTable)
            .where(and(scopeSite(webhooksTable.siteId, this.deps.siteId), eq(webhooksTable.name, name)));
        }
      }
    }
  }

  /**
   * The settings an import may write: the same rule as every other settings
   * writer (`settings-write-guard.ts`). A platform-owned key (the environment
   * marker) or a limit above the platform ceiling is dropped from the
   * manifest, so it is neither written nor shown as a change (#853 hardening).
   */
  private importable(manifest: ConfigManifest): { manifest: ConfigManifest; warnings: ConfigImportWarning[] } {
    const warnings: ConfigImportWarning[] = [];
    const settings = manifest.settings.filter((s) => {
      try {
        assertSettingWritable(s.key, s.value, {
      limits: this.deps.environmentLimits,
      captchaBinding: this.deps.env ? { siteId: this.deps.siteId, env: this.deps.env } : undefined,
    });
        return true;
      } catch (err) {
        if (err instanceof SettingWriteError) {
          warnings.push({ code: err.code, key: s.key, message: `${err.message} Not imported.` });
          return false;
        }
        throw err;
      }
    });
    const { forms, ...rest } = manifest;
    const ignored = forms !== undefined && !this.deps.forms;
    if (ignored) warnings.push({ code: 'FORMS_DISABLED', key: 'forms', message: 'Forms are switched off for this site. The forms of this manifest were not imported.' });
    const allowed = ignored ? rest : manifest;
    return { manifest: settings.length === manifest.settings.length ? allowed : { ...allowed, settings }, warnings };
  }

  /** What only a person may switch on, or only a person signed in to LumiBase may write, keeps the value the site has. */
  private withoutLoosenings(
    manifest: ConfigManifest,
    current: ReadonlyArray<{ key: string; value?: unknown; scope?: string | null }>,
    scope: ImportScope | undefined,
  ): { manifest: ConfigManifest; warnings: ConfigImportWarning[] } {
    const { humanPrincipal = false, localHuman = false } = this.deps;
    if ((humanPrincipal && localHuman) || scope === 'schema') return { manifest, warnings: [] };
    const isKept = (key: string) => !localHuman && HUMAN_ONLY_SETTINGS_KEYS.has(key);
    const stored = new Map(current.map((s) => [s.key, s.value]));
    const warnings: ConfigImportWarning[] = [];
    const settings = manifest.settings.filter((s) => !isKept(s.key)).map((setting) => {
      if (humanPrincipal) return setting;
      const { value, kept } = withoutLoosenings(setting.key, stored.get(setting.key), setting.value, RELEASE_FLAGS);
      if (kept.length === 0) return setting;
      warnings.push({
        code: 'SETTING_HUMAN_ONLY_FIELD',
        key: setting.key,
        message: `Only a signed-in person may switch on ${kept.join(', ')}. The site keeps its value.`,
      });
      return { ...setting, value: value as typeof setting.value };
    });
    // Carried over as stored, so that `replace-all` does not delete them either.
    for (const { key, value, scope: storedScope } of current) {
      if (isKept(key)) settings.push({ key, value, scope: storedScope === 'module' ? 'module' : 'site' });
    }
    for (const { key, value } of manifest.settings) {
      if (isKept(key) && stableStringify(value) !== stableStringify(stored.get(key))) {
        warnings.push({ code: 'SETTING_HUMAN_ONLY_FIELD', key, message: `Only a person signed in to LumiBase may change ${key}. The site keeps its value.` });
      }
    }
    return { manifest: { ...manifest, settings }, warnings };
  }

  private async applySettings(
    tx: Database,
    manifest: ConfigManifest,
    current: Array<{ key: string }>,
    mode: ApplyMode,
    managedScopes: Set<string> | null,
  ): Promise<void> {
    const incomingByKey = new Map(manifest.settings.map((s) => [s.key, s]));
    const currentKeys = new Set(current.map((s) => s.key));

    for (const setting of manifest.settings) {
      if (currentKeys.has(setting.key)) {
        await tx
          .update(settingsTable)
          .set({ value: setting.value as object, scope: setting.scope })
          .where(and(scopeSite(settingsTable.siteId, this.deps.siteId), eq(settingsTable.key, setting.key)));
      } else {
        await tx.insert(settingsTable).values({
          siteId: this.deps.siteId,
          key: setting.key,
          value: setting.value as object,
          scope: setting.scope,
        });
      }
    }

    if (mode === 'replace-all') {
      for (const key of currentKeys) {
        if (!incomingByKey.has(key)) {
          await tx
            .delete(settingsTable)
            .where(and(scopeSite(settingsTable.siteId, this.deps.siteId), eq(settingsTable.key, key)));
        }
      }
    }
  }
}

/** Settings keys that hold a flag only a person may switch on. */
const HUMAN_ONLY_SETTINGS = new Set(
  [...RELEASE_FLAGS.values()].filter((def) => def.humanOnly).map((def) => def.siteSetting?.key ?? SITE_RELEASE_FLAGS_SETTINGS_KEY),
);

// ── pure helpers ─────────────────────────────────────────────────────────────

export type ImportScope = 'all' | 'schema';

export interface ImportScopeOptions {
  /** `schema`: collections, fields and relations only (see {@link ConfigImportService.dryRun}). */
  scope?: ImportScope;
}

function restrictToScope(manifest: ConfigManifest, scope: ImportScope | undefined): ConfigManifest {
  if (scope !== 'schema') return manifest;
  const { forms: _forms, ...rest } = manifest;
  return { ...rest, webhooks: [], settings: [] };
}

function withoutReservedSettings<T extends { settings: Array<{ key: string }> }>(state: T): T {
  return { ...state, settings: state.settings.filter((s) => !isReservedSettingKey(s.key)) };
}

function sumStatus(diff: ConfigDiff, status: 'create' | 'update' | 'delete'): number {
  return [diff.collections, diff.fields, diff.relations, diff.webhooks, diff.settings, diff.forms].reduce(
    (acc, r) => acc + (r?.[status] ?? 0),
    0,
  );
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const arr = map.get(k);
    if (arr) arr.push(item);
    else map.set(k, [item]);
  }
  return map;
}

function unionByKey<T>(primary: T[], secondary: T[], key: (t: T) => string): T[] {
  const seen = new Set(primary.map(key));
  return [...primary, ...secondary.filter((s) => !seen.has(key(s)))];
}

function toCollectionInput(c: import('@lumibase/contracts/schemas').CollectionConfig): CollectionInput {
  const { ...rest } = c;
  return rest as unknown as CollectionInput;
}

function toFieldInput(f: FieldConfig): FieldInput {
  const { collection: _collection, field, ...rest } = f;
  return { name: field, ...rest } as unknown as FieldInput;
}

function toRelationInput(r: RelationConfig): RelationInput {
  return { ...r } as unknown as RelationInput;
}
