import type {
  FeatureChangeTargetView,
  FeatureChangeView,
  FeatureFinding,
  FeatureSwitchView,
  FeatureView,
} from '@lumibase/contracts/feature-catalog';
import { LumiError } from '@lumibase/sdk';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { getActiveSite } from '@/lib/api';
import { releaseFlagsQueryKey } from '@/lib/release-flags';
import {
  changeFeature,
  featuresQueryKey,
  fetchChanges,
  fetchFeatures,
  preflightFeature,
  rollbackChange,
  verifyFeature,
} from './features-api';
import { useFeaturesT, type FeaturesT } from './features-i18n';

/**
 * Settings → System → Features: the feature catalog of the site, with a check
 * of each feature and the history. Every change goes through one dialog that
 * shows what changes and asks for a reason.
 */

type PendingChange =
  | { kind: 'switch'; feature: FeatureView; flag: FeatureSwitchView; value: boolean }
  | { kind: 'rollback'; change: FeatureChangeView };

export function FeaturesPage() {
  const t = useFeaturesT();
  const siteId = getActiveSite();
  const qc = useQueryClient();
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [saved, setSaved] = useState(false);
  const features = useQuery({ queryKey: featuresQueryKey(siteId), queryFn: fetchFeatures });

  const open = (change: PendingChange) => {
    setSaved(false);
    setPending(change);
  };
  const done = async () => {
    setPending(null);
    setSaved(true);
    await Promise.all([
      qc.invalidateQueries({ queryKey: featuresQueryKey(siteId) }),
      qc.invalidateQueries({ queryKey: releaseFlagsQueryKey(siteId) }),
    ]);
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <header>
        <h1 className="text-3xl font-semibold tracking-tight">{t('title')}</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t('intro')}</p>
      </header>
      {features.isLoading && <p className="text-sm text-muted-foreground">{t('loading')}</p>}
      {features.error && (
        <p className="text-sm text-destructive">
          {features.error instanceof LumiError && features.error.status === 403 ? t('forbidden') : t('error')}
        </p>
      )}
      <p aria-live="polite" className="sr-only">{saved ? t('saved') : ''}</p>
      {features.data && (
        <>
          <ul className="space-y-4">
            {features.data.map((feature) => (
              <FeatureCard
                key={feature.key}
                feature={feature}
                t={t}
                onSwitch={(flag, value) => open({ kind: 'switch', feature, flag, value })}
              />
            ))}
          </ul>
          <History siteId={siteId} t={t} onRollback={(change) => open({ kind: 'rollback', change })} />
        </>
      )}
      {pending && <ChangeDialog pending={pending} t={t} onClose={() => setPending(null)} onDone={done} />}
    </div>
  );
}

