import { beforeEach, describe, expect, it, vi } from 'vitest';

const getApiClientMock = vi.fn();

vi.mock('@/lib/api', () => ({
  getApiClient: getApiClientMock,
}));

// The dev-only source-extension virtual module is provided by the Vite plugin
// `lumibase:dev-extensions` at dev time. Under vitest it does not exist, so we
// stub it to an empty list — the loader's API path is what these tests cover.
vi.mock('virtual:lumibase-extensions', () => ({ devExtensions: [] }));

describe('extension-loader access filtering', () => {
  beforeEach(async () => {
    vi.resetModules();
    getApiClientMock.mockReset();
  });

  it('does not list or cache Studio extensions when the principal cannot read extensions', async () => {
    const list = vi.fn();
    getApiClientMock.mockReturnValue({
      permissions: {
        check: vi.fn().mockResolvedValue({ data: { allowed: false } }),
      },
      extensions: { list },
    });
    const { clearExtensionCache, getExtensionsForSlot, loadExtensions } = await import('../extension-loader');
    clearExtensionCache();

    await expect(loadExtensions()).resolves.toEqual([]);

    expect(list).not.toHaveBeenCalled();
    expect(getExtensionsForSlot('module')).toEqual([]);
  });

  it('loads only readable, enabled Studio UI extensions into their slot cache', async () => {
    getApiClientMock.mockReturnValue({
      permissions: {
        check: vi.fn().mockResolvedValue({ data: { allowed: true } }),
      },
      extensions: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              name: 'analytics-module',
              type: 'module',
              enabled: true,
              bundleUrl: 'https://cdn.example/analytics.js',
              manifest: { label: 'Analytics' },
            },
            {
              name: 'disabled-module',
              type: 'module',
              enabled: false,
              bundleUrl: 'https://cdn.example/disabled.js',
              manifest: {},
            },
            {
              name: 'endpoint-only',
              type: 'endpoint',
              enabled: true,
              bundleUrl: 'https://cdn.example/endpoint.js',
              manifest: {},
            },
          ],
        }),
      },
    });
    const { clearExtensionCache, getExtensionsForSlot, loadExtensions } = await import('../extension-loader');
    clearExtensionCache();

    const loaded = await loadExtensions();

    expect(loaded.map((ext) => ext.name)).toEqual(['analytics-module']);
    expect(getExtensionsForSlot('module').map((ext) => ext.name)).toEqual(['analytics-module']);
    expect(getExtensionsForSlot('panel')).toEqual([]);
  });
});

