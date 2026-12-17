import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Loader2, ShieldCheck } from 'lucide-react';
import { getActiveSite, getActiveToken } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { useCaptchaT } from './captcha-i18n';

/**
 * Settings → Bot protection (#1261). Edits the site setting
 * `auth.captcha` through the generic settings store (`GET /settings/:key`,
 * `POST /settings`, site admin only); the server validates the value
 * (`settings-write-guard.ts`), and its refusal message is shown as is.
 *
 * Only the secret's variable NAME is configured here: the secret lives in the
 * deployment's environment (`LUMIBASE_CAPTCHA_SECRET[_X]`), never in settings.
 *
 * Same bearer + `getApiBaseUrl()` plumbing as the other settings pages, so it
 * works cross-origin and in the desktop shell (contract C2). The captcha only
 * applies to the site's end users; Studio's own sign-in is never challenged.
 */

export const CAPTCHA_SETTING_KEY = 'auth.captcha';
export const CAPTCHA_ACTIONS = ['register', 'login', 'forgot_password', 'otp_request', 'magic_link', 'resend_verification'] as const;
export type CaptchaAction = (typeof CAPTCHA_ACTIONS)[number];
export const CAPTCHA_FAILURE_POLICIES = ['fail_open_with_stricter_limits', 'fail_closed'] as const;
export type CaptchaFailurePolicy = (typeof CAPTCHA_FAILURE_POLICIES)[number];

export interface CaptchaSettingValue {
  enabled: boolean;
  provider: 'turnstile';
  siteKey: string;
  secretRef: string;
  endpoints: CaptchaAction[];
  hostnames: string[];
  failurePolicy: CaptchaFailurePolicy;
  degradedLimit: { maxPerWindow: number; windowSeconds: number };
}

const DEFAULTS: CaptchaSettingValue = {
  enabled: false,
  provider: 'turnstile',
  siteKey: '',
  secretRef: 'LUMIBASE_CAPTCHA_SECRET',
  endpoints: [...CAPTCHA_ACTIONS],
  hostnames: [],
  failurePolicy: 'fail_open_with_stricter_limits',
  degradedLimit: { maxPerWindow: 5, windowSeconds: 600 },
};

export const CAPTCHA_QUERY_KEY = ['settings', CAPTCHA_SETTING_KEY] as const;

const headers = () => ({
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'X-Lumi-Site': getActiveSite(),
  'X-Lumi-Client': 'studio',
  Authorization: `Bearer ${getActiveToken()}`,
});

const url = (path: string) => `${getApiBaseUrl()}${path}`;

async function errorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { errors?: { message?: string }[] } | null;
  return body?.errors?.[0]?.message ?? fallback;
}

/** Merge a stored value over the defaults, keeping only fields of the right type. */
function fromStored(value: unknown): CaptchaSettingValue {
  if (!value || typeof value !== 'object') return DEFAULTS;
  const v = value as Partial<Record<keyof CaptchaSettingValue, unknown>>;
  const limit = v.degradedLimit as { maxPerWindow?: unknown; windowSeconds?: unknown } | undefined;
  return {
    enabled: v.enabled === true,
    provider: 'turnstile',
    siteKey: typeof v.siteKey === 'string' ? v.siteKey : '',
    secretRef: typeof v.secretRef === 'string' ? v.secretRef : DEFAULTS.secretRef,
    endpoints: Array.isArray(v.endpoints)
      ? CAPTCHA_ACTIONS.filter((a) => (v.endpoints as unknown[]).includes(a))
      : DEFAULTS.endpoints,
    hostnames: Array.isArray(v.hostnames) ? v.hostnames.filter((h): h is string => typeof h === 'string') : [],
    failurePolicy: v.failurePolicy === 'fail_closed' ? 'fail_closed' : 'fail_open_with_stricter_limits',
    degradedLimit: {
      maxPerWindow: typeof limit?.maxPerWindow === 'number' ? limit.maxPerWindow : DEFAULTS.degradedLimit.maxPerWindow,
      windowSeconds: typeof limit?.windowSeconds === 'number' ? limit.windowSeconds : DEFAULTS.degradedLimit.windowSeconds,
    },
  };
}

async function fetchSetting(fallback: string): Promise<CaptchaSettingValue> {
  const res = await fetch(url(`/api/v1/settings/${CAPTCHA_SETTING_KEY}`), { headers: headers() });
  if (res.status === 404) return DEFAULTS;
  if (!res.ok) throw new Error(await errorMessage(res, fallback));
  const body = (await res.json()) as { data?: { value?: unknown } };
  return fromStored(body.data?.value);
}

export function parseHostnames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
}

export function CaptchaSettingsPage() {
  const t = useCaptchaT();
  const query = useQuery({ queryKey: CAPTCHA_QUERY_KEY, queryFn: () => fetchSetting(t('loadError')) });
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <header className="space-y-1">
        <h1 className="flex items-center gap-2 text-3xl font-semibold tracking-tight">
          <ShieldCheck className="h-6 w-6" /> {t('title')}
        </h1>
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
      </header>
      {query.isLoading ? (
        <p className="text-muted-foreground">{t('loading')}</p>
      ) : query.isError ? (
        <p className="text-destructive">{(query.error as Error).message}</p>
      ) : (
        <CaptchaForm initial={query.data ?? DEFAULTS} />
      )}
    </div>
  );
}

