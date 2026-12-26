import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ArrowDown, ArrowUp, Bookmark, ChevronLeft, ChevronRight, ClipboardCheck, Code2, Download, Filter, GripVertical, ListTree, Upload, Lock, Plus, RefreshCw, Search, Table2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { FieldResource, SiteLanguageResource } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import { SortButton } from '@/components/data-table/sortable-header';
import { usePermissions } from '@/lib/use-permissions';
import { useRealtimeSubscription } from '@/hooks/use-realtime';
import { deleteBookmark, getEffectivePreset, saveUserView, updateBookmark, viewDiffers, type ScopedViewPreset, type ViewState } from '@/modules/presets/api';
import { BookmarkSwitcher } from '@/modules/presets/bookmark-switcher';
import { SaveBookmarkDialog } from '@/modules/presets/save-bookmark-dialog';
import { BulkRawEditor } from './bulk-raw-editor';
import { ExportDialog } from './export-dialog';
import { ImportDialog } from './import-dialog';
import { resolveDisplay } from './displays/registry';
import { RelationDisplay } from './displays/relation';
import { readDisplayOptions } from './displays/types';
import {
  TO_MANY_SHOWN,
  expandedMany,
  expandedOne,
  relationDeep,
  relationSources,
  splitRelationKey,
  toManyCount,
  type RelationSource,
} from './relation-columns';
import { FilterBuilder, compileFilter, type FilterCondition } from './filter-builder';
import { andFilters, filterFieldOptions, filterKindOf, isFilterableField, pruneFilter, searchFilter, searchableFields, syncFilterColumns } from './filter-types';
import { MapLayout, geopointFields } from './geo/map-layout';
import { ListLayoutToggle, type ListLayout } from './geo/list-layout-toggle';
import { CollectionTreeView } from './tree-view';
import { reorderTargetFor, type ReorderTarget } from './manual-order';
import { readListSearch, rememberListSearch, writeListSearch } from './list-url-state';
import { ColumnPicker, type ColumnOption } from './column-picker';
import { useTableT } from './table-i18n';
import { completenessTone, languageCompleteness } from './item-language';
import { allTranslatableFields } from './translatable-fields';
import { useSiteLanguages } from './use-site-locales';
import {
  SYSTEM_COLUMNS,
  TRANSLATIONS_COLUMN,
  ariaSort,
  defaultColumns,
  columnFieldName,
  defaultSort,
  effectiveColumns,
  fieldColumnKey,
  isColumnField,
  isSortableField,
  isSystemColumn,
  layoutFor,
  moveColumn,
  nextSort,
  resolveSavedView,
  usableFieldCheck,
  writeTableLayout,
  type SavedViewInput,
  type SortState,
  type TableLayoutV1,
} from './list-view';
import { useSingletonRedirect, wantsListView } from './singleton-redirect';
import { BulkDuplicateButton } from './item-publication';

const PAGE_SIZE = 25;

/**
 * Content module: tabular items list for a single collection.
 * Wires filter builder + column-header sort + offset paginate against the
 * Phase B `/api/v1/items/:collection` endpoints via the typed SDK.
 */
