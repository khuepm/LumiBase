import type { FormCreate } from '@lumibase/contracts/schemas';
import { useId } from 'react';
import { kindOf, type FormField } from './forms-api';
import type { FormsT } from './forms-i18n';

const control = 'w-full rounded-md border bg-background px-2 py-1 text-sm';

function Control({ field, id }: { field: FormField; id: string }) {
  const kind = kindOf(field);
  const choices = field.options.choices ?? [];
  if (kind === 'textarea') return <textarea id={id} rows={4} placeholder={field.options.placeholder} className={control} />;
  if (kind === 'dropdown') {
    return (
      <select id={id} className={control} defaultValue="" disabled={choices.length === 0}>
        <option value="">{choices.length === 0 ? 'No item' : ''}</option>
        {choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.text}
          </option>
        ))}
      </select>
    );
  }
  if (kind === 'radio' || kind === 'checkboxes') {
    return (
      <div className="space-y-1">
        {choices.map((c) => (
          <label key={c.value} className="flex items-center gap-2 text-sm">
            <input type={kind === 'radio' ? 'radio' : 'checkbox'} name={id} /> {c.text}
          </label>
        ))}
      </div>
    );
  }
  if (kind === 'boolean') return <input id={id} type="checkbox" />;
  const type = { email: 'email', url: 'url', integer: 'number', decimal: 'number', date: 'date', text: 'text' }[kind];
  return <input id={id} type={type} placeholder={field.options.placeholder} className={control} />;
}

/** How the form looks to a visitor, from the unsaved draft. Nothing is sent. */
export function FormPreview({ draft, t }: { draft: Pick<FormCreate, 'fields' | 'consent'>; t: FormsT }) {
  const base = useId();
  return (
    <section aria-label={t('build.preview')} className="space-y-3 rounded-lg border p-4">
      <header>
        <h3 className="text-sm font-medium">{t('build.preview')}</h3>
        <p className="text-xs text-muted-foreground">{t('build.previewNote')}</p>
      </header>
      {draft.fields.map((f, i) => {
        const id = `${base}-${i}`;
        const grouped = ['radio', 'checkboxes'].includes(kindOf(f));
        const label = (
          <>
            {f.label || f.name}
            {f.required ? <span className="text-destructive"> *</span> : null}
          </>
        );
        return (
          <div key={i} className="space-y-1 text-sm" role={grouped ? 'group' : undefined} aria-labelledby={grouped ? `${id}-label` : undefined}>
            {grouped ? (
              <span id={`${id}-label`} className="font-medium">
                {label}
              </span>
            ) : (
              <label htmlFor={id} className="font-medium">
                {label}
              </label>
            )}
            <Control field={f} id={id} />
            {f.note ? <p className="text-xs text-muted-foreground">{f.note}</p> : null}
          </div>
        );
      })}
      {draft.consent ? (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" />
          <span>
            {draft.consent.text}
            {draft.consent.required ? <span className="text-destructive"> *</span> : null}
          </span>
        </label>
      ) : null}
      <button type="button" className="rounded bg-primary px-3 py-1 text-sm text-primary-foreground">
        {t('build.send')}
      </button>
    </section>
  );
}
