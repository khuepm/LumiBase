/**
 * Feature gate — contracts.
 *
 * A deployment that adds modules on top of the CMS needs a way to say which of
 * them exist for a tenant, so a client can leave out the UI of a module that
 * is not installed. This seam is that statement, and nothing more: the CMS
 * reports the list through a discovery endpoint and Studio renders an optional
 * slot only for a listed feature.
 *
 * One rule bounds the seam: no built-in behaviour may depend on the gate, now
 * or later. Everything that ships with the CMS is ungated — the gate describes
 * additions only. With nothing registered the list is empty.
 */

import type { SeamContext, TenantRef } from './index';

export interface FeatureGate<TRuntime = unknown> {
  /** Names of the additional features available to `tenant`. */
  list(ctx: SeamContext<TRuntime>, tenant: TenantRef): Promise<readonly string[]>;
  /** Whether one additional feature is available to `tenant`. */
  isEnabled(ctx: SeamContext<TRuntime>, tenant: TenantRef, feature: string): Promise<boolean>;
}

/**
 * Shape of a feature name: lower-case segments of letters, digits and `-` or
 * `_`, separated by `.` or `:`, at most 64 characters — `reports`,
 * `reports.export`, `acme:reports`. Names are chosen by the implementation.
 */
export const FEATURE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*(?:[.:][a-z0-9][a-z0-9_-]*)*$/;

export const FEATURE_NAME_MAX_LENGTH = 64;

/** Whether `value` is a well-formed feature name. */
export function isFeatureName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= FEATURE_NAME_MAX_LENGTH
    && FEATURE_NAME_PATTERN.test(value);
}

/** Response body of the discovery endpoint, `GET /api/v1/system/features`. */
export interface FeatureDiscoveryBody {
  data: {
    /** Sorted, without duplicates. Empty when nothing is registered. */
    features: string[];
  };
}
