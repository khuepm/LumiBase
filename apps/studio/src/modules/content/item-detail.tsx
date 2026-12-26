import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Check, ChevronDown, Copy, Eye, Lock, Pin, Save, Share2, Star, Trash2, X } from 'lucide-react';
import type { SaveAction } from '@lumibase/contracts/schemas';
import { useSaveAction, saveActionLabel } from './use-save-action';
import { useCallback, useEffect, useMemo, useState, useRef } from 'react';
import type { FieldResource, ItemRow, PermissionAction, RevisionRow } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import { jsonEqual } from '@/lib/json-equal';
import { usePermissions, type PermissionHelpers } from '@/lib/use-permissions';
import { useSaveHandler } from '@/lib/keybindings/use-keybindings';
import { PresenceStack } from '@/components/presence-chip';
import { CoEditingBanner } from '@/components/co-editing-banner';
import { useCoEditors } from '@/hooks/use-presence';
import { resolveInterface } from './interfaces/registry';
import { useExtensionUpdates } from '@/lib/extension-loader';
import { GroupContainer, type GroupVariant } from './interfaces/group';
import { placedFields, resolveFormVisibility, type FormLayout } from '@lumibase/contracts/form-layout';
import { LayoutNodes } from './form-layout-renderer';
import { checkRequired, useFormLayout, validationErrorsFrom, validationLocalesFrom } from './form-layout-state';
import { TranslatableErrorsContext } from './interfaces/translatable-field';
import { RawToggle } from './interfaces/raw-toggle';
import { ProvenanceBadge } from './provenance-badge';
import { RevisionsPanel } from './revisions-panel';
import { RawJsonPanel } from './raw-json-panel';
import { VersionPanel } from './version-panel';
import { DependentRecordsDialog, type DependentGroup } from './dependent-records-dialog';
import { TranslateWithAiButton } from './translate-with-ai';
import { pickEnabledLanguage } from './item-language';
import { TranslationStatusBar, translationStatusKey } from './translation-status-bar';
import {
  isPreconditionFailed,
  saveMergingIndependentEdits,
  type SaveChanges,
  type SaveOutcome,
} from './save-conflict';
import { TranslationMode } from './translation-mode';
import { learnTmFailureNotice, translatableFields, tmLearnEntries } from './translatable-fields';
import { useSiteLocalesState } from './use-site-locales';
import { useTranslation } from 'react-i18next';
import {
  ItemLanguageContext,
  ItemLanguageSwitcher,
  openingLanguage,
  readOpeningPreference,
  readSplitViewDefault,
  writeOpeningPreference,
  writeSplitViewDefault,
  type OpeningLanguagePreference,
} from './item-language';
import { useLanguagesT } from '../settings/languages-i18n';
import { useLocalizedFields } from '@/lib/schema-labels';
import {
  FieldRevealContext,
  localeNoticeMessage,
  planIntentLocale,
  useIntentFieldFocus,
  type LocalePlan,
} from './field-focus';
import { readEditorIntentSearch } from './editor-intent-search';
import { ItemCreate } from './item-create';
import { EditorialActions } from './editorial-actions';
import { BackToList, ItemBreadcrumbs, itemTitle } from './item-breadcrumbs';
import { lastListSearch } from './list-url-state';
import { DuplicateItemButton, PublicationInfo } from './item-publication';
import { useFocusFieldFromHash } from './focus-field';
import { mergeDrafts, type MergeResult } from './stale-merge';
import { CoEditBoundary, useCoEdit, useCoEditController } from './coedit';
import { MergeNote, StaleDraftBanner } from './stale-draft';
import { useRealtimeSubscription } from '@/hooks/use-realtime';
import { buildFieldPresenceApi, FieldFocusBadge, FieldLockNotice, type FieldPresenceApi } from './field-presence';
import { DraftReviewPanel } from './draft-review-panel';
import { useReviewRollout, useReviewSession } from './use-review-pilot';
import { PreviewPane, PreviewSplit } from './preview-pane';

type Tab = 'fields' | 'translation' | 'revisions' | 'versions' | 'raw';

/**
 * Content module detail editor.
 * Phase B FE slice 2: hosts the side-panel tabs (Fields / Revisions / Raw JSON)
 * around a basic field editor. The full Interface registry lands in slice 3+.
 */
export function ItemDetailPage() {
  // Non-strict: rendered by both `/content/...` and `/$adminPath/content/...`.
  const { collection, id } = useParams({ strict: false }) as { collection: string; id: string };
  // `?locale=&field=` come from intent links (issue #759); validated here so a
  // hand-edited URL can never inject anything but a locale tag / field name.
  const intentSearch = readEditorIntentSearch(useSearch({ strict: false }));
  if (id === 'new') {
    return <ItemCreate key={collection} collection={collection} intentField={intentSearch.field} />;
  }
  return (
    <ItemEditor
      key={`${collection}/${id}`}
      collection={collection}
      id={id}
      intentLocale={intentSearch.locale}
      intentField={intentSearch.field}
    />
  );
}

function scheduleOf(row: { publishAt?: string | null; unpublishAt?: string | null }) {
  return { publishAt: row.publishAt ?? null, unpublishAt: row.unpublishAt ?? null };
}

