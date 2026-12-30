import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { studioFetch } from '@/lib/api';
import { flowsApi } from './flows-api';
import { useFlowsT } from './flows-i18n';

interface TemplateRow {
  id: string;
  key: string;
  name: string;
  enabled?: boolean;
}

const inputCls = 'w-full rounded-md border bg-background px-3 py-2 text-xs outline-none focus:border-primary';
const labelCls = 'text-xs font-medium text-muted-foreground block mb-1';
const linkCls = 'text-xs font-medium text-primary hover:underline';
const EXAMPLE = '{{input.email}}';

/** `to` as the server takes it: one string, or a list when there are several. */
export function parseRecipients(text: string): string | string[] {
  const list = text.split(',').map((part) => part.trim()).filter(Boolean);
  return list.length > 1 ? list : (list[0] ?? '');
}

/**
 * Settings of the Send Mail step (E06). Mount it with `key={nodeId}`: it keeps
 * half-typed text locally. Writes exactly the options the step accepts, and
 * only one content source at a time.
 */
export function FlowMailForm({
  options,
  onChange,
}: {
  options: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const t = useFlowsT();
  const [to, setTo] = useState(() => (Array.isArray(options.to) ? options.to.join(', ') : String(options.to ?? '')));
  const [variables, setVariables] = useState(() => (options.variables ? JSON.stringify(options.variables, null, 2) : ''));
  const [variablesInvalid, setVariablesInvalid] = useState(false);
  const source = options.templateKey === undefined ? 'inline' : 'template';
  const text = (field: string) => String(options[field] ?? '');

  const doctor = useQuery({
    queryKey: ['flows-doctor'],
    queryFn: async () => (await flowsApi('/doctor')).data as { checks: { id: string; status: string; detail?: { released?: boolean } }[] },
  });
  const flag = doctor.data?.checks?.find((check) => check.id === 'mail.flag');

  return (
    <>
      {flag?.status === 'off' && (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-muted-foreground" data-testid="mail-off">
          {t(flag.detail?.released ? 'mail.off' : 'mail.offOperator')}
        </p>
      )}
      <div>
        <label className={labelCls} htmlFor="flow-mail-to">{t('mail.to')}</label>
        <input
          id="flow-mail-to"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            onChange({ to: parseRecipients(e.target.value) });
          }}
          className={inputCls}
        />
        <p className="mt-1 text-[10px] text-muted-foreground">{t('mail.toHint', { example: EXAMPLE })}</p>
      </div>
      <div>
        <label className={labelCls} htmlFor="flow-mail-source">{t('mail.source')}</label>
        <select
          id="flow-mail-source"
          value={source}
          onChange={(e) =>
            onChange(
              e.target.value === 'template'
                ? { templateKey: '', subject: undefined, text: undefined, html: undefined }
                : { templateKey: undefined },
            )
          }
          className={inputCls}
        >
          <option value="inline">{t('mail.sourceInline')}</option>
          <option value="template">{t('mail.sourceTemplate')}</option>
        </select>
      </div>
      {source === 'template' ? (
        <TemplateSelect value={text('templateKey')} onChange={(templateKey) => onChange({ templateKey })} />
      ) : (
        <>
          <div>
            <label className={labelCls} htmlFor="flow-mail-subject">{t('mail.subject')}</label>
            <input id="flow-mail-subject" value={text('subject')} onChange={(e) => onChange({ subject: e.target.value })} className={inputCls} />
          </div>
          <div>
            <label className={labelCls} htmlFor="flow-mail-text">{t('mail.text')}</label>
            <textarea id="flow-mail-text" rows={5} value={text('text')} onChange={(e) => onChange({ text: e.target.value || undefined })} className={inputCls} />
          </div>
          <div>
            <label className={labelCls} htmlFor="flow-mail-html">{t('mail.html')}</label>
            <textarea id="flow-mail-html" rows={4} value={text('html')} onChange={(e) => onChange({ html: e.target.value || undefined })} className={`${inputCls} font-mono`} />
          </div>
        </>
      )}
      <div>
        <label className={labelCls} htmlFor="flow-mail-variables">{t('mail.variables')}</label>
        <textarea
          id="flow-mail-variables"
          rows={4}
          value={variables}
          aria-invalid={variablesInvalid}
          onChange={(e) => {
            setVariables(e.target.value);
            if (e.target.value.trim() === '') {
              setVariablesInvalid(false);
              onChange({ variables: undefined });
              return;
            }
            try {
              onChange({ variables: JSON.parse(e.target.value) });
              setVariablesInvalid(false);
            } catch {
              setVariablesInvalid(true);
            }
          }}
          className={`${inputCls} font-mono ${variablesInvalid ? 'border-rose-400' : ''}`}
        />
        <p className="mt-1 text-[10px] text-muted-foreground">{t('mail.variablesHint', { example: '{{name}}' })}</p>
      </div>
    </>
  );
}

function TemplateSelect({ value, onChange }: { value: string; onChange: (key: string) => void }) {
  const t = useFlowsT();
  const query = useQuery({
    queryKey: ['email', 'templates'],
    queryFn: async () => {
      const res = await studioFetch('/api/v1/email/templates');
      if (!res.ok) throw new Error(`Email API error: ${res.status}`);
      return ((await res.json()) as { data: TemplateRow[] }).data;
    },
  });
  const templates = query.data ?? [];
  const none = query.isSuccess && templates.length === 0;
  const missing = query.isSuccess && value !== '' && !templates.some((template) => template.key === value);
  return (
    <div>
      <label className={labelCls} htmlFor="flow-mail-template">{t('mail.template')}</label>
      <select id="flow-mail-template" value={value} onChange={(e) => onChange(e.target.value)} className={inputCls}>
        <option value="" disabled>
          {t(query.isLoading ? 'mail.templateLoading' : query.isError ? 'mail.templateError' : none ? 'mail.templateNone' : 'mail.templateChoose')}
        </option>
        {/* A stored key stays visible even when its template is gone or not loaded. */}
        {value !== '' && (missing || !query.isSuccess) && (
          <option value={value}>{missing ? t('mail.templateMissing', { key: value }) : value}</option>
        )}
        {templates.map((template) => (
          <option key={template.id} value={template.key}>
            {template.enabled === false ? t('mail.templateDisabled', { key: template.key }) : `${template.name} (${template.key})`}
          </option>
        ))}
      </select>
      {none && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('mail.templateNoneHelp')}{' '}
          <Link to="/settings/email" className={linkCls}>{t('mail.templateCreate')}</Link>
        </p>
      )}
    </div>
  );
}
