import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ChevronDown, ExternalLink, Plus, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { getActiveSite } from '@/lib/api';
import { cn } from '@/lib/cn';
import { createPipeline, dataSyncKeys } from './api';
import { createFieldErrors, requestErrorKey } from './api-error';
import { useDataSyncT } from './data-sync-i18n';
import {
  CDC_CONNECTOR_TYPES,
  FIELD_STEP,
  SYNC_MODES,
  emptyPipelineForm,
  errorsForStep,
  firstInvalidField,
  requiresIntermediaryConnection,
  safeConnectionLabel,
  toCreatePayload,
  usesSyncSchedule,
  validatePipelineForm,
  validateSyncInterval,
  type PipelineFormErrors,
  type PipelineFormField,
  type PipelineFormValues,
  type SyncMode,
} from './pipeline-form';
import { describeUpdates, formatInterval, setupGuideUrl } from './presentation';
import { recommendApproach } from './recommender';
import { DataSyncScreen, primaryButton, secondaryButton, useUiLanguage } from './shared';
import type { CdcConnectorType } from './types';

type Step = 1 | 2 | 3;
const STEP_NAMES = { 1: 'data', 2: 'destination', 3: 'review' } as const;

type SetField = <K extends PipelineFormField>(key: K, value: PipelineFormValues[K]) => void;

class SiteChangedError extends Error {}

/**
 * A new sync starts on the engine that needs no extra infrastructure. It is a
 * visible default — the review names it — and applies to new syncs only.
 */
const newSyncForm = (): PipelineFormValues => ({
  ...emptyPipelineForm(),
  connectorType: 'materialized_engine',
});

const inputClass = (invalid: boolean) =>
  cn('w-full rounded-md border bg-background px-3 py-2 text-sm', invalid && 'border-destructive');

/** A double-click on "Continue" must not also press the button that replaces it. */
const ignoreRepeatClick = (e: MouseEvent) => {
  if (e.detail > 1) e.preventDefault();
};

/**
 * Settings → Data sync → Set up: Data → Destination → Review (#1254; ClickHouse
 * CDC Req 6.2, 6.3, 6.7).
 *
 * Values live in component state only: connection strings never reach the URL
 * or browser storage. Errors are kept apart from values, so a failed step or a
 * rejected save never clears what was typed.
 */
export function CdcPipelineWizardPage() {
  return <DataSyncScreen>{(siteId) => <SyncWizard siteId={siteId} />}</DataSyncScreen>;
}

