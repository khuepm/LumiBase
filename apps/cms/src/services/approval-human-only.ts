/**
 * Which skills only a signed-in person may approve.
 *
 * One pure classification, shared by the harness gate, the agent reviewer and
 * the tool registry, so "needs a human" cannot mean different things in
 * different places. It imports nothing: the reviewer must be able to use it
 * without pulling in the harness.
 *
 * There is no runtime switch: no setting, flag, environment variable or
 * `agent_tools` row changes the answer. Only code does.
 */

/**
 * Skills whose effects cannot be reverted from revisions (dropped schema
 * loses data, a deleted flow or webhook its configuration). The autonomy resolver hard-caps them at L2 — they never
 * stage into the veto window or run on autopilot (Req 12.7).
 */
export const IRREVERSIBLE_SKILLS: ReadonlySet<string> = new Set([
  'deleteCollection',
  'deleteField',
  'deleteRole',
  'deletePolicy',
  'deleteRelation',
  'revokeApiKey',
  'removeUser',
  'deleteFlow',
  'deleteWebhook',
]);

/**
 * Skills an agent may never run without a human, at any autonomy level (#991).
 * They extend the system's own privileges or code — new code (extensions), new
 * credentials (API keys), new outbound channels (webhooks, flows), access
 * rules (roles, policies), accounts, site settings, and deployments — so a poisoned input
 * that reached an L4 agent could otherwise turn it into the persistence
 * channel. They are always treated as dangerous and share the irreversible
 * skills' L2 ceiling, so they always park for approval (or are refused at L0).
 * Earned autonomy covers content operations, not these.
 */
export const NEVER_AUTONOMOUS_SKILLS: ReadonlySet<string> = new Set([
  'installExtension',
  'updateExtension',
  'uninstallExtension',
  'createApiKey',
  'rotateApiKey',
  'createWebhook',
  'updateWebhook',
  'createFlow',
  'upsertSetting',
  'deleteSetting',
  'createRole',
  'createPolicy',
  'inviteUser',
  'updateUser',
  'triggerDeployment',
]);

/** Human-only by name alone, for callers that have no declaration at hand. */
export function isHumanOnlySkillName(name: string): boolean {
  return IRREVERSIBLE_SKILLS.has(name) || NEVER_AUTONOMOUS_SKILLS.has(name);
}

/**
 * Whether only a signed-in person may approve `name`. A declaration can add a
 * skill (`humanOnly: true`) but never remove one: the name sets win over
 * `humanOnly: false`.
 */
export function isHumanOnlySkill(
  skill: { humanOnly?: boolean | undefined } | null | undefined,
  name: string,
): boolean {
  return skill?.humanOnly === true || isHumanOnlySkillName(name);
}
