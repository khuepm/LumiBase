/**
 * Tenant state guard — contracts.
 *
 * A site either exists or it does not; this seam adds an operating mode on top
 * of existence. An operator who registers a guard can put a site, or every
 * site of an organization, into a read-only or a suspended mode — for
 * maintenance, a migration or abuse handling — without deleting it and without
 * blocking it in front of the CMS.
 *
 * The CMS asks for the state at fixed points: once per request on the
 * authenticated API and on public delivery, and before background work (queue
 * consumers, scheduled sweeps) is done for a site. With nothing registered the
 * state is always `active` and nothing is looked up.
 *
 * What each mode means is decided by the CMS, not by the guard: the guard only
 * names the mode. A guard that fails, or does not answer within a few seconds
 * (`TENANT_STATE_TIMEOUT_MS` in the CMS), is treated as `active`.
 */

import type { SeamContext, TenantRef } from './index';

/** Operating modes, least to most restrictive. */
export const TENANT_MODES = ['active', 'read_only', 'suspended'] as const;

/**
 * - `active`: no restriction.
 * - `read_only`: reads and public delivery are served; writes are refused.
 *   Sign-in, the caller's own account routes and data export stay available.
 * - `suspended`: the authenticated API is refused except sign-in and data
 *   export; public delivery answers as if the site did not exist.
 */
export type TenantMode = (typeof TENANT_MODES)[number];

export interface TenantState {
  mode: TenantMode;
  /**
   * Optional machine-readable reason chosen by the implementation, e.g.
   * `maintenance`. Echoed in the refusal body on the authenticated API; never
   * sent on public delivery. The CMS never invents one.
   */
  reasonCode?: string;
}

export interface TenantStateGuard<TRuntime = unknown> {
  /**
   * The mode in force for `tenant`. Called on the request path, so an
   * implementation is expected to answer from a cache. `tenant.organizationId`
   * is `null` when the owner could not be determined.
   */
  getState(ctx: SeamContext<TRuntime>, tenant: TenantRef): Promise<TenantState>;
}

/** Whether `value` is one of {@link TENANT_MODES}. */
export function isTenantMode(value: unknown): value is TenantMode {
  return typeof value === 'string' && (TENANT_MODES as readonly string[]).includes(value);
}

/** Error codes of a refusal caused by the tenant's mode. */
export const TENANT_STATE_ERROR_CODES = {
  readOnly: 'TENANT_READ_ONLY',
  suspended: 'TENANT_SUSPENDED',
} as const;

export type TenantStateErrorCode =
  (typeof TENANT_STATE_ERROR_CODES)[keyof typeof TENANT_STATE_ERROR_CODES];

/** Error body of a refusal on the authenticated API, identical on REST, GraphQL and MCP. */
export interface TenantStateDenialBody {
  errors: [
    {
      code: TenantStateErrorCode;
      message: string;
      reasonCode?: string;
    },
  ];
}

const DENIAL_MESSAGES: Record<TenantStateErrorCode, string> = {
  TENANT_READ_ONLY: 'This site is read-only; changes are not accepted.',
  TENANT_SUSPENDED: 'This site is suspended.',
};

export function tenantStateDenialBody(state: {
  mode: Exclude<TenantMode, 'active'>;
  reasonCode?: string;
}): TenantStateDenialBody {
  const code = state.mode === 'suspended'
    ? TENANT_STATE_ERROR_CODES.suspended
    : TENANT_STATE_ERROR_CODES.readOnly;
  return {
    errors: [
      {
        code,
        message: DENIAL_MESSAGES[code],
        ...(state.reasonCode === undefined ? {} : { reasonCode: state.reasonCode }),
      },
    ],
  };
}