function CaptchaForm({ initial }: { initial: CaptchaSettingValue }) {
  const t = useCaptchaT();
  const qc = useQueryClient();
  const id = useId();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [siteKey, setSiteKey] = useState(initial.siteKey);
  const [secretRef, setSecretRef] = useState(initial.secretRef);
  const [endpoints, setEndpoints] = useState<CaptchaAction[]>(initial.endpoints);
  const [hostnames, setHostnames] = useState(initial.hostnames.join('\n'));
  const [failurePolicy, setFailurePolicy] = useState<CaptchaFailurePolicy>(initial.failurePolicy);
  const [maxPerWindow, setMaxPerWindow] = useState(String(initial.degradedLimit.maxPerWindow));
  const [windowSeconds, setWindowSeconds] = useState(String(initial.degradedLimit.windowSeconds));
  const [message, setMessage] = useState<string | null>(null);

  const missingSiteKey = enabled && !siteKey.trim();

  const save = useMutation({
    mutationFn: async () => {
      const value: CaptchaSettingValue = {
        enabled,
        provider: 'turnstile',
        siteKey: siteKey.trim(),
        secretRef: secretRef.trim(),
        endpoints: CAPTCHA_ACTIONS.filter((a) => endpoints.includes(a)),
        hostnames: parseHostnames(hostnames),
        failurePolicy,
        degradedLimit: { maxPerWindow: Number(maxPerWindow), windowSeconds: Number(windowSeconds) },
      };
      const res = await fetch(url('/api/v1/settings'), {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ key: CAPTCHA_SETTING_KEY, value }),
      });
      if (!res.ok) throw new Error(await errorMessage(res, t('saveError')));
    },
    onSuccess: () => {
      setMessage(t('saved'));
      void qc.invalidateQueries({ queryKey: CAPTCHA_QUERY_KEY });
    },
    onError: (err: Error) => setMessage(err.message),
  });

  const toggleEndpoint = (action: CaptchaAction, on: boolean) =>
    setEndpoints((prev) => (on ? [...prev.filter((a) => a !== action), action] : prev.filter((a) => a !== action)));

  const input = 'w-full rounded-md border bg-background px-3 py-2 text-sm';

  return (
    <section className="space-y-5 rounded-lg border p-5">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t('enabled')}
      </label>

      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('provider')}</span>
        <select className={input} value="turnstile" disabled>
          <option value="turnstile">{t('providers.turnstile')}</option>
        </select>
      </label>

      <div className="space-y-1 text-sm">
        <label htmlFor={`${id}-site-key`} className="font-medium">{t('siteKey')}</label>
        <input id={`${id}-site-key`} className={`${input} font-mono`} value={siteKey} onChange={(e) => setSiteKey(e.target.value)} />
        <p className="text-xs text-muted-foreground">{t('siteKeyHint')}</p>
        {missingSiteKey && <p className="text-xs text-destructive">{t('siteKeyRequired')}</p>}
      </div>

      <div className="space-y-1 text-sm">
        <label htmlFor={`${id}-secret-ref`} className="font-medium">{t('secretRef')}</label>
        <input
          id={`${id}-secret-ref`}
          className={`${input} font-mono`}
          autoComplete="off"
          value={secretRef}
          onChange={(e) => setSecretRef(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">{t('secretRefHint')}</p>
      </div>

      <fieldset className="space-y-2 text-sm">
        <legend className="font-medium">{t('endpoints')}</legend>
        <p className="text-xs text-muted-foreground">{t('endpointsHint')}</p>
        {CAPTCHA_ACTIONS.map((action) => (
          <label key={action} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={endpoints.includes(action)}
              onChange={(e) => toggleEndpoint(action, e.target.checked)}
            />
            {t(`endpoint.${action}`)}
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{t('action', { action })}</code>
          </label>
        ))}
        {endpoints.length === 0 && <p className="text-xs text-destructive">{t('noEndpoints')}</p>}
      </fieldset>

      <div className="space-y-1 text-sm">
        <label htmlFor={`${id}-hostnames`} className="font-medium">{t('hostnames')}</label>
        <textarea
          id={`${id}-hostnames`}
          className={`${input} font-mono`}
          rows={3}
          value={hostnames}
          placeholder="shop.example.com"
          onChange={(e) => setHostnames(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">{t('hostnamesHint')}</p>
      </div>

      <div className="space-y-1 text-sm">
        <label htmlFor={`${id}-failure`} className="font-medium">{t('failurePolicy')}</label>
        <select
          id={`${id}-failure`}
          className={input}
          value={failurePolicy}
          onChange={(e) => setFailurePolicy(e.target.value as CaptchaFailurePolicy)}
        >
          {CAPTCHA_FAILURE_POLICIES.map((p) => (
            <option key={p} value={p}>{t(`failurePolicies.${p}`)}</option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground">{t('failurePolicyHint')}</p>
      </div>

      {failurePolicy === 'fail_open_with_stricter_limits' && (
        <fieldset className="space-y-2 text-sm">
          <legend className="font-medium">{t('degradedLimit')}</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span>{t('degradedMax')}</span>
              <input className={input} type="number" min={1} max={100} value={maxPerWindow} onChange={(e) => setMaxPerWindow(e.target.value)} />
            </label>
            <label className="block space-y-1">
              <span>{t('degradedWindow')}</span>
              <input className={input} type="number" min={60} max={86400} value={windowSeconds} onChange={(e) => setWindowSeconds(e.target.value)} />
            </label>
          </div>
        </fieldset>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => save.mutate()}
          disabled={save.isPending || missingSiteKey}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />} {t('save')}
        </button>
        {message && (
          <p role="status" className="text-sm text-muted-foreground">
            {message}
          </p>
        )}
      </div>
    </section>
  );
}
