import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiKeyResource, ApiKeySecretResult, DomainResource } from '@lumibase/sdk';
import { Link } from '@tanstack/react-router';
import { Check, Copy, KeyRound, ShieldAlert, Smartphone } from 'lucide-react';
import { useId, useState } from 'react';
import { getActiveSite, getApiClient } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import { useConnectT } from './connect-app-i18n';
import { buildConnectSnippets, KEY_PLACEHOLDER } from './connect-snippets';

/** Option value for the shared API URL in the host picker. */
const SHARED = 'shared';

/** Active domains, primary first. Only these are live in the host mapping. */
export function activeDomains(domains: DomainResource[]): DomainResource[] {
  return domains
    .filter((d) => d.status === 'active')
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.hostname.localeCompare(b.hostname));
}

/** Publishable keys that still work. */
export function usablePublishableKeys(keys: ApiKeyResource[], now = Date.now()): ApiKeyResource[] {
  return keys.filter(
    (k) => k.publishable && !k.revokedAt && (!k.expiresAt || Date.parse(k.expiresAt) > now),
  );
}

/**
 * A key with no role and no policy: the items endpoint resolves read access
 * from those bindings only, so such a key is answered 403. A key created here
 * is always one (create takes no role or policy).
 */
export function keyHasNoAccess(key: Pick<ApiKeyResource, 'roles' | 'policies'>): boolean {
  return (key.roles?.length ?? 0) === 0 && (key.policies?.length ?? 0) === 0;
}

/**
 * Settings → Developer → Connect your app.
 *
 * Shows the client snippet for a web or mobile app: the API host (a verified
 * domain of this site, or the shared API URL plus the site id) and a
 * publishable key, picked from the existing ones or created here. All calls go
 * through the Studio SDK client and `getApiBaseUrl()` (shell contracts C2/C6).
 */
