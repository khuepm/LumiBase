import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  MCP_STREAM_MAX_LOOKBACK_MS,
  agreedSubscriptions,
  createMcpEventStream,
  createMcpListenStream,
  decodeCursor,
  encodeCursor,
  initialCursor,
  mcpPrincipalKey,
  parseProgressToken,
  pollMcpStream,
  promptListFingerprint,
  resourceListFingerprint,
  toolRegistryFingerprint,
  type FingerprintedPrompt,
  type FingerprintedTool,
  type McpStreamCursor,
  type McpStreamSource,
  type RunChange,
} from '../mcp-stream';

/**
 * MCP event stream (#347) — the pure half: cursor, registry fingerprint, the
 * poll step and SSE framing. The stream against real rows and the real route
 * is in `routes/__tests__/mcp-stream.db.integration.test.ts`.
 */

const T0 = Date.UTC(2026, 11, 17, 9, 0, 0);

function run(overrides: Partial<RunChange> = {}): RunChange {
  return {
    runId: 'run_1',
    status: 'awaiting_approval',
    progressToken: 'tok-1',
    startedAt: new Date(T0),
    updatedAt: new Date(T0 + 1_000),
    finishedAt: null,
    ...overrides,
  };
}

function source(state: { fingerprint: string; prompts?: string; resources?: string; runs: RunChange[] }): McpStreamSource & { sinceSeen: number[] } {
  const sinceSeen: number[] = [];
  return {
    sinceSeen,
    toolsFingerprint: async () => state.fingerprint,
    promptsFingerprint: async () => state.prompts ?? FP_P,
    resourcesFingerprint: async () => state.resources ?? FP_R,
    runChanges: async (sinceMs) => {
      sinceSeen.push(sinceMs);
      return state.runs.filter((r) => r.updatedAt.getTime() > sinceMs).sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
    },
  };
}

const FP_A = 'aaaaaaaaaaaaaaaa';
const FP_B = 'bbbbbbbbbbbbbbbb';
const FP_P = 'cccccccccccccccc';
const FP_Q = 'dddddddddddddddd';
const FP_R = 'eeeeeeeeeeeeeeee';
const FP_S = 'ffffffffffffffff';

describe('cursor (the SSE event id)', () => {
  it('round-trips', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9a-f]{16}$/), fc.stringMatching(/^[0-9a-f]{16}$/), fc.stringMatching(/^[0-9a-f]{16}$/), fc.integer({ min: 0, max: 4_102_444_800_000 }), (tools, prompts, resources, runs) => {
        expect(decodeCursor(encodeCursor({ tools, prompts, resources, runs }))).toEqual({ tools, prompts, resources, runs });
      }),
    );
  });

  it('still reads a version-1 cursor, with the prompt list as a fresh baseline', () => {
    expect(decodeCursor(`1-${FP_A}-${T0}`)).toEqual({ tools: FP_A, prompts: null, resources: null, runs: T0 });
  });

  it('still reads a version-2 cursor, with the resource list as a fresh baseline (#1363)', () => {
    expect(decodeCursor(`2-${FP_A}-${FP_P}-${T0}`)).toEqual({ tools: FP_A, prompts: FP_P, resources: null, runs: T0 });
    expect(encodeCursor({ tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 })).toBe(`3-${FP_A}-${FP_P}-${FP_R}-${T0}`);
  });

  it('rejects anything that is not a cursor, without throwing', () => {
    for (const raw of [null, undefined, '', 'abc', '2-aaaaaaaaaaaaaaaa-1', '3-aaaaaaaaaaaaaaaa-aaaaaaaaaaaaaaaa-1', '1-AAAAAAAAAAAAAAAA-1', '1-aaaaaaaaaaaaaaaa-', '1-aaaaaaaaaaaaaaaa-1e3',
      `1-${FP_A}-99999999999999999999`, `1-${FP_A}-1\nid: x`, "1-aaaaaaaaaaaaaaaa-1'; DROP TABLE"]) {
      expect(decodeCursor(raw as string | null), String(raw)).toBeNull();
    }
    fc.assert(fc.property(fc.string(), (raw) => {
      const decoded = decodeCursor(raw);
      expect(decoded === null || decoded.prompts === null || decoded.resources === null
        || encodeCursor({ ...decoded, prompts: decoded.prompts, resources: decoded.resources }) === raw.trim()).toBe(true);
    }));
  });

  it('a missing, future or ancient cursor starts fresh instead of replaying', () => {
    const fresh = { tools: null, prompts: null, resources: null, runs: T0 };
    expect(initialCursor(null, T0)).toEqual(fresh);
    expect(initialCursor('garbage', T0)).toEqual(fresh);
    expect(initialCursor(encodeCursor({ tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 + 1 }), T0)).toEqual(fresh);
    expect(initialCursor(encodeCursor({ tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 - MCP_STREAM_MAX_LOOKBACK_MS - 1 }), T0)).toEqual(fresh);
    expect(initialCursor(encodeCursor({ tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 - 60_000 }), T0)).toEqual({ tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 - 60_000 });
  });
});