function SyncWizard({ siteId }: { siteId: string }) {
  const t = useDataSyncT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>(1);
  const [values, setValues] = useState(newSyncForm);
  const [errors, setErrors] = useState<PipelineFormErrors>({});
  const submitting = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // What to focus after the next render: a field, or the new step's heading.
  const [focus, setFocus] = useState<{ target: PipelineFormField | 'heading' } | null>(null);

  useEffect(() => {
    if (!focus) return;
    if (focus.target === 'heading') headingRef.current?.focus();
    else formRef.current?.querySelector<HTMLElement>(`[data-field="${focus.target}"]`)?.focus();
  }, [focus]);

  const create = useMutation({
    mutationFn: async () => {
      // The request carries the site active when it is sent.
      if (getActiveSite() !== siteId) throw new SiteChangedError();
      return createPipeline(toCreatePayload(values));
    },
    onSuccess: (sync) => {
      void queryClient.invalidateQueries({ queryKey: dataSyncKeys.list(siteId) });
      void navigate({ to: '/settings/data-sync/$id', params: { id: sync.id } });
    },
    onError: (error) => {
      const rejected = createFieldErrors(error);
      const field = firstInvalidField(rejected);
      if (field) showErrors(rejected, field);
    },
    onSettled: () => {
      submitting.current = false;
    },
  });

  const setField: SetField = (key, value) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const { [key]: _cleared, ...rest } = prev;
      return rest;
    });
  };

  function showErrors(next: PipelineFormErrors, field: PipelineFormField) {
    setErrors(next);
    setStep(FIELD_STEP[field]);
    setFocus({ target: field });
  }

  function goTo(next: Step) {
    setStep(next);
    setFocus({ target: 'heading' });
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting.current) return;
    const all = validatePipelineForm(values).errors;
    const relevant = step === 3 ? all : errorsForStep(all, step);
    const field = firstInvalidField(relevant);
    if (field) return showErrors(relevant, field);
    setErrors({});
    if (step !== 3) return goTo((step + 1) as Step);
    submitting.current = true;
    create.mutate();
  }

  const stepName = t(`wizard.steps.${STEP_NAMES[step]}`);
  const formError =
    create.error && Object.keys(createFieldErrors(create.error)).length === 0
      ? create.error instanceof SiteChangedError
        ? t('wizard.siteChanged')
        : `${t('wizard.serverFailed')} ${t(requestErrorKey(create.error))}`
      : null;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">{t('wizard.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('direction')}</p>
      </header>

      <ol aria-label={t('wizard.progress')} className="grid grid-cols-3 gap-2">
        {([1, 2, 3] as const).map((s) => (
          <li key={s} aria-current={s === step ? 'step' : undefined} className="space-y-1">
            <span className={cn('block h-1 rounded', s <= step ? 'bg-primary' : 'bg-muted')} />
            <span className={cn('block text-xs sm:text-sm', s === step ? 'font-medium' : 'text-muted-foreground')}>
              {s}. {t(`wizard.steps.${STEP_NAMES[s]}`)}
            </span>
          </li>
        ))}
      </ol>

      <div className="grid items-start gap-6 lg:grid-cols-[1fr_16rem]">
        <form ref={formRef} noValidate autoComplete="off" onSubmit={onSubmit} className="min-w-0 space-y-6">
          <section aria-labelledby="data-sync-step" className="space-y-5 rounded-lg border p-4 sm:p-6">
            <h2 id="data-sync-step" ref={headingRef} tabIndex={-1} className="text-lg font-medium outline-none">
              <span className="sr-only">{t('wizard.stepOf', { step, name: stepName })}</span>
              <span aria-hidden="true">{stepName}</span>
            </h2>
            {step === 1 && <DataStep values={values} errors={errors} setField={setField} />}
            {step === 2 && <DestinationStep values={values} errors={errors} setField={setField} />}
            {step === 3 && <ReviewStep values={values} />}
          </section>

          {formError && step === 3 && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
              {formError}
            </p>
          )}

          <div className="flex flex-wrap justify-between gap-3">
            <button
              type="button"
              disabled={create.isPending}
              onClick={() => (step === 1 ? void navigate({ to: '/settings/data-sync' }) : goTo((step - 1) as Step))}
              className={secondaryButton}
            >
              {t(step === 1 ? 'wizard.cancel' : 'wizard.back')}
            </button>
            <button type="submit" onClick={ignoreRepeatClick} disabled={create.isPending} className={primaryButton}>
              {step === 1
                ? t('wizard.toDestination')
                : step === 2
                  ? t('wizard.toReview')
                  : t(create.isPending ? 'wizard.saving' : 'wizard.save')}
            </button>
          </div>
        </form>

        {step !== 3 && <SyncSummary values={values} />}
      </div>
    </div>
  );
}

interface StepProps {
  values: PipelineFormValues;
  errors: PipelineFormErrors;
  setField: SetField;
}

// ── Step 1: data ───────────────────────────────────────────────────────────

