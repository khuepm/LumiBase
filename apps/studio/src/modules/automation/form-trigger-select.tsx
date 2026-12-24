import { useQuery } from '@tanstack/react-query';
import { getApiClient } from '@/lib/api';

interface FormOption {
  id: string;
  key: string;
  name: string;
}

/** Event trigger on a form submission (#922). Picking a form replaces the content-change filters. */
export function FormTriggerSelect({ value, onChange }: { value: unknown; onChange: (next: string | undefined) => void }) {
  const query = useQuery({
    queryKey: ['flow-form-options'],
    queryFn: async () => (await getApiClient().rawRequest<FormOption[]>('/api/v1/forms')).data,
    retry: false,
  });
  const forms = query.data ?? [];
  const current = Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : '';
  const known = current === '' || current === '*' || forms.some((f) => f.key === current);
  return (
    <div>
      <label className="text-[10px] font-medium text-muted-foreground">Form submission (none = content changes)</label>
      <select
        value={current}
        onChange={(e) => onChange(e.target.value || undefined)}
        aria-label="Form submission"
        className="w-full rounded-md border bg-background px-2 py-1 text-xs outline-none focus:border-primary mt-1"
      >
        <option value="">None</option>
        {forms.length > 0 && <option value="*">Any form</option>}
        {/* A trigger set through the API or for a form this user cannot list. */}
        {!known && <option value={current}>{current}</option>}
        {forms.map((f) => (
          <option key={f.id} value={f.key}>
            {f.name}
          </option>
        ))}
        {query.isSuccess && forms.length === 0 && <option disabled>No item</option>}
      </select>
      {query.isSuccess && forms.length === 0 && (
        <p className="text-[9px] text-muted-foreground mt-0.5">No forms yet. Create one under Settings → Forms.</p>
      )}
      {query.isError && <p className="text-[9px] text-muted-foreground mt-0.5">You cannot list forms, so only the current choice is shown.</p>}
    </div>
  );
}