describe('loading installed extensions', () => {
  beforeEach(() => {
    vi.resetModules();
    getApiClientMock.mockReset();
  });

  function panel(name: string) {
    return { name, type: 'panel', enabled: true, bundleUrl: `https://cdn.example/${name}.js`, manifest: {} };
  }

  it('lists once when several callers ask before the first answer arrives', async () => {
    const list = vi.fn().mockResolvedValue({ data: [panel('clock')] });
    getApiClientMock.mockReturnValue({
      permissions: { check: vi.fn().mockResolvedValue({ data: { allowed: true } }) },
      extensions: { list },
    });
    const { loadExtensions } = await import('../extension-loader');

    const [a, b] = await Promise.all([loadExtensions(), loadExtensions()]);

    expect(list).toHaveBeenCalledTimes(1);
    expect(a.map((e) => e.name)).toEqual(['clock']);
    expect(b.map((e) => e.name)).toEqual(['clock']);
  });

  it('reloadExtensions picks up an extension installed after the first load', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [panel('clock')] });
    getApiClientMock.mockReturnValue({
      permissions: { check: vi.fn().mockResolvedValue({ data: { allowed: true } }) },
      extensions: { list },
    });
    const { getExtensionsForSlot, loadExtensions, reloadExtensions } = await import('../extension-loader');

    await loadExtensions();
    expect(getExtensionsForSlot('panel')).toEqual([]);

    await reloadExtensions();
    expect(getExtensionsForSlot('panel').map((e) => e.name)).toEqual(['clock']);
  });

  it('a load superseded by a reload does not fill the cache with its stale answer', async () => {
    let releaseFirst: (value: { data: unknown[] }) => void = () => undefined;
    const list = vi
      .fn()
      .mockReturnValueOnce(new Promise((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValueOnce({ data: [panel('fresh')] });
    getApiClientMock.mockReturnValue({
      permissions: { check: vi.fn().mockResolvedValue({ data: { allowed: true } }) },
      extensions: { list },
    });
    const { getExtensionsForSlot, loadExtensions, reloadExtensions } = await import('../extension-loader');

    const first = loadExtensions();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await reloadExtensions();
    releaseFirst({ data: [panel('stale')] });
    await first;

    expect(getExtensionsForSlot('panel').map((e) => e.name)).toEqual(['fresh']);
  });

  it('skips the permission request when the caller already knows the answer', async () => {
    const check = vi.fn();
    const list = vi.fn().mockResolvedValue({ data: [panel('clock')] });
    getApiClientMock.mockReturnValue({ permissions: { check }, extensions: { list } });
    const { loadExtensions } = await import('../extension-loader');

    const loaded = await loadExtensions({ readAllowed: true });

    expect(check).not.toHaveBeenCalled();
    expect(loaded.map((e) => e.name)).toEqual(['clock']);
  });

  it('lists nothing when the caller says the principal cannot read extensions', async () => {
    const check = vi.fn();
    const list = vi.fn();
    getApiClientMock.mockReturnValue({ permissions: { check }, extensions: { list } });
    const { loadExtensions } = await import('../extension-loader');

    await expect(loadExtensions({ readAllowed: false })).resolves.toEqual([]);
    expect(check).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('notifies subscribers when a load finishes', async () => {
    getApiClientMock.mockReturnValue({
      permissions: { check: vi.fn().mockResolvedValue({ data: { allowed: true } }) },
      extensions: { list: vi.fn().mockResolvedValue({ data: [panel('clock')] }) },
    });
    const { loadExtensions, subscribeExtensionUpdates } = await import('../extension-loader');
    const listener = vi.fn();
    const unsubscribe = subscribeExtensionUpdates(listener);

    await loadExtensions();
    unsubscribe();

    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('resolveBundleComponent', () => {
  const Component = () => null;

  it('accepts a component as the default export', async () => {
    const { resolveBundleComponent } = await import('../extension-loader');
    expect(resolveBundleComponent({ default: Component })).toBe(Component);
  });

  it('unwraps a definition object exported as default', async () => {
    const { resolveBundleComponent } = await import('../extension-loader');
    expect(resolveBundleComponent({ default: { id: 'x', name: 'X', component: Component } })).toBe(Component);
  });

  it('falls back to a named component export', async () => {
    const { resolveBundleComponent } = await import('../extension-loader');
    expect(resolveBundleComponent({ default: { id: 'x' }, component: Component })).toBe(Component);
  });

  it('returns undefined when the bundle exports no component', async () => {
    const { resolveBundleComponent } = await import('../extension-loader');
    expect(resolveBundleComponent({ default: { id: 'x' }, manifest: {} })).toBeUndefined();
  });
});

describe('bundle integrity (#990)', () => {
  const bytes = new TextEncoder().encode('export default function Panel() { return null; }');
  async function sha256(data: BufferSource): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('accepts a bundle whose bytes match the recorded SHA-256', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(bytes, { status: 200 })));
    const { assertBundleIntegrity } = await import('../extension-loader');
    await expect(assertBundleIntegrity('panel', 'https://ext.example/p.js', await sha256(bytes))).resolves.toBeUndefined();
  });

  it('refuses a bundle whose content was replaced at its URL', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('alert(1)', { status: 200 })));
    const { assertBundleIntegrity } = await import('../extension-loader');
    await expect(assertBundleIntegrity('panel', 'https://ext.example/p.js', await sha256(bytes))).rejects.toThrow(/does not match/);
  });

  it('refuses when the bundle cannot be fetched for verification', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    const { assertBundleIntegrity } = await import('../extension-loader');
    await expect(assertBundleIntegrity('panel', 'https://ext.example/p.js', 'a'.repeat(64))).rejects.toThrow(/404/);
  });

  it('imports the verified bytes from a blob: URL, never the bundle URL (#1008)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(bytes, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const loader = await import('../extension-loader');
    const imported: string[] = [];
    let importedText = '';
    vi.spyOn(loader.bundleImporter, 'import').mockImplementation(async (url: string) => {
      imported.push(url);
      importedText = await (await import('node:buffer')).resolveObjectURL(url)!.text();
      return { default: 'ok' };
    });
    const mod = await loader.importVerifiedBundle('panel', 'https://ext.example/p.js', await sha256(bytes));
    expect(mod).toEqual({ default: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatch(/^blob:/);
    expect(importedText).toBe(new TextDecoder().decode(bytes));
  });

  it('a second, different response is never what runs', async () => {
    // First (and only) download is tampered: refused before any import.
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('tampered', { status: 200 }))
      .mockResolvedValue(new Response(bytes, { status: 200 })));
    const loader = await import('../extension-loader');
    const importSpy = vi.spyOn(loader.bundleImporter, 'import');
    await expect(loader.importVerifiedBundle('panel', 'https://ext.example/p.js', await sha256(bytes))).rejects.toThrow(/does not match/);
    expect(importSpy).not.toHaveBeenCalled();
  });

  it('never imports a mismatched bundle', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('tampered', { status: 200 })));
    const { importVerifiedBundle } = await import('../extension-loader');
    // The URL is not importable in tests; reaching import() would throw a different error.
    await expect(importVerifiedBundle('panel', 'https://ext.example/p.js', await sha256(bytes))).rejects.toThrow(/does not match/);
  });
});
