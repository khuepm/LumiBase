import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { cn } from '@/lib/cn';
import {
  deleteSubmission,
  downloadSubmissions,
  isForbidden,
  listSubmissions,
  messageOf,
  setSubmissionStatus,
  type FormRow,
  type FormSubmissionStatus,
  type InboxFilter,
  type SubmissionRow,
} from './forms-api';
import type { FormsT } from './forms-i18n';

const input = 'rounded-md border bg-background px-2 py-1 text-sm';
const button = 'rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50';

export interface InboxRights {
  update: boolean;
  remove: boolean;
  reveal: boolean;
}

function answer(value: unknown, t: FormsT): string {
  if (value === true) return t('inbox.yes');
  if (value === false) return t('inbox.no');
  if (Array.isArray(value)) return value.map(String).join(', ');
  return value === null || value === undefined ? '' : String(value);
}

/** Answers of one form. Personal data stays hidden until the reader asks for it, which the server records. */
export function SubmissionsInbox({ form, rights, t }: { form: FormRow; rights: InboxRights; t: FormsT }) {
  const qc = useQueryClient();
  const [filter, setFilter] = useState<InboxFilter>({ status: 'received', from: '', to: '', reveal: false });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const key = ['form-submissions', form.id] as const;
  const query = useInfiniteQuery({
    queryKey: [...key, filter],
    queryFn: ({ pageParam }) => listSubmissions(form.id, filter, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // Revealed answers must not outlive the moment they are on screen.
    gcTime: filter.reveal ? 0 : undefined,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['forms'] });
  };
  const status = useMutation({ mutationFn: (v: { id: string; status: FormSubmissionStatus }) => setSubmissionStatus(form.id, v.id, v.status), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: string) => deleteSubmission(form.id, id), onSuccess: refresh });
  const exporting = useMutation({ mutationFn: (format: 'csv' | 'json') => downloadSubmissions(form, filter, format) });

  const rows = query.data?.pages.flatMap((p) => p.rows) ?? [];
  const counts = query.data?.pages.at(-1)?.counts ?? {};
  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const labels = new Map(form.fields.map((f) => [f.name, f.label]));
  const error = status.error ?? remove.error ?? exporting.error ?? query.error;
  if (isForbidden(query.error) && !filter.reveal) return <p className="text-sm text-muted-foreground">{t('inbox.forbidden')}</p>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div role="tablist" aria-label={t('inbox.statusLabel')} className="flex gap-1">
          {(['received', 'processed', 'spam', ''] as const).map((s) => (
            <button key={s || 'all'} type="button" role="tab" aria-selected={filter.status === s} className={cn(button, filter.status === s && 'bg-muted font-medium')} onClick={() => setFilter({ ...filter, status: s })}>
              {t(`inbox.${s || 'all'}`)}
              {s ? ` (${counts[s] ?? 0})` : ''}
            </button>
          ))}
        </div>
        {(['from', 'to'] as const).map((k) => (
          <label key={k} className="flex items-center gap-2 text-xs">
            {t(`inbox.${k}`)}
            <input type="date" className={input} value={filter[k]} onChange={(e) => setFilter({ ...filter, [k]: e.target.value })} />
          </label>
        ))}
        <div className="ms-auto flex gap-2">
          {rights.reveal ? (
            <button type="button" className={button} aria-pressed={filter.reveal} title={t('inbox.revealNote')} onClick={() => setFilter({ ...filter, reveal: !filter.reveal })}>
              {t(filter.reveal ? 'inbox.hide' : 'inbox.reveal')}
            </button>
          ) : null}
          {(['csv', 'json'] as const).map((format) => (
            <button key={format} type="button" className={button} title={t('inbox.exportNote')} disabled={exporting.isPending} onClick={() => exporting.mutate(format)}>
              {t(`inbox.${format}`)}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {messageOf(error, t('failed'))}
        </p>
      ) : null}
      {query.isLoading ? <p className="text-sm text-muted-foreground">{t('loading')}</p> : null}
      {query.isSuccess && rows.length === 0 ? <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{t('inbox.empty')}</p> : null}
      {rows.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <ul className="divide-y rounded-lg border">
              {rows.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    aria-label={t('inbox.open', { date: new Date(r.createdAt).toLocaleString() })}
                    aria-current={r.id === selectedId || undefined}
                    className={cn('w-full p-3 text-start text-sm hover:bg-muted', r.id === selectedId && 'bg-muted')}
                    onClick={() => setSelectedId(r.id)}
                  >
                    <span className="block text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</span>
                    <span className="block truncate">
                      {form.fields
                        .filter((f) => f.name in r.data && !(r.masked && r.sensitiveFields.includes(f.name)))
                        .slice(0, 3)
                        .map((f) => answer(r.data[f.name], t))
                        .join(' · ') || t('inbox.hidden')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {query.hasNextPage ? (
              <button type="button" className={button} disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                {t('inbox.more')}
              </button>
            ) : null}
          </div>
          <section aria-label={t('inbox.detail')} className="rounded-lg border p-4 text-sm">
            {selected ? (
              <Detail
                row={selected}
                labels={labels}
                rights={rights}
                busy={status.isPending || remove.isPending}
                onStatus={(s) => status.mutate({ id: selected.id, status: s })}
                onDelete={() => {
                  if (window.confirm(t('inbox.confirmDelete'))) remove.mutate(selected.id);
                }}
                t={t}
              />
            ) : (
              <p className="text-muted-foreground">{t('inbox.choose')}</p>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}

interface DetailProps {
  row: SubmissionRow;
  labels: Map<string, string>;
  rights: InboxRights;
  busy: boolean;
  onStatus: (s: FormSubmissionStatus) => void;
  onDelete: () => void;
  t: FormsT;
}

function Detail({ row, labels, rights, busy, onStatus, onDelete, t }: DetailProps) {
  const known = ['pending', 'sent', 'failed', 'suppressed'].includes(row.notify.status);
  return (
    <div className="space-y-4">
      {row.unreadable ? (
        <p role="alert" className="text-destructive">
          {t('inbox.unreadable')}
        </p>
      ) : null}
      <dl className="space-y-2">
        {Object.entries(row.data).map(([name, value]) => (
          <div key={name}>
            <dt className="text-xs font-medium text-muted-foreground">{labels.get(name) ?? name}</dt>
            <dd className="whitespace-pre-wrap break-words">
              {row.masked && row.sensitiveFields.includes(name) ? <em className="text-muted-foreground">{t('inbox.hidden')}</em> : answer(value, t)}
            </dd>
          </div>
        ))}
        {row.consent ? (
          <div>
            <dt className="text-xs font-medium text-muted-foreground">{t('inbox.consent')}</dt>
            <dd>{row.consent.accepted ? t('inbox.consentYes', { version: row.consent.version ?? '?' }) : t('inbox.consentNo')}</dd>
          </div>
        ) : null}
        {row.flags.length > 0 ? (
          <div>
            <dt className="text-xs font-medium text-muted-foreground">{t('inbox.why')}</dt>
            <dd>{row.flags.map((f) => t(`inbox.flags.${f}`)).join(', ')}</dd>
          </div>
        ) : null}
      </dl>
      {known ? (
        <p className={cn('text-xs text-muted-foreground', row.notify.status === 'failed' && 'text-destructive')}>{t(`inbox.notify.${row.notify.status}`, { error: row.notify.error ?? '' })}</p>
      ) : null}
      {row.notify.leftOut ? <p className="text-xs text-destructive">{t('inbox.notifyLeftOut', { count: row.notify.leftOut })}</p> : null}
      <div className="flex flex-wrap gap-2">
        {rights.update && row.status === 'received' ? (
          <button type="button" className={button} disabled={busy} onClick={() => onStatus('processed')}>
            {t('inbox.markDone')}
          </button>
        ) : null}
        {rights.update && row.status === 'processed' ? (
          <button type="button" className={button} disabled={busy} onClick={() => onStatus('received')}>
            {t('inbox.markNew')}
          </button>
        ) : null}
        {rights.update ? (
          <button type="button" className={button} disabled={busy} onClick={() => onStatus(row.status === 'spam' ? 'received' : 'spam')}>
            {t(row.status === 'spam' ? 'inbox.notSpam' : 'inbox.markSpam')}
          </button>
        ) : null}
        {rights.remove ? (
          <button type="button" className={cn(button, 'text-destructive')} disabled={busy} onClick={onDelete}>
            {t('inbox.delete')}
          </button>
        ) : null}
      </div>
    </div>
  );
}
