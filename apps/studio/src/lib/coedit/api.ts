import { getApiClient } from '@/lib/api';
import type { CoEditState, CoEditTransport } from './provider';

/** HTTP side of co-editing (#854): `/api/v1/coedit`, through `getApiClient()` (DoD §2d). */
export const COEDIT_SESSION_HEADER = 'X-Lumi-Realtime-Session';

export const coEditTransport: CoEditTransport = {
  async getState(doc, stateVector) {
    const query = new URLSearchParams({ doc, ...(stateVector ? { sv: stateVector } : {}) });
    return (await getApiClient().rawRequest<CoEditState>(`/api/v1/coedit/state?${query}`)).data;
  },
  async postUpdate(body, sessionId) {
    return (
      await getApiClient().rawRequest<{
        generation: number;
        duplicate: boolean;
        checkpointed: boolean;
        checkpointError?: { code: string; message: string };
      }>('/api/v1/coedit/updates', {
        method: 'POST',
        headers: sessionId ? { [COEDIT_SESSION_HEADER]: sessionId } : undefined,
        body: JSON.stringify(body),
      })
    ).data;
  },
  async checkpoint(doc) {
    return (await getApiClient().rawRequest('/api/v1/coedit/checkpoint', { method: 'POST', body: JSON.stringify({ doc }) })).data;
  },
  async reset(doc) {
    return (await getApiClient().rawRequest('/api/v1/coedit/reset', { method: 'POST', body: JSON.stringify({ doc }) })).data;
  },
};