export function ItemsListPage() {
  const { collection } = useParams({ strict: false }) as { collection: string };
  const client = getApiClient();
  const perms = usePermissions();
  const tt = useTableT();

  // List state lives in the URL too (#694): Back from an item returns to the
  // same page, sort and filters. Read once on mount; written back below.
  const navigate = useNavigate();
  const search = useSearch({ strict: false });
  const [fromUrl] = useState(() => readListSearch(search));
  const urlHasState = useRef(Object.keys(fromUrl).length > 0);
  const [filters, setFilters] = useState<FilterCondition[]>(fromUrl.filters ?? []);
  const [showFilters, setShowFilters] = useState((fromUrl.filters?.length ?? 0) > 0);
  // "Modified since publish" (#687): published-once items edited since.
  const [modifiedOnly, setModifiedOnly] = useState(fromUrl.modifiedOnly ?? false);
  const [sort, setSort] = useState<SortState>(fromUrl.sort ?? { field: 'updated_at', dir: 'desc' });
  const [page, setPage] = useState(fromUrl.page ?? 0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showBulk, setShowBulk] = useState(false);
  const [liveMode, setLiveMode] = useState(false);
  const [activeBookmarkId, setActiveBookmarkId] = useState<string | null>(null);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [layout, setLayout] = useState<ListLayout>('table');
  const queryClient = useQueryClient();

  useRealtimeSubscription(collection, () => {
    if (liveMode) {
      queryClient.invalidateQueries({ queryKey: ['items', collection] });
    }
  });

  const fieldsQuery = useQuery({
    queryKey: ['fields', collection],
    queryFn: async () => (await client.schema.listFields(collection)).data,
  });

  // Hierarchical collections (#749): `meta.tree.enabled` offers a tree view,
  // which is the default for such collections.
  const collectionQuery = useQuery({
    queryKey: ['collection', collection],
    queryFn: async () => (await client.schema.getCollection(collection)).data,
  });
  const treeEnabled =
    (collectionQuery.data?.meta as { tree?: { enabled?: unknown } } | undefined)?.tree?.enabled === true;
  const [viewMode, setViewMode] = useState<'tree' | 'table'>('tree');
  // Manual ordering (#690): `meta.manualSort` collections list by `sort` and
  // rows can be dragged while that order is shown.
  const manualSort =
    (collectionQuery.data?.meta as { manualSort?: unknown } | undefined)?.manualSort === true;
  const showTree = treeEnabled && viewMode === 'tree';

  const fields = fieldsQuery.data ?? [];
  // Only fields the principal can read are offered as columns (the server
  // strips the rest anyway; hiding them here keeps headers and sorts from
  // promising data we cannot show).
  const readableFields: FieldResource[] = useMemo(
    () => fields.filter((f) => perms.fieldAllowed(collection, 'read', f.name)),
    [fields, perms, collection],
  );
  const fieldByName = useMemo(() => new Map(readableFields.map((f) => [f.name, f])), [readableFields]);
  // Translation completeness column (#1362): only where there is something to
  // compare, i.e. a readable translatable field and more than one enabled language.
  const { languages: siteLanguages } = useSiteLanguages();
  const translationBadges = useMemo(() => {
    const enabled = siteLanguages.filter((language) => language.enabled);
    return allTranslatableFields(readableFields).length > 0 && enabled.length > 1
      ? { fields: readableFields, languages: enabled }
      : null;
  }, [siteLanguages, readableFields]);

  // Every item has a system publication status. A collection that also has its
  // own `status` field would show two columns with the same header, so the
  // system one is named for what it is.
  // A field *labelled* "Status" (e.g. `workflow_status`) reads the same in the
  // uppercase header, so the label counts too.
  const hasStatusField = useMemo(
    () => fields.some((f) => f.name === 'status' || f.label?.trim().toLowerCase() === 'status'),
    [fields],
  );

  // ── Search and filters (#1256 TB05) ──────────────────────────────────────
  // The builder offers readable, filterable fields with operators and inputs
  // that fit their type. The search box is one more condition ANDed with the
  // filters (see `searchFilter`), so the one list query keeps sort, paging,
  // exact totals and the server's field guard; it is not part of saved views.
  const filterOptions = useMemo(
    () => filterFieldOptions(readableFields, hasStatusField ? tt('columns.system.publication') : tt('columns.system.status')),
    [readableFields, hasStatusField, tt],
  );
  const filterKinds = useMemo(() => new Map(filterOptions.map((o) => [o.name, o.kind])), [filterOptions]);
  const searchFields = useMemo(() => searchableFields(readableFields), [readableFields]);
  const [searchInput, setSearchInput] = useState(fromUrl.search ?? '');
  const [searchText, setSearchText] = useState(fromUrl.search ?? '');
  useEffect(() => {
    if (searchInput === searchText) return;
    const timer = setTimeout(() => {
      setSearchText(searchInput);
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, searchText]);

  // A saved filter the builder cannot show (`_or`, nesting) still filters the
  // list as stored, until the user edits the builder or clears it.
  const [opaqueFilter, setOpaqueFilter] = useState<Record<string, unknown> | null>(null);
  /** The filter a saved view stores (builder rows, or the opaque saved one). */
  const viewFilter = useMemo(
    () => (opaqueFilter as ReturnType<typeof compileFilter>) ?? compileFilter(filters, filterKinds),
    [filters, opaqueFilter, filterKinds],
  );
  /** What the list is queried with: the view's filter AND the search. */
  const filterPayload = useMemo(
    () => andFilters(viewFilter, searchFilter(searchText, searchFields)),
    [viewFilter, searchText, searchFields],
  );
  // Column layout of the saved view (`layoutOptions.table`); null = default columns.
  const [tableLayout, setTableLayout] = useState<TableLayoutV1 | null>(null);

  // ── Effective preset (presets-inheritance, #1256 TB01) ──────────────────────
  // Apply the effective default view (user > role-chain > global) once it and
  // the field list are known, then debounce-persist the user's default — only
  // after the user changed the view themselves. Opening a list, a shared URL
  // or a bookmark never writes a saved view.
  const appliedRef = useRef(false);
  const userTouchedRef = useRef(false);
  /** The stored default as this list would send it back (the "no change" state). */
  const baselineRef = useRef<ViewState>({});
  /** Stored `layoutOptions`, so keys this list does not own are written back. */
  const storedOptionsRef = useRef<Record<string, unknown>>({});
  /** Id of the user's own default preset, once known: later saves update it. */
  const ownDefaultIdRef = useRef<string | null>(null);
  const effectiveQuery = useQuery({
    queryKey: ['preset-effective', collection],
    queryFn: () => getEffectivePreset(collection),
  });

  const fieldsReady = fieldsQuery.data !== undefined && !perms.isLoading;
  const resolveView = (p: SavedViewInput) =>
    resolveSavedView(
      p,
      usableFieldCheck(
        (fieldsQuery.data ?? [])
          .filter((f) => perms.fieldAllowed(collection, 'read', f.name))
          .map((f) => f.name),
      ),
    );
  const asRecord = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

  /** Show a saved view. Never marks the view as changed by the user. */
  const applyView = (p: SavedViewInput | null) => {
    const v = resolveView(p ?? {});
    setSort(v.sort ?? defaultSort(manualSort));
    setFilters(v.filters);
    setOpaqueFilter(v.filterUnsupported ? asRecord(p?.filter) : null);
    if (v.filters.length > 0 || v.filterUnsupported) setShowFilters(true);
    setTableLayout(v.layout);
    setPage(0);
    userTouchedRef.current = false;
  };

  /** Record what is stored as the user's starting point for "did it change?". */
  const rememberStored = (p: ScopedViewPreset | null) => {
    ownDefaultIdRef.current = p?.sourceScope === 'user' ? p.id : null;
    storedOptionsRef.current = asRecord(p?.layoutOptions);
    const v = resolveView(p ?? {});
    baselineRef.current = {
      layoutQuery: v.sort ? { sort: v.sort } : {},
      filter: v.filterUnsupported ? asRecord(p?.filter) : (compileFilter(v.filters, filterKinds) ?? {}),
      layoutOptions: writeTableLayout(storedOptionsRef.current, v.layout),
    };
  };

  useEffect(() => {
    if (appliedRef.current || effectiveQuery.data === undefined || !fieldsReady) return;
    appliedRef.current = true;
    const p = effectiveQuery.data;
    rememberStored(p);
    // A view carried in the URL (Back, shared link) wins over the saved default.
    if (p && !urlHasState.current) applyView(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveQuery.data, fieldsReady]);

  // Mirror the list state into the URL (replace, so Back skips the tweaks).
  useEffect(() => {
    const next = writeListSearch({ page, sort, filters, modifiedOnly, search: searchText });
    const current = (search ?? {}) as Record<string, unknown>;
    const rest = Object.fromEntries(
      Object.entries(current).filter(([k]) => !['page', 'sort', 'f', 'modified', 'q'].includes(k)),
    );
    const merged = { ...rest, ...next };
    rememberListSearch(collection, next);
    if (JSON.stringify(merged) === JSON.stringify(current)) return;
    void navigate({ to: '.', search: merged as never, replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, sort, filters, modifiedOnly, searchText]);

  // The view as it would be stored (default view or bookmark).
  const currentView = useMemo<ViewState>(
    () => ({
      layoutQuery: { sort },
      filter: (viewFilter as Record<string, unknown> | undefined) ?? {},
      layoutOptions: writeTableLayout(storedOptionsRef.current, tableLayout),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sort, viewFilter, tableLayout],
  );

  // Debounced save of the user's DEFAULT view when the user moved it away from
  // what is stored. Skipped while a named bookmark is active (that's a
  // transient view, not the user's default).
  useEffect(() => {
    if (!appliedRef.current || !userTouchedRef.current || activeBookmarkId !== null) return;
    if (!viewDiffers(currentView, baselineRef.current)) return;
    const view = currentView;
    const timer = setTimeout(() => {
      const id = ownDefaultIdRef.current;
      // Update the user's own default in place; only the first save creates it.
      const saved = id ? updateBookmark(id, view) : saveUserView({ collection, ...view });
      void saved
        .then((row) => {
          if (row?.id) ownDefaultIdRef.current = row.id;
          baselineRef.current = view;
        })
        .catch(() => {});
    }, 800);
    return () => clearTimeout(timer);
  }, [currentView, collection, activeBookmarkId]);

  /** A change made by the user (as opposed to a view being applied). */
  const touch = () => {
    userTouchedRef.current = true;
  };

  // "Reset to default": drop the user's own default preset(s), then show the
  // view that is effective without them (role/global, or the built-in one).
  const resetToDefault = async () => {
    setActiveBookmarkId(null);
    let next = effectiveQuery.data ?? null;
    // Older Studio builds stored one row per change; remove every one of them.
    for (let i = 0; i < 25 && next?.sourceScope === 'user'; i += 1) {
      await deleteBookmark(next.id).catch(() => {});
      next = (await effectiveQuery.refetch()).data ?? null;
    }
    rememberStored(next);
    applyView(next);
    void queryClient.invalidateQueries({ queryKey: ['preset-bookmarks', collection] });
  };

  const canRead = perms.can(collection, 'read');
  const canUpdate = perms.can(collection, 'update');
  const canCreate = perms.can(collection, 'create');

  const filterableFields = readableFields;

  // ── Relation columns (#1256 TB06) ────────────────────────────────────────
  // Offered through relations whose related collection the user can read
  // (and, for m2o, whose foreign-key field they can read), with that
  // collection's readable fields. Values come with the list request (`deep`).
  const relationsQuery = useQuery({
    queryKey: ['relations'],
    queryFn: async () => (await client.schema.listRelations()).data,
    enabled: fieldsReady && !showTree,
    staleTime: 60_000,
  });
  const relationSourcesList = useMemo(
    () =>
      relationSources(collection, relationsQuery.data ?? []).filter(
        (s) =>
          perms.can(s.related, 'read') &&
          (s.many ? perms.fieldAllowed(collection, 'read', s.base) : fieldByName.has(s.base)),
      ),
    [relationsQuery.data, collection, perms, fieldByName],
  );
  const relatedCollections = useMemo(
    () => [...new Set(relationSourcesList.map((s) => s.related))],
    [relationSourcesList],
  );
  const relatedFieldQueries = useQueries({
    queries: relatedCollections.map((name) => ({
      queryKey: ['fields', name],
      queryFn: async () => (await client.schema.listFields(name)).data,
      staleTime: 60_000,
    })),
  });
  const relatedFields = useMemo(() => {
    const out = new Map<string, FieldResource[]>();
    relatedCollections.forEach((name, i) => {
      const list = relatedFieldQueries[i]?.data ?? [];
      out.set(
        name,
        list.filter((f) => isColumnField(f) && perms.fieldAllowed(name, 'read', f.name)),
      );
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relatedCollections, perms, ...relatedFieldQueries.map((q) => q.data)]);
  const sourceByBase = useMemo(() => new Map(relationSourcesList.map((s) => [s.base, s])), [relationSourcesList]);
  /** Field of a relation column (`author.name` → the related `name` field). */
  // Filters through an m2o relation (TB07): the related collection's readable,
  // filterable fields, checked again by the API's guard.
  const allFilterOptions = useMemo(
    () => [
      ...filterOptions,
      ...relationSourcesList
        .filter((s) => !s.many)
        .flatMap((s) => {
          const baseLabel = fieldByName.get(s.base)?.label || s.base;
          return (relatedFields.get(s.related) ?? [])
            .filter(isFilterableField)
            .map((f) => ({ name: `${s.base}.${f.name}`, label: `${baseLabel} › ${f.label || f.name}`, ...filterKindOf(f) }));
        }),
    ],
    [filterOptions, relationSourcesList, relatedFields, fieldByName],
  );
  const relationColumn = (key: string): { source: RelationSource; field: FieldResource } | null => {
    const parts = splitRelationKey(key);
    if (!parts) return null;
    const source = sourceByBase.get(parts.base);
    const field = source ? relatedFields.get(source.related)?.find((f) => f.name === parts.field) : undefined;
    return source && field ? { source, field } : null;
  };

  // ── Columns (#1256 TB04) ─────────────────────────────────────────────────
  // The saved layout picks and orders columns; without one the table shows
  // id, status, the first five visible fields and updated.
  const systemLabel = (key: string) =>
    key === 'status' && hasStatusField ? tt('columns.system.publication') : tt(`columns.system.${key}`);
  const columnOptions: ColumnOption[] = useMemo(
    () => [
      ...SYSTEM_COLUMNS.map((key) => ({ key, label: systemLabel(key), group: 'system' as const })),
      ...(translationBadges ? [{ key: TRANSLATIONS_COLUMN, label: tt('columns.system.translations'), group: 'system' as const }] : []),
      ...readableFields
        .filter(isColumnField)
        .map((f) => ({ key: fieldColumnKey(f.name), label: f.label || f.name, group: 'field' as const })),
      ...relationSourcesList.flatMap((s) => {
        const baseLabel = fieldByName.get(s.base)?.label || s.base;
        return (relatedFields.get(s.related) ?? []).map((f) => ({
          key: `${s.base}.${f.name}`,
          label: `${baseLabel} › ${f.label || f.name}`,
          group: 'relation' as const,
        }));
      }),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [readableFields, hasStatusField, tt, relationSourcesList, relatedFields, fieldByName, translationBadges],
  );
  const defaultCols = useMemo(
    () => defaultColumns(readableFields, { translations: translationBadges !== null }),
    [readableFields, translationBadges],
  );
  const columnKeys = useMemo(() => new Set(columnOptions.map((o) => o.key)), [columnOptions]);
  const columns = useMemo(
    () => effectiveColumns(tableLayout, columnKeys, defaultCols),
    [tableLayout, columnKeys, defaultCols],
  );
  const [filterAddedColumns, setFilterAddedColumns] = useState<string[]>([]);
  // An m2o field shown with the relation display reads its label from the
  // list request too, instead of one request per related item.
  const m2oDisplays = useMemo(() => {
    const out = new Map<string, string>();
    for (const key of columns) {
      const f = fieldByName.get(key);
      if (f && sourceByBase.has(key) && isRelationDisplay(f)) {
        out.set(key, readDisplayOptions<{ displayField?: string }>(f).displayField ?? 'id');
      }
    }
    return out;
  }, [columns, fieldByName, sourceByBase]);
  const deep = useMemo(() => relationDeep(columns, relationSourcesList, m2oDisplays), [columns, relationSourcesList, m2oDisplays]);
  const setColumns = (next: string[]) => {
    touch();
    // Editing the columns keeps them: a filter no longer takes its column away.
    setFilterAddedColumns([]);
    setTableLayout(layoutFor(next, defaultCols));
  };
  /** Builder change: adding a filter shows its column; removing it may hide it again (decision 3). */
  const changeFilters = (next: FilterCondition[]) => {
    const synced = syncFilterColumns(
      { columns, added: filterAddedColumns },
      filters.map((c) => c.field),
      next.map((c) => c.field),
      (key) => columnKeys.has(key),
    );
    if (synced.columns.length !== columns.length || synced.columns.some((c, i) => c !== columns[i])) {
      setTableLayout(layoutFor(synced.columns, defaultCols));
    }
    setFilterAddedColumns(synced.added);
    setOpaqueFilter(null);
    setFilters(next);
    setPage(0);
  };
  const headerSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const onHeaderDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    setColumns(moveColumn(columns, String(active.id), columns.indexOf(String(over.id))));
  };
  const labelField = readableFields.find((f) => !f.hidden && isColumnField(f))?.name;

  // "Map" layout is offered only when the collection has a geopoint field (#746),
  // and only in the table view (the tree view of #749 has no map).
  const hasGeo = geopointFields(filterableFields).length > 0 && !showTree;
  const showMap = hasGeo && layout === 'map';

  // A sort or filter through an m2o relation (TB07) the user can no longer use
  // — related collection or field unreadable, relation gone — is left out of
  // the request, so an old saved view still opens (AC10) instead of the API
  // guard refusing the list. Such keys wait for the relations to load.
  const m2oBases = useMemo(
    () => new Set(relationSources(collection, relationsQuery.data ?? []).filter((s) => !s.many).map((s) => s.base)),
    [collection, relationsQuery.data],
  );
  const relationsSettled = !relationsQuery.isLoading && relatedFieldQueries.every((q) => !q.isLoading);
  const relationFilterNames = useMemo(() => new Set(allFilterOptions.map((o) => o.name)), [allFilterOptions]);
  const throughRelation = (key: string) => key.includes('.') && m2oBases.has(key.split('.')[0]!);
  const querySort = useMemo<SortState>(() => {
    if (!throughRelation(sort.field)) return sort;
    const rel = relationColumn(sort.field);
    return rel && !rel.source.many && isSortableField(rel.field) ? sort : defaultSort(manualSort);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sort, m2oBases, relatedFields, relationSourcesList, manualSort]);
  const queryFilter = useMemo(
    () => pruneFilter(filterPayload, (key) => !throughRelation(key) || relationFilterNames.has(key)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filterPayload, m2oBases, relationFilterNames],
  );
  const usesDottedKey = sort.field.includes('.') || JSON.stringify(filterPayload ?? {}).includes('.');

  const itemsQuery = useQuery({
    queryKey: ['items', collection, queryFilter, querySort, page, modifiedOnly, deep],
    queryFn: () =>
      client.items(collection as never).list({
        ...(modifiedOnly ? { modifiedSincePublish: true } : {}),
        ...(deep ? { deep } : {}),
        filter: queryFilter,
        sort: [`${querySort.dir === 'desc' ? '-' : ''}${querySort.field}`],
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      }),
    // Wait for the collection so a tree collection does not also fetch the flat page.
    enabled:
      !perms.isLoading &&
      canRead &&
      !collectionQuery.isLoading &&
      !showTree &&
      (!usesDottedKey || relationsSettled) &&
      (collectionQuery.data?.singleton !== true || wantsListView(search)),
  });

  const total = itemsQuery.data?.meta?.total ?? 0;
  const rows = itemsQuery.data?.data ?? [];
  const manualMode = manualSort && canUpdate && sort.field === 'sort' && sort.dir === 'asc';
  useEffect(() => {
    // Open a manual-sort collection in its editor-defined order.
    if (manualSort && sort.field === 'updated_at') setSort({ field: 'sort', dir: 'asc' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manualSort]);
  // Manual order (#1256 TB03): the dropped row moves at once; a failed move
  // restores the previous order and says why.
  const itemsKey = ['items', collection, queryFilter, querySort, page, modifiedOnly, deep] as const;
  const [moveError, setMoveError] = useState<string | null>(null);
  type ItemsPage = { data: ListRow[]; meta?: unknown };
  const reorderMutation = useMutation({
    mutationFn: async ({ id, target }: { id: string; target: ReorderTarget; order: string[] }) =>
      client.items(collection as never).reorder(id, target),
    onMutate: async ({ order }) => {
      setMoveError(null);
      await queryClient.cancelQueries({ queryKey: itemsKey });
      const previous = queryClient.getQueryData<ItemsPage>(itemsKey);
      if (previous) {
        const byId = new Map(previous.data.map((r) => [r.id, r]));
        queryClient.setQueryData<ItemsPage>(itemsKey, {
          ...previous,
          data: order.map((id) => byId.get(id)).filter((r): r is ListRow => r !== undefined),
        });
      }
      return { previous };
    },
    onError: (err, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(itemsKey, context.previous);
      setMoveError(err instanceof Error && err.message ? err.message : String(err));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['items', collection] }),
  });
  const moveRow = (activeId: string, overId: string) => {
    if (!manualMode || reorderMutation.isPending) return;
    const ids = rows.map((r) => r.id);
    const target = reorderTargetFor(ids, activeId, overId);
    if (!target) return;
    reorderMutation.mutate({ id: activeId, target, order: arrayMove(ids, ids.indexOf(activeId), ids.indexOf(overId)) });
  };
  const rowSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onRowDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) moveRow(String(active.id), String(over.id));
  };
  /** Alt+Arrow on a handle moves its row one place without a drag. */
  const onHandleKey = (e: KeyboardEvent, id: string) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return false;
    e.preventDefault();
    const i = rows.findIndex((r) => r.id === id);
    const neighbour = rows[e.key === 'ArrowUp' ? i - 1 : i + 1];
    if (neighbour) moveRow(id, neighbour.id);
    return true;
  };
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const singletonRedirect = useSingletonRedirect(
    collection,
    collectionQuery.data?.singleton,
    canRead,
    wantsListView(search),
  );

  // Header click: ascending → descending → the collection's default order.
  const toggleSort = (field: string) => {
    touch();
    setPage(0);
    setSort((prev) => nextSort(prev, field, defaultSort(manualSort)));
  };

  if (singletonRedirect) {
    return <p className="text-sm text-muted-foreground">Opening {collection}…</p>;
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs uppercase text-muted-foreground">
            <Link to="/" className="hover:underline">Content</Link>
            <span className="mx-1">/</span>
            <span>{collection}</span>
          </p>
          <h1 className="text-2xl font-semibold">{collection}</h1>
        </div>
        <div className="flex items-center gap-2">
          {treeEnabled && (
            <div className="inline-flex rounded-md border" role="group" aria-label="View">
              <button
                type="button"
                aria-pressed={viewMode === 'tree'}
                onClick={() => setViewMode('tree')}
                className={cn('inline-flex items-center gap-1 px-2 py-1 text-xs', viewMode === 'tree' && 'bg-accent')}
              >
                <ListTree className="h-3.5 w-3.5" />
                Tree
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'table'}
                onClick={() => setViewMode('table')}
                className={cn('inline-flex items-center gap-1 border-s px-2 py-1 text-xs', viewMode === 'table' && 'bg-accent')}
              >
                <Table2 className="h-3.5 w-3.5" />
                Table
              </button>
            </div>
          )}
          <Link
            to="/content/$collection/reviews"
            params={{ collection }}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted"
          >
            <ClipboardCheck className="h-3.5 w-3.5" />
            Reviews
          </Link>
          {canCreate && (
            <Link
              to="/content/$collection/$id"
              params={{ collection, id: 'new' }}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              New item
            </Link>
          )}
          {hasGeo && <ListLayoutToggle value={layout} onChange={setLayout} />}
          {/* Live Mode Toggle */}
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground me-2 cursor-pointer">
            <input
              type="checkbox"
              checked={liveMode}
              onChange={(e) => setLiveMode(e.target.checked)}
              className="accent-primary"
            />
            Live Mode
          </label>

          {/* Preset / bookmark switcher (presets-inheritance) */}
          <div className="flex items-center gap-1">
            <BookmarkSwitcher
              collection={collection}
              activeBookmarkId={activeBookmarkId}
              onSelectDefault={() => {
                setActiveBookmarkId(null);
                applyView(effectiveQuery.data ?? null);
              }}
              onSelectBookmark={(b) => {
                setActiveBookmarkId(b.id);
                applyView(b);
              }}
              onResetToDefault={() => void resetToDefault()}
            />
            <button
              type="button"
              title="Save current view as bookmark"
              onClick={() => setSaveDialogOpen(true)}
              className="rounded-md border px-2 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Bookmark className="h-3.5 w-3.5" />
            </button>
          </div>

          {!showTree && (
            <ColumnPicker
              columns={columns}
              options={columnOptions}
              onChange={setColumns}
              onReset={() => {
                touch();
                setTableLayout(null);
              }}
              isDefault={tableLayout === null}
              canManageSchema={perms.isAdmin}
              collection={collection}
            />
          )}
          {!showTree && (
            <div className="relative">
              <Search aria-hidden className="pointer-events-none absolute start-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                role="searchbox"
                aria-label={tt('filters.search')}
                title={searchFields.length > 0 ? tt('filters.searchHint') : tt('filters.noSearchFields')}
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setSearchText(searchInput);
                    setPage(0);
                  }
                }}
                placeholder={tt('filters.searchPlaceholder', { collection })}
                maxLength={200}
                className="w-48 rounded-md border bg-background py-1 pe-6 ps-7 text-xs"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput('');
                    setSearchText('');
                    setPage(0);
                  }}
                  aria-label={tt('filters.clearSearch')}
                  className="absolute end-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X aria-hidden className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => setShowFilters((v) => !v)}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs',
              showFilters && 'bg-accent',
            )}
          >
            <Filter className="h-3.5 w-3.5" />
            {tt('filters.button')} {(filters.length > 0 || opaqueFilter) && <span className="text-primary">({filters.length || 1})</span>}
          </button>
          <button
            type="button"
            aria-pressed={modifiedOnly}
            onClick={() => {
              setModifiedOnly((v) => !v);
              setPage(0);
            }}
            title="Only items edited since they were last published"
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs',
              modifiedOnly && 'bg-accent',
            )}
          >
            Modified since publish
          </button>
          {selected.size > 0 && (
            <button
              type="button"
              onClick={() => canUpdate && setShowBulk(true)}
              disabled={!canUpdate}
              title={canUpdate ? undefined : 'You do not have update permission on this collection.'}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs',
                canUpdate
                  ? 'border-primary bg-primary/5 text-primary'
                  : 'cursor-not-allowed border-muted-foreground/20 text-muted-foreground',
              )}
            >
              {canUpdate ? <Code2 className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
              Edit raw ({selected.size})
            </button>
          )}
          {selected.size > 0 && (
            <BulkDuplicateButton
              collection={collection}
              ids={[...selected]}
              canCreate={canCreate}
              onDone={(r) => {
                // Keep the selection (and the failure note) when a copy failed.
                if (r.failed.length === 0) setSelected(new Set());
              }}
            />
          )}
          <button
            type="button"
            onClick={() => setExportOpen(true)}
            disabled={!canRead || !fieldsQuery.data}
            title={canRead ? 'Export as CSV or JSON' : 'You do not have read permission on this collection.'}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            Export
          </button>
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            disabled={!canCreate}
            title={canCreate ? 'Import a CSV or JSON file' : 'You do not have create permission on this collection.'}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Upload className="h-3.5 w-3.5" />
            Import
          </button>
          <button
            type="button"
            onClick={() => itemsQuery.refetch()}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', itemsQuery.isFetching && 'animate-spin')} />
            Refresh
          </button>
        </div>
      </header>

      {showFilters && (
        <div className="rounded-lg border bg-muted/20 p-3">
          <FilterBuilder
            options={allFilterOptions}
            value={filters}
            onChange={(next) => {
              touch();
              changeFilters(next);
            }}
          />
          {opaqueFilter && (
            <p className="mt-2 text-xs text-muted-foreground" data-testid="opaque-filter-note">
              This view has an advanced filter that cannot be edited here; it is still applied.{' '}
              <button
                type="button"
                className="underline hover:text-foreground"
                onClick={() => {
                  touch();
                  setOpaqueFilter(null);
                  setPage(0);
                }}
              >
                Remove it
              </button>
            </p>
          )}
        </div>
      )}

      {!perms.isLoading && !canRead && (
        <div className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          <Lock className="h-4 w-4" />
          You do not have <code className="mx-1 rounded bg-background px-1 text-xs">read</code>
          permission on this collection.
        </div>
      )}

      {itemsQuery.error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Failed to load items.
        </div>
      )}

      {moveError && (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {tt('manualOrder.error', { message: moveError })}
        </div>
      )}
      {reorderMutation.isPending && (
        <p role="status" className="sr-only">
          {tt('manualOrder.moving')}
        </p>
      )}

      {showTree && canRead && (
        <CollectionTreeView
          collection={collection}
          labelField={labelField}
          canCreate={canCreate}
          canUpdate={canUpdate}
        />
      )}

      {showMap && (
        <MapLayout collection={collection} fields={filterableFields} filter={filterPayload} enabled={!perms.isLoading && canRead} />
      )}

      {!showTree && (
        <>
          <div className={cn('overflow-hidden rounded-lg border', showMap && 'hidden')}>
            <table className="w-full text-sm">
              <thead className="bg-muted/40 text-start text-xs uppercase text-muted-foreground">
                <DndContext
                  sensors={headerSensors}
                  collisionDetection={closestCenter}
                  onDragEnd={onHeaderDragEnd}
                  accessibility={{ container: typeof document === 'undefined' ? undefined : document.body }}
                >
                <SortableContext items={columns} strategy={horizontalListSortingStrategy}>
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) rows.forEach((r) => next.add(r.id));
                        else rows.forEach((r) => next.delete(r.id));
                        setSelected(next);
                      }}
                    />
                  </th>
                  {manualSort && (
                    <OrderTh
                      label={tt('manualOrder.header')}
                      hint={!canUpdate ? tt('manualOrder.noPermission') : manualMode ? undefined : tt('manualOrder.sortHint')}
                      sort={sort}
                      onSort={toggleSort}
                    />
                  )}
                  {columns.map((key) => {
                    const system = isSystemColumn(key);
                    const f = system ? undefined : fieldByName.get(columnFieldName(key));
                    // No sort control where the order would mean nothing
                    // (JSON, rich text, geopoint, encrypted), nor on a field
                    // named `status`: the API resolves that sort key to the
                    // system column.
                    // Through an m2o relation the API sorts too (TB07); a to-many column never sorts.
                    const rel = system || f ? null : relationColumn(key);
                    const sortable =
                      system || (f !== undefined && isSortableField(f)) || (rel !== null && !rel.source.many && isSortableField(rel.field));
                    const label = system
                      ? systemLabel(key)
                      : (f?.label || columnOptions.find((o) => o.key === key)?.label || columnFieldName(key));
                    return (
                      <ColumnTh
                        key={key}
                        id={key}
                        label={label}
                        dragLabel={tt('columns.drag', { label })}
                        sort={sortable ? sort : null}
                        onSort={toggleSort}
                      />
                    );
                  })}
                </tr>
                </SortableContext>
                </DndContext>
              </thead>
              <DndContext
                sensors={rowSensors}
                collisionDetection={closestCenter}
                onDragEnd={onRowDragEnd}
                accessibility={{
                  container: typeof document === 'undefined' ? undefined : document.body,
                  screenReaderInstructions: { draggable: tt('manualOrder.instructions') },
                }}
              >
              <SortableContext items={rows.map((r) => r.id)} strategy={verticalListSortingStrategy}>
              <tbody>
                {itemsQuery.isLoading && (
                  <tr><td colSpan={columns.length + (manualSort ? 2 : 1)} className="px-4 py-6 text-center text-muted-foreground">Loading…</td></tr>
                )}
                {!itemsQuery.isLoading && rows.length === 0 && (
                  <tr><td colSpan={columns.length + (manualSort ? 2 : 1)} className="px-4 py-6 text-center text-muted-foreground">No items match.</td></tr>
                )}
                {rows.map((row) => (
                  <SortableRow key={row.id} id={row.id} disabled={!manualMode}>
                    {(handle) => (
                      <>
                        <td className="px-3 py-2">
                          <input
                            type="checkbox"
                            checked={selected.has(row.id)}
                            onChange={(e) => {
                              const next = new Set(selected);
                              if (e.target.checked) next.add(row.id);
                              else next.delete(row.id);
                              setSelected(next);
                            }}
                          />
                        </td>
                        {manualSort && (
                          <td className="w-8 px-1 py-2 text-center">
                            {manualMode && (
                              <button
                                type="button"
                                {...handle.attributes}
                                {...handle.listeners}
                                onKeyDown={(e) => {
                                  if (!onHandleKey(e, row.id)) handle.listeners?.onKeyDown?.(e);
                                }}
                                aria-label={tt('manualOrder.handle', { label: row.id.slice(0, 8) })}
                                className="cursor-grab rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                data-testid="row-handle"
                              >
                                <GripVertical aria-hidden className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </td>
                        )}
                        {columns.map((key) => (
                          <Cell
                            key={key}
                            column={key}
                            row={row}
                            field={isSystemColumn(key) ? undefined : fieldByName.get(columnFieldName(key))}
                            relation={relationColumn(key)}
                            source={sourceByBase.get(key)}
                            collection={collection}
                            translations={translationBadges}
                          />
                        ))}
                      </>
                    )}
                  </SortableRow>
                ))}
              </tbody>
              </SortableContext>
              </DndContext>
            </table>
          </div>

          <footer className={cn('flex items-center justify-between text-xs text-muted-foreground', showMap && 'hidden')}>
            <span>
              {rows.length > 0
                ? `Showing ${page * PAGE_SIZE + 1}-${page * PAGE_SIZE + rows.length} of ${total}`
                : `0 of ${total}`}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={page === 0}
                className="rounded-md border px-2 py-1 disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span>{page + 1} / {totalPages}</span>
              <button
                type="button"
                onClick={() => setPage((p) => p + 1)}
                disabled={page + 1 >= totalPages}
                className="rounded-md border px-2 py-1 disabled:opacity-40"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </footer>
        </>
      )}

      {showBulk && (
        <BulkRawEditor
          collection={collection}
          ids={Array.from(selected)}
          onClose={() => setShowBulk(false)}
          onSaved={() => {
            setShowBulk(false);
            setSelected(new Set());
            itemsQuery.refetch();
          }}
        />
      )}

      {importOpen && <ImportDialog collection={collection} onClose={() => setImportOpen(false)} />}

      {exportOpen && fieldsQuery.data && (
        <ExportDialog
          collection={collection}
          fields={fieldsQuery.data}
          filter={filterPayload}
          onClose={() => setExportOpen(false)}
        />
      )}

      {saveDialogOpen && (
        <SaveBookmarkDialog
          collection={collection}
          view={currentView}
          canManageShared={perms.isAdmin}
          onClose={() => setSaveDialogOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * A column header: drag the grip to move the column (pointer only; keyboard
 * users move columns in the column picker), click the label to sort (#1256
 * TB02/TB04). `sort: null` renders a header without a sort control.
 */
function ColumnTh({
  id,
  label,
  dragLabel,
  sort,
  onSort,
}: {
  id: string;
  label: string;
  dragLabel: string;
  sort: SortState | null;
  onSort: (field: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <th
      ref={setNodeRef}
      scope="col"
      aria-sort={sort ? ariaSort(sort, id) : undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('group/col relative px-4 py-2 font-medium', isDragging && 'z-10 bg-muted')}
      data-column={id}
    >
      <span className="inline-flex items-center gap-0.5">
        <span
          {...attributes}
          {...listeners}
          role={undefined}
          tabIndex={-1}
          aria-hidden
          title={dragLabel}
          className="-ms-3 cursor-grab text-muted-foreground opacity-0 transition-opacity group-hover/col:opacity-60"
        >
          <GripVertical className="h-3 w-3" />
        </span>
        {sort ? (
          <SortButton field={id} sort={sort} onSort={onSort}>
            {label}
          </SortButton>
        ) : (
          label
        )}
      </span>
    </th>
  );
}

/** Header of the manual-order column (#1256 TB03): selects `sort` ascending. */
function OrderTh({
  label,
  hint,
  sort,
  onSort,
}: {
  label: string;
  hint?: string;
  sort: SortState;
  onSort: (field: string) => void;
}) {
  const active = sort.field === 'sort';
  return (
    <th scope="col" aria-sort={ariaSort(sort, 'sort')} className="w-8 px-1 py-2 font-medium" data-column="sort">
      <button
        type="button"
        onClick={() => onSort('sort')}
        title={hint}
        className={cn(
          'inline-flex items-center gap-0.5 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          active && 'text-foreground',
        )}
      >
        <span className="sr-only">{label}</span>
        <GripVertical aria-hidden className="h-3 w-3" />
        {active &&
          (sort.dir === 'asc' ? (
            <ArrowUp aria-hidden className="h-3 w-3" data-sort-icon="asc" />
          ) : (
            <ArrowDown aria-hidden className="h-3 w-3" data-sort-icon="desc" />
          ))}
      </button>
    </th>
  );
}

type RowHandle = Pick<ReturnType<typeof useSortable>, 'attributes' | 'listeners'>;

/** A table row that can be dragged by its handle while the manual order is shown. */
function SortableRow({ id, disabled, children }: { id: string; disabled: boolean; children: (handle: RowHandle) => ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  return (
    <tr
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('border-t hover:bg-muted/20', isDragging && 'relative z-10 bg-muted/60')}
      data-testid={disabled ? undefined : 'sortable-row'}
      data-row={id}
    >
      {children({ attributes, listeners })}
    </tr>
  );
}

interface ListRow {
  id: string;
  status: string;
  createdAt?: string;
  updatedAt: string;
  data?: Record<string, unknown> | null;
}

function Cell({
  column,
  row,
  field,
  relation,
  source,
  collection,
  translations,
}: {
  column: string;
  row: ListRow;
  field: FieldResource | undefined;
  /** Set for a relation column (`author.name`). */
  relation?: { source: RelationSource; field: FieldResource } | null;
  /** Set when `field` is the base of a relation (its expanded item may be in the row). */
  source?: RelationSource;
  collection: string;
  /** Fields and enabled languages for the completeness column; `null` when it is not offered. */
  translations?: TranslationBadgeContext | null;
}): ReactNode {
  if (column === TRANSLATIONS_COLUMN) return <TranslationsCell row={row} collection={collection} context={translations ?? null} />;
  if (relation) return <RelationCell row={row} {...relation} />;
  switch (column) {
    case 'id':
      return (
        <td className="px-4 py-2 font-mono text-xs">
          <Link to="/content/$collection/$id" params={{ collection, id: row.id }} className="text-primary hover:underline">
            {row.id.slice(0, 8)}…
          </Link>
        </td>
      );
    case 'status':
      return <td className="px-4 py-2"><StatusBadge status={row.status} /></td>;
    case 'created_at':
    case 'updated_at': {
      const at = column === 'created_at' ? row.createdAt : row.updatedAt;
      return <td className="px-4 py-2 text-xs text-muted-foreground">{at ? new Date(at).toLocaleString() : ''}</td>;
    }
    default: {
      if (!field) return <td className="px-4 py-2" />;
      const Display = resolveDisplay(field);
      let value = row.data?.[field.name];
      const expanded = source && !source.many ? expandedOne(row.data, source) : undefined;
      // The relation display takes the expanded item as is; any other
      // display keeps the foreign key (the expansion may have replaced it).
      if (expanded) value = isRelationDisplay(field) ? expanded : (source!.alias === field.name ? expanded.id : value);
      return (
        <td className="px-4 py-2 text-muted-foreground">
          <Display field={field} value={value} row={row.data ?? undefined} />
        </td>
      );
    }
  }
}

interface TranslationBadgeContext {
  fields: FieldResource[];
  languages: SiteLanguageResource[];
}

/** Badges shown before the rest collapse into "+N". */
const TRANSLATION_BADGES_SHOWN = 4;

/**
 * Completeness badges (#1362): per enabled language, the share of the item's
 * readable translatable fields that have a value, with the same figures and
 * colours as the Translations matrix. Each opens the item on that language.
 */
function TranslationsCell({ row, collection, context }: { row: ListRow; collection: string; context: TranslationBadgeContext | null }) {
  const tt = useTableT();
  if (!context) return <td className="px-4 py-2" />;
  const all = context.languages.map((language) => ({ language, pct: languageCompleteness(context.fields, row.data, language.code) ?? 0 }));
  const shown = all.slice(0, TRANSLATION_BADGES_SHOWN);
  const hidden = all.slice(TRANSLATION_BADGES_SHOWN);
  return (
    <td className="px-4 py-2">
      <span className="inline-flex flex-wrap items-center gap-1">
        {shown.map(({ language, pct }) => (
          <Link
            key={language.code}
            to="/content/$collection/$id"
            params={{ collection, id: row.id }}
            search={{ locale: language.code }}
            aria-label={tt('columns.translationsBadge', { language: language.name, pct })}
            title={tt('columns.translationsBadge', { language: language.name, pct })}
            className={cn('rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums hover:bg-muted/70', completenessTone(pct))}
          >
            <span className="uppercase">{language.code}</span> {pct}%
          </Link>
        ))}
        {hidden.length > 0 && (
          <span
            className="text-[10px] text-muted-foreground"
            title={hidden.map(({ language, pct }) => tt('columns.translationsBadge', { language: language.name, pct })).join('\n')}
          >
            {tt('columns.translationsMore', { count: hidden.length })}
          </span>
        )}
      </span>
    </td>
  );
}

/** Whether a field's list cell uses the relation display (by display key or interface). */
function isRelationDisplay(field: FieldResource): boolean {
  return resolveDisplay(field) === RelationDisplay;
}

/** A field of a related item: one value (m2o) or a short list with a count (to-many). */
function RelationCell({ row, source, field }: { row: ListRow; source: RelationSource; field: FieldResource }) {
  const Display = resolveDisplay(field);
  if (!source.many) {
    const item = expandedOne(row.data, source);
    return (
      <td className="px-4 py-2 text-muted-foreground">
        {item ? <Display field={field} value={item[field.name]} row={item} /> : <span>—</span>}
      </td>
    );
  }
  const items = expandedMany(row.data, source);
  return (
    <td className="px-4 py-2 text-muted-foreground">
      {items.length === 0 ? (
        <span>—</span>
      ) : (
        <span className="inline-flex flex-wrap items-center gap-1">
          {items.slice(0, TO_MANY_SHOWN).map((item, i) => (
            <span key={typeof item.id === 'string' ? item.id : i} className="rounded bg-muted px-1">
              <Display field={field} value={item[field.name]} row={item} />
            </span>
          ))}
          <span className="text-[10px] text-muted-foreground" data-testid="to-many-count">
            ({toManyCount(items.length)})
          </span>
        </span>
      )}
    </td>
  );
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === 'published'
      ? 'bg-emerald-100 text-emerald-700'
      : status === 'archived'
        ? 'bg-amber-100 text-amber-700'
        : 'bg-muted text-muted-foreground';
  return (
    <span className={cn('rounded px-1.5 py-0.5 text-[10px] uppercase', tone)}>
      {status}
    </span>
  );
}

