import type { AppEnv } from '../../../env';
import { formsStatus, type FormsCheck } from '../../forms/status';
import { FORM_CODES } from '../codes';
import type { CoreSourceDefinition } from './types';

const SEVERITY = { fail: 'blocker', warn: 'warning' } as const;
/** The switch is on when this runs, and the address is about one request, not the site. */
const NOT_ABOUT_THE_SITE: ReadonlySet<FormsCheck['id']> = new Set<FormsCheck['id']>(['release', 'site', 'client_ip']);

/** The status of forms, while they are on. */
export const formsSource: CoreSourceDefinition = {
  id: 'forms',
  audience: 'site',
  codes: FORM_CODES,
  applies: ({ features }) => features.isFlagEnabled('forms'),
  collect: async ({ db, siteId, env, runtime, now, request }) => {
    const { checks } = await formsStatus({
      db,
      siteId,
      keys: runtime?.keys,
      rateLimiter: runtime?.rateLimiter,
      env: env as unknown as AppEnv['Bindings'],
      flag: { released: true, enabled: true },
      clientIp: request?.clientIp ?? 'none',
      now,
    });
    return checks.flatMap(({ id, status, code, message }) =>
      status === 'ok' || code === null || NOT_ABOUT_THE_SITE.has(id)
        ? []
        : [{ code, severity: SEVERITY[status], message: message ?? '', check: `forms.${id}` }],
    );
  },
};
