export type AccessCollectionGroupId = 'content' | 'schema' | 'access' | 'extension' | 'ai' | 'translation' | 'deploy' | 'sensitive';

export type AccessCollectionOption = {
  name: string;
  group: AccessCollectionGroupId;
  label: string;
  sensitive: boolean;
  fromSystemContract: boolean;
};

export type AccessCollectionGroup = {
  id: AccessCollectionGroupId;
  label: string;
  hint: string;
  options: AccessCollectionOption[];
};

const SCHEMA_COLLECTIONS = ['collections', 'fields', 'relations', 'materialized_collections'] as const;
const ACCESS_COLLECTIONS = [
  'roles',
  'policies',
  'role_policies',
  'user_roles',
  'user_policies',
  'permissions',
] as const;
const SENSITIVE_COLLECTIONS = [
  'system_state',
  'audit_log',
  'login_attempts',
  'login_baselines',
  'admin_backup_codes',
  'scim_tokens',
  'api_keys',
  'api_key_roles',
  'api_key_policies',
] as const;
const EXTENSION_ACCESS_TARGETS = [
  'extensions',
  'extension_modules',
  'extension_endpoints',
  'extension_operations',
] as const;
/**
 * Delivery page builder (#986): `/api/v1/pages` requires
 * `lumibase_pages::<action>`; pages are public, so writing one is publishing.
 * Grouped with content — it is content, just not a schema collection.
 */
const DELIVERY_COLLECTIONS = ['lumibase_pages'] as const;
/**
 * Forms (#920): building a form and reading its answers are separate rights.
 * `read_decrypted` on the answers shows personal data.
 */
const FORM_COLLECTIONS = ['lumibase_forms', 'lumibase_form_submissions'] as const;
/** Pseudo-collections gating paid AI usage (#511: `lumibase_ai_decisions` → `create`). */
const AI_COLLECTIONS = ['lumibase_ai_decisions'] as const;
/**
 * Translation memory and machine translation (`/api/v1/tm`):
 * `lumibase_translation_memory` read / create / update / delete entries, and
 * create / update / delete interface strings (`/api/v1/translations`);
 * `lumibase_machine_translation` create = run a paid translation (it also
 * needs translation-memory read). Their own group: memory entries are
 * served verbatim as translations, and translating spends a paid provider.
 */
const TRANSLATION_COLLECTIONS = ['lumibase_translation_memory', 'lumibase_machine_translation'] as const;
/**
 * Pseudo-collections gating deploys (#743): `lumibase_deploy:<scope>` with
 * `create` = deploy:trigger:<scope>, `update` = deploy:approve:<scope>. Any
 * environment key or target id is a valid scope; these are the defaults.
 */
const DEPLOY_COLLECTIONS = [
  'lumibase_deploy:*',
  'lumibase_deploy:preview',
  'lumibase_deploy:staging',
  'lumibase_deploy:production',
] as const;

const SYSTEM_CONTRACT_COLLECTIONS = [
  ...DELIVERY_COLLECTIONS,
  ...TRANSLATION_COLLECTIONS,
  ...FORM_COLLECTIONS,
  ...SCHEMA_COLLECTIONS,
  ...ACCESS_COLLECTIONS,
  ...EXTENSION_ACCESS_TARGETS,
  ...AI_COLLECTIONS,
  ...DEPLOY_COLLECTIONS,
  ...SENSITIVE_COLLECTIONS,
] as const;

/** Display labels for system pseudo-collections whose name is not self-explanatory. */
const SYSTEM_LABELS: Record<string, string> = {
  lumibase_pages: 'Delivery pages (page builder)',
  lumibase_forms: 'Forms',
  lumibase_form_submissions: 'Form answers (personal data)',
  lumibase_ai_decisions: 'AI decisions',
  lumibase_machine_translation: 'Machine translation (paid; create = translate)',
  lumibase_translation_memory: 'Translation memory and interface strings',
  'lumibase_deploy:*': 'Deploy: every environment',
  'lumibase_deploy:preview': 'Deploy: preview',
  'lumibase_deploy:staging': 'Deploy: staging',
  'lumibase_deploy:production': 'Deploy: production',
};