describe('tool registry fingerprint', () => {
  const tools: FingerprintedTool[] = [
    { name: 'listItems', description: 'List', enabled: true, inputSchema: { type: 'object', properties: { collection: { type: 'string' } } }, riskPolicy: { level: 'safe' } },
    { name: 'deleteItem', description: 'Delete', enabled: true, inputSchema: { type: 'object' }, riskPolicy: { level: 'dangerous' } },
  ];

  it('ignores order and key order, and is 16 hex characters', async () => {
    const a = await toolRegistryFingerprint(tools);
    const reordered = [{ ...tools[1]!, inputSchema: { type: 'object' } }, { riskPolicy: { level: 'safe' }, inputSchema: { properties: { collection: { type: 'string' } }, type: 'object' }, enabled: true, description: 'List', name: 'listItems' }];
    expect(await toolRegistryFingerprint(reordered)).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it.each([
    ['a tool is disabled', (t: FingerprintedTool[]) => [{ ...t[0]!, enabled: false }, t[1]!]],
    ['a tool is removed', (t: FingerprintedTool[]) => [t[0]!]],
    ['a tool is added', (t: FingerprintedTool[]) => [...t, { name: 'ext_notes__add', description: 'Add', enabled: true }]],
    ['a description changes', (t: FingerprintedTool[]) => [{ ...t[0]!, description: 'List items' }, t[1]!]],
    ['an input schema changes', (t: FingerprintedTool[]) => [{ ...t[0]!, inputSchema: { type: 'object' } }, t[1]!]],
    ['a risk level changes', (t: FingerprintedTool[]) => [{ ...t[0]!, riskPolicy: { level: 'review_required' } }, t[1]!]],
  ])('changes when %s', async (_label, mutate) => {
    expect(await toolRegistryFingerprint(mutate(tools))).not.toBe(await toolRegistryFingerprint(tools));
  });
});

describe('prompt list fingerprint (#345)', () => {
  const prompts: FingerprintedPrompt[] = [
    { name: 'brief', title: 'Brief', description: 'Write a brief', arguments: [{ name: 'topic', required: true }] },
    { name: 'ext:seo:audit', title: 'Audit' },
  ];

  it('ignores order', async () => {
    expect(await promptListFingerprint([prompts[1]!, prompts[0]!])).toBe(await promptListFingerprint(prompts));
  });

  it.each([
    ['a prompt is added', (p: FingerprintedPrompt[]) => [...p, { name: 'translate' }]],
    ['a prompt is removed', (p: FingerprintedPrompt[]) => [p[0]!]],
    ['a title changes', (p: FingerprintedPrompt[]) => [{ ...p[0]!, title: 'Briefing' }, p[1]!]],
    ['an argument is added', (p: FingerprintedPrompt[]) => [{ ...p[0]!, arguments: [...p[0]!.arguments!, { name: 'tone' }] }, p[1]!]],
    ['an argument becomes optional', (p: FingerprintedPrompt[]) => [{ ...p[0]!, arguments: [{ name: 'topic', required: false }] }, p[1]!]],
  ])('changes when %s', async (_label, mutate) => {
    expect(await promptListFingerprint(mutate(prompts))).not.toBe(await promptListFingerprint(prompts));
  });
});

describe('pollMcpStream', () => {
  it('a fresh stream takes the current registry as its baseline and reports nothing', async () => {
    const polled = await pollMcpStream(source({ fingerprint: FP_A, runs: [] }), { tools: null, prompts: null, resources: null, runs: T0 });
    expect(polled.events).toEqual([]);
    expect(polled.cursor).toEqual({ tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 });
  });

  it('reports a registry change once, then stays quiet', async () => {
    const state = { fingerprint: FP_A, runs: [] as RunChange[] };
    const src = source(state);
    let { cursor } = await pollMcpStream(src, { tools: null, prompts: null, resources: null, runs: T0 });
    state.fingerprint = FP_B;
    const changed = await pollMcpStream(src, cursor);
    expect(changed.events).toEqual([
      { id: `3-${FP_B}-${FP_P}-${FP_R}-${T0}`, message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } },
    ]);
    cursor = changed.cursor;
    expect((await pollMcpStream(src, cursor)).events).toEqual([]);
  });

  it('reports a change of the caller\'s prompt list as prompts/list_changed (#345)', async () => {
    const state = { fingerprint: FP_A, prompts: FP_P, runs: [] as RunChange[] };
    const src = source(state);
    const { cursor } = await pollMcpStream(src, { tools: null, prompts: null, resources: null, runs: T0 });
    state.prompts = FP_Q;
    const changed = await pollMcpStream(src, cursor);
    expect(changed.events).toEqual([
      { id: `3-${FP_A}-${FP_Q}-${FP_R}-${T0}`, message: { jsonrpc: '2.0', method: 'notifications/prompts/list_changed' } },
    ]);
    expect((await pollMcpStream(src, changed.cursor)).events).toEqual([]);
    // A version-1 cursor has no prompt baseline: resuming from one reports nothing for prompts.
    expect((await pollMcpStream(src, decodeCursor(`1-${FP_A}-${T0}`)!)).events).toEqual([]);
  });

  it('reports a change of the caller\'s resource list as resources/list_changed (#1363)', async () => {
    const state = { fingerprint: FP_A, prompts: FP_P, resources: FP_R, runs: [] as RunChange[] };
    const src = source(state);
    const { cursor } = await pollMcpStream(src, { tools: null, prompts: null, resources: null, runs: T0 });
    state.resources = FP_S;
    const changed = await pollMcpStream(src, cursor);
    expect(changed.events).toEqual([
      { id: `3-${FP_A}-${FP_P}-${FP_S}-${T0}`, message: { jsonrpc: '2.0', method: 'notifications/resources/list_changed' } },
    ]);
    expect((await pollMcpStream(src, changed.cursor)).events).toEqual([]);
    // A version-2 cursor has no resource baseline: resuming from one reports nothing for resources.
    expect((await pollMcpStream(src, decodeCursor(`2-${FP_A}-${FP_P}-${T0}`)!)).events).toEqual([]);
    // A version-3 cursor does: the change made while away is reported on reconnect.
    const resumed = await pollMcpStream(src, decodeCursor(`3-${FP_A}-${FP_P}-${FP_R}-${T0}`)!);
    expect(resumed.events.map((e) => e.message)).toEqual([{ jsonrpc: '2.0', method: 'notifications/resources/list_changed' }]);
  });

  it('resuming from an old cursor reports the change that happened in between', async () => {
    const resumed = await pollMcpStream(source({ fingerprint: FP_B, runs: [] }), decodeCursor(`1-${FP_A}-${T0}`)!);
    expect(resumed.events.map((e) => e.message.method)).toEqual(['notifications/tools/list_changed']);
    // Two changes while away collapse into one "re-list".
    expect(resumed.events).toHaveLength(1);
  });

  it('reports run transitions as progress with the client token, oldest first, and advances the cursor', async () => {
    const state = {
      fingerprint: FP_A,
      runs: [
        run({ runId: 'run_b', progressToken: 7, status: 'succeeded', updatedAt: new Date(T0 + 9_000), finishedAt: new Date(T0 + 9_000) }),
        run({ runId: 'run_a', updatedAt: new Date(T0 + 2_000) }),
        run({ runId: 'run_old', updatedAt: new Date(T0 - 1) }),
      ],
    };
    const src = source(state);
    const polled = await pollMcpStream(src, { tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 });
    expect(src.sinceSeen).toEqual([T0]);
    expect(polled.events).toEqual([
      {
        id: `3-${FP_A}-${FP_P}-${FP_R}-${T0 + 2_000}`,
        message: {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken: 'tok-1',
            progress: 2_000,
            message: 'awaiting_approval',
            _meta: { 'lumibase/run': { runId: 'run_a', status: 'awaiting_approval' } },
          },
        },
      },
      {
        id: `3-${FP_A}-${FP_P}-${FP_R}-${T0 + 9_000}`,
        message: {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken: 7,
            progress: 9_000,
            total: 9_000,
            message: 'succeeded',
            _meta: { 'lumibase/run': { runId: 'run_b', status: 'succeeded', finishedAt: new Date(T0 + 9_000).toISOString() } },
          },
        },
      },
    ]);
    // Nothing is reported twice.
    expect((await pollMcpStream(src, polled.cursor)).events).toEqual([]);
    // Resuming from the id of the FIRST event replays exactly the second.
    const replay = await pollMcpStream(src, decodeCursor(polled.events[0]!.id)!);
    expect(replay.events.map((e) => (e.message.params!['_meta'] as { 'lumibase/run': { runId: string } })['lumibase/run'].runId)).toEqual(['run_b']);
  });

  it('progress of one run increases with every transition and only a terminal one carries total', async () => {
    const steps = [
      run({ status: 'awaiting_approval', updatedAt: new Date(T0 + 100) }),
      run({ status: 'running', updatedAt: new Date(T0 + 5_000) }),
      run({ status: 'failed', updatedAt: new Date(T0 + 5_400), finishedAt: new Date(T0 + 5_400) }),
    ];
    let cursor: McpStreamCursor = { tools: FP_A, prompts: FP_P, resources: FP_R, runs: T0 };
    const seen: Array<{ progress: number; total?: number; message: string }> = [];
    for (const step of steps) {
      const polled = await pollMcpStream(source({ fingerprint: FP_A, runs: [step] }), cursor);
      cursor = polled.cursor;
      seen.push(...polled.events.map((e) => e.message.params as { progress: number; total?: number; message: string }));
    }
    expect(seen.map((p) => p.message)).toEqual(['awaiting_approval', 'running', 'failed']);
    expect(seen.map((p) => p.progress)).toEqual([100, 5_000, 5_400]);
    expect(seen.map((p) => p.total)).toEqual([undefined, undefined, 5_400]);
  });
});

