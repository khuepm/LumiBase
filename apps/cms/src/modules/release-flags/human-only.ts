import type { AuthPrincipal } from '../../env';
import { approvalDeciderFromAuth } from '../../services/governed-capabilities';
import type { ReleaseFlagDefinition } from './registry';
import { asRecord, composeSiteValues } from './storage';

/**
 * Switches only a person may loosen (D4 in `.kiro/specs/v2.7.0-portfolio/decisions.md`, `humanOnly` in `./registry`).
 *
 * They decide how closely people watch agents, so nothing an agent can hold —
 * an API key, a connector's OAuth token, a delegated identity — may switch one
 * on. Switching one off is always allowed: it never widens the gate.
 */

/**
 * Settings only a person may write, whatever the value: they have a route or a
 * skill of their own that asks for one. `agentApprovals` is how long a proposal
 * waits; its route is `PUT /agent/approvals/policy`.
 */
export const HUMAN_ONLY_SETTINGS_KEYS: ReadonlySet<string> = new Set(['agentApprovals']);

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

/**
 * `after` without the `humanOnly` flags it would switch on: each goes back to
 * what `before` stores. For imports, which apply the rest of the object.
 */
export function withoutLoosenings(
  settingsKey: string,
  before: unknown,
  after: unknown,
  registry: ReadonlyMap<string, ReleaseFlagDefinition>,
): { value: unknown; kept: string[] } {
  const kept = humanOnlyLoosenings(settingsKey, before, after, registry);
  if (kept.length === 0) return { value: after, kept };
  const [was, value] = [asRecord(before), { ...asRecord(after) }];
  for (const key of kept) {
    const field = registry.get(key)!.siteSetting?.field ?? key;
    // A stored `true` that is read as off (its object is malformed) must not start to count now.
    if (was[field] === true) value[field] = false;
    else if (Object.hasOwn(was, field)) value[field] = was[field];
    else delete value[field];
  }
  return { value, kept };
}
