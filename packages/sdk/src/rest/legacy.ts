import { LumiClient } from "../client";
import { appendLocale } from "./locale-query";
import { RealtimeClient } from "../realtime";
import type { CurrentUser } from "./auth";

/** Options for item `patch` / `replace`. */
export interface ItemWriteOptions {
  /**
   * Only write if the item is still at this version (from `ItemRow.version`
   * or the detail response's `ETag`). If someone else changed it first, the
   * request fails with a `LumiError` of status 412 and code
   * `PRECONDITION_FAILED`, and nothing is written. Omit to overwrite
   * unconditionally (the default).
   */
  ifMatch?: number;
}

function ifMatchInit(options: ItemWriteOptions | undefined): { headers?: Record<string, string> } {
  if (options?.ifMatch === undefined) return {};
  return { headers: { "if-match": `"${options.ifMatch}"` } };
}
import {
  CollectionResource,
  CollectionInput,
  FieldResource,
  FieldInput,
  FieldDeleteOptions,
  FieldMutationOptions,
  FieldRenameInput,
  RelationResource,
  RelationInput,
  SchemaApplyInput,
  SchemaApplyResult,
  SchemaDiff,
  SchemaDiffInput,
  TypegenSchemaFilters,
  ListItemsParams,
  LocaleReadOptions,
  ExportItemsParams,
  DuplicateItemOptions,
  RevisionComparison,
  ImportJob,
  ImportJobStatus,
  ImportRowError,
  ItemRow,
  ListItemsResponse,
  RevisionRow,
  TreeMoveResult,
  DefaultSchema,
  RoleResource,
  RoleDetail,
  PolicyResource,
  PolicyDetail,
  PermissionRow,
  PermissionAction,
  PermissionBundle,
  PermissionCheckResult,
  AccessConflictCheckInput,
  GrantAction,
  RealmAccessGrant,
  RealmAccessState,
  RealmGrantInput,
  AccessConflictReport,
  AccessExportManifest,
  AccessImportApplyResult,
  AccessImportDryRunResult,
  AccessImportOptions,
  ApiKeyCreateInput,
  ApiKeyPolicyAttachment,
  ApiKeyResource,
  ApiKeyRoleAttachment,
  ApiKeyRotateInput,
  ApiKeySecretResult,
  ShareCreateInput,
  ShareResource,
  ShareSecretResult,
  PreviewSettingsResource,
  PreviewTokenMintInput,
  PreviewTokenResource,
  PreviewTokenSecretResult,
  PresetResource,
  TranslationResource,
  TranslationEntryInput,
  TranslationBulkResult,
  TranslationExportResource,
  TranslationFileFormat,
  TranslationImportFormat,
  ContentVersion,
  VersionCompare,
  TmEntry,
  TmSuggestion,
  TmSource,
  SettingResource,
  SiteLanguageResource,
  ItemTranslationResource,
  ItemTranslationStatusResource,
  TranslationStatus,
  LanguageRegistryResource,
  LanguageUsageResource,
  LanguageCatalogEntryResource,
  LanguageCompletenessResource,
  TranslatableChangeInput,
  TranslatableChangeResource,
  SiteResource,
  SiteConfigUpdate,
  DomainResource,
  DomainCreateInput,
  UserResource,
  TeamResource,
  TeamMemberResource,
  FolderResource,
  FileResource,
  FileVersionResource,
  FileReferenceResource,
  FolderTreeNodeResource,
  FileListQuery,
  CaptionKind,
  CaptionTrackResource,
  DamSettingsResource,
  VideoAssetResource,
  VideoPlaybackResource,
  UploadConfigResource,
  WebhookResource,
  ActivityResource,
  ExtensionResource,
  DeploymentTargetResource,
  DeploymentResource,
  DeploymentEnvironmentResource,
  DeploymentApprovalResource,
  DeploymentRequestOutcome,
  DeploymentAccessResource,
  JsonPathCast,
  JsonPathIndexAdvice,
} from "../types";

/**
 * Loose shape for `users.preferences`. The CMS validates the strict schema
 * (`@lumibase/contracts/schemas#UserPreferences`); the SDK stays decoupled and
 * passes the blob through, so callers keep full type-safety on the Studio side
 * where the shared schema is imported.
 */
export interface UserPreferencesPayload {
  language?: string;
  theme?: "auto" | "light" | "dark";
  /** Display time zone (IANA); `null` clears it → browser zone (#747). */
  timezone?: string | null;
  keybindings?: Record<string, string>;
  [key: string]: unknown;
}

function withQuery(path: string, params: Record<string, unknown> = {}) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    qs.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  const query = qs.toString();
  return query ? `${path}?${query}` : path;
}