function FeatureCard({
  feature,
  t,
  onSwitch,
}: {
  feature: FeatureView;
  t: FeaturesT;
  onSwitch: (flag: FeatureSwitchView, value: boolean) => void;
}) {
  const verify = useMutation({ mutationFn: () => verifyFeature(feature.key) });
  const switches = [...(feature.flag ? [feature.flag] : []), ...feature.subFlags];
  return (
    <li aria-label={feature.title} className="space-y-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold">{feature.title}</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{feature.description}</p>
        </div>
        <span className={feature.enabled ? 'text-sm font-medium text-primary' : 'text-sm text-muted-foreground'}>
          {/* Without a main switch but with others, the switches below say what is on. */}
          {feature.flag ? t(feature.enabled ? 'on' : 'off') : switches.length === 0 && t('alwaysOn')}
        </span>
      </div>
      {switches.length > 0 && (
        <div>
          <h3 className="text-xs font-medium uppercase text-muted-foreground">{t('switches')}</h3>
          <ul className="mt-1 divide-y">
            {switches.map((flag) => (
              <SwitchRow key={flag.key} flag={flag} t={t} onSwitch={(value) => onSwitch(flag, value)} />
            ))}
          </ul>
        </div>
      )}
      {feature.config.length > 0 && (
        <div>
          <h3 className="text-xs font-medium uppercase text-muted-foreground">{t('config')}</h3>
          <dl className="mt-1 space-y-2 text-sm">
            {feature.config.map((field) => (
              <div key={field.id}>
                <dt>
                  <code className="font-mono">{field.id}</code> = <code className="break-all font-mono">{JSON.stringify(field.value)}</code>
                  {field.isDefault && <span className="text-muted-foreground"> ({t('default')})</span>}
                </dt>
                <dd className="text-xs text-muted-foreground">
                  {field.description}
                  {!field.agentProposable && <strong className="ms-1 font-medium">{t('humanOnly')}</strong>}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t('whenOff', { effect: feature.disable.effect })}</p>
      <div aria-live="polite" className="space-y-2">
        <button type="button" className={BUTTON} disabled={verify.isPending} onClick={() => verify.mutate()}>
          {verify.isPending ? t('verifying') : t('verify')}
        </button>
        {verify.isError && <p className="text-sm text-destructive">{t('verifyFailed')}</p>}
        {verify.data && (verify.data.findings.length > 0
          ? <Findings findings={verify.data.findings} t={t} />
          : <p className="text-sm text-muted-foreground">{t('verifyOk')}</p>)}
      </div>
    </li>
  );
}

const BUTTON = 'rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent disabled:opacity-50';

function SwitchRow({ flag, t, onSwitch }: { flag: FeatureSwitchView; t: FeaturesT; onSwitch: (value: boolean) => void }) {
  const hintId = useId();
  const locked = !flag.siteToggle ? t('notSiteToggle') : !flag.released ? t('notReleased') : null;
  return (
    <li className="flex items-start justify-between gap-4 py-2 text-sm">
      <div>
        <code className="font-mono">{flag.key}</code>
        <p className="text-xs text-muted-foreground">{flag.description}</p>
        {flag.humanOnly && <p className="text-xs font-medium">{t('humanOnly')}</p>}
        {locked && <p id={hintId} className="text-xs text-muted-foreground">{locked}</p>}
      </div>
      <div className="shrink-0 text-end">
        <label className="inline-flex items-center gap-2">
          <input
            type="checkbox"
            className="h-4 w-4 rounded border-border text-primary focus:ring-primary"
            checked={flag.enabled}
            disabled={locked !== null}
            aria-describedby={locked ? hintId : undefined}
            aria-label={t(flag.enabled ? 'switchOff' : 'switchOn', { key: flag.key })}
            onChange={(event) => onSwitch(event.target.checked)}
          />
          <span>{flag.enabled ? t('on') : t('off')}</span>
        </label>
        <p className="text-xs text-muted-foreground">{t(`enabledBy.${flag.enabledBy}`)}</p>
      </div>
    </li>
  );
}

function Findings({ findings, t }: { findings: readonly FeatureFinding[]; t: FeaturesT }) {
  return (
    <ul className="space-y-1 text-sm">
      {findings.map((finding, i) => (
        <li key={i} className={finding.severity === 'blocker' ? 'text-destructive' : undefined}>
          <strong className="font-medium">{t(`severity.${finding.severity}`)}:</strong> {finding.message}{' '}
          {finding.remediation && <span className="text-muted-foreground">{finding.remediation.hint} </span>}
          <code className="font-mono text-xs text-muted-foreground">{finding.code}</code>
        </li>
      ))}
    </ul>
  );
}

const targetName = (target: FeatureChangeTargetView) => (target.type === 'flag' ? target.key : target.id);
/** `null` for a switch means the site never chose; for a config field it is a value. */
const show = (target: FeatureChangeTargetView, side: 'before' | 'after', t: FeaturesT) => {
  const value = target[side];
  if (target.type === 'flag') return value === null ? t('notSet') : value ? t('on') : t('off');
  return value === undefined ? t('notSet') : JSON.stringify(value);
};

function Targets({ targets, undo = false, t }: { targets: readonly FeatureChangeTargetView[]; undo?: boolean; t: FeaturesT }) {
  return (
    <ul className="text-sm">
      {targets.map((target) => (
        <li key={`${target.type}:${targetName(target)}`} className="break-all">
          <code className="font-mono">{targetName(target)}</code>: {show(target, undo ? 'after' : 'before', t)} →{' '}
          {show(target, undo ? 'before' : 'after', t)}
        </li>
      ))}
    </ul>
  );
}

function History({ siteId, t, onRollback }: { siteId: string; t: FeaturesT; onRollback: (change: FeatureChangeView) => void }) {
  const history = useInfiniteQuery({
    queryKey: [...featuresQueryKey(siteId), 'changes'],
    queryFn: ({ pageParam }) => fetchChanges(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const changes = history.data?.pages.flatMap((page) => page.changes) ?? [];
  // A rollback is newer than what it undoes, so it is always loaded first.
  const undone = new Set(changes.map((change) => change.revertsChangeId));
  return (
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">{t('history')}</h2>
      {history.isLoading && <p className="text-sm text-muted-foreground">{t('loading')}</p>}
      {history.error && <p className="text-sm text-destructive">{t('historyError')}</p>}
      {history.isSuccess && changes.length === 0 && <p className="text-sm text-muted-foreground">{t('historyEmpty')}</p>}
      {changes.length > 0 && (
        <ul className="divide-y rounded-xl border">
          {changes.map((change) => (
            <li key={change.id} className="flex items-start justify-between gap-4 px-4 py-3">
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium">
                  {t(`kind.${change.kind}`)} · <code className="font-mono">{change.featureKey}</code>
                </p>
                <Targets targets={change.targets} t={t} />
                {change.reason && <p className="break-words text-sm text-muted-foreground">“{change.reason}”</p>}
                <p className="text-xs text-muted-foreground">
                  <time dateTime={change.createdAt}>{new Date(change.createdAt).toLocaleString()}</time>{' '}
                  {change.requestedByAgent ? t('by.agent', { agent: change.requestedByAgent }) : t(`by.${change.actorType}`)}
                </p>
              </div>
              {undone.has(change.id) ? (
                <span className="shrink-0 text-xs text-muted-foreground">{t('rolledBack')}</span>
              ) : (
                <button type="button" className={`${BUTTON} shrink-0`} onClick={() => onRollback(change)}>
                  {t('rollback')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {history.hasNextPage && (
        <button type="button" className={BUTTON} disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
          {t('more')}
        </button>
      )}
    </section>
  );
}

function ChangeDialog({
  pending,
  t,
  onClose,
  onDone,
}: {
  pending: PendingChange;
  t: FeaturesT;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const id = useId();
  const [reason, setReason] = useState('');
  const flags = pending.kind === 'switch' ? { [pending.flag.key]: pending.value } : null;
  const preflight = useQuery({
    queryKey: ['feature-preflight', id],
    queryFn: () => preflightFeature((pending as { feature: FeatureView }).feature.key, flags!),
    enabled: flags !== null,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const submit = useMutation({
    mutationFn: () =>
      pending.kind === 'rollback'
        ? rollbackChange(pending.change.id, reason)
        : changeFeature(pending.feature.key, { flags: flags!, reason, expectedFingerprint: preflight.data?.fingerprint }),
    onSuccess: onDone,
  });
  const blocked = preflight.data?.ok === false;
  const ready = pending.kind === 'rollback' || preflight.data?.ok === true;
  const canSubmit = ready && reason.trim().length > 0 && !submit.isPending;
  const close = () => {
    if (!submit.isPending) onClose();
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (canSubmit) submit.mutate();
  };
  const error = submit.error ?? preflight.error;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={close}
      onKeyDown={(event) => event.key === 'Escape' && close()}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className="max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto rounded-xl border bg-background p-6 shadow-lg"
        onClick={(event) => event.stopPropagation()}
        onSubmit={onSubmit}
      >
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          {pending.kind === 'rollback'
            ? t('rollbackTitle', { feature: pending.change.featureKey })
            : t(pending.value ? 'switchOn' : 'switchOff', { key: pending.flag.key })}
        </h2>
        <p className="text-sm text-muted-foreground">{t(pending.kind === 'rollback' ? 'rollbackIntro' : 'changeIntro')}</p>
        <Targets
          undo={pending.kind === 'rollback'}
          targets={
            pending.kind === 'rollback'
              ? pending.change.targets
              : [{ type: 'flag', key: pending.flag.key, before: pending.flag.siteValue, after: pending.value }]
          }
          t={t}
        />
        {preflight.isLoading && <p className="text-sm text-muted-foreground">{t('checking')}</p>}
        {preflight.data && preflight.data.findings.length > 0 && (
          <div className="space-y-1">
            <p className="text-sm font-medium">{t(blocked ? 'blocked' : 'review')}</p>
            <Findings findings={preflight.data.findings} t={t} />
          </div>
        )}
        <div className="space-y-1">
          <label htmlFor={`${id}-reason`} className="block text-sm font-medium">{t('reason')}</label>
          <textarea
            id={`${id}-reason`}
            autoFocus
            required
            maxLength={500}
            rows={2}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            aria-describedby={`${id}-hint`}
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
          <p id={`${id}-hint`} className="text-xs text-muted-foreground">{t('reasonHint')}</p>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={BUTTON} disabled={submit.isPending} onClick={close}>{t('cancel')}</button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {submit.isPending ? t('saving') : t('confirm')}
          </button>
        </div>
      </form>
    </div>
  );
}