function DataStep({ values, errors, setField }: StepProps) {
  const t = useDataSyncT();
  const id = useId();
  const tables = values.replicationTables;
  const listRef = useRef<HTMLDivElement>(null);
  const [focusRow, setFocusRow] = useState<{ index: number } | null>(null);

  // Adding or removing a row keeps the keyboard in the list.
  useEffect(() => {
    if (focusRow) listRef.current?.querySelectorAll('input')[focusRow.index]?.focus();
  }, [focusRow]);

  return (
    <>
      <TextField
        field="pipelineName"
        label={t('wizard.name')}
        value={values.pipelineName}
        onChange={(v) => setField('pipelineName', v)}
        error={errors.pipelineName}
        placeholder={t('wizard.namePlaceholder')}
      />
      <TextField
        secret
        field="sourceConnection"
        label={t('wizard.sourceConnection')}
        value={values.sourceConnection}
        onChange={(v) => setField('sourceConnection', v)}
        error={errors.sourceConnection}
        placeholder="postgresql://user:password@host:5432/database"
        hint={t('wizard.secretHint')}
      />

      <fieldset aria-describedby={`${id}-hint ${id}-scope${errors.replicationTables ? ` ${id}-error` : ''}`}>
        <legend className="text-sm font-medium">{t('wizard.tables')}</legend>
        <p id={`${id}-hint`} className="mb-2 text-xs text-muted-foreground">{t('wizard.tablesHint')}</p>
        <div ref={listRef} className="space-y-2">
          {tables.map((table, i) => (
            <div key={i} className="flex gap-2">
              <input
                dir="ltr"
                data-field={i === 0 ? 'replicationTables' : undefined}
                aria-label={t('wizard.tableLabel', { number: i + 1 })}
                aria-invalid={errors.replicationTables ? true : undefined}
                aria-describedby={errors.replicationTables ? `${id}-error` : undefined}
                value={table}
                onChange={(e) => setField('replicationTables', tables.map((v, j) => (j === i ? e.target.value : v)))}
                placeholder="public.orders"
                spellCheck={false}
                className={cn(inputClass(!!errors.replicationTables), 'min-w-0 font-mono')}
              />
              <button
                type="button"
                disabled={tables.length === 1 && table === ''}
                onClick={() => {
                  const next = tables.filter((_, j) => j !== i);
                  setField('replicationTables', next.length > 0 ? next : ['']);
                  setFocusRow({ index: Math.max(0, i - 1) });
                }}
                aria-label={t('wizard.removeTable', { number: i + 1 })}
                className="rounded-md border px-3 text-muted-foreground hover:text-destructive disabled:opacity-50"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
        <FieldError id={`${id}-error`} error={errors.replicationTables} />
        <button
          type="button"
          onClick={() => {
            setField('replicationTables', [...tables, '']);
            setFocusRow({ index: tables.length });
          }}
          className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t('wizard.addTable')}
        </button>
        <p id={`${id}-scope`} className="mt-3 rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
          {t('wizard.tablesScope')}
        </p>
      </fieldset>
    </>
  );
}

// ── Step 2: destination ────────────────────────────────────────────────────

function DestinationStep({ values, errors, setField }: StepProps) {
  const t = useDataSyncT();
  const language = useUiLanguage();
  const id = useId();
  const engine = values.connectorType;
  const scheduled = usesSyncSchedule(engine);

  function chooseEngine(next: CdcConnectorType) {
    // The address field means Kafka or Airbyte depending on the engine.
    if (next !== engine && values.intermediaryConnection) setField('intermediaryConnection', '');
    if (usesSyncSchedule(next)) {
      if (!values.syncIntervalSeconds) setField('syncIntervalSeconds', '3600');
      if (!values.syncMode) setField('syncMode', 'incremental_cdc');
    }
    setField('connectorType', next);
  }

  const intervalHint =
    validateSyncInterval(values.syncIntervalSeconds) === null
      ? `${t('wizard.intervalHint')} = ${formatInterval(Number(values.syncIntervalSeconds), t)}`
      : t('wizard.intervalHint');

  return (
    <>
      <TextField
        secret
        field="sinkConnection"
        label={t('wizard.sinkConnection')}
        value={values.sinkConnection}
        onChange={(v) => setField('sinkConnection', v)}
        error={errors.sinkConnection}
        placeholder="clickhouse://user:password@host:8123/database"
        hint={t('wizard.secretHint')}
      />

      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium">{t('wizard.updateMode')}</legend>
        <Choice
          name={`${id}-mode`}
          checked={engine !== '' && !scheduled}
          onChange={() => chooseEngine('materialized_engine')}
          label={t('updates.continuous')}
          hint={t('wizard.continuousHint')}
        />
        <Choice
          name={`${id}-mode`}
          checked={scheduled}
          onChange={() => chooseEngine('airbyte')}
          label={t('updates.scheduled')}
          hint={t('wizard.scheduledHint')}
        />
      </fieldset>

      {requiresIntermediaryConnection(engine) && (
        <TextField
          secret
          field="intermediaryConnection"
          label={t(engine === 'airbyte' ? 'wizard.airbyteConnection' : 'wizard.kafkaConnection')}
          value={values.intermediaryConnection}
          onChange={(v) => setField('intermediaryConnection', v)}
          error={errors.intermediaryConnection}
          placeholder={engine === 'airbyte' ? 'https://airbyte.internal/api' : 'kafka://host:9092'}
          hint={t('wizard.secretHint')}
        />
      )}

      {scheduled && (
        <>
          <TextField
            field="syncIntervalSeconds"
            type="number"
            label={t('wizard.interval')}
            value={values.syncIntervalSeconds}
            onChange={(v) => setField('syncIntervalSeconds', v)}
            error={errors.syncIntervalSeconds}
            hint={intervalHint}
          />
          <fieldset className="space-y-2" aria-describedby={errors.syncMode ? `${id}-sync-mode-error` : undefined}>
            <legend className="mb-2 text-sm font-medium">{t('wizard.syncMode')}</legend>
            {[...SYNC_MODES].reverse().map((mode: SyncMode, i) => (
              <Choice
                key={mode}
                field={i === 0 ? 'syncMode' : undefined}
                name={`${id}-sync-mode`}
                checked={values.syncMode === mode}
                onChange={() => setField('syncMode', mode)}
                label={t(`wizard.syncModes.${mode}`)}
              />
            ))}
            <FieldError id={`${id}-sync-mode-error`} error={errors.syncMode} />
          </fieldset>
        </>
      )}

      {engine && (
        <p className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
          {t(`engineNeeds.${engine}`)}{' '}
          <a
            href={setupGuideUrl(engine, language)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-primary hover:underline"
          >
            {t('docs')}
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        </p>
      )}

      <AdvancedSettings engine={engine} error={errors.connectorType} onChoose={chooseEngine} />
    </>
  );
}

function AdvancedSettings({
  engine,
  error,
  onChoose,
}: {
  engine: CdcConnectorType | '';
  error?: string;
  onChoose: (engine: CdcConnectorType) => void;
}) {
  const t = useDataSyncT();
  const id = useId();
  const [opened, setOpened] = useState(false);
  const [rows, setRows] = useState('1000');
  const [latency, setLatency] = useState('30');
  const [hasKafka, setHasKafka] = useState(false);
  const [managed, setManaged] = useState(false);
  // An error inside must be visible, whatever the user last chose.
  const open = opened || !!error;

  const suggestion = recommendApproach({
    estimatedRowsPerSecond: Number.parseInt(rows, 10) || 0,
    maxLatencySeconds: Number.parseInt(latency, 10) || 0,
    hasKafkaInfrastructure: hasKafka,
    preferManagedService: managed,
  });

  return (
    <div className="rounded-md border">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        onClick={() => setOpened(!open)}
        className="flex w-full items-center justify-between px-4 py-3 text-sm font-medium"
      >
        {t('wizard.advanced')}
        <ChevronDown className={cn('h-4 w-4 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
      <div id={`${id}-panel`} hidden={!open} className="space-y-5 border-t p-4">
        <fieldset className="space-y-2" aria-describedby={error ? `${id}-engine-error` : undefined}>
          <legend className="mb-2 text-sm font-medium">{t('wizard.engine')}</legend>
          {CDC_CONNECTOR_TYPES.map((type) => (
            <Choice
              key={type}
              field={type === (engine || CDC_CONNECTOR_TYPES[0]) ? 'connectorType' : undefined}
              name={`${id}-engine`}
              checked={engine === type}
              onChange={() => onChoose(type)}
              label={t(`engines.${type}`)}
              badge={suggestion.recommended === type ? t('wizard.recommended') : undefined}
            />
          ))}
          <FieldError id={`${id}-engine-error`} error={error} />
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">{t('wizard.sizing')}</legend>
          <p className="text-xs text-muted-foreground">{t('wizard.sizingHint')}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField type="number" label={t('wizard.rows')} value={rows} onChange={setRows} />
            <TextField type="number" label={t('wizard.latency')} value={latency} onChange={setLatency} />
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={hasKafka} onChange={(e) => setHasKafka(e.target.checked)} />
              {t('wizard.hasKafka')}
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={managed} onChange={(e) => setManaged(e.target.checked)} />
              {t('wizard.managed')}
            </label>
          </div>
          <p role="status" className="text-sm">
            <strong className="font-medium">{t(`engines.${suggestion.recommended}`)}.</strong>{' '}
            {t(`engineReasons.${suggestion.reason}`)}
          </p>
        </fieldset>
      </div>
    </div>
  );
}

// ── Step 3: review ─────────────────────────────────────────────────────────

/** Built from the payload itself, so what is reviewed is what is sent. */
function ReviewStep({ values }: { values: PipelineFormValues }) {
  const t = useDataSyncT();
  const payload = toCreatePayload(values);
  const endpoint = (name: string, connection: string) => {
    const label = safeConnectionLabel(connection);
    return label ? <>{name} · <code className="break-all text-xs">{label}</code></> : name;
  };
  const schedule = payload.config?.sync_schedule as { sync_mode: SyncMode } | undefined;

  return (
    <>
      <dl className="divide-y text-sm">
        <ReviewRow label={t('wizard.name')}>{payload.pipeline_name}</ReviewRow>
        <ReviewRow label={t('detail.direction')}>{t('direction')}</ReviewRow>
        <ReviewRow label={t('detail.source')}>{endpoint(t('source'), payload.source_database_connection)}</ReviewRow>
        <ReviewRow label={t('detail.tables')}>
          <ul className="space-y-0.5">
            {payload.replication_tables.map((table, i) => (
              <li key={i} className="break-all font-mono text-xs leading-5">{table}</li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted-foreground">{t('wizard.tablesScope')}</p>
        </ReviewRow>
        <ReviewRow label={t('detail.destination')}>
          {endpoint(t('destination'), payload.clickhouse_sink_connection)}
        </ReviewRow>
        <ReviewRow label={t('detail.updates')}>
          {describeUpdates(payload.cdc_connector_type, payload.config ?? {}, t)}
        </ReviewRow>
        {schedule && (
          <ReviewRow label={t('wizard.syncMode')}>{t(`wizard.syncModes.${schedule.sync_mode}`)}</ReviewRow>
        )}
        <ReviewRow label={t('wizard.engine')}>{t(`engines.${payload.cdc_connector_type}`)}</ReviewRow>
      </dl>
      <p className="rounded-md bg-muted/50 p-3 text-sm">{t('wizard.next')}</p>
    </>
  );
}

function ReviewRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function SyncSummary({ values }: { values: PipelineFormValues }) {
  const t = useDataSyncT();
  const tables = values.replicationTables.map((v) => v.trim()).filter(Boolean);
  return (
    <aside aria-labelledby="data-sync-summary" className="space-y-3 rounded-lg border bg-muted/20 p-4 text-sm">
      <h2 id="data-sync-summary" className="font-medium">{t('wizard.summary')}</h2>
      <p className="text-muted-foreground">{t('source')} → {t('destination')}</p>
      {tables.length === 0 ? (
        <p className="text-muted-foreground">{t('wizard.noTables')}</p>
      ) : (
        <ul className="space-y-0.5">
          {tables.map((table, i) => <li key={i} className="break-all font-mono text-xs leading-5">{table}</li>)}
        </ul>
      )}
    </aside>
  );
}

// ── form controls ──────────────────────────────────────────────────────────

function FieldError({ id, error }: { id: string; error?: string }) {
  const t = useDataSyncT();
  return error ? <p id={id} role="alert" className="mt-1 text-xs text-destructive">{t(error)}</p> : null;
}

function Choice({
  field,
  name,
  checked,
  onChange,
  label,
  hint,
  badge,
}: {
  field?: PipelineFormField;
  name: string;
  checked: boolean;
  onChange: () => void;
  label: string;
  hint?: string;
  badge?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm has-checked:border-primary">
      <input type="radio" data-field={field} name={name} checked={checked} onChange={onChange} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
      {badge && <span className="rounded bg-primary/10 px-2 py-0.5 text-xs text-primary">{badge}</span>}
    </label>
  );
}

function TextField({
  field,
  label,
  value,
  onChange,
  error,
  hint,
  placeholder,
  type = 'text',
  secret = false,
}: {
  field?: PipelineFormField;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  hint?: string;
  placeholder?: string;
  type?: 'text' | 'number';
  /** Masked by default, with a Show button; never offered to a password manager. */
  secret?: boolean;
}) {
  const t = useDataSyncT();
  const id = useId();
  const [shown, setShown] = useState(false);
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">{label}</label>
      <div className="flex gap-2">
        <input
          id={id}
          dir={secret ? 'ltr' : undefined}
          data-field={field}
          type={secret && !shown ? 'password' : type}
          autoComplete={secret ? 'new-password' : 'off'}
          spellCheck={false}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cn(inputClass(!!error), 'min-w-0')}
        />
        {secret && (
          <button
            type="button"
            aria-pressed={shown}
            aria-label={`${t(shown ? 'wizard.hide' : 'wizard.show')}: ${label}`}
            onClick={() => setShown(!shown)}
            className="rounded-md border px-3 text-sm text-muted-foreground hover:text-foreground"
          >
            {t(shown ? 'wizard.hide' : 'wizard.show')}
          </button>
        )}
      </div>
      {hint && <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      <FieldError id={`${id}-error`} error={error} />
    </div>
  );
}
