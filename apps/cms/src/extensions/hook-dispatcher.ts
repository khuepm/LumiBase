/**
 * HookDispatcher — before/after item mutation hooks for extensions.
 *
 * Integrates with ExtensionSandbox to load enabled extensions and call
 * their hook handlers at the right points in the ItemService lifecycle.
 *
 * Hook events:
 *   items.create.before  — can mutate `item.data` before insert
 *   items.create.after   — called with the inserted item
 *   items.update.before  — can mutate `patch.data` before update
 *   items.update.after   — called with the updated item
 *   items.delete.before  — can cancel delete by throwing
 *   items.delete.after   — called after soft-delete
 *   items.export.before  — called per exported row; may return `{ item }` to
 *                          transform it (throwing aborts the export, #727)
 *
 * A hook that returns a plain object merges its result into the payload.
 * A hook that throws aborts the operation and re-throws (caller must catch).
 *
 * Usage (in ItemService):
 *   const dispatcher = new HookDispatcher(sandbox, enabledExtensions);
 *   const finalData = await dispatcher.dispatch('items.create.before', ctx);
 *   // ... perform DB mutation ...
 *   await dispatcher.dispatch('items.create.after', ctx);
 */

import type { extensions as extensionsTable } from '@lumibase/database';
import type { InferSelectModel } from 'drizzle-orm';
import { ExtensionSandbox, type ExtensionHookContext } from './sandbox';
import { formatSafeError } from '@lumibase/contracts/utils';
import { bindExtensionEntitlement, isDisablingStatus } from '@lumibase/contracts/platform';
import {
  contextlessExtensionEntitlementLookup,
  type ExtensionEntitlementLookup,
} from '../platform/extension-entitlement';

type ExtensionRow = InferSelectModel<typeof extensionsTable>;

export type HookEvent =
  | 'items.create.before'
  | 'items.create.after'
  | 'items.update.before'
  | 'items.update.after'
  | 'items.delete.before'
  | 'items.delete.after'
  | 'items.export.before';

/** Default wall-clock budget for a single hook handler invocation (ms). */
const DEFAULT_HOOK_TIMEOUT_MS = 5000;

/** Thrown when an extension hook handler exceeds its time budget. */
export class HookTimeoutError extends Error {
  constructor(event: string, extension: string, timeoutMs: number) {
    super(`Extension "${extension}" hook ${event} timed out after ${timeoutMs}ms`);
    this.name = 'HookTimeoutError';
  }
}

/**
 * Race a hook handler against a timeout. A runaway handler (infinite loop,
 * never-resolving promise) can otherwise stall every item mutation, so we cap
 * each invocation. The handler keeps running in the background if it ignores
 * the timeout, but the dispatcher stops waiting and treats it as a failure.
 */
function withTimeout<T>(
  work: Promise<T>,
  event: string,
  extension: string,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new HookTimeoutError(event, extension, timeoutMs)),
      timeoutMs,
    );
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Signature-gate options for a hook extension row (built by item-service from
 * db+env). Optional so unit tests can construct a dispatcher without a verifier;
 * when omitted, hooks load without a signature gate (test-only convenience —
 * production always supplies it).
 */
export type HookVerifyOptionsFor = (
  ext: ExtensionRow,
) => { isOfficial: boolean; requireSignature: boolean; verify: () => Promise<boolean> };

export class HookDispatcher {
  constructor(
    private readonly sandbox: ExtensionSandbox,
    private readonly extensions: ExtensionRow[],
    private readonly hookTimeoutMs: number = DEFAULT_HOOK_TIMEOUT_MS,
    private readonly verifyOptionsFor?: HookVerifyOptionsFor,
    /**
     * Entitlement of each extension for the request's site (#664). Without
     * one, the context-free lookup answers (self-hosted: active; with a
     * resolver registered: unavailable, i.e. nothing granted).
     */
    private readonly entitlementFor?: ExtensionEntitlementLookup,
  ) {}

  /**
   * Dispatch a hook event to all enabled extensions that declare the hook.
   *
   * Before hooks may return an updated context payload (merged into ctx).
   * After hooks return value is ignored (fire-and-forget semantics).
   *
   * @returns Possibly-mutated context (for before hooks).
   */
  async dispatch(event: HookEvent, ctx: ExtensionHookContext): Promise<ExtensionHookContext> {
    const enabled = this.extensions.filter((e) => e.enabled && e.type === 'hook');
    let current = { ...ctx };

    const targets: Array<{ name: string; load: () => ReturnType<ExtensionSandbox['load']> }> = enabled.map((ext) => ({
      name: ext.name,
      load: () =>
        this.sandbox.load({
          name: ext.name,
          bundleUrl: ext.bundleUrl,
          capabilities: (ext.capabilities as string[]) ?? [],
          siteId: ctx.siteId ?? null,
          ...(this.verifyOptionsFor ? this.verifyOptionsFor(ext) : {}),
        }),
    }));
    // Local-dev hot reload (#754): hook extensions pushed by `lumibase-ext dev`
    // run even before they are installed. Always empty outside development.
    const installed = new Set(enabled.map((e) => e.name));
    for (const build of this.sandbox.devHookBuilds?.(ctx.siteId) ?? []) {
      if (installed.has(build.name)) continue;
      targets.push({
        name: build.name,
        load: () =>
          this.sandbox.load({
            name: build.name,
            bundleUrl: `lumibase-dev:${build.name}`,
            capabilities: [...build.capabilities],
            siteId: ctx.siteId ?? null,
          }),
      });
    }

    const entitlementFor =
      this.entitlementFor ?? (ctx.siteId ? contextlessExtensionEntitlementLookup(ctx.siteId) : null);

    for (const ext of targets) {
      // Entitlement first (#664): a revoked or expired extension is not even
      // loaded, and its handler is never called — the host disables it rather
      // than leaving the extension to notice and crash.
      const state = entitlementFor ? await entitlementFor(ext.name) : null;
      if (state && isDisablingStatus(state.status)) {
        console.warn(
          `[hook-dispatcher] skipped extension "${ext.name}" for ${event}: entitlement is ${state.status} on site ${state.scope.siteId}`,
        );
        continue;
      }

      const mod = await ext.load();

      if (!mod?.hooks?.[event]) continue;

      try {
        const result = await withTimeout(
          Promise.resolve(
            mod.hooks[event]!(state ? { ...current, entitlement: bindExtensionEntitlement(state) } : current),
          ),
          event,
          ext.name,
          this.hookTimeoutMs,
        );
        // Before hooks: merge returned object into context. The entitlement is
        // per extension and never carried into the next one's payload.
        if (event.endsWith('.before') && result && typeof result === 'object') {
          const { entitlement: _entitlement, ...rest } = result as Record<string, unknown>;
          current = { ...current, ...rest };
        }
      } catch (err) {
        if (event.endsWith('.before')) {
          // Before-hook abort — re-throw to cancel the mutation.
          console.error(`[hook-dispatcher] extension "${ext.name}" aborted ${event}:`, formatSafeError(err));
          throw err;
        } else {
          // After-hook error — log and continue (don't break the response).
          console.error(`[hook-dispatcher] extension "${ext.name}" errored in ${event}:`, formatSafeError(err));
        }
      }
    }

    return current;
  }
}
