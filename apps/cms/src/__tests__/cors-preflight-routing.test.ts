import { afterEach, describe, expect, it } from 'vitest';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import app from '../index';
import { setRuntimeFactory } from '../middleware/runtime';
import type { AppEnv } from '../env';

const origin = 'https://studio.example.test';
const env = { LUMIBASE_RUNTIME: 'docker', CORS_ALLOWED_ORIGINS: origin } as AppEnv['Bindings'];

afterEach(() => setRuntimeFactory(null));

function withRuntime() {
  setRuntimeFactory(() => ({ cache: new MemoryCacheProvider() }) as unknown as RuntimeContext);
}

describe('CORS preflight routing', () => {
  it('allows the Prefer header the Copilot sends to /ai/chat', async () => {
    withRuntime();
    const res = await app.request(
      '/api/v1/ai/chat',
      {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type,prefer,x-lumi-site',
        },
      },
      env,
    );
    expect(res.status).toBe(204);
    const allowed = res.headers.get('Access-Control-Allow-Headers')!.toLowerCase().split(',');
    expect(allowed).toContain('prefer');
  });

  it('still answers a browser preflight to /files/tus as CORS', async () => {
    withRuntime();
    const res = await app.request(
      '/api/v1/files/tus',
      {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'upload-offset,tus-resumable' },
      },
      env,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
  });

  it('lets a TUS discovery OPTIONS (no Access-Control-Request-Method) reach the files route', async () => {
    withRuntime();
    const res = await app.request('/api/v1/files/tus', { method: 'OPTIONS', headers: { 'Tus-Resumable': '1.0.0' } }, env);
    // Not swallowed by cors(): its preflight answer carries Allow-Methods.
    expect(res.headers.get('Access-Control-Allow-Methods')).toBeNull();
  });
});
