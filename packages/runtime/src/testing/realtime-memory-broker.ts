/**
 * In-memory stand-in for a Redis server's pub/sub, for tests of the realtime
 * transport (#354) where no Redis is available. Test-only: exported from
 * `@lumibase/runtime/testing`, never from the production `docker` entry.
 *
 * It keeps the Redis semantics the transport depends on:
 * - a client receives a message once per channel it is SUBSCRIBEd to, however
 *   many times it subscribed (SUBSCRIBE is idempotent per connection);
 * - PUBLISH reaches every subscribed connection, including the publisher's
 *   own process (so skip-echo must be done by the receiver);
 * - delivery is asynchronous;
 * - a dropped connection loses its subscriptions, and while it is down
 *   commands fail immediately (`enableOfflineQueue: false`);
 * - on reconnect the client emits `ready` with no subscriptions;
 * - a `lazy` client starts in status `wait` and opens on `connect()`
 *   (ioredis `lazyConnect`).
 */
import { EventEmitter } from 'node:events';
import type { RealtimePubSubClient } from '../adapters/docker/realtime-redis';

export class MemoryPubSubClient extends EventEmitter implements RealtimePubSubClient {
  status = 'ready';
  readonly channels = new Set<string>();

  /** `connect()` calls, for assertions on lazy connection. */
  connectCalls = 0;

  constructor(
    private readonly broker: MemoryPubSubBroker,
    options: { lazy?: boolean } = {},
  ) {
    super();
    this.setMaxListeners(0);
    if (options.lazy) this.status = 'wait';
  }

  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.status !== 'wait') return;
    this.status = 'connecting';
    await Promise.resolve();
    this.restore();
  }

  private assertReady(): void {
    if (this.status !== 'ready') throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
  }

  async publish(channel: string, message: string): Promise<number> {
    this.assertReady();
    return this.broker.deliver(channel, message);
  }

  async subscribe(...channels: string[]): Promise<number> {
    this.assertReady();
    for (const c of channels) this.channels.add(c);
    return this.channels.size;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    this.assertReady();
    for (const c of channels) this.channels.delete(c);
    return this.channels.size;
  }

  async quit(): Promise<string> {
    this.status = 'end';
    this.channels.clear();
    this.broker.remove(this);
    this.emit('end');
    return 'OK';
  }

  disconnect(): void {
    void this.quit();
  }

  /** Simulate a lost connection. */
  drop(): void {
    if (this.status === 'end') return;
    this.status = 'reconnecting';
    this.channels.clear();
    this.emit('error', new Error('connect ECONNREFUSED'));
    this.emit('close');
  }

  /** Simulate a successful reconnect. */
  restore(): void {
    if (this.status === 'end') return;
    this.status = 'ready';
    this.emit('ready');
  }
}

export class MemoryPubSubBroker {
  private readonly clients = new Set<MemoryPubSubClient>();
  /** Every PUBLISH accepted, for assertions. */
  readonly published: Array<{ channel: string; message: string }> = [];

  client(options: { lazy?: boolean } = {}): MemoryPubSubClient {
    const c = new MemoryPubSubClient(this, options);
    this.clients.add(c);
    return c;
  }

  remove(c: MemoryPubSubClient): void {
    this.clients.delete(c);
  }

  deliver(channel: string, message: string): number {
    this.published.push({ channel, message });
    let n = 0;
    for (const c of this.clients) {
      if (c.status !== 'ready' || !c.channels.has(channel)) continue;
      n++;
      setImmediate(() => {
        if (c.status === 'ready' && c.channels.has(channel)) c.emit('message', channel, message);
      });
    }
    return n;
  }

  /** Inject a raw message as if another (possibly hostile) publisher sent it. */
  inject(channel: string, message: string): void {
    this.deliver(channel, message);
  }

  /** Simulate the Redis server going away. */
  goDown(): void {
    for (const c of this.clients) if (c.status !== 'wait') c.drop();
  }

  /** Simulate the Redis server coming back; clients reconnect. */
  goUp(): void {
    for (const c of this.clients) if (c.status !== 'wait') c.restore();
  }
}