const SCHEMA_SET = new Set<string>(SCHEMA_COLLECTIONS);
const ACCESS_SET = new Set<string>(ACCESS_COLLECTIONS);
const EXTENSION_SET = new Set<string>(EXTENSION_ACCESS_TARGETS);
const AI_SET = new Set<string>(AI_COLLECTIONS);
const TRANSLATION_SET = new Set<string>(TRANSLATION_COLLECTIONS);
const DEPLOY_PREFIX = 'lumibase_deploy:';
const SENSITIVE_SET = new Set<string>(SENSITIVE_COLLECTIONS);
const SYSTEM_CONTRACT_SET = new Set<string>(SYSTEM_CONTRACT_COLLECTIONS);

export const ACCESS_COLLECTION_GROUPS: Record<AccessCollectionGroupId, Omit<AccessCollectionGroup, 'options'>> = {
  content: {
    id: 'content',
    label: 'Content collections',
    hint: 'Project content and custom collections returned by the schema API.',
  },
  schema: {
    id: 'schema',
    label: 'Schema builder',
    hint: 'Collections, fields, and relations that shape the data model.',
  },
  access: {
    id: 'access',
    label: 'Access control',
    hint: 'Roles, policies, bindings, and permission rows.',
  },
  extension: {
    id: 'extension',
    label: 'Extension access',
    hint: 'Extension install/configure grants, module visibility, endpoints, and operations.',
  },
  ai: {
    id: 'ai',
    label: 'AI usage',
    hint: 'Use of paid AI decision providers.',
  },
  translation: {
    id: 'translation',
    label: 'Translation',
    hint: 'Translation memory entries (read/create/update/delete), interface strings (create/update/delete; reading them needs Studio access only) and paid machine translation (create = translate; also needs memory read).',
  },
  deploy: {
    id: 'deploy',
    label: 'Deployments',
    hint: 'create = trigger/promote into the environment; update = approve its pending deploys.',
  },
  sensitive: {
    id: 'sensitive',
    label: 'Sensitive system',
    hint: 'Security state, audit trails, backup codes, and API key metadata.',
  },
};

export function buildAccessCollectionGroups(
  collectionNames: string[],
  isAdmin: boolean,
  /** Whether the release flag `forms` is on. While it is off its two rights are not offered. */
  forms = true,
): AccessCollectionGroup[] {
  const names = new Set<string>([
    ...collectionNames.map((name) => name.trim()).filter(Boolean),
    ...SYSTEM_CONTRACT_COLLECTIONS,
  ]);
  if (!forms) for (const name of FORM_COLLECTIONS) names.delete(name);

  const grouped: Record<AccessCollectionGroupId, AccessCollectionOption[]> = {
    content: [],
    schema: [],
    access: [],
    extension: [],
    ai: [],
    translation: [],
    deploy: [],
    sensitive: [],
  };

  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    const sensitive = SENSITIVE_SET.has(name);
    if (sensitive && !isAdmin) continue;

    const group = collectionGroupFor(name);
    grouped[group].push({
      name,
      group,
      label: SYSTEM_LABELS[name] ?? name,
      sensitive,
      fromSystemContract: SYSTEM_CONTRACT_SET.has(name),
    });
  }

  // Project collections lead the content group (and the dialog default); the
  // page builder grant (`lumibase_pages`) follows them.
  grouped.content.sort((a, b) => Number(a.fromSystemContract) - Number(b.fromSystemContract));

  return (['content', 'schema', 'access', 'extension', 'ai', 'translation', 'deploy', 'sensitive'] as const)
    .map((id) => ({ ...ACCESS_COLLECTION_GROUPS[id], options: grouped[id] }))
    .filter((group) => group.options.length > 0);
}

export function firstCollectionOption(groups: AccessCollectionGroup[]): string {
  return groups[0]?.options[0]?.name ?? '';
}

function collectionGroupFor(name: string): AccessCollectionGroupId {
  if (SENSITIVE_SET.has(name)) return 'sensitive';
  if (AI_SET.has(name)) return 'ai';
  if (TRANSLATION_SET.has(name)) return 'translation';
  if (name.startsWith(DEPLOY_PREFIX)) return 'deploy';
  if (EXTENSION_SET.has(name)) return 'extension';
  if (ACCESS_SET.has(name)) return 'access';
  if (SCHEMA_SET.has(name)) return 'schema';
  return 'content';
}
