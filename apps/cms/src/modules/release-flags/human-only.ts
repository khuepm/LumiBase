import type { AuthPrincipal } from '../../env';
import { approvalDeciderFromAuth } from '../../services/governed-capabilities';
import type { ReleaseFlagDefinition } from './registry';
import { composeSiteValues } from './storage';

/**
 * Switches only a person may loosen (v2.7.0 D4, `humanOnly` in `./registry`).
 *
 * They decide how closely people watch agents, so nothing an agent can hold —
 * an API key, a connector's OAuth token, a delegated identity — may switch one
 * on. Switching one off is always allowed: it never widens the gate.
 */

/** A signed-in person: the same definition that decides human-only approvals. */
export function isHumanPrincipal(auth: AuthPrincipal | undefined): boolean {
  return approvalDeciderFromAuth(auth).kind === 'human';
}

/**
 * The `humanOnly` flags a write of `after` over `before` would switch on.
 * `before`/`after` are whole settings objects as stored under `settingsKey`
 * (absent → `undefined`). Read the way the resolver reads them, so a value it
 * ignores (the string `"true"`, say) does not count.
 */
export function humanOnlyLoosenings(
  settingsKey: string,
  before: unknown,
  after: unknown,
  registry: ReadonlyMap<string, ReleaseFlagDefinition>,
): string[] {
  const was = composeSiteValues(new Map([[settingsKey, before]]), registry);
  const willBe = composeSiteValues(new Map([[settingsKey, after]]), registry);
  return [...registry.values()]
    .filter((def) => def.humanOnly && willBe[def.key] === true && was[def.key] !== true)
    .map((def) => def.key);
}
