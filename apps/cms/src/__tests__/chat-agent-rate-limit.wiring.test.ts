import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The public chat-agent mounts (pre-auth, signature-verified) must run the
 * per-IP limiter before the router loads the integration and decrypts its
 * signing secret (F5). Pinned on the source so a refactor of `index.ts`
 * cannot drop it silently.
 */
describe('chat-agent public mounts are rate limited', () => {
  const index = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');

  it.each(['/api/v1/chat-agent/slack/*', '/api/v1/chat-agent/webhook/*'])('%s runs withChatAgentRateLimit', (path) => {
    const mount = index.split('\n').find((line) => line.includes(`app.use('${path}'`));
    expect(mount).toBeDefined();
    expect(mount).toContain('withChatAgentRateLimit()');
  });

  it('the limiter is mounted before the public router', () => {
    const limiter = index.indexOf("app.use('/api/v1/chat-agent/webhook/*'");
    const router = index.indexOf("app.route('/api/v1/chat-agent', chatAgentPublicRouter)");
    expect(limiter).toBeGreaterThan(-1);
    expect(router).toBeGreaterThan(limiter);
  });
});
