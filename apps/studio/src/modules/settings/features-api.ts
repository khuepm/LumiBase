import type {
  FeatureChangeView,
  FeaturePreflightResult,
  FeatureVerifyResult,
  FeatureView,
} from '@lumibase/contracts/feature-catalog';
import { getApiClient } from '@/lib/api';

/** Client of `/api/v1/system/feature-catalog`. Site admins only (enforced by the CMS). */

const BASE = '/api/v1/system/feature-catalog';

export type FeatureFlagChange = Record<string, boolean | null>;

export const featuresQueryKey = (siteId: string) => ['feature-catalog', siteId] as const;

async function post<T>(path: string, body: unknown): Promise<T> {
  return (await getApiClient().rawRequest<T>(`${BASE}${path}`, { method: 'POST', body: JSON.stringify(body) })).data;
}

export const fetchFeatures = async (): Promise<FeatureView[]> => (await getApiClient().rawRequest<FeatureView[]>(BASE)).data;

export const verifyFeature = async (key: string): Promise<FeatureVerifyResult> =>
  (await getApiClient().rawRequest<FeatureVerifyResult>(`${BASE}/features/${encodeURIComponent(key)}/verify`)).data;

export const preflightFeature = (key: string, flags: FeatureFlagChange) =>
  post<FeaturePreflightResult>(`/features/${encodeURIComponent(key)}/preflight`, { change: { flags } });

export const changeFeature = (key: string, body: { flags: FeatureFlagChange; reason: string; expectedFingerprint?: string }) =>
  post<unknown>(`/features/${encodeURIComponent(key)}/changes`, body);

export const rollbackChange = (id: string, reason: string) =>
  post<unknown>(`/changes/${encodeURIComponent(id)}/rollback`, { reason });

export async function fetchChanges(cursor: string | null): Promise<{ changes: FeatureChangeView[]; nextCursor: string | null }> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  const res = await getApiClient().rawRequest<FeatureChangeView[]>(`${BASE}/changes${query}`);
  return { changes: res.data, nextCursor: (res.meta as { nextCursor?: string | null } | undefined)?.nextCursor ?? null };
}
