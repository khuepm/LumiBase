import { FormCreateSchema, type FormCreate } from '@lumibase/contracts/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { FieldOptionControls } from '@/modules/data-model/field-option-controls';
import { FormPreview } from './form-preview';
import { deleteForm, listExcludedRecipients, FIELD_KINDS, isChoiceKind, kindOf, messageOf, newField, saveForm, setRule, withKind, type FieldKind, type FormField, type FormRow } from './forms-api';
import type { FormsT } from './forms-i18n';

const input = 'w-full rounded-md border bg-background px-2 py-1 text-sm disabled:opacity-60';
const ghost = 'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50';

function toDraft(form: FormRow): FormCreate {
  return {
    key: form.key,
    name: form.name,
    status: form.status,
    fields: form.fields,
    consent: form.consent ? { text: form.consent.text, url: form.consent.url, required: form.consent.required } : null,
    settings: form.settings,
  };
}

function Labelled({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-xs">
      <span className="font-medium">{label}</span>
      {children}
      {hint ? <span className="block text-[11px] text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

const lines = (value: string) => value.split('\n').map((x) => x.trim()).filter(Boolean);

export function FormBuilder({ form, canEdit, canDelete, onDeleted, t }: { form: FormRow; canEdit: boolean; canDelete: boolean; onDeleted: () => void; t: FormsT }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<FormCreate>(() => toDraft(form));
  const [notify, setNotify] = useState(() => form.settings.notifyEmails.join('\n'));
  const [origins, setOrigins] = useState(() => form.settings.allowedOrigins.join('\n'));
  const [dirty, setDirty] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  // Who on the saved list gets no email. Asked again after every save (the `forms` queries are invalidated).
  const excluded = useQuery({
    queryKey: ['forms', form.id, 'notify-excluded', form.settings.notifyEmails.join('\n')],
    queryFn: () => listExcludedRecipients(form.id),
    enabled: form.settings.notifyEmails.length > 0,
  });

  const change = (patch: Partial<FormCreate>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };
  const setting = (patch: Partial<FormCreate['settings']>) => change({ settings: { ...draft.settings, ...patch } });
  const setField = (index: number, next: FormField) => change({ fields: draft.fields.map((f, i) => (i === index ? next : f)) });
  const move = (index: number, by: -1 | 1) => {
    const fields = [...draft.fields];
    const [item] = fields.splice(index, 1);
    fields.splice(index + by, 0, item!);
    change({ fields });
  };

  const save = useMutation({
    mutationFn: (body: FormCreate) => saveForm(form.id, body),
    onSuccess: (saved) => {
      setDraft(toDraft(saved));
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['forms'] });
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteForm(form.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['forms'] });
      onDeleted();
    },
  });

  const submit = () => {
    const body = { ...draft, settings: { ...draft.settings, notifyEmails: lines(notify), allowedOrigins: lines(origins) } };
    const parsed = FormCreateSchema.safeParse(body);
    if (!parsed.success) {
      setProblems(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
      return;
    }
    setProblems([]);
    save.mutate(parsed.data);
  };
  const error = save.error ?? remove.error;
  const s = draft.settings;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <fieldset disabled={!canEdit} className="min-w-0 space-y-6">
        {!canEdit ? <p className="text-sm text-muted-foreground">{t('build.readOnly')}</p> : null}
        <div className="grid gap-3 sm:grid-cols-3">
          <Labelled label={t('name')}>
            <input className={input} value={draft.name} onChange={(e) => change({ name: e.target.value })} />
          </Labelled>
          <Labelled label={t('key')}>
            <input className={cn(input, 'font-mono')} value={draft.key} onChange={(e) => change({ key: e.target.value })} />
          </Labelled>
          <Labelled label={t('status.label')}>
            <select className={input} value={draft.status} onChange={(e) => change({ status: e.target.value as FormCreate['status'] })}>
              {(['draft', 'active', 'closed'] as const).map((v) => (
                <option key={v} value={v}>
                  {t(`status.${v}`)}
                </option>
              ))}
            </select>
          </Labelled>
        </div>

        <section className="space-y-3">
          <h3 className="text-sm font-medium">{t('build.fields')}</h3>
          {draft.fields.length === 0 ? <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{t('build.noFields')}</p> : null}
          <ol className="space-y-3">
            {draft.fields.map((f, i) => (
              <li key={i}>
                <FieldCard
                  field={f}
                  index={i}
                  last={i === draft.fields.length - 1}
                  onChange={(next) => setField(i, next)}
                  onMove={(by) => move(i, by)}
                  onRemove={() => change({ fields: draft.fields.filter((_, n) => n !== i) })}
                  t={t}
                />
              </li>
            ))}
          </ol>
          <button type="button" className={ghost} onClick={() => change({ fields: [...draft.fields, newField(draft.fields)] })}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> {t('build.addField')}
          </button>
        </section>

        <section className="space-y-3">
          <h3 className="text-sm font-medium">{t('build.consent')}</h3>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={draft.consent !== null} onChange={(e) => change({ consent: e.target.checked ? { text: '', url: null, required: true } : null })} />
            {t('build.askConsent')}
          </label>
          {draft.consent ? (
            <div className="space-y-3">
              <Labelled label={t('build.consentText')} hint={form.consent ? t('build.consentVersion', { version: form.consent.version }) : undefined}>
                <textarea rows={3} className={input} value={draft.consent.text} onChange={(e) => change({ consent: { ...draft.consent!, text: e.target.value } })} />
              </Labelled>
              <Labelled label={t('build.consentUrl')}>
                <input type="url" className={input} value={draft.consent.url ?? ''} onChange={(e) => change({ consent: { ...draft.consent!, url: e.target.value || null } })} />
              </Labelled>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.consent.required} onChange={(e) => change({ consent: { ...draft.consent!, required: e.target.checked } })} />
                {t('build.consentRequired')}
              </label>
            </div>
          ) : null}
        </section>

        <section className="space-y-3">
          <h3 className="text-sm font-medium">{t('build.after')}</h3>
          <Labelled label={t('build.success')}>
            <textarea rows={2} className={input} value={s.successMessage ?? ''} onChange={(e) => setting({ successMessage: e.target.value || null })} />
          </Labelled>
          <Labelled label={t('build.redirect')}>
            <input className={input} value={s.redirectUrl ?? ''} placeholder="/thanks" onChange={(e) => setting({ redirectUrl: e.target.value || null })} />
          </Labelled>
          <Labelled label={t('build.notify')} hint={t('build.notifyHint')}>
            <textarea
              rows={3}
              className={input}
              value={notify}
              onChange={(e) => {
                setNotify(e.target.value);
                setDirty(true);
              }}
            />
          </Labelled>
          {excluded.data && excluded.data.length > 0 ? (
            <div role="note" className="space-y-1 text-[11px] text-destructive">
              <p>{t('build.notifyExcluded')}</p>
              <ul className="list-disc ps-4">
                {excluded.data.map((address) => (
                  <li key={address} className="break-all">
                    {address}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        <section className="space-y-3">
          <h3 className="text-sm font-medium">{t('build.protection')}</h3>
          <div className="grid gap-3 sm:grid-cols-3">
            <Labelled label={t('build.spamAction')}>
              <select className={input} value={s.spamAction} onChange={(e) => setting({ spamAction: e.target.value as 'store' | 'drop' })}>
                <option value="store">{t('build.spamStore')}</option>
                <option value="drop">{t('build.spamDrop')}</option>
              </select>
            </Labelled>
            <Labelled label={t('build.minFill')}>
              <input type="number" min={0} max={300} className={input} value={s.minFillSeconds} onChange={(e) => setting({ minFillSeconds: e.target.valueAsNumber || 0 })} />
            </Labelled>
            <Labelled label={t('build.retention')}>
              <input type="number" min={1} max={3650} className={input} value={Number.isNaN(s.retentionDays) ? '' : s.retentionDays} onChange={(e) => setting({ retentionDays: e.target.valueAsNumber })} />
            </Labelled>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={s.requireChallenge} onChange={(e) => setting({ requireChallenge: e.target.checked })} />
            {t('build.challenge')}
          </label>
          <Labelled label={t('build.origins')}>
            <textarea
              rows={2}
              className={cn(input, 'font-mono')}
              value={origins}
              placeholder="https://www.example.com"
              onChange={(e) => {
                setOrigins(e.target.value);
                setDirty(true);
              }}
            />
          </Labelled>
        </section>

        {problems.length > 0 || error ? (
          <div role="alert" className="text-sm text-destructive">
            {problems.length > 0 ? (
              <ul>
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            ) : (
              messageOf(error, t('failed'))
            )}
          </div>
        ) : null}
        <div className="flex items-center gap-3">
          <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50" disabled={!dirty || save.isPending} onClick={submit}>
            {t('build.save')}
          </button>
          <span role="status" className="text-xs text-muted-foreground">
            {dirty ? t('build.unsaved') : save.isSuccess ? t('build.saved') : ''}
          </span>
        </div>
      </fieldset>
      <aside className="space-y-4 lg:sticky lg:top-4 lg:self-start">
        <FormPreview draft={draft} t={t} />
        {canDelete ? (
          <button
            type="button"
            className="text-sm text-destructive hover:underline"
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm(t('build.confirmDelete'))) remove.mutate();
            }}
          >
            {t('build.delete')}
          </button>
        ) : null}
      </aside>
    </div>
  );
}

interface FieldCardProps {
  field: FormField;
  index: number;
  last: boolean;
  onChange: (next: FormField) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
  t: FormsT;
}

function FieldCard({ field, index, last, onChange, onMove, onRemove, t }: FieldCardProps) {
  const kind = kindOf(field);
  const name = field.label || field.name;
  const isNumber = kind === 'integer' || kind === 'decimal';
  const isText = kind === 'text' || kind === 'textarea';
  const ruleValue = (rule: string) => field.validation.rules.find((r) => r.rule === rule)?.options ?? '';
  const choices = field.options.choices ?? [];
  const setChoices = (next: typeof choices) => onChange({ ...field, options: { ...field.options, choices: next } });
  const numberRule = (rule: 'min' | 'max') => (
    <Labelled label={t(`build.${rule}`)}>
      <input
        type="number"
        className={input}
        value={ruleValue(rule)}
        onChange={(e) => onChange(setRule(field, rule, Number.isNaN(e.target.valueAsNumber) ? undefined : e.target.valueAsNumber))}
      />
    </Labelled>
  );

  return (
    <div role="group" aria-label={t('build.question', { index: index + 1 })} className="space-y-3 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-medium">{name}</span>
        <div className="flex gap-1">
          <button type="button" className={ghost} aria-label={t('build.up', { name })} disabled={index === 0} onClick={() => onMove(-1)}>
            <ArrowUp className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button type="button" className={ghost} aria-label={t('build.down', { name })} disabled={last} onClick={() => onMove(1)}>
            <ArrowDown className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button type="button" className={cn(ghost, 'text-destructive')} onClick={onRemove}>
            <Trash2 className="h-3.5 w-3.5" aria-hidden /> {t('build.remove')}
          </button>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Labelled label={t('build.label')}>
          <input className={input} value={field.label} onChange={(e) => onChange({ ...field, label: e.target.value })} />
        </Labelled>
        <Labelled label={t('build.fieldName')}>
          <input className={cn(input, 'font-mono')} value={field.name} onChange={(e) => onChange({ ...field, name: e.target.value })} />
        </Labelled>
        <Labelled label={t('build.kind')}>
          <select className={input} value={kind} onChange={(e) => onChange(withKind(field, e.target.value as FieldKind))}>
            {FIELD_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`kinds.${k}`)}
              </option>
            ))}
          </select>
        </Labelled>
        <Labelled label={t('build.classification')} hint={kind === 'email' ? t('build.emailIsPersonal') : undefined}>
          <select className={input} value={field.classification} onChange={(e) => onChange({ ...field, classification: e.target.value as FormField['classification'] })}>
            {(['none', 'internal', 'pii', 'phi'] as const)
              .filter((c) => kind !== 'email' || c === 'pii' || c === 'phi')
              .map((c) => (
                <option key={c} value={c}>
                  {t(`classification.${c}`)}
                </option>
              ))}
          </select>
        </Labelled>
        <Labelled label={t('build.note')}>
          <input className={input} value={field.note ?? ''} onChange={(e) => onChange({ ...field, note: e.target.value || null })} />
        </Labelled>
        {['text', 'email', 'url', 'textarea', 'integer', 'decimal'].includes(kind) ? (
          <Labelled label={t('build.placeholder')}>
            <input className={input} value={field.options.placeholder ?? ''} onChange={(e) => onChange({ ...field, options: { ...field.options, placeholder: e.target.value || undefined } })} />
          </Labelled>
        ) : null}
        {isNumber ? numberRule('min') : null}
        {isNumber ? numberRule('max') : null}
        {isText ? (
          <Labelled label={t('build.pattern')}>
            <input className={cn(input, 'font-mono')} value={ruleValue('regex')} onChange={(e) => onChange(setRule(field, 'regex', e.target.value))} />
          </Labelled>
        ) : null}
      </div>
      {isText ? (
        <FieldOptionControls type={field.type} iface={field.interface} options={field.options} onChange={(next) => onChange({ ...field, options: next as FormField['options'] })} />
      ) : null}
      {isChoiceKind(kind) ? (
        <div className="space-y-2">
          <p className="text-xs font-medium">{t('build.choices')}</p>
          {choices.length === 0 ? <p className="text-xs text-muted-foreground">{t('build.noChoices')}</p> : null}
          {choices.map((c, i) => (
            <div key={i} className="flex gap-2">
              <input aria-label={t('build.choiceText', { index: i + 1 })} className={input} value={c.text} onChange={(e) => setChoices(choices.map((x, n) => (n === i ? { ...x, text: e.target.value } : x)))} />
              <input aria-label={t('build.choiceValue', { index: i + 1 })} className={cn(input, 'font-mono')} value={c.value} onChange={(e) => setChoices(choices.map((x, n) => (n === i ? { ...x, value: e.target.value } : x)))} />
              <button type="button" className={ghost} aria-label={t('build.removeChoice', { index: i + 1 })} onClick={() => setChoices(choices.filter((_, n) => n !== i))}>
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          ))}
          <button type="button" className={ghost} onClick={() => setChoices([...choices, { value: `choice_${choices.length + 1}`, text: '' }])}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> {t('build.addChoice')}
          </button>
        </div>
      ) : null}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={field.required} onChange={(e) => onChange({ ...field, required: e.target.checked })} />
        {t('build.required')}
      </label>
    </div>
  );
}
