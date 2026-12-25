import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Link } from '@tanstack/react-router';
import { ChevronDown, ChevronUp, Columns3, EyeOff, GripVertical, Lock, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/cn';
import { PINNED_COLUMN, moveColumn, toggleColumn } from './list-view';
import { useTableT } from './table-i18n';

export interface ColumnOption {
  key: string;
  label: string;
  group: 'system' | 'field' | 'relation';
}

export interface ColumnPickerProps {
  /** Shown columns, in order. */
  columns: string[];
  /** Every column the user may show (readable fields + system columns). */
  options: ColumnOption[];
  onChange: (next: string[]) => void;
  onReset: () => void;
  /** The shown columns are the defaults (reset has nothing to do). */
  isDefault: boolean;
  /** The user can add fields to the collection (link to Data model). */
  canManageSchema: boolean;
  collection: string;
}

/**
 * Column picker of the collection table (#1256 TB04): show, hide and reorder
 * columns by mouse (drag the grip) or keyboard (the grip with Space + arrows,
 * or the move buttons). Every list in it has a designed empty state
 * (AGENTS.md "No empty dropdowns").
 */
export function ColumnPicker({ columns, options, onChange, onReset, isDefault, canManageSchema, collection }: ColumnPickerProps) {
  const t = useTableT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const byKey = new Map(options.map((o) => [o.key, o]));
  const label = (key: string) => byKey.get(key)?.label ?? key;
  const hidden = options.filter((o) => !columns.includes(o.key));
  const hasFields = options.some((o) => o.group === 'field');

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    onChange(moveColumn(columns, String(active.id), columns.indexOf(String(over.id))));
  };

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn('inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs', open && 'bg-accent')}
      >
        <Columns3 className="h-3.5 w-3.5" />
        {t('columns.button')}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t('columns.title')}
          className="absolute end-0 z-20 mt-1 w-72 rounded-md border bg-popover p-2 text-xs text-popover-foreground shadow-md"
        >
          <p className="px-1 pb-1 font-medium text-muted-foreground">{t('columns.shown')}</p>
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext items={columns} strategy={verticalListSortingStrategy}>
              <ul className="space-y-0.5" data-testid="shown-columns">
                {columns.map((key, i) => (
                  <ShownRow
                    key={key}
                    id={key}
                    label={label(key)}
                    first={i === 0}
                    last={i === columns.length - 1}
                    onUp={() => onChange(moveColumn(columns, key, i - 1))}
                    onDown={() => onChange(moveColumn(columns, key, i + 1))}
                    onHide={() => onChange(toggleColumn(columns, key, false))}
                  />
                ))}
              </ul>
            </SortableContext>
          </DndContext>

          <p className="mt-2 border-t px-1 pb-1 pt-2 font-medium text-muted-foreground">{t('columns.add')}</p>
          {hidden.length > 0 && (
            <ul className="max-h-56 space-y-0.5 overflow-y-auto" data-testid="hidden-columns">
              {hidden.map((o) => (
                <li key={o.key}>
                  <button
                    type="button"
                    onClick={() => onChange(toggleColumn(columns, o.key, true))}
                    aria-label={t('columns.show', { label: o.label })}
                    className="flex w-full items-center gap-2 rounded px-1 py-1 text-start hover:bg-accent"
                  >
                    <Plus aria-hidden className="h-3 w-3 text-muted-foreground" />
                    <span className="truncate">{o.label}</span>
                    {o.group !== 'field' && (
                      <span className="ms-auto text-[10px] uppercase text-muted-foreground">
                        {t(o.group === 'system' ? 'columns.groupSystem' : 'columns.groupRelation')}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {/* A collection with no readable field still has system columns to
              add, so its notice shows next to them, not only once they are
              all shown (QA 2026-12-19 TB-05). */}
          {!hasFields ? (
            <div className="px-1 py-1 text-muted-foreground" data-testid="columns-empty">
              <p>{t('columns.noFields')}</p>
              {canManageSchema ? (
                <Link to="/data-model/$name" params={{ name: collection }} className="text-primary hover:underline">
                  {t('columns.addFields')}
                </Link>
              ) : (
                <p>{t('columns.askAdmin')}</p>
              )}
            </div>
          ) : hidden.length === 0 ? (
            <div className="px-1 py-1 text-muted-foreground" data-testid="columns-empty">
              <p>{t('columns.allShown')}</p>
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => {
              onReset();
            }}
            disabled={isDefault}
            className="mt-2 inline-flex w-full items-center gap-1 rounded border-t px-1 pt-2 text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RotateCcw aria-hidden className="h-3 w-3" />
            {t('columns.reset')}
          </button>
        </div>
      )}
    </div>
  );
}

function ShownRow({
  id,
  label,
  first,
  last,
  onUp,
  onDown,
  onHide,
}: {
  id: string;
  label: string;
  first: boolean;
  last: boolean;
  onUp: () => void;
  onDown: () => void;
  onHide: () => void;
}) {
  const t = useTableT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const pinned = id === PINNED_COLUMN;
  const iconBtn = 'rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent';
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn('flex items-center gap-1 rounded px-1 py-0.5', isDragging && 'bg-accent opacity-80')}
      data-column={id}
    >
      <button type="button" className={cn(iconBtn, 'cursor-grab')} aria-label={t('columns.drag', { label })} {...attributes} {...listeners}>
        <GripVertical aria-hidden className="h-3 w-3" />
      </button>
      <span className="flex-1 truncate">{label}</span>
      <button type="button" className={iconBtn} disabled={first} onClick={onUp} aria-label={t('columns.moveUp', { label })}>
        <ChevronUp aria-hidden className="h-3 w-3" />
      </button>
      <button type="button" className={iconBtn} disabled={last} onClick={onDown} aria-label={t('columns.moveDown', { label })}>
        <ChevronDown aria-hidden className="h-3 w-3" />
      </button>
      {pinned ? (
        <span title={t('columns.pinned')} className="p-0.5 text-muted-foreground">
          <Lock aria-hidden className="h-3 w-3" />
          <span className="sr-only">{t('columns.pinned')}</span>
        </span>
      ) : (
        <button type="button" className={iconBtn} onClick={onHide} aria-label={t('columns.hide', { label })}>
          <EyeOff aria-hidden className="h-3 w-3" />
        </button>
      )}
    </li>
  );
}