export function legacyRest() {
  return function <TSchema extends DefaultSchema>(client: LumiClient<TSchema>) {
    const collections = {
      list: () =>
        client.rawRequest<CollectionResource[]>("/api/v1/collections"),
      get: (name: string) =>
        client.rawRequest<CollectionResource>(`/api/v1/collections/${name}`),
      compiled: (name: string) =>
        client.rawRequest<CollectionResource>(`/api/v1/collections/${name}/compiled`),
      /** What turning translations on/off would do, per field. Writes nothing. */
      previewTranslatable: (name: string, change: TranslatableChangeInput) =>
        client.rawRequest<TranslatableChangeResource>(`/api/v1/collections/${name}/translatable/preview`, {
          method: "POST",
          body: JSON.stringify(change),
        }),
      /** Turn translations on and/or off for several fields; stored values are converted. */
      setTranslatable: (name: string, change: TranslatableChangeInput) =>
        client.rawRequest<TranslatableChangeResource>(`/api/v1/collections/${name}/translatable`, {
          method: "POST",
          body: JSON.stringify(change),
        }),
      create: (input: CollectionInput) =>
        client.rawRequest<CollectionResource>("/api/v1/collections", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (name: string, patch: Partial<CollectionInput>) =>
        client.rawRequest<CollectionResource>(`/api/v1/collections/${name}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (name: string) =>
        client.rawRequest<null>(`/api/v1/collections/${name}`, {
          method: "DELETE",
        }),
    };

    const fields = {
      list: (collectionName: string) =>
        client.rawRequest<FieldResource[]>(
          `/api/v1/collections/${collectionName}/fields`,
        ),
      upsert: (
        collectionName: string,
        fieldName: string,
        input: FieldInput,
      ) =>
        client.rawRequest<FieldResource>(
          `/api/v1/collections/${collectionName}/fields/${fieldName}`,
          {
            method: "PUT",
            body: JSON.stringify(input),
          },
        ),
      create: (collectionName: string, input: FieldInput) =>
        fields.upsert(collectionName, input.name, input),
      update: (
        collectionName: string,
        fieldName: string,
        input: FieldInput,
      ) => fields.upsert(collectionName, fieldName, input),
      rename: (
        collectionName: string,
        fromFieldName: string,
        toFieldName: string,
        input: FieldRenameInput,
      ) =>
        fields.upsert(
          collectionName,
          toFieldName,
          {
            ...input,
            name: toFieldName,
            renameFrom: fromFieldName,
          } as FieldInput,
        ),
      delete: (
        collectionName: string,
        fieldName: string,
        options: FieldDeleteOptions = {},
      ) =>
        client.rawRequest<null>(
          withQuery(
            `/api/v1/collections/${collectionName}/fields/${fieldName}`,
            options as Record<string, unknown>,
          ),
          { method: "DELETE" },
        ),
    };

    const relations = {
      list: () =>
        client.rawRequest<RelationResource[]>("/api/v1/relations"),
      create: (input: RelationInput) =>
        client.rawRequest<RelationResource>("/api/v1/relations", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      delete: (id: string) =>
        client.rawRequest<null>(`/api/v1/relations/${id}`, {
          method: "DELETE",
        }),
    };

    const schema = {
      collections,
      fields,
      relations,
      diff: (name: string, proposed: SchemaApplyInput) =>
        client.rawRequest<SchemaDiff>("/api/v1/collections/diff", {
          method: "POST",
          body: JSON.stringify({ name, ...proposed }),
        }),
      diffInput: (input: SchemaDiffInput) =>
        client.rawRequest<SchemaDiff>("/api/v1/collections/diff", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      apply: (name: string, proposed: SchemaApplyInput) =>
        client.rawRequest<SchemaApplyResult>(
          `/api/v1/collections/${name}/schema`,
          {
            method: "PUT",
            body: JSON.stringify(proposed),
          },
        ),
      typegen: (filters?: TypegenSchemaFilters) => {
        const params = new URLSearchParams();
        if (filters?.include?.length)
          params.set("include", filters.include.join(","));
        if (filters?.exclude?.length)
          params.set("exclude", filters.exclude.join(","));
        const qs = params.toString();
        return client.rawRequest<unknown>(
          `/api/v1/typegen/schema${qs ? `?${qs}` : ""}`,
        );
      },
      listCollections: collections.list,
      getCollection: collections.get,
      getCompiled: collections.compiled,
      createCollection: collections.create,
      updateCollection: collections.update,
      deleteCollection: collections.delete,
      listFields: fields.list,
      upsertField: fields.upsert,
      deleteField: fields.delete,
      listRelations: relations.list,
      createRelation: relations.create,
      deleteRelation: relations.delete,
      /**
       * Collection form layout (#750): tabs / groups / dividers + conditions.
       * Typed loosely so the SDK stays decoupled from contracts; parse with
       * `parseFormLayout` from `@lumibase/contracts/form-layout`.
       */
      getFormLayout: (name: string) =>
        client.rawRequest<{ layout: unknown }>(
          `/api/v1/collections/${name}/form-layout`,
        ),
      setFormLayout: (name: string, layout: unknown) =>
        client.rawRequest<{ layout: unknown }>(
          `/api/v1/collections/${name}/form-layout`,
          { method: "PUT", body: JSON.stringify({ layout }) },
        ),
      /**
       * Expression index advice for filtering on a JSON path (#729). `cast`
       * defaults to the declared type of a top-level field; nested paths
       * must name it. Read-only: the DDL is returned, never executed.
       */
      indexAdvice: (name: string, path: string, cast?: JsonPathCast) => {
        const params = new URLSearchParams({ path });
        if (cast) params.set("cast", cast);
        return client.rawRequest<JsonPathIndexAdvice>(
          `/api/v1/collections/${encodeURIComponent(name)}/index-advice?${params.toString()}`,
        );
      },
    };

    function items<TName extends keyof TSchema & string>(name: TName) {
      type Row = ItemRow<
        TSchema[TName] extends Record<string, unknown>
          ? TSchema[TName]
          : Record<string, unknown>
      >;
      type ListResp = ListItemsResponse<
        TSchema[TName] extends Record<string, unknown>
          ? TSchema[TName]
          : Record<string, unknown>
      >;

      function buildQuery(params?: ListItemsParams): string {
        if (!params) return "";
        const qs = new URLSearchParams();
        if (params.fields?.length) qs.set("fields", params.fields.join(","));
        for (const [alias, opts] of Object.entries(params.deep ?? {})) {
          if (opts.fields?.length) qs.set(`deep[${alias}][fields]`, opts.fields.join(","));
          if (opts.limit !== undefined) qs.set(`deep[${alias}][limit]`, String(opts.limit));
          if (!opts.fields?.length && opts.limit === undefined) qs.set(`deep[${alias}][fields]`, "*");
        }
        if (params.filter) qs.set("filter", JSON.stringify(params.filter));
        if (params.sort?.length) qs.set("sort", params.sort.join(","));
        if (params.limit !== undefined) qs.set("limit", String(params.limit));
        if (params.offset !== undefined)
          qs.set("offset", String(params.offset));
        if (params.status) qs.set("status", params.status);
        if (params.publicationState) qs.set("publicationState", params.publicationState);
        if (params.modifiedSincePublish) qs.set("modifiedSincePublish", "true");
        appendLocale(qs, params);
        const s = qs.toString();
        return s ? `?${s}` : "";
      }

      const base = `/api/v1/items/${name}`;

      return {
        /**
         * With `locale`, translatable fields are one value each; pass the
         * generated `<Collection>Localized` type to have that typed:
         * `list<PostsLocalized>({ locale: "vi" })`.
         */
        list: async <TData extends Record<string, unknown> = Row["data"]>(
          params?: ListItemsParams,
        ): Promise<ListItemsResponse<TData>> => {
          const res = await client.rawRequest<ListResp[keyof ListResp]>(
            `${base}${buildQuery(params)}`,
          );
          return res as unknown as ListItemsResponse<TData>;
        },
        /** `options.locale` returns translatable fields as one value; `meta.locale` names the fallbacks. */
        detail: <TData extends Record<string, unknown> = Row["data"]>(
          id: string,
          fields?: string[],
          options?: LocaleReadOptions,
        ) => {
          const qs = new URLSearchParams();
          if (fields?.length) qs.set("fields", fields.join(","));
          if (options) appendLocale(qs, options);
          const query = qs.toString();
          return client.rawRequest<ItemRow<TData>>(`${base}/${id}${query ? `?${query}` : ""}`);
        },
        create: (input: {
          data: Partial<Row["data"]>;
          status?: string;
          sort?: number;
          /** Tree collections (#749): parent item id; null/absent = root. */
          parentId?: string | null;
          /** ISO timestamps for content scheduling (Publish_Window). */
          publishAt?: string | null;
          unpublishAt?: string | null;
        }) =>
          client.rawRequest<Row>(base, {
            method: "POST",
            body: JSON.stringify(input),
          }),
        patch: (
          id: string,
          input: {
            data?: Partial<Row["data"]>;
            status?: string;
            sort?: number;
            /** ISO timestamps for content scheduling (Publish_Window). */
            publishAt?: string | null;
            unpublishAt?: string | null;
          },
          options?: ItemWriteOptions,
        ) =>
          client.rawRequest<Row>(`${base}/${id}`, {
            method: "PATCH",
            body: JSON.stringify(input),
            ...ifMatchInit(options),
          }),
        replace: (
          id: string,
          input: { data: Row["data"]; status?: string; sort?: number },
          options?: ItemWriteOptions,
        ) =>
          client.rawRequest<Row>(`${base}/${id}`, {
            method: "PUT",
            ...ifMatchInit(options),
            body: JSON.stringify(input),
          }),
        delete: (id: string) =>
          client.rawRequest<null>(`${base}/${id}`, { method: "DELETE" }),
        /**
         * Stream the collection as CSV or JSON (#727). Resolves with the
         * unread `Response`: pipe `res.body` to a file, or `await res.text()`.
         * Uses the caller's read permission; filters use the list syntax.
         */
        export: (params: ExportItemsParams = {}): Promise<Response> => {
          const qs = new URLSearchParams();
          if (params.format) qs.set("format", params.format);
          if (params.fields?.length) qs.set("fields", params.fields.join(","));
          if (params.locales?.length) qs.set("locales", params.locales.join(","));
          if (params.relations) qs.set("relations", params.relations);
          if (params.filter) qs.set("filter", JSON.stringify(params.filter));
          if (params.sort?.length) qs.set("sort", params.sort.join(","));
          if (params.status) qs.set("status", params.status);
          const s = qs.toString();
          return client.rawFetch(`${base}/export${s ? `?${s}` : ""}`);
        },
        bulk: (
          op: "create" | "update" | "delete",
          payload: Array<Record<string, unknown>>,
        ) =>
          client.rawRequest<Row[]>(`${base}/bulk`, {
            method: "POST",
            body: JSON.stringify({ op, items: payload }),
          }),
        /** Workflow status of the item's translations, and the languages the caller may write (#1164). */
        translationStatus: (id: string) =>
          client.rawRequest<ItemTranslationStatusResource>(`${base}/${encodeURIComponent(id)}/translation-status`),
        /** Mark the item's values in one language as `machine`, `draft`, `review` or `approved` (#1164). */
        setTranslationStatus: (
          id: string,
          input: { language: string; status: Exclude<TranslationStatus, "missing">; fields?: string[] },
        ) =>
          client.rawRequest<ItemTranslationStatusResource>(`${base}/${encodeURIComponent(id)}/translation-status`, {
            method: "PATCH",
            body: JSON.stringify(input),
          }),
        /**
         * Save-as-copy (#689): a draft copy with unique fields suffixed
         * (`-copy`, `-copy-2`, …). Goes through the normal create path.
         */
        duplicate: (id: string, options: DuplicateItemOptions = {}) =>
          client.rawRequest<Row>(`${base}/${encodeURIComponent(id)}/duplicate`, {
            method: "POST",
            body: JSON.stringify(options),
          }),
        /**
         * Manual ordering (#690) on a `meta.manualSort` collection: place `id`
         * right after `after` (null = first) or right before `before`.
         */
        reorder: (id: string, target: { after: string | null } | { before: string }) =>
          client.rawRequest<Row>(`${base}/${encodeURIComponent(id)}/reorder`, {
            method: "POST",
            body: JSON.stringify(target),
          }),
        /**
         * Patch without recording a revision (#693) — for autosave and
         * machine writes. Agent-authored writes keep their revision anyway.
         */
        patchWithoutRevision: (id: string, input: { data?: Partial<Row["data"]> }) =>
          client.rawRequest<Row>(`${base}/${id}?saveRevision=false`, {
            method: "PATCH",
            body: JSON.stringify(input),
          }),
        /**
         * Hierarchical collections (#749) on a `meta.tree.enabled` collection.
         * Reads apply the caller's row rules; the anchor must be readable.
         */
        tree: {
          children: (parent: string | null, params?: ListItemsParams): Promise<ListResp> => {
            const q = buildQuery(params);
            const sep = q ? "&" : "?";
            return client.rawRequest<ListResp[keyof ListResp]>(
              `${base}${q}${sep}tree=children&parent=${encodeURIComponent(parent ?? "null")}`,
            ) as unknown as Promise<ListResp>;
          },
          subtree: (parent: string | null, params?: ListItemsParams): Promise<ListResp> => {
            const q = buildQuery(params);
            const sep = q ? "&" : "?";
            return client.rawRequest<ListResp[keyof ListResp]>(
              `${base}${q}${sep}tree=subtree&parent=${encodeURIComponent(parent ?? "null")}`,
            ) as unknown as Promise<ListResp>;
          },
          ancestors: (node: string): Promise<ListResp> =>
            client.rawRequest<ListResp[keyof ListResp]>(
              `${base}?tree=ancestors&node=${encodeURIComponent(node)}`,
            ) as unknown as Promise<ListResp>,
          /** Move an item and its subtree; `position` is its 0-based index among the new siblings. */
          move: (id: string, input: { parentId: string | null; position?: number }) =>
            client.rawRequest<TreeMoveResult>(`${base}/${id}/move`, {
              method: "POST",
              body: JSON.stringify(input),
            }),
        },
        listRevisions: (id: string) =>
          client.rawRequest<RevisionRow[]>(`${base}/${id}/revisions`),
        /**
         * Field-level comparison of two snapshots (#686): `from` a revision id
         * (default: the empty state), `to` a revision id or the live item
         * (default). Values are field-masked like a normal read.
         */
        compareRevisions: (id: string, options: { from?: string | null; to?: string | "current" } = {}) => {
          const qs = new URLSearchParams();
          qs.set("from", options.from ?? "empty");
          qs.set("to", options.to ?? "current");
          return client.rawRequest<RevisionComparison>(
            `${base}/${encodeURIComponent(id)}/revisions/compare?${qs.toString()}`,
          );
        },
        /** Restore some fields (or all, when omitted) from a revision; writes a new revision (#686). */
        restoreRevisionFields: (id: string, revisionId: string, fields?: string[]) =>
          client.rawRequest<Row>(
            `${base}/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/restore`,
            { method: "POST", body: JSON.stringify(fields ? { fields } : {}) },
          ),
        revertRevision: (id: string, revisionId: string) =>
          client.rawRequest<Row>(`${base}/${id}/revert/${revisionId}`, {
            method: "POST",
          }),
        // Law Zero pins (content-os Req 8.4/8.5): fields a human edit locked
        // against agent writes. Release hands the field back to agents.
        listPins: (id: string) =>
          client.rawRequest<{ pinnedFields: string[] }>(`${base}/${id}/pins`),
        releasePin: (id: string, field: string) =>
          client.rawRequest<{ pinnedFields: string[] }>(
            `${base}/${id}/pins/${encodeURIComponent(field)}`,
            { method: "DELETE" },
          ),
        // Content versions — named parallel draft branches (content-versioning).
        versions: {
          list: (id: string) =>
            client.rawRequest<ContentVersion[]>(`${base}/${id}/versions`),
          create: (id: string, input: { key: string; name: string }) =>
            client.rawRequest<ContentVersion>(`${base}/${id}/versions`, {
              method: "POST",
              body: JSON.stringify(input),
            }),
          get: (id: string, key: string) =>
            client.rawRequest<ContentVersion>(
              `${base}/${id}/versions/${encodeURIComponent(key)}`,
            ),
          update: (
            id: string,
            key: string,
            patch: { data?: Record<string, unknown>; name?: string },
          ) =>
            client.rawRequest<ContentVersion>(
              `${base}/${id}/versions/${encodeURIComponent(key)}`,
              { method: "PATCH", body: JSON.stringify(patch) },
            ),
          delete: (id: string, key: string) =>
            client.rawRequest<null>(
              `${base}/${id}/versions/${encodeURIComponent(key)}`,
              { method: "DELETE" },
            ),
          compare: (id: string, key: string) =>
            client.rawRequest<VersionCompare>(
              `${base}/${id}/versions/${encodeURIComponent(key)}/compare`,
            ),
          // Returns the promoted item; `meta.mainDiverged` flags that main
          // changed after the branch was cut (review advised).
          promote: (id: string, key: string) =>
            client.rawRequest<Row>(
              `${base}/${id}/versions/${encodeURIComponent(key)}/promote`,
              { method: "POST" },
            ),
        },
      };
    }

    const roles = {
      list: () => client.rawRequest<RoleResource[]>("/api/v1/roles"),
      detail: (id: string) =>
        client.rawRequest<RoleDetail>(`/api/v1/roles/${id}`),
      create: (input: Partial<RoleResource> & { name: string }) =>
        client.rawRequest<RoleResource>("/api/v1/roles", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Partial<RoleResource>) =>
        client.rawRequest<RoleResource>(`/api/v1/roles/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) =>
        client.rawRequest<null>(`/api/v1/roles/${id}`, { method: "DELETE" }),
      attachPolicy: (
        id: string,
        input: { policyId: string; priority?: number; overrideWarnings?: boolean },
      ) =>
        client.rawRequest<{
          roleId: string;
          policyId: string;
          priority: number;
        }>(`/api/v1/roles/${id}/policies`, {
          method: "POST",
          body: JSON.stringify(input),
        }),
      detachPolicy: (id: string, policyId: string) =>
        client.rawRequest<null>(`/api/v1/roles/${id}/policies/${policyId}`, {
          method: "DELETE",
        }),
      assignUser: (id: string, input: { userId: string }) =>
        client.rawRequest<{ userId: string; siteId: string; roleId: string }>(
          `/api/v1/roles/${id}/users`,
          { method: "POST", body: JSON.stringify(input) },
        ),
      removeUser: (id: string, userId: string) =>
        client.rawRequest<null>(`/api/v1/roles/${id}/users/${userId}`, {
          method: "DELETE",
        }),
    };

    const policies = {
      list: () => client.rawRequest<PolicyResource[]>("/api/v1/policies"),
      detail: (id: string) =>
        client.rawRequest<PolicyDetail>(`/api/v1/policies/${id}`),
      create: (input: Partial<PolicyResource> & { name: string }) =>
        client.rawRequest<PolicyResource>("/api/v1/policies", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Partial<PolicyResource>) =>
        client.rawRequest<PolicyResource>(`/api/v1/policies/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) =>
        client.rawRequest<null>(`/api/v1/policies/${id}`, { method: "DELETE" }),
      addPermission: (
        id: string,
        input: {
          collection: string;
          action: PermissionAction;
          permissions?: Record<string, unknown>;
          validation?: Record<string, unknown>;
          presets?: Record<string, unknown>;
          fields?: string[];
        },
      ) =>
        client.rawRequest<PermissionRow>(`/api/v1/policies/${id}/permissions`, {
          method: "POST",
          body: JSON.stringify(input),
        }),
      patchPermission: (
        id: string,
        permId: string,
        patch: Partial<PermissionRow>,
      ) =>
        client.rawRequest<PermissionRow>(
          `/api/v1/policies/${id}/permissions/${permId}`,
          { method: "PATCH", body: JSON.stringify(patch) },
        ),
      removePermission: (id: string, permId: string) =>
        client.rawRequest<null>(
          `/api/v1/policies/${id}/permissions/${permId}`,
          { method: "DELETE" },
        ),
      attachUser: (id: string, input: { userId: string; priority?: number }) =>
        client.rawRequest<{
          userId: string;
          policyId: string;
          priority: number;
        }>(`/api/v1/policies/${id}/users`, {
          method: "POST",
          body: JSON.stringify(input),
        }),
      detachUser: (id: string, userId: string) =>
        client.rawRequest<null>(`/api/v1/policies/${id}/users/${userId}`, {
          method: "DELETE",
        }),
    };

    const permissions = {
      me: () => client.rawRequest<PermissionBundle>("/api/v1/permissions/me"),
      check: (input: {
        collection: string;
        action: PermissionAction;
        item?: Record<string, unknown>;
      }) =>
        client.rawRequest<PermissionCheckResult>("/api/v1/permissions/check", {
          method: "POST",
          body: JSON.stringify(input),
        }),
    };

    const presets = {
      list: (collection?: string) =>
        client.rawRequest<PresetResource[]>(`/api/v1/presets${collection ? `?collection=${collection}` : ""}`),
      get: (id: string) => client.rawRequest<PresetResource>(`/api/v1/presets/${id}`),
      create: (input: Partial<PresetResource> & { collection: string }) =>
        client.rawRequest<PresetResource>("/api/v1/presets", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Partial<PresetResource>) =>
        client.rawRequest<PresetResource>(`/api/v1/presets/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/presets/${id}`, { method: "DELETE" }),
    };

    const translations = {
      /**
       * List translation strings. `fallback: true` (with `language`) fills the keys
       * the language lacks from its fallback chain; each row keeps its own
       * `language`. `missing: "<language>"` lists the strings that language lacks.
       */
      list: (params?: { namespace?: string; language?: string; fallback?: boolean; missing?: string }) => {
        const qs = new URLSearchParams();
        if (params?.namespace) qs.set("namespace", params.namespace);
        if (params?.language) qs.set("language", params.language);
        if (params?.fallback) qs.set("fallback", "true");
        if (params?.missing) qs.set("missing", params.missing);
        const s = qs.toString();
        return client.rawRequest<TranslationResource[]>(`/api/v1/translations${s ? `?${s}` : ""}`);
      },
      /** Insert or update up to 2000 strings, keyed by language + namespace + key. */
      bulkUpsert: (entries: TranslationEntryInput[]) =>
        client.rawRequest<TranslationBulkResult>("/api/v1/translations/bulk", {
          method: "POST",
          body: JSON.stringify({ entries }),
        }),
      /**
       * The site's strings as one JSON, CSV or XLIFF document. XLIFF needs
       * `language` (the target) and reads `source` (default: the site's default language).
       */
      export: (params?: { format?: TranslationFileFormat; namespace?: string; language?: string; source?: string }) => {
        const qs = new URLSearchParams();
        if (params?.format) qs.set("format", params.format);
        if (params?.namespace) qs.set("namespace", params.namespace);
        if (params?.language) qs.set("language", params.language);
        if (params?.source) qs.set("source", params.source);
        const s = qs.toString();
        return client.rawRequest<TranslationExportResource>(`/api/v1/translations/export${s ? `?${s}` : ""}`);
      },
      /** Upsert the strings of a JSON, CSV or XLIFF document. `dryRun` validates and counts without writing. */
      import: (input: { format: TranslationImportFormat; content: string; dryRun?: boolean }) =>
        client.rawRequest<TranslationBulkResult & { dryRun: boolean }>("/api/v1/translations/import", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      get: (id: string) => client.rawRequest<TranslationResource>(`/api/v1/translations/${id}`),
      create: (input: Partial<TranslationResource> & { language: string; namespace: string; key: string; value: string }) =>
        client.rawRequest<TranslationResource>("/api/v1/translations", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Partial<TranslationResource>) =>
        client.rawRequest<TranslationResource>(`/api/v1/translations/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/translations/${id}`, { method: "DELETE" }),
    };

    /**
     * `/tm/lookup` answers `{ match: { entry: { id, targetText, source? }, score } | null }`
     * with `meta: { threshold, limited }`. (The previous normalizer read
     * `match.targetText`, which the route never sent, so `targetText` was
     * always undefined.)
     */
    const lookupWithMeta = async (input: {
      query: string;
      sourceLang: string;
      targetLang: string;
      threshold?: number;
    }): Promise<{ match: TmSuggestion | null; limited: boolean; threshold: number | null }> => {
      const res = await client.rawRequest<{
        match: {
          entry?: { id?: string; targetText?: string; source?: TmSource };
          targetText?: string;
          score: number;
          source?: TmSource;
          id?: string;
        } | null;
      }>("/api/v1/tm/lookup", {
        method: "POST",
        body: JSON.stringify(input),
      });
      const meta = (res.meta ?? {}) as { limited?: unknown; threshold?: unknown };
      const limited = meta.limited === true;
      const threshold = typeof meta.threshold === "number" ? meta.threshold : null;
      const m = res.data.match;
      const targetText = m?.entry?.targetText ?? m?.targetText;
      if (!m || typeof targetText !== "string") return { match: null, limited, threshold };
      return {
        match: {
          targetText,
          similarity: m.score,
          source: m.entry?.source ?? m.source ?? "human",
          entryId: m.entry?.id ?? m.id,
        },
        limited,
        threshold,
      };
    };

    const tm = {
      /** List TM entries. Filters: source/target lang pair + `entrySource` (human|mt|imported). Returns the full response so callers can read pagination `meta`. */
      list: (params?: {
        source?: string;
        target?: string;
        entrySource?: TmSource;
        limit?: number;
        offset?: number;
      }) => {
        const qs = new URLSearchParams();
        if (params?.source) qs.set("source", params.source);
        if (params?.target) qs.set("target", params.target);
        if (params?.entrySource) qs.set("entrySource", params.entrySource);
        if (params?.limit != null) qs.set("limit", String(params.limit));
        if (params?.offset != null) qs.set("offset", String(params.offset));
        const s = qs.toString();
        return client.rawRequest<TmEntry[]>(`/api/v1/tm${s ? `?${s}` : ""}`);
      },
      upsert: (input: {
        sourceLang: string;
        targetLang: string;
        sourceText: string;
        targetText: string;
        context?: string;
        quality?: number;
        source?: TmSource;
        provider?: string;
      }) =>
        client.rawRequest<TmEntry>("/api/v1/tm", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (
        id: string,
        patch: { targetText?: string; quality?: number; context?: string | null; source?: TmSource },
      ) =>
        client.rawRequest<TmEntry>(`/api/v1/tm/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) =>
        client.rawRequest<{ id: string }>(`/api/v1/tm/${id}`, { method: "DELETE" }),
      /** Fuzzy TM lookup. Normalizes the route's `{ match: { entry, score } | null }` to a `TmSuggestion | null`. */
      lookup: async (input: {
        query: string;
        sourceLang: string;
        targetLang: string;
        threshold?: number;
      }): Promise<TmSuggestion | null> => (await lookupWithMeta(input)).match,
      /**
       * Fuzzy TM lookup with the route's `meta`: `limited` is true when the
       * server's work bound skipped candidates, so a match may have been
       * missed (show it); `threshold` is the threshold actually applied.
       */
      lookupWithMeta,
      /** Full MT pipeline (TM → glossary → provider). `cached`: a repeat of a paid translation, not charged. */
      translate: (input: { text: string; from: string; to: string; provider?: string }) =>
        client.rawRequest<{ text: string; source?: string; provider?: string; tmScore?: number; cached?: boolean }>(
          "/api/v1/tm/translate",
          { method: "POST", body: JSON.stringify(input) },
        ),
      /**
       * Translate an item's field values into one language (#1164). Returns
       * the translations; nothing is saved. Call once per target language so
       * each can be retried or cancelled (`signal`) on its own.
       */
      translateItem: (
        input: { collection: string; from: string; to: string; values: Record<string, unknown>; provider?: string },
        opts: { signal?: AbortSignal } = {},
      ) =>
        client.rawRequest<ItemTranslationResource>("/api/v1/tm/translate-item", {
          method: "POST",
          body: JSON.stringify(input),
          ...(opts.signal ? { signal: opts.signal } : {}),
        }),
    };

    const settings = {
      list: (scope?: string) =>
        client.rawRequest<SettingResource[]>(`/api/v1/settings${scope ? `?scope=${scope}` : ""}`),
      get: (key: string) => client.rawRequest<SettingResource>(`/api/v1/settings/${key}`),
      set: (key: string, value: Record<string, unknown>, scope?: string) =>
        client.rawRequest<SettingResource>("/api/v1/settings", {
          method: "POST",
          body: JSON.stringify({ key, value, scope }),
        }),
      delete: (key: string) => client.rawRequest<null>(`/api/v1/settings/${key}`, { method: "DELETE" }),
    };

    /** Site language registry (#1164). Reads: any member. Writes: site admin. */
    const languages = {
      get: () => client.rawRequest<LanguageRegistryResource>("/api/v1/languages"),
      catalog: () => client.rawRequest<LanguageCatalogEntryResource[]>("/api/v1/languages/catalog"),
      add: (input: Pick<SiteLanguageResource, "code"> & Partial<Omit<SiteLanguageResource, "code">>) =>
        client.rawRequest<LanguageRegistryResource>("/api/v1/languages", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (code: string, patch: Partial<Omit<SiteLanguageResource, "code">>) =>
        client.rawRequest<LanguageRegistryResource>(`/api/v1/languages/${encodeURIComponent(code)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      /** `codes` must list every registered language exactly once. */
      reorder: (codes: string[]) =>
        client.rawRequest<LanguageRegistryResource>("/api/v1/languages/order", {
          method: "PUT",
          body: JSON.stringify({ codes }),
        }),
      setDefault: (code: string) =>
        client.rawRequest<LanguageRegistryResource>("/api/v1/languages/default", {
          method: "PUT",
          body: JSON.stringify({ code }),
        }),
      /** Content completeness per language. Site admin. */
      completeness: () => client.rawRequest<LanguageCompletenessResource[]>("/api/v1/languages/completeness"),
      usage: (code: string) =>
        client.rawRequest<LanguageUsageResource>(`/api/v1/languages/${encodeURIComponent(code)}/usage`),
      /**
       * Remove a language. While content exists in it the server answers
       * `409 LANGUAGE_IN_USE` with the counts; repeat with `confirm: true`.
       * Content is never deleted.
       */
      remove: (code: string, opts: { confirm?: boolean } = {}) =>
        client.rawRequest<LanguageRegistryResource>(
          `/api/v1/languages/${encodeURIComponent(code)}${opts.confirm ? "?confirm=true" : ""}`,
          { method: "DELETE" },
        ),
    };

    const site = {
      get: () => client.rawRequest<SiteResource>("/api/v1/site"),
      update: (patch: SiteConfigUpdate) =>
        client.rawRequest<SiteResource>("/api/v1/site", {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
    };

    const domains = {
      list: () => client.rawRequest<DomainResource[]>("/api/v1/domains"),
      create: (input: DomainCreateInput) =>
        client.rawRequest<DomainResource>("/api/v1/domains", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      verify: (id: string) =>
        client.rawRequest<DomainResource>(`/api/v1/domains/${id}/verify`, {
          method: "POST",
        }),
      setPrimary: (id: string) =>
        client.rawRequest<DomainResource>(`/api/v1/domains/${id}/primary`, {
          method: "POST",
        }),
      delete: (id: string) =>
        client.rawRequest<void>(`/api/v1/domains/${id}`, { method: "DELETE" }),
    };

    const users = {
      list: () => client.rawRequest<UserResource[]>("/api/v1/users"),
      get: (id: string) => client.rawRequest<UserResource>(`/api/v1/users/${id}`),
      invite: (input: { email: string; roleId?: string }) =>
        client.rawRequest<UserResource>("/api/v1/users/invite", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: { roleId?: string | null; status?: string }) =>
        client.rawRequest<{ id: string }>(`/api/v1/users/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/users/${id}`, { method: "DELETE" }),
    };

    const teams = {
      list: () => client.rawRequest<TeamResource[]>("/api/v1/teams"),
      get: (id: string) => client.rawRequest<TeamResource>(`/api/v1/teams/${id}`),
      create: (input: { name: string; description?: string }) =>
        client.rawRequest<TeamResource>("/api/v1/teams", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: { name?: string; description?: string }) =>
        client.rawRequest<TeamResource>(`/api/v1/teams/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/teams/${id}`, { method: "DELETE" }),
      members: {
        list: (teamId: string) => client.rawRequest<TeamMemberResource[]>(`/api/v1/teams/${teamId}/members`),
        add: (teamId: string, userId: string) =>
          client.rawRequest<TeamMemberResource>(`/api/v1/teams/${teamId}/members`, {
            method: "POST",
            body: JSON.stringify({ userId }),
          }),
        remove: (teamId: string, userId: string) =>
          client.rawRequest<null>(`/api/v1/teams/${teamId}/members/${userId}`, { method: "DELETE" }),
      },
    };

    const folders = {
      list: () => client.rawRequest<FolderResource[]>("/api/v1/files/folders"),
      create: (input: { name: string; parent?: string | null }) =>
        client.rawRequest<FolderResource>("/api/v1/files/folders", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: { name?: string; parent?: string | null }) =>
        client.rawRequest<FolderResource>(`/api/v1/files/folders/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/files/folders/${id}`, { method: "DELETE" }),
      /** Nested folder tree with id paths (`/a/b/`) and name paths (#701). */
      tree: () => client.rawRequest<FolderTreeNodeResource[]>("/api/v1/files/folders/tree"),
    };

    const files = {
      /**
       * List / filter the library. Without a query: the first 1000 files,
       * newest first. `meta` carries `{ total, limit, offset }`.
       */
      list: (query?: FileListQuery) => {
        const q = new URLSearchParams();
        if (query?.folder !== undefined) q.set("folder", query.folder);
        if (query?.subfolders) q.set("subfolders", "true");
        if (query?.search) q.set("search", query.search);
        if (query?.mime?.length) q.set("mime", query.mime.join(","));
        if (query?.ids?.length) q.set("ids", query.ids.join(","));
        if (query?.limit !== undefined) q.set("limit", String(query.limit));
        if (query?.offset !== undefined) q.set("offset", String(query.offset));
        const qs = q.toString();
        return client.rawRequest<FileResource[]>(`/api/v1/files${qs ? `?${qs}` : ""}`);
      },
      get: (id: string) => client.rawRequest<FileResource>(`/api/v1/files/${encodeURIComponent(id)}`),
      /**
       * Replace the bytes behind a file in place (#703): same id, key, folder
       * and references; `version` bumps. Pass `expectedVersion` to refuse
       * (409) when someone replaced it since you loaded it.
       */
      replaceContent: (
        id: string,
        body: Blob | ArrayBuffer | Uint8Array,
        opts: { mime: string; filename?: string; expectedVersion?: number },
      ) => {
        const q = opts.filename ? `?filename=${encodeURIComponent(opts.filename)}` : "";
        const headers: Record<string, string> = { "content-type": opts.mime };
        if (opts.expectedVersion !== undefined) headers["if-match"] = `"v${opts.expectedVersion}"`;
        return client.rawRequest<FileResource>(`/api/v1/files/${encodeURIComponent(id)}/content${q}`, {
          method: "PUT",
          body: body as RequestInit["body"],
          headers,
        });
      },
      /** URL that serves the current bytes; pass `version` for an immutable, cacheable URL. */
      contentUrl: (id: string, version?: number) =>
        `${client.url.replace(/\/$/, "")}/api/v1/files/${encodeURIComponent(id)}/content${version !== undefined ? `?v=${version}` : ""}`,
      versions: (id: string) => client.rawRequest<FileVersionResource[]>(`/api/v1/files/${encodeURIComponent(id)}/versions`),
      restoreVersion: (id: string, versionId: string) =>
        client.rawRequest<FileResource>(
          `/api/v1/files/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
          { method: "POST" },
        ),
      /** Items and pages that reference the file (#706). */
      usage: (id: string) => client.rawRequest<FileReferenceResource[]>(`/api/v1/files/${encodeURIComponent(id)}/usage`),
      /** Files with the same content hash (lowercase hex SHA-256). */
      duplicates: (hash: string) =>
        client.rawRequest<FileResource[]>(`/api/v1/files/duplicates?hash=${encodeURIComponent(hash)}`),
      /** Bulk move and/or merge editorial metadata (alt, title, caption, credit, tags). */
      bulk: (input: {
        ids: string[];
        folder?: string | null;
        metadata?: { alt?: string; title?: string; caption?: string; credit?: string; tags?: string[] };
      }) =>
        client.rawRequest<FileResource[]>("/api/v1/files/bulk", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      settings: {
        get: () => client.rawRequest<DamSettingsResource>("/api/v1/files/settings"),
        update: (patch: Partial<DamSettingsResource>) =>
          client.rawRequest<DamSettingsResource>("/api/v1/files/settings", {
            method: "PUT",
            body: JSON.stringify(patch),
          }),
      },
      create: (input: Record<string, unknown>) =>
        client.rawRequest<FileResource>("/api/v1/files", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Record<string, unknown>) =>
        client.rawRequest<FileResource>(`/api/v1/files/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      /**
       * Safe delete (#706): a referenced file answers 409 `FILE_IN_USE` with the
       * references in `errors[0].details.usage`; repeat with `{ confirm: true }`
       * to delete anyway (unless the site's policy is `block`).
       */
      delete: (id: string, opts?: { confirm?: boolean }) =>
        client.rawRequest<null>(`/api/v1/files/${id}${opts?.confirm ? "?confirm=true" : ""}`, { method: "DELETE" }),
      /** Video pipeline (#871): processing state, retry and playback URLs. */
      video: {
        get: (id: string) =>
          client.rawRequest<VideoAssetResource | null>(`/api/v1/files/${encodeURIComponent(id)}/video`),
        retry: (id: string) =>
          client.rawRequest<VideoAssetResource | null>(`/api/v1/files/${encodeURIComponent(id)}/video/retry`, { method: "POST" }),
        playback: (id: string) =>
          client.rawRequest<VideoPlaybackResource>(`/api/v1/files/${encodeURIComponent(id)}/video/playback`),
      },
      /** Caption / subtitle tracks of a video (#871). */
      captions: {
        list: (id: string) =>
          client.rawRequest<CaptionTrackResource[]>(`/api/v1/files/${encodeURIComponent(id)}/captions`),
        add: (
          id: string,
          input: { captionFileId: string; locale: string; kind?: CaptionKind; label?: string | null; isDefault?: boolean },
        ) =>
          client.rawRequest<CaptionTrackResource>(`/api/v1/files/${encodeURIComponent(id)}/captions`, {
            method: "POST",
            body: JSON.stringify(input),
          }),
        update: (
          id: string,
          captionId: string,
          patch: { captionFileId?: string; locale?: string; kind?: CaptionKind; label?: string | null; isDefault?: boolean },
        ) =>
          client.rawRequest<CaptionTrackResource>(
            `/api/v1/files/${encodeURIComponent(id)}/captions/${encodeURIComponent(captionId)}`,
            { method: "PATCH", body: JSON.stringify(patch) },
          ),
        remove: (id: string, captionId: string) =>
          client.rawRequest<null>(`/api/v1/files/${encodeURIComponent(id)}/captions/${encodeURIComponent(captionId)}`, {
            method: "DELETE",
          }),
      },
      getPresignedUrl: (filename: string) =>
        client.rawRequest<{ url: string; method: string; key: string }>("/api/v1/files/presigned-url", {
          method: "POST",
          body: JSON.stringify({ filename }),
        }),
    };

    const uploads = {
      /** Effective upload policy + catalogue — drives the picker's `accept`. */
      getConfig: () => client.rawRequest<UploadConfigResource>("/api/v1/uploads/config"),
      /** Update the per-site allowlist / size cap (site admin only). */
      updateConfig: (patch: { maxBytes?: number; allowedMimeTypes?: string[] }) =>
        client.rawRequest<UploadConfigResource>("/api/v1/uploads/config", {
          method: "PUT",
          body: JSON.stringify(patch),
        }),
    };

    const webhooks = {
      list: () => client.rawRequest<WebhookResource[]>("/api/v1/webhooks"),
      create: (input: Record<string, unknown>) =>
        client.rawRequest<WebhookResource>("/api/v1/webhooks", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Record<string, unknown>) =>
        client.rawRequest<WebhookResource>(`/api/v1/webhooks/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/webhooks/${id}`, { method: "DELETE" }),
    };

    const activity = {
      /** `sort`: `created_at`, `user_id`, `action`, `collection` or `ip`; prefix `-` for descending. */
      list: (params?: { limit?: number; offset?: number; sort?: string }) => {
        const query = new URLSearchParams();
        if (params?.limit) query.append("limit", params.limit.toString());
        if (params?.offset) query.append("offset", params.offset.toString());
        if (params?.sort) query.append("sort", params.sort);
        return client.rawRequest<ActivityResource[]>(`/api/v1/activity?${query.toString()}`);
      },
    };

    const extensions = {
      list: () => client.rawRequest<ExtensionResource[]>("/api/v1/extensions"),
      create: (input: Record<string, unknown>) =>
        client.rawRequest<ExtensionResource>("/api/v1/extensions", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      update: (id: string, patch: Record<string, unknown>) =>
        client.rawRequest<ExtensionResource>(`/api/v1/extensions/${id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      delete: (id: string) => client.rawRequest<null>(`/api/v1/extensions/${id}`, { method: "DELETE" }),
    };

    const access = {
      /**
       * Non-staff permission picker (`/api/v1/access/grants`). One call
       * returns the site's grantable collections plus every realm's limits and
       * current grants, so a client never has to hard-code which actions a
       * realm may hold.
       */
      grants: {
        state: () => client.rawRequest<RealmAccessState>("/api/v1/access/grants"),
        enable: (realm: string) =>
          client.rawRequest<{ enabled: boolean; roleId: string; policyId: string }>(
            `/api/v1/access/grants/${encodeURIComponent(realm)}/enable`,
            { method: "POST" },
          ),
        disable: (realm: string) =>
          client.rawRequest<{ enabled: boolean; removed: boolean }>(
            `/api/v1/access/grants/${encodeURIComponent(realm)}/disable`,
            { method: "POST" },
          ),
        grant: (realm: string, input: RealmGrantInput) =>
          client.rawRequest<RealmAccessGrant>(`/api/v1/access/grants/${encodeURIComponent(realm)}`, {
            method: "POST",
            body: JSON.stringify(input),
          }),
        revoke: (realm: string, collection: string, action: GrantAction = "read") =>
          client.rawRequest<{ removed: boolean }>(
            `/api/v1/access/grants/${encodeURIComponent(realm)}/${encodeURIComponent(collection)}/${encodeURIComponent(action)}`,
            { method: "DELETE" },
          ),
      },
      checkConflicts: (input: AccessConflictCheckInput) =>
        client.rawRequest<AccessConflictReport>("/api/v1/access/conflicts/check", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      exportManifest: () =>
        client.rawRequest<AccessExportManifest>("/api/v1/access/export"),
      dryRunImport: (manifest: AccessExportManifest) =>
        client.rawRequest<AccessImportDryRunResult>("/api/v1/access/import?dryRun=true", {
          method: "POST",
          body: JSON.stringify(manifest),
        }),
      importManifest: (
        manifest: AccessExportManifest,
        options: AccessImportOptions = {},
      ) => {
        const query = options.mode ? `?mode=${encodeURIComponent(options.mode)}` : "";
        return client.rawRequest<AccessImportApplyResult>(`/api/v1/access/import${query}`, {
          method: "POST",
          body: JSON.stringify(manifest),
        });
      },
    };

    const apiKeys = {
      list: () => client.rawRequest<ApiKeyResource[]>("/api/v1/api-keys"),
      get: (id: string) => client.rawRequest<ApiKeyResource>(`/api/v1/api-keys/${id}`),
      create: (input: ApiKeyCreateInput) =>
        client.rawRequest<ApiKeySecretResult>("/api/v1/api-keys", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      rotate: (id: string, input: ApiKeyRotateInput = {}) =>
        client.rawRequest<ApiKeySecretResult>(`/api/v1/api-keys/${id}/rotate`, {
          method: "POST",
          body: JSON.stringify(input),
        }),
      /**
       * Replace the key's browser-origin allowlist without rotating the token.
       * Pass `[]` to remove the constraint entirely.
       */
      setAllowedOrigins: (id: string, allowedOrigins: string[]) =>
        client.rawRequest<ApiKeyResource>(`/api/v1/api-keys/${id}/allowed-origins`, {
          method: "PATCH",
          body: JSON.stringify({ allowedOrigins }),
        }),
      revoke: (id: string) =>
        client.rawRequest<ApiKeyResource>(`/api/v1/api-keys/${id}/revoke`, {
          method: "POST",
        }),
      attachRole: (
        id: string,
        input: { roleId: string; priority?: number; overrideWarnings?: boolean },
      ) =>
        client.rawRequest<ApiKeyRoleAttachment>(`/api/v1/api-keys/${id}/roles`, {
          method: "POST",
          body: JSON.stringify(input),
        }),
      detachRole: (id: string, roleId: string) =>
        client.rawRequest<null>(`/api/v1/api-keys/${id}/roles/${roleId}`, {
          method: "DELETE",
        }),
      attachPolicy: (
        id: string,
        input: { policyId: string; priority?: number; overrideWarnings?: boolean },
      ) =>
        client.rawRequest<ApiKeyPolicyAttachment>(`/api/v1/api-keys/${id}/policies`, {
          method: "POST",
          body: JSON.stringify(input),
        }),
      detachPolicy: (id: string, policyId: string) =>
        client.rawRequest<null>(`/api/v1/api-keys/${id}/policies/${policyId}`, {
          method: "DELETE",
        }),
      previewConflicts: (id: string, input: Omit<AccessConflictCheckInput, "target">) =>
        access.checkConflicts({
          ...input,
          target: { type: "api_key", id },
        }),
    };

    /** Live preview tokens + settings (epic #667). User principals only. */
    const preview = {
      mintToken: (input: PreviewTokenMintInput) =>
        client.rawRequest<PreviewTokenSecretResult>("/api/v1/preview/token", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      listTokens: () => client.rawRequest<PreviewTokenResource[]>("/api/v1/preview/tokens"),
      revokeToken: (id: string) =>
        client.rawRequest<PreviewTokenResource>(`/api/v1/preview/tokens/${encodeURIComponent(id)}/revoke`, {
          method: "POST",
        }),
      /** Rotation: revoke every live preview token of the site (site admin). */
      revokeAll: () =>
        client.rawRequest<{ revoked: number }>("/api/v1/preview/tokens/revoke-all", { method: "POST" }),
      getSettings: () => client.rawRequest<PreviewSettingsResource>("/api/v1/preview/settings"),
      updateSettings: (input: PreviewSettingsResource) =>
        client.rawRequest<PreviewSettingsResource>("/api/v1/preview/settings", {
          method: "PUT",
          body: JSON.stringify(input),
        }),
    };

    const shares = {
      create: (input: ShareCreateInput) =>
        client.rawRequest<ShareSecretResult>("/api/v1/shares", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      revoke: (id: string) =>
        client.rawRequest<ShareResource>(`/api/v1/shares/${id}/revoke`, {
          method: "POST",
        }),
    };

    /**
     * Current-user surface. `preferences` is the identity-global JSONB blob
     * (`users.preferences`) — keybindings, language, theme. `update` shallow-
     * merges server-side, so callers can PATCH a single section.
     */
    const me = {
      getPreferences: () =>
        client.rawRequest<UserPreferencesPayload>("/api/v1/me/preferences"),
      updatePreferences: (patch: UserPreferencesPayload) =>
        client.rawRequest<UserPreferencesPayload>("/api/v1/me/preferences", {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
    };

    // Deployment integrations (spec: deployment-integrations).
    const deployments = {
      targets: {
        list: () =>
          client.rawRequest<DeploymentTargetResource[]>("/api/v1/deployments/targets"),
        create: (input: Record<string, unknown>) =>
          client.rawRequest<DeploymentTargetResource>("/api/v1/deployments/targets", {
            method: "POST",
            body: JSON.stringify(input),
          }),
        update: (id: string, patch: Record<string, unknown>) =>
          client.rawRequest<DeploymentTargetResource>(`/api/v1/deployments/targets/${id}`, {
            method: "PATCH",
            body: JSON.stringify(patch),
          }),
        delete: (id: string) =>
          client.rawRequest<null>(`/api/v1/deployments/targets/${id}`, { method: "DELETE" }),
        /**
         * Resolves with the deployment (201), or — when the target belongs to
         * an approval-gated environment (#743) — with a `pending_approval`
         * outcome (202).
         */
        deploy: (id: string, input: { branch?: string; reason?: string } = {}) =>
          client.rawRequest<DeploymentResource | Extract<DeploymentRequestOutcome, { status: "pending_approval" }>>(
            `/api/v1/deployments/targets/${id}/deploy`,
            {
              method: "POST",
              body: JSON.stringify(input),
            },
          ),
      },
      // Environments, promotion and deploy approvals (#743).
      access: () => client.rawRequest<DeploymentAccessResource>("/api/v1/deployments/access"),
      environments: {
        list: () =>
          client.rawRequest<DeploymentEnvironmentResource[]>("/api/v1/deployments/environments"),
        update: (environments: DeploymentEnvironmentResource[]) =>
          client.rawRequest<DeploymentEnvironmentResource[]>("/api/v1/deployments/environments", {
            method: "PUT",
            body: JSON.stringify({ environments }),
          }),
        deploy: (key: string, input: { branch?: string; reason?: string } = {}) =>
          client.rawRequest<DeploymentRequestOutcome>(
            `/api/v1/deployments/environments/${encodeURIComponent(key)}/deploy`,
            { method: "POST", body: JSON.stringify(input) },
          ),
        promote: (key: string, input: { deploymentId?: string; reason?: string } = {}) =>
          client.rawRequest<DeploymentRequestOutcome>(
            `/api/v1/deployments/environments/${encodeURIComponent(key)}/promote`,
            { method: "POST", body: JSON.stringify(input) },
          ),
      },
      approvals: {
        list: (status: string = "pending") =>
          client.rawRequest<DeploymentApprovalResource[]>(
            `/api/v1/deployments/approvals?status=${encodeURIComponent(status)}`,
          ),
        decide: (id: string, input: { decision: "approved" | "rejected"; reason?: string }) =>
          client.rawRequest<DeploymentApprovalResource>(
            `/api/v1/deployments/approvals/${encodeURIComponent(id)}/decide`,
            { method: "POST", body: JSON.stringify(input) },
          ),
      },
      list: (params?: { targetId?: string; status?: string }) => {
        const qs = new URLSearchParams();
        if (params?.targetId) qs.set("targetId", params.targetId);
        if (params?.status) qs.set("status", params.status);
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        return client.rawRequest<DeploymentResource[]>(`/api/v1/deployments${suffix}`);
      },
      get: (id: string) => client.rawRequest<DeploymentResource>(`/api/v1/deployments/${id}`),
      logs: (id: string) =>
        client.rawRequest<{ log: string }>(`/api/v1/deployments/${id}/logs`),
      refresh: (id: string) =>
        client.rawRequest<DeploymentResource>(`/api/v1/deployments/${id}/refresh`, { method: "POST" }),
    };

    // Background collection imports (#726).
    const imports = {
      /**
       * Upload a CSV or JSON export file and queue it. Resolves with the job
       * (`202`); poll `get(id)` until `status` is terminal.
       */
      create: (
        collection: string,
        file: Blob | string,
        opts: { format?: "csv" | "json"; mode?: "create" | "upsert"; filename?: string } = {},
      ) => {
        const qs = new URLSearchParams({ collection });
        if (opts.format) qs.set("format", opts.format);
        if (opts.mode) qs.set("mode", opts.mode);
        const form = new FormData();
        const blob = typeof file === "string" ? new Blob([file], { type: "application/octet-stream" }) : file;
        form.append("file", blob, opts.filename ?? `${collection}.${opts.format ?? "csv"}`);
        return client.rawRequest<ImportJob>(`/api/v1/imports?${qs.toString()}`, { method: "POST", body: form });
      },
      list: (params: { collection?: string; status?: ImportJobStatus; limit?: number } = {}) => {
        const qs = new URLSearchParams();
        if (params.collection) qs.set("collection", params.collection);
        if (params.status) qs.set("status", params.status);
        if (params.limit !== undefined) qs.set("limit", String(params.limit));
        const s = qs.toString();
        return client.rawRequest<ImportJob[]>(`/api/v1/imports${s ? `?${s}` : ""}`);
      },
      get: (id: string) => client.rawRequest<ImportJob>(`/api/v1/imports/${encodeURIComponent(id)}`),
      errors: (id: string) =>
        client.rawRequest<{ errors: ImportRowError[]; truncated: number }>(
          `/api/v1/imports/${encodeURIComponent(id)}/errors`,
        ),
      /** The error report as a CSV download (`row,id,message`). */
      errorsCsv: (id: string) => client.rawFetch(`/api/v1/imports/${encodeURIComponent(id)}/errors?format=csv`),
      cancel: (id: string) =>
        client.rawRequest<ImportJob>(`/api/v1/imports/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
    };

    return {
      schema,
      items,
      imports,
      roles,
      policies,
      access,
      apiKeys,
      shares,
      preview,
      me,
      permissions,
      presets,
      translations,
      tm,
      settings,
      languages,
      uploads,
      site,
      domains,
      users,
      teams,
      folders,
      files,
      webhooks,
      activity,
      extensions,
      deployments,
      realtime: {
        /**
         * Create a RealtimeClient for the current site.
         *
         * @param token  Bearer token (or dev token) for the WS handshake.
         * @param opts   Optional overrides (userId, backoff timing).
         */
        create: (
          token: string,
          opts?: { userId?: string; initialBackoffMs?: number; maxBackoffMs?: number },
        ) => {
          return new RealtimeClient({
            baseUrl: client.url,
            token,
            siteId: client.siteId ?? '',
            ...opts,
          });
        },
        /** @deprecated Use .realtime.create() instead. */
        connect: async (siteId: string) => {
          const res = await client.rawRequest<{ ticket: string }>("/api/v1/realtime/ticket", { method: "POST" });
          const ticket = res.data?.ticket;
          if (!ticket) {
            throw new Error("Failed to get realtime ticket");
          }
          const wsUrl = client.url.replace(/^http/, 'ws') + '/api/v1/realtime?ticket=' + ticket + '&siteId=' + siteId;
          return new WebSocket(wsUrl);
        },
      },
      // Merged so an `auth()` plugin added earlier keeps its methods.
      auth: {
        ...(client as unknown as { auth?: object }).auth,
        me: () =>
          client.rawRequest<
            CurrentUser & {
              /**
               * @deprecated Left over from the Logto era: the server still sends
               * it (as `externalId ?? userId`) for old callers. Use `userId`, or
               * `externalId` for an external identity.
               */
              logtoId: string;
            }
          >("/api/v1/auth/me"),
      },
      // Phantom type witness
      _schemaType: undefined as unknown as TSchema,
      // Backward compat request method
      request: client.rawRequest,
    };
  };
}