describe('progress token and principal key', () => {
  it('reads _meta.progressToken of a tools/call only', () => {
    const call = (token: unknown, method = 'tools/call') => ({ jsonrpc: '2.0', id: 1, method, params: { name: 'x', _meta: { progressToken: token } } });
    expect(parseProgressToken(call('abc'))).toBe('abc');
    expect(parseProgressToken(call(42))).toBe(42);
    for (const bad of ['', 'x'.repeat(201), 1.5, Number.MAX_SAFE_INTEGER + 2, null, {}, ['a'], true]) {
      expect(parseProgressToken(call(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(parseProgressToken(call('abc', 'resources/read'))).toBeNull();
    expect(parseProgressToken({ jsonrpc: '2.0', method: 'tools/call' })).toBeNull();
    expect(parseProgressToken([call('abc')])).toBeNull();
    expect(parseProgressToken(undefined)).toBeNull();
  });

  it('keys users and API keys apart; a principal without identity has no key', () => {
    expect(mcpPrincipalKey({ type: 'user', userId: 'u1' })).toBe('user:u1');
    expect(mcpPrincipalKey({ type: 'api_key', apiKeyId: 'u1' })).toBe('api_key:u1');
    expect(mcpPrincipalKey({ type: 'dev' })).toBeNull();
    expect(mcpPrincipalKey(null)).toBeNull();
  });
});

describe('resource list fingerprint (#1363)', () => {
  const r = (uri: string, extra: Record<string, string> = {}) => ({ uri, name: uri.split('/').at(-2) ?? uri, ...extra });
  it('ignores order and moves when an entry is added, removed or relabelled', async () => {
    const base = await resourceListFingerprint([r('lumibase://s/collections/a/schema'), r('lumibase://s/collections/b/schema')]);
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(await resourceListFingerprint([r('lumibase://s/collections/b/schema'), r('lumibase://s/collections/a/schema')])).toBe(base);
    expect(await resourceListFingerprint([r('lumibase://s/collections/a/schema')])).not.toBe(base);
    expect(await resourceListFingerprint([r('lumibase://s/collections/a/schema'), r('lumibase://s/collections/b/schema', { title: 'B' })])).not.toBe(base);
  });
});

describe('createMcpEventStream', () => {
  async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out;
      out += decoder.decode(value);
    }
  }

  it('frames events as SSE, hands out the cursor first, keeps a quiet stream alive, and closes at its lifetime', async () => {
    const state = { fingerprint: FP_A, runs: [] as RunChange[] };
    let clock = T0;
    let polls = 0;
    const stream = createMcpEventStream({
      source: source(state),
      now: () => clock,
      pollMs: 5_000,
      maxMs: 10_000,
      sleep: async (ms) => {
        clock += ms;
        polls += 1;
        if (polls === 1) state.fingerprint = FP_B;
      },
    });
    const text = await drain(stream);
    expect(text).toBe(
      [
        'retry: 5000\n\n',
        // Poll 1 — baseline, nothing to report: an event with empty data carries the cursor.
        `event: cursor\nid: 3-${FP_A}-${FP_P}-${FP_R}-${T0}\ndata:\n\n`,
        // Poll 2 — the registry changed.
        `event: message\nid: 3-${FP_B}-${FP_P}-${FP_R}-${T0}\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n`,
        // Poll 3 — quiet again; 10 s have passed, so the stream closes after it.
        ': keep-alive\n\n',
      ].join(''),
    );
  });

  it('resumes from Last-Event-ID', async () => {
    const stream = createMcpEventStream({
      source: source({ fingerprint: FP_B, runs: [run({ updatedAt: new Date(T0 - 30_000) })] }),
      lastEventId: `1-${FP_A}-${T0 - 60_000}`,
      now: () => T0,
      maxMs: 0,
    });
    const text = await drain(stream);
    expect(text).toContain('notifications/tools/list_changed');
    expect(text).toContain('"progressToken":"tok-1"');
    expect(text.match(/^event: message$/gm)).toHaveLength(2);
  });

  it('stops when the client disconnects', async () => {
    const abort = new AbortController();
    let slept = 0;
    const stream = createMcpEventStream({
      source: source({ fingerprint: FP_A, runs: [] }),
      signal: abort.signal,
      now: () => T0,
      sleep: async () => {
        slept += 1;
        abort.abort();
      },
    });
    await drain(stream);
    expect(slept).toBe(1);
  });

  it('a failing read ends the stream instead of hanging it', async () => {
    const stream = createMcpEventStream({
      source: { toolsFingerprint: async () => { throw new Error('db down'); }, promptsFingerprint: async () => FP_P, resourcesFingerprint: async () => FP_R, runChanges: async () => [] },
      now: () => T0,
    });
    expect(await drain(stream)).toBe('retry: 5000\n\n');
  });
});

describe('subscriptions/listen stream (MCP 2026-07-28)', () => {
  const SUB = 'io.modelcontextprotocol/subscriptionId';
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      text += decoder.decode(value);
    }
  };
  const read = async (stream: ReadableStream<Uint8Array>) =>
    (await drain(stream)).split('\n\n').filter((b) => b.startsWith('event: message')).map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));

  it('agrees only to supported, requested list-changed types', () => {
    expect(agreedSubscriptions({ toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true, resourceSubscriptions: ['x'] }, { tools: true, prompts: true }))
      .toEqual({ toolsListChanged: true, promptsListChanged: true });
    // #1363: resourcesListChanged is agreed where resources are watched; resourceSubscriptions is not (yet).
    expect(agreedSubscriptions({ resourcesListChanged: true, resourceSubscriptions: ['x'] }, { tools: true, prompts: true, resources: true }))
      .toEqual({ resourcesListChanged: true });
    expect(agreedSubscriptions({ resourcesListChanged: 'yes' }, { tools: true, prompts: true, resources: true })).toEqual({});
    expect(agreedSubscriptions({ toolsListChanged: true, promptsListChanged: false }, { tools: true, prompts: true })).toEqual({ toolsListChanged: true });
    expect(agreedSubscriptions({ promptsListChanged: true }, { tools: true, prompts: false })).toEqual({});
    expect(agreedSubscriptions('nonsense', { tools: true, prompts: true })).toEqual({});
  });

  it('acknowledges first, sends only agreed types with the subscription id, and closes with the listen result', async () => {
    const state = { tools: FP_A, prompts: FP_P };
    let clock = T0;
    let polls = 0;
    const messages = await read(createMcpListenStream({
      id: 9,
      agreed: { toolsListChanged: true },
      source: { toolsFingerprint: async () => state.tools, promptsFingerprint: async () => state.prompts },
      resultMeta: { 'io.modelcontextprotocol/serverInfo': { name: 'lumibase-mcp', version: 'x' } },
      now: () => clock,
      pollMs: 5_000,
      maxMs: 10_000,
      sleep: async (ms) => {
        clock += ms;
        polls += 1;
        if (polls === 1) {
          state.tools = FP_B;
          state.prompts = FP_Q; // not agreed to: never sent
        }
      },
    }));
    expect(messages).toEqual([
      { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { toolsListChanged: true }, _meta: { [SUB]: 9 } } },
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: { [SUB]: 9 } } },
      { jsonrpc: '2.0', id: 9, result: { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'lumibase-mcp', version: 'x' }, [SUB]: 9 } } },
    ]);
  });

  it('sends notifications/resources/list_changed when agreed (#1363), with the subscription id', async () => {
    const state = { resources: FP_R };
    let polls = 0;
    let clock = T0;
    const messages = await read(createMcpListenStream({
      id: 'r1',
      agreed: { resourcesListChanged: true },
      source: { toolsFingerprint: async () => FP_A, promptsFingerprint: async () => FP_P, resourcesFingerprint: async () => state.resources },
      now: () => clock,
      pollMs: 5_000,
      maxMs: 10_000,
      sleep: async (ms) => {
        clock += ms;
        polls += 1;
        if (polls === 1) state.resources = FP_S;
      },
    }));
    expect(messages).toEqual([
      { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { resourcesListChanged: true }, _meta: { [SUB]: 'r1' } } },
      { jsonrpc: '2.0', method: 'notifications/resources/list_changed', params: { _meta: { [SUB]: 'r1' } } },
      { jsonrpc: '2.0', id: 'r1', result: { resultType: 'complete', _meta: { [SUB]: 'r1' } } },
    ]);
  });

  it('sends notifications/resources/updated for an agreed URI whose readable content changed (#1363)', async () => {
    const URI = 'lumibase://s/items/posts/p1';
    const OTHER = 'lumibase://s/items/posts/p2';
    // p1: changes once. p2: becomes unreadable (null), then readable again with new content — never reported.
    const versions: Record<string, Array<string | null>> = { [URI]: ['v2', 'v2'], [OTHER]: [null, 'w2'] };
    let clock = T0;
    const messages = await read(createMcpListenStream({
      id: 7,
      agreed: { resourceSubscriptions: [URI, OTHER] },
      resourceBaseline: new Map([[URI, 'v1'], [OTHER, 'w1']]),
      source: {
        toolsFingerprint: async () => FP_A,
        promptsFingerprint: async () => FP_P,
        resourceVersion: async (uri) => versions[uri]!.shift() ?? null,
      },
      now: () => clock,
      pollMs: 5_000,
      maxMs: 5_000,
      sleep: async (ms) => { clock += ms; },
    }));
    expect(messages).toEqual([
      { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { resourceSubscriptions: [URI, OTHER] }, _meta: { [SUB]: 7 } } },
      { jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: URI, _meta: { [SUB]: 7 } } },
      { jsonrpc: '2.0', id: 7, result: { resultType: 'complete', _meta: { [SUB]: 7 } } },
    ]);
  });

  it('carries no event ids (the revision has no Last-Event-ID) and heartbeats with a comment', async () => {
    const text = await drain(createMcpListenStream({
      id: 'a', agreed: { promptsListChanged: true },
      source: { toolsFingerprint: async () => FP_A, promptsFingerprint: async () => FP_P },
      now: () => T0, maxMs: 0,
    }));
    expect(text).not.toMatch(/^id:/m);
    expect(text).toContain(':\n\n');
  });

  it('a client that closes gets no closing result; a failed read ends without one', async () => {
    const abort = new AbortController();
    abort.abort();
    const closed = await read(createMcpListenStream({
      id: 1, agreed: { toolsListChanged: true }, signal: abort.signal,
      source: { toolsFingerprint: async () => FP_A, promptsFingerprint: async () => FP_P },
    }));
    expect(closed.map((m) => m.method ?? 'result')).toEqual(['notifications/subscriptions/acknowledged']);
    const failed = await read(createMcpListenStream({
      id: 2, agreed: { toolsListChanged: true }, now: () => T0,
      source: { toolsFingerprint: async () => { throw new Error('db down'); }, promptsFingerprint: async () => FP_P },
    }));
    expect(failed.map((m) => m.method ?? 'result')).toEqual(['notifications/subscriptions/acknowledged']);
  });
});