export function ConnectAppPage() {
  const t = useConnectT();
  const client = getApiClient();
  const qc = useQueryClient();
  const siteId = getActiveSite();
  const sharedUrl = getApiBaseUrl() || window.location.origin;

  const domainsQuery = useQuery({
    queryKey: ['domains'],
    queryFn: async () => (await client.domains.list()).data,
  });
  const keysQuery = useQuery({
    queryKey: ['access', 'api-keys'],
    queryFn: async () => (await client.apiKeys.list()).data,
  });

  const domains = activeDomains(domainsQuery.data ?? []);
  const listed = usablePublishableKeys(keysQuery.data ?? []);
  const [created, setCreated] = useState<ApiKeySecretResult | null>(null);
  // A key created here is usable before the list refetch lands.
  const keys = created && !listed.some((k) => k.id === created.id) ? [created, ...listed] : listed;

  const [hostChoice, setHostChoice] = useState<string | null>(null);
  const [keyChoice, setKeyChoice] = useState<string | null>(null);
  const [name, setName] = useState('');

  const host = hostChoice ?? domains[0]?.hostname ?? SHARED;
  const usingShared = host === SHARED || !domains.some((d) => d.hostname === host);
  const selectedKey = keys.find((k) => k.id === (keyChoice ?? created?.id)) ?? (keyChoice ? undefined : keys[0]);

  const apiKey =
    created && selectedKey?.id === created.id
      ? created.token
      : selectedKey
        ? `${selectedKey.prefix}…`
        : KEY_PLACEHOLDER;

  const snippets = buildConnectSnippets({
    url: usingShared ? sharedUrl : `https://${host}`,
    apiKey,
    siteId: usingShared ? siteId : undefined,
  });

  const createKey = useMutation({
    mutationFn: async (keyName: string) =>
      (await client.apiKeys.create({ name: keyName, publishable: true, allowedOrigins: [] })).data,
    onSuccess: (data) => {
      setCreated(data);
      setKeyChoice(data.id);
      setName('');
      void qc.invalidateQueries({ queryKey: ['access', 'api-keys'] });
    },
  });

  const hostId = useId();
  const keyId = useId();
  const nameId = useId();

  return (
    <div className="mx-auto max-w-3xl space-y-8 p-6">
      <header className="space-y-1">
        <h1 className="text-3xl font-semibold tracking-tight">{t('title')}</h1>
        <p className="text-sm text-muted-foreground">{t('description')}</p>
      </header>

      <section className="space-y-2">
        <label htmlFor={hostId} className="text-sm font-medium">
          {t('hostLabel')}
        </label>
        <select
          id={hostId}
          value={usingShared ? SHARED : host}
          onChange={(e) => setHostChoice(e.target.value)}
          className="block w-full rounded-md border bg-background px-3 py-2 text-sm"
        >
          {domains.map((d) => (
            <option key={d.id} value={d.hostname}>
              {d.hostname}
            </option>
          ))}
          <option value={SHARED}>{t('hostSharedOption', { url: sharedUrl })}</option>
        </select>
        <p className="text-xs text-muted-foreground">
          {usingShared ? t('hostSharedHint') : t('hostDomainHint')}
        </p>
        {domainsQuery.isError ? (
          <p className="text-xs text-muted-foreground">{t('domainsUnavailable')}</p>
        ) : domainsQuery.isSuccess && domains.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('noDomains')}</p>
        ) : null}
      </section>

      <section className="space-y-2">
        <label htmlFor={keyId} className="text-sm font-medium">
          {t('keyLabel')}
        </label>
        {keysQuery.isError ? (
          <p className="text-xs text-destructive">{t('keysUnavailable')}</p>
        ) : (
          <select
            id={keyId}
            value={selectedKey?.id ?? ''}
            onChange={(e) => setKeyChoice(e.target.value)}
            disabled={keys.length === 0}
            className="block w-full rounded-md border bg-background px-3 py-2 text-sm"
          >
            {keys.length === 0 && <option value="">{t('keyNone')}</option>}
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} ({k.prefix}…)
              </option>
            ))}
          </select>
        )}
        {created && selectedKey?.id === created.id ? (
          <p role="status" className="text-xs text-emerald-600">
            {t('createdNotice')}
          </p>
        ) : selectedKey ? (
          <p className="text-xs text-muted-foreground">{t('keyPrefixHint')}</p>
        ) : null}
        {selectedKey && keyHasNoAccess(selectedKey) ? (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-1">
              <p>{t('keyNoAccess')}</p>
              <Link to="/access/api-keys" className="font-medium underline">
                {t('keyNoAccessLink')}
              </Link>
            </div>
          </div>
        ) : null}

        <form
          className="flex flex-wrap items-end gap-2 rounded-md border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = name.trim();
            if (trimmed) createKey.mutate(trimmed);
          }}
        >
          <div className="flex-1 space-y-1">
            <label htmlFor={nameId} className="flex items-center gap-1 text-xs font-medium">
              <KeyRound className="h-3 w-3" /> {t('createTitle')}
            </label>
            <input
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('createNamePlaceholder')}
              aria-label={t('createName')}
              className="block w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={!name.trim() || createKey.isPending}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {createKey.isPending ? t('creating') : t('createButton')}
          </button>
          {createKey.isError && (
            <p role="alert" className="w-full text-xs text-destructive">
              {t('createFailed', {
                message: createKey.error instanceof Error ? createKey.error.message : String(createKey.error),
              })}
            </p>
          )}
        </form>
        <p className="text-xs text-muted-foreground">{t('originsHint')}</p>
      </section>

      <Snippet title={t('javascriptTitle')} code={snippets.javascript} copyLabel={t('copy')} copiedLabel={t('copied')} />
      <Snippet title={t('curlTitle')} code={snippets.curl} copyLabel={t('copy')} copiedLabel={t('copied')} />

      <section className="space-y-2 rounded-md border p-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Smartphone className="h-4 w-4" /> {t('notesTitle')}
        </h2>
        <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
          <li>{t('notePublic')}</li>
          <li>{t('noteOrigin')}</li>
          <li>{t('noteWrites')}</li>
          <li>{t('noteNative')}</li>
        </ul>
      </section>
    </div>
  );
}

function Snippet(props: { title: string; code: string; copyLabel: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">{props.title}</h2>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(props.code);
              setCopied(true);
            } catch {
              // No clipboard (insecure context or a webview without it, C5):
              // the snippet stays selectable in the <pre>.
            }
          }}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {copied ? props.copiedLabel : props.copyLabel}
        </button>
      </div>
      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
        <code>{props.code}</code>
      </pre>
    </section>
  );
}