function ItemEditor({
  collection,
  id,
  intentLocale,
  intentField,
}: {
  collection: string;
  id: string;
  intentLocale?: string;
  intentField?: string;
}) {
  const client = getApiClient();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const perms = usePermissions();
  const saveAction = useSaveAction();
  // The action a one-off save click requested; null → use the effective default.
  const [pendingAction, setPendingAction] = useState<SaveAction | null>(null);
  const [saveMenuOpen, setSaveMenuOpen] = useState(false);

  // Real-time co-editing: one presence subscription feeds both the header
  // avatar stack and the warning banner (peers on this same item, not self).
  const presence = useCoEditors(collection, id);
  const { coEditors } = presence;
  const sessionsOnItem = presence.sessionsOnItem ?? NO_SESSIONS;
  const selfSessionId = presence.selfSessionId ?? null;
  const setFocus = presence.setFocus ?? noopField;
  const setLock = presence.setLock ?? noopField;
  const fieldPresence = useMemo(
    () => buildFieldPresenceApi({ sessions: sessionsOnItem, selfSessionId, setFocus, setLock }),
    [sessionsOnItem, selfSessionId, setFocus, setLock],
  );

  const [tab, setTab] = useState<Tab>('fields');
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  // Item version the current draft is based on; sent as `If-Match` on save.
  const [baseVersion, setBaseVersion] = useState<number | undefined>(undefined);
  // Data the draft was built from — the "base" of a three-way merge (#685).
  const [baseData, setBaseData] = useState<Record<string, unknown>>({});
  // Schedule the draft was built from, so an independent concurrent edit can be
  // folded in on save (#854) without undoing someone else's schedule change.
  const [baseSchedule, setBaseSchedule] = useState<{ publishAt: string | null; unpublishAt: string | null }>({
    publishAt: null,
    unpublishAt: null,
  });
  const [mergeNote, setMergeNote] = useState<MergeResult | null>(null);
  // Translation mode (translation-memory-ui): the site's default is the source
  // locale; the user picks a target to translate into.
  const { locales, isLoaded: localesLoaded, defaultLanguage, languages: siteLanguages = [] } = useSiteLocalesState();
  const [targetLocale, setTargetLocale] = useState<string | null>(null);
  // Preview language (#1164 LM13): the one picked in the preview, else the
  // translation target, else the language being edited. Only an enabled one.
  const [pickedPreviewLocale, setPickedPreviewLocale] = useState<string | null>(null);
  // Per-language status and write access (#1164 LM12).
  const translationStatusQuery = useQuery({
    queryKey: translationStatusKey(collection, id),
    queryFn: async () => (await getApiClient().items(collection).translationStatus(id)).data,
    enabled: locales.length > 0,
    retry: false,
  });
  const writableLanguages = translationStatusQuery.data?.writableLanguages ?? null;
  // Values "Translate with AI" put in the draft: `{ [language]: { [field]: value } }`.
  const machineValues = useRef<Record<string, Record<string, unknown>>>({});
  // Item-level language (#1164 LM8): one language for every translatable field.
  const { i18n: uiI18n } = useTranslation();
  const languagesT = useLanguagesT();
  const [openingPreference, setOpeningPreference] = useState<OpeningLanguagePreference>(readOpeningPreference);
  const [pickedLanguage, setPickedLanguage] = useState<string | null>(null);
  const itemLanguage = useMemo(
    () => ({
      language:
        pickedLanguage && locales.includes(pickedLanguage)
          ? pickedLanguage
          : openingLanguage({
              requested: intentLocale,
              preference: openingPreference,
              uiLanguage: uiI18n?.language,
              codes: locales,
              defaultLanguage,
            }),
      setLanguage: setPickedLanguage,
      writableLanguages,
    }),
    [pickedLanguage, locales, intentLocale, openingPreference, uiI18n?.language, defaultLanguage, writableLanguages],
  );
  const previewLocale = pickEnabledLanguage(
    [pickedPreviewLocale, targetLocale, itemLanguage.language, defaultLanguage],
    siteLanguages,
  );
  const [splitDefault, setSplitDefault] = useState(() => readSplitViewDefault(collection));
  // Translatable fields the user set by hand (or applied a human TM match) in
  // this session — learned into TM on save when `translations.learnTm` is on.
  const [learnFields, setLearnFields] = useState<Set<string>>(() => new Set());
  // Content scheduling (Publish_Window) — datetime-local strings, '' = unset.
  const [publishAt, setPublishAt] = useState<string | null>(null);
  const [unpublishAt, setUnpublishAt] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  // Live preview pane (epic #667): shown beside the form when the collection
  // has a `meta.previewUrl` template.
  const [previewOpen, setPreviewOpen] = useState(false);
  const collectionQuery = useQuery({
    queryKey: ['collection', collection],
    queryFn: async () => (await client.schema.getCollection(collection)).data,
  });
  const previewTemplate =
    typeof collectionQuery.data?.meta?.previewUrl === 'string' ? collectionQuery.data.meta.previewUrl : null;
  const focusField = useCallback((field: string) => {
    setTab('fields');
    // After the tab renders: focus the field's first control and bring it into view.
    window.setTimeout(() => {
      const container = Array.from(document.querySelectorAll<HTMLElement>('[data-field]')).find(
        (el) => el.dataset.field === field,
      );
      if (!container) return;
      container.scrollIntoView({ block: 'center', behavior: 'smooth' });
      container
        .querySelector<HTMLElement>('input, textarea, select, [contenteditable="true"], button')
        ?.focus({ preventScroll: true });
    }, 0);
  }, []);
  const [dependentGroups, setDependentGroups] = useState<DependentGroup[] | null>(null);
  const [shareRoleId, setShareRoleId] = useState('');
  const [sharePassword, setSharePassword] = useState('');
  const [shareValidUntil, setShareValidUntil] = useState('');
  const [shareMaxUses, setShareMaxUses] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [shareCopied, setShareCopied] = useState(false);

  const canRead = perms.can(collection, 'read');
  const canUpdate = perms.can(collection, 'update');
  const canDelete = perms.can(collection, 'delete');
  const canShare = perms.can(collection, 'share');

  const fieldsQuery = useQuery({
    queryKey: ['fields', collection],
    queryFn: async () => (await client.schema.listFields(collection)).data,
  });

  // Learn-on-save toggle (Req 6.1). Defaults ON when the key is unset.
  const learnTmQuery = useQuery({
    queryKey: ['settings', 'translations.learnTm'],
    queryFn: async () => {
      try {
        return (await client.settings.get('translations.learnTm')).data;
      } catch {
        return null;
      }
    },
  });
  const learnTmEnabled = (learnTmQuery.data?.value?.enabled as boolean | undefined) ?? true;
  // Learning writes translation memory: only with `lumibase_translation_memory:create` (round 2).
  const mayLearnTm = perms.can('lumibase_translation_memory', 'create');
  /** Why the last save's translations were not all learned into translation memory, if they were not. */
  const [learnTmNotice, setLearnTmNotice] = useState<string | null>(null);
  // Without the grant, the editor is told once per open editor, not on every save (round 3).
  const learnTmPermissionTold = useRef(false);

  const itemQuery = useQuery({
    queryKey: ['item', collection, id],
    queryFn: async () => (await client.items(collection as never).detail(id)).data as ItemRow,
    enabled: !perms.isLoading && canRead,
  });

  // Law Zero pins (content-os Req 8.5): fields a human edit locked against
  // agent writes. Shown as a badge per field; release hands the field back.
  const pinsQuery = useQuery({
    queryKey: ['pins', collection, id],
    queryFn: async () => (await client.items(collection as never).listPins(id)).data.pinnedFields,
    enabled: !perms.isLoading && canRead,
  });

  // Provenance of the latest revision (content-os-ui Req 4.4): who — human
  // or agent — last shaped this item. Shares the revisions query cache.
  const revisionsQuery = useQuery({
    queryKey: ['revisions', collection, id],
    queryFn: async () =>
      (await client.items(collection as never).listRevisions(id)).data as RevisionRow[],
    enabled: !perms.isLoading && canRead,
  });
  const latestRevision = revisionsQuery.data?.[0];

  const releasePinMutation = useMutation({
    mutationFn: async (field: string) => {
      const res = await client.items(collection as never).releasePin(id, field);
      return res.data.pinnedFields;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['pins', collection, id] });
    },
  });

  const shareRolesQuery = useQuery({
    queryKey: ['share-roles', collection],
    enabled: shareOpen && canShare,
    queryFn: async () => {
      const roles = (await client.roles.list()).data.filter((role) => !role.adminAccess && !role.appAccess);
      const out = await Promise.all(
        roles.map(async (role) => {
          const detail = (await client.roles.detail(role.id)).data;
          const policyDetails = await Promise.all(
            detail.policies.map((binding) => client.policies.detail(binding.policyId).then((res) => res.data)),
          );
          const permissions = policyDetails.flatMap((policy) => policy.permissions ?? []);
          const hasRead = permissions.some((perm) => perm.collection === collection && perm.action === 'read');
          const hasNonRead = permissions.some((perm) => perm.action !== 'read');
          if (hasRead && !hasNonRead) return role;
          return null;
        })
      );
      return out.filter((role): role is NonNullable<typeof role> => role !== null);
    },
  });

  // Hydrate draft from server data once. `baseVersion` pins the version the
  // draft was built from, so a background refetch cannot silently move the
  // save's `If-Match` forward and overwrite someone else's edit.
  useEffect(() => {
    if (itemQuery.data && draft === null) {
      setDraft({ ...(itemQuery.data.data as Record<string, unknown>) });
      setPublishAt(isoToLocalInput(itemQuery.data.publishAt));
      setUnpublishAt(isoToLocalInput(itemQuery.data.unpublishAt));
      setBaseVersion(itemQuery.data.version);
      setBaseData({ ...((itemQuery.data.data ?? {}) as Record<string, unknown>) });
      setBaseSchedule(scheduleOf(itemQuery.data));
    }
  }, [itemQuery.data, draft]);

  // Labels, notes, placeholders and choice labels in the interface language (#1164 LM9).
  const storedFields = useMemo(() => fieldsQuery.data ?? [], [fieldsQuery.data]);
  const fields = useLocalizedFields(storedFields);
  // Field co-editing (#854): rich-text fields of a saved item edit a shared
  // document, saved continuously, when the site enables it. They leave the
  // form's save (and its If-Match conflict flow) to the shared document.
  const richTextFields = useMemo(
    () => fields.filter((f) => f.type === 'richtext' && !(f as { readonly?: boolean }).readonly).map((f) => f.name),
    [fields],
  );
  const coEdit = useCoEditController({ collection, itemId: id, richTextFields, disabled: !canUpdate });
  const withoutCoEdited = useCallback(
    (data: Record<string, unknown>) =>
      coEdit.fields.size ? Object.fromEntries(Object.entries(data).filter(([key]) => !coEdit.fields.has(key))) : data,
    [coEdit],
  );
  // Form layout (#750): tabs / groups / dividers + conditional visibility.
  const layout = useFormLayout(collection);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // Languages the last refused save complained about, per field (#1164 LM5).
  const [errorLocales, setErrorLocales] = useState<Record<string, string[]>>({});
  // Fields the user can read at all — anything else is invisible (server
  // strips it from the payload, but we'd render an empty input otherwise).
  const editable: FieldResource[] = useMemo(
    () =>
      fields
        .filter((f) => !f.hidden)
        .filter((f) => perms.fieldAllowed(collection, 'read', f.name)),
    [fields, perms, collection],
  );

  // Source locale = site default (first supported); target defaults to the
  // first other locale. Both derive from the same `locales` setting the
  // translatable-text interface uses, so lists never diverge.
  const sourceLocale = defaultLanguage ?? locales[0] ?? 'en';
  // Draft-review pilot (Jev J09): the panel shows only in assisted mode; the
  // session from opening this editor to the first save is timed in baseline
  // and assisted mode alike.
  const reviewMode = useReviewRollout(collection);
  const reviewSession = useReviewSession({ collection, mode: reviewMode, locale: sourceLocale });
  useEffect(() => {
    if (targetLocale === null) {
      setTargetLocale(locales.find((l) => l !== sourceLocale) ?? sourceLocale);
    }
  }, [locales, sourceLocale, targetLocale]);
  const translatableEditable = useMemo(() => translatableFields(editable), [editable]);
  const hasTranslatableFields = translatableEditable.length > 0;

  // Intent links (issue #759): pick the tab/locale once the editor and the
  // site's locale setting are loaded, then reveal + focus the linked field.
  const [localePlan, setLocalePlan] = useState<LocalePlan | null>(null);
  const editorReady =
    Boolean(itemQuery.data) && draft !== null && fieldsQuery.isSuccess && !perms.isLoading;
  useEffect(() => {
    if (!intentLocale || localePlan || !editorReady || !localesLoaded) return;
    const plan = planIntentLocale({
      requested: intentLocale,
      locales,
      translatable: translatableEditable.map((f) => f.name),
      field: intentField,
    });
    if (!plan) return;
    setLocalePlan(plan);
    setTab(plan.tab);
    if (plan.targetLocale) setTargetLocale(plan.targetLocale);
  }, [intentLocale, intentField, localePlan, editorReady, localesLoaded, locales, translatableEditable]);
  // A collection can open on the side-by-side Translation view (per browser).
  const splitApplied = useRef(false);
  useEffect(() => {
    if (splitApplied.current || !editorReady || !localesLoaded) return;
    splitApplied.current = true;
    if (!intentLocale && readSplitViewDefault(collection) && translatableEditable.length > 0 && locales.length > 1) {
      setTab('translation');
    }
  }, [editorReady, localesLoaded, intentLocale, collection, translatableEditable, locales]);
  const fieldFocus = useIntentFieldFocus({
    field: intentField,
    fields: tab === 'translation' ? translatableEditable : editable,
    ready: editorReady && (!intentLocale || localePlan !== null),
  });

  const isDirty = useMemo(() => {
    if (!itemQuery.data || draft === null) return false;
    if (!jsonEqual(withoutCoEdited(draft), withoutCoEdited(itemQuery.data.data ?? {}))) return true;
    return (
      publishAt !== isoToLocalInput(itemQuery.data.publishAt) ||
      unpublishAt !== isoToLocalInput(itemQuery.data.unpublishAt)
    );
  }, [draft, itemQuery.data, publishAt, unpublishAt, withoutCoEdited]);

  const saveMutation = useMutation({
    // `ifMatch` overrides the base version ("Overwrite with my changes", #685).
    mutationFn: async (vars?: { ifMatch?: number }) => {
      if (!draft) return null;
      // Same required rule as the server (PATCH = partial), so the form can
      // flag the field — and its tab — without a round trip.
      const missing = checkRequired(fields, draft, layout, true);
      if (Object.keys(missing).length > 0) throw requiredError(missing);
      const api = client.items(collection as never);
      // A form value the editor left alone keeps the stored instant exactly, so
      // the datetime-local round trip never reads as a change.
      const changes: SaveChanges = {
        data: withoutCoEdited(draft),
        publishAt: publishAt === isoToLocalInput(baseSchedule.publishAt) ? baseSchedule.publishAt : localInputToIso(publishAt),
        unpublishAt:
          unpublishAt === isoToLocalInput(baseSchedule.unpublishAt) ? baseSchedule.unpublishAt : localInputToIso(unpublishAt),
      };
      const write = async (body: SaveChanges, ifMatch: number | undefined) =>
        (await api.patch(id, body, { ifMatch })).data as ItemRow;
      // "Overwrite with my changes" (#685) writes as-is; a normal save folds in
      // concurrent edits of other fields and retries once (#854).
      const outcome: SaveOutcome = vars?.ifMatch !== undefined
        ? { saved: await write(changes, vars.ifMatch), merged: null }
        : await saveMergingIndependentEdits(
            { version: baseVersion, data: withoutCoEdited(baseData), ...baseSchedule },
            changes,
            async () => (await api.detail(id)).data as ItemRow,
            write,
          );
      // Learn human-edited translations into TM (Req 6.1). Best-effort: a TM
      // write failure must not fail the save that already succeeded.
      const toLearn = tmLearnEntries({
        enabled: learnTmEnabled,
        editedFields: learnFields,
        data: draft,
        sourceLocale,
        targetLocale: targetLocale ?? '',
      });
      if (toLearn.length > 0) {
        if (mayLearnTm) {
          const results = await Promise.allSettled(
            toLearn.map((entry) => client.tm.upsert({ ...entry, source: 'human', quality: 100 })),
          );
          setLearnTmNotice(learnTmFailureNotice(results));
        } else if (!learnTmPermissionTold.current) {
          learnTmPermissionTold.current = true;
          setLearnTmNotice('Your translations were saved but not added to translation memory: you do not have permission to add entries.');
        }
        setLearnFields(new Set());
      }
      // Co-edited fields are already stored as you type; Save also folds
      // them into the item now (one revision). Best effort: they stay stored.
      await coEdit.checkpointAll().catch(() => undefined);
      return outcome;
    },
    onError: (err: Error) => {
      setFieldErrors(validationErrorsFrom(err, fields.map((f) => f.name)));
      setErrorLocales(validationLocalesFrom(err));
    },
    onSuccess: (outcome) => {
      // The draft stays on screen after a save, so it is now based on the
      // version the server just wrote.
      const saved = outcome?.saved;
      if (saved) {
        setBaseVersion(saved.version);
        setBaseData({ ...((saved.data ?? {}) as Record<string, unknown>) });
        setBaseSchedule(scheduleOf(saved));
      }
      if (saved && outcome.merged) {
        // Another session saved other fields meanwhile; they are in now (#854).
        setDraft({ ...((saved.data ?? {}) as Record<string, unknown>) });
        setPublishAt(isoToLocalInput(saved.publishAt));
        setUnpublishAt(isoToLocalInput(saved.unpublishAt));
        setMergeNote(outcome.merged.fromTheirs.length > 0 ? outcome.merged : null);
      } else {
        setMergeNote(null);
      }
      setFieldErrors({});
      // Values that are still what the translation provider returned are marked as machine translated (#1164 LM12).
      const pending = machineValues.current;
      machineValues.current = {};
      const savedData = (saved?.data ?? {}) as Record<string, unknown>;
      void Promise.all(
        Object.entries(pending).map(([language, values]) => {
          const fields = Object.keys(values).filter(
            (name) => JSON.stringify((savedData[name] as Record<string, unknown> | undefined)?.[language]) === JSON.stringify(values[name]),
          );
          return fields.length > 0
            ? getApiClient().items(collection).setTranslationStatus(id, { language, status: 'machine', fields })
            : null;
        }),
      )
        .catch(() => undefined)
        .finally(() => void queryClient.invalidateQueries({ queryKey: translationStatusKey(collection, id) }));
      setErrorLocales({});
      queryClient.invalidateQueries({ queryKey: ['item', collection, id] });
      queryClient.invalidateQueries({ queryKey: ['items', collection] });
      queryClient.invalidateQueries({ queryKey: ['revisions', collection, id] });
      reviewSession.finish(id);
      // Navigate per the save action (one-off override, else effective default).
      const action = pendingAction ?? saveAction.effective;
      setPendingAction(null);
      if (action === 'return') {
        navigate({ to: '/content/$collection', params: { collection }, search: lastListSearch(collection) as never });
      } else if (action === 'create_new') {
        navigate({ to: '/content/$collection/$id', params: { collection, id: 'new' } });
      }
      // 'stay' → remain on the form (current behavior).
    },
  });

  // ── Stale draft handling (#685) ─────────────────────────────────────────
  // Another session's save shows up as a realtime update for this item; the
  // refetched version then outruns the version this draft was built from.
  const refetchItem = itemQuery.refetch;
  const onItemEvent = useCallback(
    (event: { itemId?: string; action?: string }) => {
      if (event.itemId === id && event.action === 'update') void refetchItem();
    },
    [id, refetchItem],
  );
  useRealtimeSubscription(collection, onItemEvent);
  const newerVersion =
    !saveMutation.isPending &&
    baseVersion !== undefined &&
    typeof itemQuery.data?.version === 'number' &&
    itemQuery.data.version > baseVersion;
  // A newer version that changed nothing this form holds is followed silently:
  // it is not a conflict. Publishing or unpublishing (ours included) bumps the
  // version that way, and so does a co-editing checkpoint, ours or a
  // collaborator's, that touched only co-edited fields (#854).
  const sameContent = useMemo(() => {
    const latest = itemQuery.data;
    if (!newerVersion || !latest) return false;
    return (
      jsonEqual(withoutCoEdited((latest.data ?? {}) as Record<string, unknown>), withoutCoEdited(baseData)) &&
      (latest.publishAt ?? null) === baseSchedule.publishAt &&
      (latest.unpublishAt ?? null) === baseSchedule.unpublishAt
    );
  }, [newerVersion, itemQuery.data, baseData, baseSchedule, withoutCoEdited]);
  useEffect(() => {
    const latest = itemQuery.data;
    if (!sameContent || !latest) return;
    setBaseVersion(latest.version);
    setBaseData({ ...((latest.data ?? {}) as Record<string, unknown>) });
  }, [sameContent, itemQuery.data]);
  const newerElsewhere = newerVersion && !sameContent;

  /** Fold the latest version into the draft: theirs where only they changed, mine elsewhere. */
  const mergeWithLatest = async () => {
    const latest = (await itemQuery.refetch()).data;
    if (!latest || !draft) return;
    const theirs = (latest.data ?? {}) as Record<string, unknown>;
    const result = mergeDrafts(baseData, draft, theirs);
    saveMutation.reset();
    setDraft(result.data);
    setBaseData({ ...theirs });
    setBaseSchedule(scheduleOf(latest));
    setBaseVersion(latest.version);
    setMergeNote(result);
  };
  /** Save my draft over the latest version (If-Match on the latest). */
  const overwriteWithMine = async () => {
    const latest = (await itemQuery.refetch()).data;
    if (!latest) return;
    saveMutation.reset();
    setBaseData({ ...((latest.data ?? {}) as Record<string, unknown>) });
    setBaseSchedule(scheduleOf(latest));
    setBaseVersion(latest.version);
    saveMutation.mutate({ ifMatch: latest.version });
  };
  /** Drop my draft and load the latest version. */
  const reloadLatest = async () => {
    saveMutation.reset();
    setMergeNote(null);
    await itemQuery.refetch();
    setDraft(null);
  };

  // Cmd/Ctrl+S → save and stay. Mirrors the Save button's gating exactly.
  useSaveHandler(
    () => saveMutation.mutate(),
    isDirty && canUpdate && !saveMutation.isPending,
  );

  const deleteMutation = useMutation({
    mutationFn: async () => {
      await client.items(collection as never).delete(id);
    },
    onSuccess: () => {
      setDependentGroups(null);
      queryClient.invalidateQueries({ queryKey: ['items', collection] });
      navigate({ to: '/content/$collection', params: { collection }, search: lastListSearch(collection) as never });
    },
    onError: (err: unknown) => {
      // 409 DEPENDENT_RECORDS_EXIST → open the resolution dialog with the groups.
      const e = err as { status?: number; body?: { errors?: Array<{ code?: string; dependents?: DependentGroup[] }> } };
      if (e?.status === 409 && e.body?.errors?.[0]?.code === 'DEPENDENT_RECORDS_EXIST') {
        setDependentGroups(e.body.errors[0].dependents ?? []);
      }
    },
  });

  const createShareMutation = useMutation({
    mutationFn: async () => {
      const res = await client.shares.create({
        collection,
        itemId: id,
        roleId: shareRoleId,
        password: sharePassword.trim() || undefined,
        validUntil: shareValidUntil ? new Date(shareValidUntil).toISOString() : null,
        maxUses: shareMaxUses ? Number(shareMaxUses) : null,
      });
      return res.data;
    },
    onSuccess: (share) => {
      setShareUrl(new URL(share.url, window.location.origin).toString());
      setShareCopied(false);
    },
  });

  if (!perms.isLoading && !canRead) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
        <Lock className="h-4 w-4" />
        You do not have <code className="mx-1 rounded bg-background px-1 text-xs">read</code>
        permission on this collection.
      </div>
    );
  }

  if (itemQuery.error) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
        Failed to load item.
      </div>
    );
  }

  if (!itemQuery.data || draft === null) {
    return <p className="text-sm text-muted-foreground">Loading item…</p>;
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <ItemBreadcrumbs
            collection={collection}
            current={itemTitle(id, itemQuery.data.data as Record<string, unknown> | undefined)}
          />
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <BackToList collection={collection} />
            Edit item
            {latestRevision && <ProvenanceBadge revision={latestRevision} />}
          </h1>
        </div>
        <div className="flex items-center gap-2">
          {/* Avatar stack — other users currently editing this same item */}
          <PresenceStack peers={coEditors} />
          <EditorialActions
            collection={collection}
            item={itemQuery.data}
            canUpdate={canUpdate}
            isDirty={isDirty}
          />
          <DuplicateItemButton collection={collection} id={id} canCreate={perms.can(collection, 'create')} />
          <button
            type="button"
            onClick={() => setShareOpen(true)}
            disabled={!canShare}
            title={canShare ? undefined : 'You do not have share permission on this collection.'}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs disabled:opacity-50',
              canShare
                ? 'border-border text-foreground hover:bg-muted'
                : 'cursor-not-allowed border-muted-foreground/20 text-muted-foreground',
            )}
          >
            {canShare ? <Share2 className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
            Share
          </button>
          {previewTemplate && (
            <button
              type="button"
              onClick={() => setPreviewOpen((v) => !v)}
              aria-pressed={previewOpen}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted',
                previewOpen ? 'border-primary text-primary' : 'border-border text-foreground',
              )}
            >
              <Eye className="h-3.5 w-3.5" />
              Preview
            </button>
          )}
          {/* Folder mode (#749): a policy without `delete` hides the action
              entirely rather than showing a dead button. */}
          {canDelete && (
            <button
              type="button"
              onClick={() => deleteMutation.mutate()}
              disabled={deleteMutation.isPending}
              className="inline-flex items-center gap-1 rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete
            </button>
          )}
          <div className="relative inline-flex">
            <button
              type="button"
              onClick={() => {
                setPendingAction(null); // use effective default
                saveMutation.mutate();
              }}
              disabled={!isDirty || saveMutation.isPending || !canUpdate}
              title={canUpdate ? saveActionLabel(saveAction.effective) : 'You do not have update permission on this collection.'}
              className={cn(
                'inline-flex items-center gap-1 rounded-s-md px-3 py-1 text-xs font-medium',
                isDirty && canUpdate
                  ? 'bg-primary text-primary-foreground hover:opacity-90'
                  : 'bg-muted text-muted-foreground',
              )}
            >
              {canUpdate ? <Save className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
              {saveMutation.isPending
                ? 'Saving…'
                : isDirty
                  ? saveActionLabel(saveAction.effective)
                  : 'Saved'}
            </button>
            <button
              type="button"
              aria-label="Save options"
              onClick={() => setSaveMenuOpen((v) => !v)}
              disabled={saveMutation.isPending || !canUpdate}
              className={cn(
                'inline-flex items-center rounded-e-md border-s border-primary-foreground/20 px-1.5 py-1',
                canUpdate ? 'bg-primary text-primary-foreground hover:opacity-90' : 'bg-muted text-muted-foreground',
              )}
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
            {saveMenuOpen && (
              <div
                className="absolute end-0 top-full z-20 mt-1 w-52 rounded-md border border-border bg-background py-1 text-xs shadow-md"
                onMouseLeave={() => setSaveMenuOpen(false)}
              >
                {(['stay', 'return', 'create_new'] as const).map((a) => (
                  <button
                    key={a}
                    type="button"
                    disabled={!isDirty || !canUpdate}
                    onClick={() => {
                      setSaveMenuOpen(false);
                      setPendingAction(a);
                      saveMutation.mutate();
                    }}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-start hover:bg-muted disabled:opacity-50"
                  >
                    {saveActionLabel(a)}
                    {saveAction.effective === a && <Check className="h-3 w-3" />}
                  </button>
                ))}
                <div className="my-1 border-t border-border" />
                <button
                  type="button"
                  disabled={saveAction.isSettingDefault}
                  onClick={() => {
                    setSaveMenuOpen(false);
                    saveAction.setDefault(saveAction.effective);
                  }}
                  className="flex w-full items-center gap-1.5 px-3 py-1.5 text-start text-muted-foreground hover:bg-muted"
                >
                  <Star className="h-3 w-3" />
                  Set “{saveActionLabel(saveAction.effective)}” as default
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Real-time warning when more than one person has this item open. */}
      <CoEditingBanner coEditors={coEditors} merging={coEdit.fields.size > 0} />

      {/* A newer version was saved elsewhere while this draft is open (#685). */}
      {newerElsewhere && !saveMutation.error ? (
        <StaleDraftBanner onMerge={() => void mergeWithLatest()} onReload={() => void reloadLatest()} />
      ) : null}
      {mergeNote ? <MergeNote result={mergeNote} onDismiss={() => setMergeNote(null)} /> : null}

      {saveMutation.error && isPreconditionFailed(saveMutation.error) ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
        >
          <span className="flex-1">
            Someone else changed this item after you opened it, so your changes were not saved. Merge your
            changes into the latest version, overwrite it with yours, or discard yours.
          </span>
          <button
            type="button"
            className="rounded border border-destructive/40 px-2 py-1 font-medium hover:bg-destructive/10"
            onClick={() => void mergeWithLatest()}
          >
            Merge with latest
          </button>
          <button
            type="button"
            className="rounded border border-destructive/40 px-2 py-1 font-medium hover:bg-destructive/10"
            onClick={() => void overwriteWithMine()}
          >
            Overwrite with my changes
          </button>
          <button
            type="button"
            className="rounded border border-destructive/40 px-2 py-1 font-medium hover:bg-destructive/10"
            onClick={() => {
              saveMutation.reset();
              // Refetch first: clearing the draft re-hydrates it from the
              // cached item, which must already be the latest version.
              void itemQuery.refetch().then(() => setDraft(null));
            }}
          >
            Discard my changes and load latest
          </button>
        </div>
      ) : saveMutation.error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
          Save failed.
        </div>
      ) : null}

      {dependentGroups && (
        <DependentRecordsDialog
          collection={collection}
          itemId={id}
          groups={dependentGroups}
          onClose={() => setDependentGroups(null)}
          onAllResolved={() => deleteMutation.mutate()}
          onOpenItem={(c, itemId) => {
            setDependentGroups(null);
            navigate({ to: '/content/$collection/$id', params: { collection: c, id: itemId } });
          }}
        />
      )}

      {shareOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
          <div className="w-full max-w-lg rounded-lg border bg-background p-4 shadow-xl">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold">Create share link</h2>
              <button
                type="button"
                onClick={() => setShareOpen(false)}
                className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label="Close share dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              <label className="block text-xs font-medium text-muted-foreground">
                Share role
                <select
                  value={shareRoleId}
                  onChange={(event) => setShareRoleId(event.target.value)}
                  className="mt-1 w-full rounded-md border bg-background px-2 py-2 text-sm"
                >
                  <option value="">Select a read-only role</option>
                  {(shareRolesQuery.data ?? []).map((role) => (
                    <option key={role.id} value={role.id}>{role.name}</option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-xs font-medium text-muted-foreground">
                  Password
                  <input
                    type="password"
                    value={sharePassword}
                    onChange={(event) => setSharePassword(event.target.value)}
                    className="mt-1 w-full rounded-md border bg-background px-2 py-2 text-sm"
                  />
                </label>
                <label className="block text-xs font-medium text-muted-foreground">
                  Max uses
                  <input
                    type="number"
                    min={1}
                    value={shareMaxUses}
                    onChange={(event) => setShareMaxUses(event.target.value)}
                    className="mt-1 w-full rounded-md border bg-background px-2 py-2 text-sm"
                  />
                </label>
              </div>
              <label className="block text-xs font-medium text-muted-foreground">
                Valid until
                <input
                  type="datetime-local"
                  value={shareValidUntil}
                  onChange={(event) => setShareValidUntil(event.target.value)}
                  className="mt-1 w-full rounded-md border bg-background px-2 py-2 text-sm"
                />
              </label>
              {shareRolesQuery.isLoading && <p className="text-xs text-muted-foreground">Loading eligible roles…</p>}
              {shareRolesQuery.data?.length === 0 && (
                <p className="text-xs text-muted-foreground">No read-only share roles are available.</p>
              )}
              {createShareMutation.error && (
                <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                  Failed to create share link.
                </p>
              )}
              {shareUrl && (
                <div className="flex items-center gap-2 rounded-md border bg-muted/30 p-2">
                  <input
                    readOnly
                    value={shareUrl}
                    className="min-w-0 flex-1 bg-transparent text-xs outline-none"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(shareUrl);
                      setShareCopied(true);
                    }}
                    className="rounded-md border bg-background p-1.5 hover:bg-muted"
                    aria-label="Copy share link"
                  >
                    {shareCopied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  </button>
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShareOpen(false)}
                  className="rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => createShareMutation.mutate()}
                  disabled={!shareRoleId || createShareMutation.isPending}
                  className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  {createShareMutation.isPending ? 'Creating…' : 'Create link'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {learnTmNotice && (
        <div role="status" data-testid="learn-tm-notice" className="flex items-start justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          <span>{learnTmNotice}</span>
          <button type="button" onClick={() => setLearnTmNotice(null)} aria-label="Dismiss" className="shrink-0 rounded p-0.5 hover:bg-amber-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {localePlan?.notice && intentLocale && (
        <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          {localeNoticeMessage(localePlan.notice, intentLocale)}
        </div>
      )}
      {fieldFocus.status === 'missing' && intentField && (
        <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          The linked field “{intentField}” is not available here — it may be hidden, removed, or
          outside your permissions.
        </div>
      )}

      {(() => {
        const editorBody = (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_22rem]">
        <FieldRevealContext.Provider value={fieldFocus.reveal}>
        <section className="rounded-lg border bg-background p-4">
          {tab === 'fields' && (
            <CoEditBoundary controller={coEdit}>
            <ItemLanguageContext.Provider value={itemLanguage}>
            <ItemLanguageSwitcher
              fields={editable}
              data={draft}
              languages={siteLanguages}
              defaultLanguage={defaultLanguage}
              language={itemLanguage.language}
              onLanguageChange={setPickedLanguage}
              uiLanguage={uiI18n?.language}
              preference={openingPreference}
              onPreferenceChange={(value) => {
                writeOpeningPreference(value);
                setOpeningPreference(value);
                setPickedLanguage(null);
              }}
            />
            {canUpdate && (
              <div className="mb-3 flex justify-end">
                <TranslateWithAiButton
                  collection={collection}
                  fields={editable}
                  draft={draft ?? {}}
                  onApply={(update) => setDraft((current) => update(current ?? {}))}
                  languages={siteLanguages}
                  defaultLanguage={defaultLanguage}
                  writableLanguages={writableLanguages}
                  onTranslated={(language, values) => {
                    machineValues.current[language] = { ...machineValues.current[language], ...values };
                  }}
                />
              </div>
            )}
            <TranslationStatusBar
              collection={collection}
              id={id}
              language={itemLanguage.language}
              status={translationStatusQuery.data}
              dirty={isDirty}
            />
            <TranslatableErrorsContext.Provider value={errorLocales}>
            <FieldsTab
              fields={editable}
              value={draft}
              onChange={setDraft}
              collection={collection}
              perms={perms}
              pinnedFields={pinsQuery.data ?? []}
              onReleasePin={canUpdate ? (field) => releasePinMutation.mutate(field) : undefined}
              layout={layout}
              errors={fieldErrors}
              presence={fieldPresence}
            />
            </TranslatableErrorsContext.Provider>
            </ItemLanguageContext.Provider>
            </CoEditBoundary>
          )}
          {tab === 'translation' && draft && targetLocale && (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <label className="text-xs text-muted-foreground" htmlFor="tm-target-locale">
                  Target locale
                </label>
                <select
                  id="tm-target-locale"
                  value={targetLocale}
                  onChange={(e) => setTargetLocale(e.target.value)}
                  className="rounded-md border bg-background px-2 py-1 font-mono text-xs"
                >
                  {locales
                    .filter((l) => l !== sourceLocale)
                    .map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                </select>
                <label className="ms-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={splitDefault}
                    onChange={(e) => {
                      writeSplitViewDefault(collection, e.target.checked);
                      setSplitDefault(e.target.checked);
                    }}
                  />
                  {languagesT('editor.splitDefault')}
                </label>
              </div>
              <TranslationMode
                fields={editable}
                draft={draft}
                onChange={setDraft}
                sourceLocale={sourceLocale}
                targetLocale={targetLocale}
                readOnly={!canUpdate}
                onFieldEdited={(name) =>
                  setLearnFields((prev) => new Set(prev).add(name))
                }
              />
            </div>
          )}
          {tab === 'revisions' && (
            <RevisionsPanel
              collection={collection}
              itemId={id}
              onRevert={() => {
                // Wait for the refetch: re-hydrating from the cached (pre-restore)
                // item pins `baseVersion` one behind, and the editor then reports
                // its own restore as someone else's newer save.
                void queryClient
                  .invalidateQueries({ queryKey: ['item', collection, id] })
                  .then(() => setDraft(null));
              }}
            />
          )}
          {tab === 'versions' && <VersionPanel collection={collection} itemId={id} />}
          {tab === 'raw' && (
            <RawJsonPanel
              value={draft}
              onChange={setDraft}
            />
          )}
        </section>
        </FieldRevealContext.Provider>

        <aside className="rounded-lg border bg-muted/20 p-3">
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">Tabs</h2>
          <ul className="space-y-1 text-sm">
            <TabButton current={tab} value="fields" onClick={setTab}>Fields</TabButton>
            {hasTranslatableFields && (
              <TabButton current={tab} value="translation" onClick={setTab}>Translation</TabButton>
            )}
            <TabButton current={tab} value="revisions" onClick={setTab}>Revisions</TabButton>
            <TabButton current={tab} value="versions" onClick={setTab}>Versions</TabButton>
            <TabButton current={tab} value="raw" onClick={setTab}>Raw JSON</TabButton>
          </ul>
          {/* Draft review (Jev J08): suggestions only. Apply edits the draft;
              saving and publishing stay with the buttons above. Shown only
              while this collection is in the assisted pilot (J09). */}
          {reviewMode === 'assisted' && (
            <div className="mt-4 border-t pt-3">
              <DraftReviewPanel
                collection={collection}
                itemId={id}
                values={draft}
                savedValues={(itemQuery.data.data ?? {}) as Record<string, unknown>}
                fields={editable}
                writeAction="update"
                perms={perms}
                pinnedFields={pinsQuery.data ?? []}
                onApply={(field, value) => setDraft((prev) => ({ ...(prev ?? {}), [field]: value }))}
                onViewed={reviewSession.markViewed}
              />
            </div>
          )}
          <dl className="mt-4 space-y-1 border-t pt-3 text-xs text-muted-foreground">
            <Meta label="Status" value={itemQuery.data.status} />
            <Meta label="Sort" value={String(itemQuery.data.sort ?? 0)} />
            {itemQuery.data.editorialState ? (
              <Meta label="Editorial" value={itemQuery.data.editorialState} />
            ) : null}
            <Meta label="Updated" value={new Date(itemQuery.data.updatedAt).toLocaleString()} />
            <Meta label="Created" value={new Date(itemQuery.data.createdAt).toLocaleString()} />
            <PublicationInfo item={itemQuery.data} />
          </dl>
          {/* Content scheduling (Req 10.1). Empty = unset; the Delivery API
              only serves items inside the current Publish_Window. */}
          <div className="mt-4 space-y-2 border-t pt-3">
            <h2 className="text-xs font-semibold uppercase text-muted-foreground">Scheduling</h2>
            {itemQuery.data.publishBlockedReason === 'EDITORIAL_GATE_REQUIRED' && (
              <p role="alert" className="text-xs text-destructive">
                The publish time has passed, but this item is not approved yet. It is published once a reviewer approves it.
              </p>
            )}
            <label className="block text-xs text-muted-foreground">
              Publish at
              <input
                type="datetime-local"
                className="mt-1 w-full rounded border px-2 py-1 text-sm"
                value={publishAt ?? ''}
                disabled={!canUpdate}
                onChange={(e) => setPublishAt(e.target.value || null)}
              />
            </label>
            <label className="block text-xs text-muted-foreground">
              Unpublish at
              <input
                type="datetime-local"
                className="mt-1 w-full rounded border px-2 py-1 text-sm"
                value={unpublishAt ?? ''}
                disabled={!canUpdate}
                onChange={(e) => setUnpublishAt(e.target.value || null)}
              />
            </label>
          </div>
        </aside>
      </div>
        );
        if (!previewOpen || !previewTemplate) return editorBody;
        return (
          <PreviewSplit
            editor={editorBody}
            preview={
              <PreviewPane
                collection={collection}
                itemId={id}
                template={previewTemplate}
                draft={draft}
                savedMarker={String(itemQuery.data.updatedAt)}
                locale={previewLocale}
                languages={siteLanguages.filter((l) => l.enabled)}
                onLocaleChange={setPickedPreviewLocale}
                onFocusField={focusField}
                onClose={() => setPreviewOpen(false)}
              />
            }
          />
        );
      })()}
    </div>
  );
}


const NO_SESSIONS: never[] = [];
const noopField = (_field: string | null) => {};

/** ISO timestamp → `datetime-local` input value (local time), or '' when unset. */
/** Synthesized `VALIDATION` error for a client-side required failure. */
export function requiredError(missing: Record<string, string>) {
  const message = Object.entries(missing)
    .map(([field, msg]) => `${field}: ${msg}`)
    .join('; ');
  return Object.assign(new Error(message), { body: { errors: [{ code: 'VALIDATION', message }] } });
}

function isoToLocalInput(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `datetime-local` value → ISO string, or null when empty. */
function localInputToIso(local: string | null): string | null {
  if (!local) return null;
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function TabButton({
  current,
  value,
  onClick,
  children,
}: {
  current: Tab;
  value: Tab;
  onClick: (tab: Tab) => void;
  children: React.ReactNode;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onClick(value)}
        className={cn(
          'w-full rounded-md px-2 py-1 text-start',
          current === value ? 'bg-background font-medium shadow-sm' : 'hover:bg-background/60',
        )}
      >
        {children}
      </button>
    </li>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt>{label}</dt>
      <dd className="text-foreground/80">{value}</dd>
    </div>
  );
}

/**
 * Renders one editor per field by dispatching to the Interface registry
 * (`resolveInterface`). Each interface owns its own value transform; here we
 * just track the current cell value and patch the parent draft on change.
 *
 * Phase C: fields without `update` permission render disabled (read-only) so
 * the user sees them but cannot mutate them. Fields without `read` are
 * filtered upstream in `editable`, so they never reach here.
 */
export function FieldsTab({
  fields,
  value,
  onChange,
  collection,
  perms,
  pinnedFields,
  onReleasePin,
  writeAction = 'update',
  layout = null,
  errors = {},
  presence,
}: {
  fields: FieldResource[];
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  collection: string;
  perms: PermissionHelpers;
  /** Law Zero: fields locked against agent writes by a human edit. */
  pinnedFields: string[];
  /** Present when the user may release pins; absent renders the badge only. */
  onReleasePin?: (field: string) => void;
  /** Field permission that makes a cell writable; `create` on the new-item form. */
  writeAction?: Extract<PermissionAction, 'create' | 'update'>;
  /** Collection form layout (#750); null renders the classic flat form. */
  layout?: FormLayout | null;
  /** Field key → validation message (inline + tab error badges). */
  errors?: Readonly<Record<string, string>>;
  /** Live field focus / soft locks from co-editors (#685); absent = off. */
  presence?: FieldPresenceApi;
}) {
  // resolveInterface reads the extension registry during render.
  useExtensionUpdates();
  // `#field=<name>` deep links from the release validation summary (#692).
  useFocusFieldFromHash(fields.length);
  // Fields edited through a shared document (#854): they merge, so the #685
  // soft lock neither blocks them nor is taken for them.
  const coEditedFields = useCoEdit()?.fields;
  if (fields.length === 0) {
    return <p className="text-sm text-muted-foreground">No editable fields.</p>;
  }

  // Group fields (interface `group-*`) act as containers; their `name` is the
  // key that child fields reference via `field.group`.
  const groupFieldNames = new Set(
    fields.filter((f) => f.interface?.startsWith('group-')).map((f) => f.name),
  );
  // Fields the form layout places render inside its tabs/groups, never also
  // in the default section or a legacy group container.
  const placed = new Set(placedFields(layout));
  const bySort = (a: FieldResource, b: FieldResource) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  const widthClass = (w?: FieldResource['width']) =>
    w === 'half' ? 'sm:col-span-1' : 'col-span-1 sm:col-span-2';

  const renderField = (f: FieldResource): React.ReactNode => {
    // Group container — render its children in a nested grid.
    if (f.interface?.startsWith('group-')) {
      const variant = f.interface.replace('group-', '') as GroupVariant;
      const children = fields.filter((c) => c.group === f.name && !placed.has(c.name)).sort(bySort);
      return (
        <div key={f.id} className="col-span-1 sm:col-span-2" data-field-anchor={f.name}>
          <GroupContainer variant={variant} field={f}>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">{children.map(renderField)}</div>
          </GroupContainer>
        </div>
      );
    }

    const Interface = resolveInterface(f);
    const cellValue = value?.[f.name];
    const permitted = perms.fieldAllowed(collection, writeAction, f.name);
    // Soft lock (#685): another editor is typing here, so the field is
    // read-only for us until they leave it or we take over.
    // A co-edited field is never locked: both editors type into it at once.
    const coEdited = coEditedFields?.has(f.name) === true;
    const lockHolder = coEdited ? null : presence?.lockedByOther(f.name) ?? null;
    const writable = permitted && !lockHolder;
    const pinned = pinnedFields.includes(f.name);
    const setCell = (next: unknown) => {
      if (!writable) return;
      onChange({ ...value, [f.name]: next });
    };
    const error = errors[f.name];
    const errorId = `field-error-${f.name}`;
    return (
      <div
        key={f.id}
        className={widthClass(f.width)}
        data-field={f.name}
        data-field-anchor={f.name}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onFocusCapture={presence ? () => presence.onFocus(f.name) : undefined}
        onBlurCapture={presence ? () => presence.onBlur(f.name) : undefined}
        onInputCapture={presence && writable && !coEdited ? () => presence.onEdit(f.name) : undefined}
        onChangeCapture={presence && writable && !coEdited ? () => presence.onEdit(f.name) : undefined}
      >
        <label className="mb-1 flex items-center gap-1 text-xs font-medium text-muted-foreground">
          <span title={f.label ? f.name : undefined}>{f.label || f.name}</span>
          <FieldFocusBadge info={presence?.info(f.name)} />
          {f.required && <span className="text-destructive">*</span>}
          <span className="text-[10px] uppercase">{f.interface || f.type}</span>
          {pinned && (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-sky-300 bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700"
              title="Pinned by a human edit — agents cannot overwrite this field."
            >
              <Pin className="h-3 w-3" /> Pinned
              {onReleasePin && (
                <button
                  type="button"
                  onClick={() => onReleasePin(f.name)}
                  className="ms-0.5 rounded-full px-1 hover:bg-sky-100"
                  aria-label={`Release pin on ${f.name}`}
                  title="Release pin — allow agents to write this field again."
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
            </span>
          )}
          {!permitted && (
            <span className="ms-auto inline-flex items-center gap-1 text-[10px] text-amber-700">
              <Lock className="h-3 w-3" /> read-only
            </span>
          )}
        </label>
        {lockHolder && presence && (
          <FieldLockNotice holder={lockHolder} onTakeOver={() => presence.onTakeOver(f.name)} />
        )}
        <div className={cn(!writable && 'pointer-events-none opacity-70')}>
          <RawToggle value={cellValue} onChange={setCell}>
            <Interface field={f} value={cellValue} onChange={setCell} />
          </RawToggle>
        </div>
        {error && (
          <p id={errorId} className="mt-1 text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  };

  // Top-level fields = everything not nested inside a group container.
  const topLevel = fields
    .filter((f) => !f.group || !groupFieldNames.has(f.group))
    .sort(bySort);

  if (!layout) {
    return <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">{topLevel.map(renderField)}</div>;
  }

  // Layout mode: unplaced fields keep the classic flat rendering in a default
  // section, then the layout's tabs / groups / dividers follow.
  const byName = new Map(fields.map((f) => [f.name, f]));
  const visibility = resolveFormVisibility(layout, value ?? {});
  const unplaced = topLevel.filter((f) => !placed.has(f.name));
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      {unplaced.map(renderField)}
      <LayoutNodes
        nodes={layout.nodes}
        ctx={{
          visibility,
          errors,
          renderField: (key) => {
            const f = byName.get(key);
            return f ? renderField(f) : null;
          },
        }}
      />
    </div>
  );
}
