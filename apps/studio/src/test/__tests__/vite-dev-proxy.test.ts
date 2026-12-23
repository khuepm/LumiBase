import { describe, expect, it } from 'vitest';
import type { ProxyOptions, UserConfig } from 'vite';
import config from '../../../vite.config';

/**
 * QA 2026-12-19: on the Studio dev server (:2026) Live Mode, presence and
 * co-editing never connected, because the `/api` proxy forwarded HTTP but
 * not WebSocket upgrades to `/api/v1/realtime`.
 */
describe('Studio dev server proxy', () => {
  it('forwards WebSocket upgrades on /api', () => {
    const proxy = (config as UserConfig).server?.proxy as Record<string, ProxyOptions> | undefined;
    expect(proxy?.['/api']).toMatchObject({ ws: true, changeOrigin: true });
  });
});
