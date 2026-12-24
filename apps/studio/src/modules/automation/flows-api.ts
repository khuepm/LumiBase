import { studioFetch } from '@/lib/api';

/** A refused flows call, with the server's error code (`FLOW_VERSION_CONFLICT`, …). */
export class FlowsApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'FlowsApiError';
  }
}

export async function flowsApi(path: string, init?: RequestInit) {
  const res = await studioFetch(`/api/v1/flows${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { errors?: { code?: string; message?: string }[] };
    throw new FlowsApiError(body.errors?.[0]?.message ?? `Flows API error: ${res.status}`, body.errors?.[0]?.code);
  }
  return res.json();
}
