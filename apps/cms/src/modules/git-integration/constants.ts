/** Shared constants for the Git integration module. */

/** Path in the connected repo holding declarative content intents (GitOps). */
export const GITOPS_INTENTS_PATH = 'lumibase/intents.json';

/**
 * Path in the connected repo holding the schema half of the config — the
 * `config:export` manifest (collections, fields, relations). Applied only
 * through the HITL gate (#348, `gitops-schema.ts`).
 */
export const GITOPS_SCHEMA_PATH = 'lumibase/schema.json';
