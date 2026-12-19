import { Plus, X } from 'lucide-react';
import type { ItemFilter, ItemFilterOp } from '@lumibase/sdk';
import { OPS_BY_KIND, compileValue, opFor, type FilterFieldOption, type FilterKind } from './filter-types';
import { useTableT } from './table-i18n';

export interface FilterCondition {
  /** Field name; structural columns (id, status, sort, ...) are also valid. */
  field: string;
  op: ItemFilterOp;
  value: string;
}

interface FilterBuilderProps {
  /** Fields the user may filter on (readable, filterable), with their kinds. */
  options: FilterFieldOption[];
  value: FilterCondition[];
  onChange: (next: FilterCondition[]) => void;
}

const control = 'rounded-md border bg-background px-2 py-1 text-xs';

/** `YYYY-MM-DDTHH:mm` (what a datetime-local input shows) for an ISO instant. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ValueInput({
  option,
  condition,
  onValue,
}: {
  option: FilterFieldOption | undefined;
  condition: FilterCondition;
  onValue: (v: string) => void;
}) {
  const t = useTableT();
  const kind = option?.kind ?? 'text';
  const list = condition.op === '_in' || condition.op === '_nin';
  const label = t('filters.value');
  if (kind === 'boolean') {
    return (
      <select aria-label={label} value={condition.value} onChange={(e) => onValue(e.target.value)} className={control}>
        <option value="" disabled>
          {t('filters.choose')}
        </option>
        <option value="true">{t('filters.true')}</option>
        <option value="false">{t('filters.false')}</option>
      </select>
    );
  }
  if (kind === 'choice' && !list && option?.choices?.length) {
    return (
      <select aria-label={label} value={condition.value} onChange={(e) => onValue(e.target.value)} className={control}>
        <option value="" disabled>
          {t('filters.choose')}
        </option>
        {option.choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
    );
  }
  if (kind === 'date' && !list) {
    return <input type="date" aria-label={label} value={condition.value} onChange={(e) => onValue(e.target.value)} className={control} />;
  }
  if (kind === 'datetime' && !list) {
    return (
      <input
        type="datetime-local"
        aria-label={label}
        value={toLocalInput(condition.value)}
        onChange={(e) => {
          const d = new Date(e.target.value);
          onValue(Number.isNaN(d.getTime()) ? '' : d.toISOString());
        }}
        className={control}
      />
    );
  }
  return (
    <input
      type={kind === 'number' && !list ? 'number' : 'text'}
      inputMode={kind === 'number' ? 'decimal' : undefined}
      aria-label={label}
      value={condition.value}
      onChange={(e) => onValue(e.target.value)}
      placeholder={list ? t('filters.listPlaceholder') : 'value'}
      className={`min-w-[10rem] flex-1 ${control}`}
    />
  );
}

/**
 * AND-only filter builder (#1256 TB05). Each row maps to a single
 * `{ <field>: { <op>: <value> } }` clause; operators and the value input
 * follow the field's type. Only the `options` given are offered.
 */
export function FilterBuilder({ options, value, onChange }: FilterBuilderProps) {
  const t = useTableT();
  const byName = new Map(options.map((o) => [o.name, o]));

  const update = (idx: number, patch: Partial<FilterCondition>) => {
    onChange(value.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const remove = (idx: number) => {
    onChange(value.filter((_, i) => i !== idx));
  };

  const add = () => {
    const first = options[0];
    if (!first) return;
    onChange([...value, { field: first.name, op: OPS_BY_KIND[first.kind][0]!, value: '' }]);
  };

  return (
    <div className="space-y-2">
      {value.map((c, idx) => {
        const option = byName.get(c.field);
        const kind = option?.kind ?? 'text';
        const isNullOp = c.op === '_null' || c.op === '_nnull';
        const ops = OPS_BY_KIND[kind].includes(c.op) ? OPS_BY_KIND[kind] : [...OPS_BY_KIND[kind], c.op];
        return (
          <div key={idx} className="flex flex-wrap items-center gap-2" data-testid="filter-row">
            <select
              aria-label={t('filters.field')}
              value={c.field}
              onChange={(e) => {
                const next = byName.get(e.target.value);
                const nextKind = next?.kind ?? 'text';
                const op = opFor(nextKind, c.op);
                update(idx, { field: e.target.value, op, value: nextKind === kind ? c.value : '' });
              }}
              className={control}
            >
              {!option && <option value={c.field}>{c.field}</option>}
              {options.map((o) => (
                <option key={o.name} value={o.name}>{o.label}</option>
              ))}
            </select>
            <select
              aria-label={t('filters.operator')}
              value={c.op}
              onChange={(e) => update(idx, { op: e.target.value as ItemFilterOp })}
              className={control}
            >
              {ops.map((o) => (
                <option key={o} value={o}>{t(`filters.ops.${kind === 'date' || kind === 'datetime' ? `date${o}` : o}`)}</option>
              ))}
            </select>
            {!isNullOp && <ValueInput option={option} condition={c} onValue={(v) => update(idx, { value: v })} />}
            <button
              type="button"
              onClick={() => remove(idx)}
              className="rounded-md p-1 text-muted-foreground hover:bg-accent"
              aria-label={t('filters.remove')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
      {options.length > 0 ? (
        <button
          type="button"
          onClick={add}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
        >
          <Plus className="h-3 w-3" />
          {t('filters.add')}
        </button>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="filters-empty">{t('filters.noFields')}</p>
      )}
    </div>
  );
}

/**
 * Compile UI conditions into the SDK's `ItemFilter` payload. With `kinds`
 * (field name → filter kind) each value is sent as the type its field
 * expects; without it, `_gt`…`_lte` values that parse as numbers are sent as
 * numbers (the historical behaviour). Incomplete rows are skipped.
 */
export function compileFilter(rows: FilterCondition[], kinds?: ReadonlyMap<string, FilterKind>): ItemFilter | undefined {
  const clauses: ItemFilter[] = [];
  for (const row of rows) {
    if (!row.field) continue;
    if (row.op === '_null' || row.op === '_nnull') {
      clauses.push({ [row.field]: { [row.op]: true } as never });
      continue;
    }
    if (row.value === '' || row.value === undefined) continue;
    const kind = kinds?.get(row.field);
    let parsed: unknown;
    if (kind) {
      parsed = compileValue(kind, row.op, row.value);
      if (parsed === undefined) continue;
    } else if (row.op === '_in' || row.op === '_nin') {
      parsed = row.value.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (['_gt', '_gte', '_lt', '_lte'].includes(row.op)) {
      const n = Number(row.value);
      parsed = Number.isNaN(n) ? row.value : n;
    } else {
      parsed = row.value;
    }
    clauses.push({ [row.field]: { [row.op]: parsed } as never });
  }
  if (!clauses.length) return undefined;
  if (clauses.length === 1) return clauses[0];
  return { _and: clauses };
}
