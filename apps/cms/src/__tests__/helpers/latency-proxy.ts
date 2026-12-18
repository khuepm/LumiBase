/**
 * A TCP proxy that adds network distance in front of a local server (#932).
 *
 * Every chunk is delivered `rttMs / 2` after it arrived, in order, in both
 * directions, so one request/response exchange costs one extra `rttMs`. It
 * models latency only: no bandwidth limit, loss or jitter. `cut()` drops all
 * connections and refuses new ones (a dead host); `hang()` keeps accepting but
 * forwards nothing (a black hole).
 *
 * Node only. Used by tests and by `scripts/bench-read-replica.ts`.
 */
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

export interface LatencyProxy {
  readonly port: number;
  /** `url` with its host and port replaced by the proxy's. */
  rewrite(url: string): string;
  setRtt(ms: number): void;
  cut(): void;
  hang(): void;
  restore(): void;
  close(): Promise<void>;
}

export async function startLatencyProxy(targetUrl: string, rttMs: number): Promise<LatencyProxy> {
  const target = new URL(targetUrl);
  const sockets = new Set<Socket>();
  let rtt = rttMs;
  let mode: 'on' | 'cut' | 'hang' = 'on';

  const pipe = (from: Socket, to: Socket) => {
    from.on('data', (chunk) => {
      if (mode === 'hang') return;
      // Equal timers fire in creation order, so chunks stay in order.
      setTimeout(() => {
        if (!to.destroyed) to.write(chunk);
      }, rtt / 2);
    });
    from.on('close', () => setTimeout(() => to.destroy(), rtt / 2));
    from.on('error', () => to.destroy());
  };

  const server: Server = createServer((client) => {
    if (mode === 'cut') {
      client.destroy();
      return;
    }
    const upstream = connect(Number(target.port || 5432), target.hostname);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    }
    pipe(client, upstream);
    pipe(upstream, client);
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const port = (server.address() as AddressInfo).port;
  const dropAll = () => {
    for (const s of sockets) s.destroy();
  };

  return {
    port,
    rewrite(url) {
      const u = new URL(url);
      u.hostname = '127.0.0.1';
      u.port = String(port);
      return u.toString();
    },
    setRtt(ms) {
      rtt = ms;
    },
    cut() {
      mode = 'cut';
      dropAll();
    },
    hang() {
      mode = 'hang';
    },
    restore() {
      mode = 'on';
    },
    async close() {
      dropAll();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
