import type { FeatureFinding } from '@lumibase/contracts/feature-catalog';
import { runFlowDoctor } from '../../../services/flow-doctor';
import { FLOWS_MAIL_FLAG } from '../../../services/flow-mail-policy';
import { FLOW_CODES } from '../codes';
import type { CoreSourceDefinition } from './types';

const SEVERITY = { fail: 'blocker', warn: 'warning', off: 'info' } as const;
/** About how the deployment sends mail; no news for a site whose flows do not send any. */
const ONLY_WITH_MAIL: ReadonlySet<string> = new Set(['mail.flag', 'mail.transport', 'mail.from', 'mail.quota']);
/** The descriptor names the switch for these, so both sources describe the same finding. */
const ABOUT_MAIL_FLAG: ReadonlySet<string> = new Set(['FLOW_MAIL_QUOTA_UNAVAILABLE', 'MAIL_LEGACY_NODE']);

/** The flows doctor, without its report per flow. */
export const flowsSource: CoreSourceDefinition = {
  id: 'flows',
  audience: 'site',
  codes: FLOW_CODES,
  collect: async ({ db, siteId, env, runtime, now }) => {
    const { checks } = await runFlowDoctor({ db, siteId, env, cache: runtime?.cache, now });
    const mailOn = checks.some((check) => check.id === 'mail.flag' && check.status === 'pass');
    return checks.flatMap(({ id, status, code, message, detail }) =>
      status === 'pass' || code === undefined || (!mailOn && ONLY_WITH_MAIL.has(id))
        ? []
        : [{
            code,
            severity: SEVERITY[status],
            message: message ?? '',
            check: `flows.${id}`,
            ...(ABOUT_MAIL_FLAG.has(code) ? { target: FLOWS_MAIL_FLAG } : {}),
            ...(detail ? { data: detail as FeatureFinding['data'] } : {}),
          }],
    );
  },
};
