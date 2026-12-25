import { FORM_SUBMISSIONS_PERMISSION_COLLECTION, FORMS_PERMISSION_COLLECTION } from '@lumibase/contracts/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Plus } from 'lucide-react';
import { useState } from 'react';
import { cn } from '@/lib/cn';
import { usePermissions } from '@/lib/use-permissions';
import { FormBuilder } from './form-builder';
import { createForm, isForbidden, listForms, messageOf, type FormRow } from './forms-api';
import { useFormsT, type FormsT } from './forms-i18n';
import { SubmissionsInbox } from './submissions-inbox';

/**
 * Settings → Forms (#924): build public forms and work through the answers.
 * The server decides every right; the checks here only hide what would fail.
 */

const input = 'w-full rounded-md border bg-background px-2 py-1 text-sm';
const primary = 'inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50';

const toKey = (name: string) =>
  name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);

export function FormsPage() {
  const t = useFormsT();
  const perms = usePermissions();
  const [openId, setOpenId] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['forms'], queryFn: listForms, retry: false });
  const forms = query.data?.forms ?? [];
  const open = forms.find((f) => f.id === openId) ?? null;

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <header>
        <h1 className="text-3xl font-semibold tracking-tight">{t('title')}</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t('intro')}</p>
      </header>
      {query.isLoading ? <p className="text-sm text-muted-foreground">{t('loading')}</p> : null}
      {query.error ? (
        <p role="alert" className="text-sm text-destructive">
          {isForbidden(query.error) ? t('forbidden') : messageOf(query.error, t('failed'))}
        </p>
      ) : null}
      {query.isSuccess && !open ? (
        <FormList forms={forms} counts={query.data.counts} canCreate={perms.can(FORMS_PERMISSION_COLLECTION, 'create')} onOpen={setOpenId} t={t} />
      ) : null}
      {open ? <FormDetail key={open.id} form={open} perms={perms} onBack={() => setOpenId(null)} t={t} /> : null}
    </div>
  );
}

interface FormListProps {
  forms: FormRow[];
  counts: Record<string, Partial<Record<string, number>>>;
  canCreate: boolean;
  onOpen: (id: string) => void;
  t: FormsT;
}

function FormList({ forms, counts, canCreate, onOpen, t }: FormListProps) {
  const [creating, setCreating] = useState(false);
  return (
    <div className="space-y-4">
      {canCreate && !creating ? (
        <button type="button" className={primary} onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4" aria-hidden /> {t('new')}
        </button>
      ) : null}
      {creating ? <CreateForm onCancel={() => setCreating(false)} onCreated={onOpen} t={t} /> : null}
      {forms.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm">
          <p className="font-medium">{t('empty')}</p>
          {canCreate ? <p className="text-muted-foreground">{t('emptyHint')}</p> : null}
        </div>
      ) : (
        <ul className="divide-y rounded-lg border">
          {forms.map((f) => {
            const c = counts[f.id] ?? {};
            return (
              <li key={f.id}>
                <button type="button" className="flex w-full items-center gap-3 p-3 text-start text-sm hover:bg-muted" onClick={() => onOpen(f.id)}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{f.name}</span>
                    <code className="text-xs text-muted-foreground">{f.key}</code>
                  </span>
                  <span className="text-xs text-muted-foreground">{t('submissions', { count: (c.received ?? 0) + (c.processed ?? 0) })}</span>
                  <span className={cn('rounded px-2 py-0.5 text-xs', f.status === 'active' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground')}>{t(`status.${f.status}`)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function CreateForm({ onCancel, onCreated, t }: { onCancel: () => void; onCreated: (id: string) => void; t: FormsT }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [key, setKey] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => createForm({ name, key: key ?? toKey(name) }),
    onSuccess: async (form) => {
      await qc.invalidateQueries({ queryKey: ['forms'] });
      onCreated(form.id);
    },
  });
  return (
    <form
      className="max-w-md space-y-3 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('name')}</span>
        <input required className={input} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('key')}</span>
        <input required className={cn(input, 'font-mono')} value={key ?? toKey(name)} onChange={(e) => setKey(e.target.value)} />
        <span className="block text-xs text-muted-foreground">{t('keyHint')}</span>
      </label>
      {create.error ? (
        <p role="alert" className="text-sm text-destructive">
          {messageOf(create.error, t('failed'))}
        </p>
      ) : null}
      <div className="flex gap-2">
        <button type="submit" className={primary} disabled={create.isPending || name.trim() === ''}>
          {t('create')}
        </button>
        <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={onCancel}>
          {t('cancel')}
        </button>
      </div>
    </form>
  );
}

function FormDetail({ form, perms, onBack, t }: { form: FormRow; perms: ReturnType<typeof usePermissions>; onBack: () => void; t: FormsT }) {
  const canRead = perms.can(FORM_SUBMISSIONS_PERMISSION_COLLECTION, 'read');
  const [tab, setTab] = useState<'build' | 'inbox'>('build');
  return (
    <div className="space-y-4">
      <button type="button" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline" onClick={onBack}>
        <ChevronLeft className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t('back')}
      </button>
      <h2 className="text-xl font-semibold">{form.name}</h2>
      <div role="tablist" aria-label={t('tabs.label')} className="flex gap-2 border-b">
        {(['build', 'inbox'] as const)
          .filter((x) => x === 'build' || canRead)
          .map((x) => (
            <button key={x} type="button" role="tab" aria-selected={tab === x} className={cn('-mb-px border-b-2 border-transparent px-3 py-2 text-sm', tab === x && 'border-primary font-medium')} onClick={() => setTab(x)}>
              {t(`tabs.${x}`)}
            </button>
          ))}
      </div>
      {/* The builder stays mounted, so unsaved changes survive a look at the answers. */}
      <div role="tabpanel" hidden={tab !== 'build'}>
        <FormBuilder form={form} canEdit={perms.can(FORMS_PERMISSION_COLLECTION, 'update')} canDelete={perms.can(FORMS_PERMISSION_COLLECTION, 'delete')} onDeleted={onBack} t={t} />
      </div>
      {tab === 'inbox' ? (
        <div role="tabpanel">
          <SubmissionsInbox
            form={form}
            rights={{
              update: perms.can(FORM_SUBMISSIONS_PERMISSION_COLLECTION, 'update'),
              remove: perms.can(FORM_SUBMISSIONS_PERMISSION_COLLECTION, 'delete'),
              reveal: perms.can(FORM_SUBMISSIONS_PERMISSION_COLLECTION, 'read_decrypted'),
            }}
            t={t}
          />
        </div>
      ) : null}
    </div>
  );
}
