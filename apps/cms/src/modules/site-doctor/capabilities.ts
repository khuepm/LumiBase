import type { CapabilityStatus, DoctorCapability, DoctorEvidence } from '@lumibase/contracts/site-doctor';
import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { AppEnv } from '../../env';
import { backgroundAiScope, resolveModelRoute } from '../../services/ai-provider-resolution';
import { EmailService } from '../../services/email/email-service';
import { runtimeProviderProbe } from '../feature-catalog/provider-probe';
import { READ_PROBE_LIMIT_MS, readProbe, type ReadProbeCapability, type ReadProbeResult } from './probes/read';
import type { CapabilityFact, SourceFinding } from './sources/types';

/**
 * What is known about each provider the site depends on. Only levels of
 * evidence leave this file: never a provider name, model, host or error.
 */

export interface CapabilityDeps {
  readonly db: Database;
  readonly siteId: string;
  readonly env: Readonly<Record<string, unknown>>;
  readonly runtime?: RuntimeContext;
}

const fact = (capability: DoctorCapability, evidence: DoctorEvidence, findings: readonly SourceFinding[]): CapabilityFact => {
  const status: CapabilityStatus = { capability, evidence, probe: 'none' };
  return { status, findings };
};

const finding = (
  capability: DoctorCapability,
  rest: Pick<SourceFinding, 'code' | 'severity' | 'message'> & Partial<SourceFinding>,
): SourceFinding => ({ check: `capability.${capability}`, data: { capability }, ...rest });

const configured = (capability: DoctorCapability, extra: readonly SourceFinding[] = []) =>
  fact(capability, 'configured', [
    finding(capability, {
      code: 'PROVIDER_UNVERIFIED',
      severity: 'info',
      target: capability,
      message: `The ${capability} provider is configured. Whether it works has not been checked.`,
      data: { capability, probe: 'none' },
    }),
    ...extra,
  ]);

const unknown = (capability: DoctorCapability, extra: readonly SourceFinding[] = []) =>
  fact(capability, 'unknown', [
    finding(capability, {
      code: 'PROVIDER_STATE_UNKNOWN',
      severity: 'warning',
      target: capability,
      message: `Whether the ${capability} provider is configured could not be determined.`,
      data: { provider: capability },
    }),
    ...extra,
  ]);

const probed = (capability: ReadProbeCapability, result: ReadProbeResult | null): CapabilityFact => {
  if (!result) return configured(capability);
  const { ok, reason, at } = result;
  return {
    status: { capability, evidence: ok ? 'verified' : 'failed', verifiedAt: at.toISOString(), verifiedBy: 'read_probe', probe: 'none' },
    findings: ok
      ? []
      : [
          finding(capability, {
            code: 'PROVIDER_UNREACHABLE',
            severity: 'blocker',
            target: capability,
            message: `The ${capability} provider did not answer a read.`,
            data: { capability, reason: reason ?? 'error' },
          }),
        ],
  };
};

async function llm({ db, siteId, env, runtime }: CapabilityDeps): Promise<CapabilityFact> {
  try {
    const scope = backgroundAiScope({ runtime: runtime ?? {}, env: { ...env }, siteId, db });
    if (await resolveModelRoute(scope, 'generation')) return configured('llm');
  } catch (err) {
    // A resolver that fails, or a credential that is named but not set.
    console.warn('[site-doctor] model route not resolved', { siteId, error: formatSafeError(err) });
    return unknown('llm');
  }
  return fact('llm', 'not_configured', [
    finding('llm', {
      code: 'LLM_ECHO_ONLY',
      severity: 'warning',
      message: 'No AI provider is configured. Chat answers come from the offline stub, and generation is refused.',
    }),
  ]);
}

function email({ env }: CapabilityDeps): CapabilityFact {
  const service = EmailService.fromEnv(env as unknown as AppEnv['Bindings']);
  if (!service) {
    return fact('email', 'not_configured', [
      finding('email', {
        code: 'EMAIL_TRANSPORT_MISSING',
        severity: 'warning',
        message: 'This deployment has no email transport, so invitations and notifications are not sent.',
      }),
    ]);
  }
  const from = typeof env.LUMIBASE_MAIL_FROM === 'string' && env.LUMIBASE_MAIL_FROM !== ''
    ? []
    : [
        finding('email', {
          code: 'EMAIL_FROM_DEFAULT',
          severity: 'info',
          message: 'LUMIBASE_MAIL_FROM is not set. Mail providers usually refuse the built-in sender address.',
        }),
      ];
  // MailChannels is what Workers fall back to when nothing is bound: nobody configured it.
  return service.transportKind === 'mailchannels' ? unknown('email', from) : configured('email', from);
}

/** Longer than a read probe may take. */
export const CAPABILITIES_LIMIT_MS = READ_PROBE_LIMIT_MS + 1_000;

export async function capabilityFacts(deps: CapabilityDeps): Promise<CapabilityFact[]> {
  const probe = deps.runtime && runtimeProviderProbe(deps.runtime, deps.env);
  const provider = async (name: ReadProbeCapability): Promise<CapabilityFact> => {
    const state = (await probe?.(name)) ?? null;
    if (state === null || !deps.runtime) return unknown(name);
    if (state) return probed(name, await readProbe(name, deps.runtime));
    return fact(name, 'not_configured', [
      finding(name, {
        code: 'PROVIDER_MISSING',
        // What needs it reports a blocker of its own.
        severity: 'warning',
        target: name,
        message: `The ${name} provider is not configured.`,
        data: { provider: name },
      }),
    ]);
  };
  return Promise.all([llm(deps), provider('queue'), provider('search'), email(deps), provider('storage'), provider('cache')]);
}
