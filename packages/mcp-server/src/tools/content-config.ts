import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LumiBaseClient } from '../client.js';
import { registerCrud } from './_crud.js';
import { confirmDescription, okAfter, okText, run } from './_shared.js';
import { encodePathSegment, idPathSegmentSchema } from './path.js';

const presetSchema = z.object({
  bookmark: z.string().nullable().optional(),
  collection: z.string(),
  userId: z.string().nullable().optional(),
  roleId: z.string().nullable().optional(),
  layout: z.string().optional(),
  layoutQuery: z.record(z.string(), z.unknown()).optional(),
  layoutOptions: z.record(z.string(), z.unknown()).optional(),
  search: z.string().nullable().optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  refreshInterval: z.number().int().min(0).optional(),
});

// `min(1)` matches the canonical `createTranslation`/`updateTranslation`
// contract these tools are governed through: advertising `""` as valid only
// moved the refusal from the client to the harness (#716).
const translationSchema = z.object({
  language: z.string().min(1),
  namespace: z.string().min(1),
  key: z.string().min(1),
  value: z.string(),
  status: z.string().optional(),
});

/**
 * A BCP-47 language tag, the same shape `canonicalizeLanguageCode` accepts in
 * `@lumibase/contracts` (this package does not depend on it). Advertising a
 * looser string would only move the refusal to the harness (#716).
 */
const languageCodeSchema = z
  .string()
  .max(35)
  .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z]{4})?(-(?:[a-zA-Z]{2}|[0-9]{3}))?(-(?:[a-zA-Z0-9]{5,8}|[0-9][a-zA-Z0-9]{3}))*$/);

export function registerContentConfigTools(server: McpServer, client: LumiBaseClient) {
  // ── Presets (UI view presets per collection) ──────────────────────────────
  registerCrud(server, client, {
    basePath: '/presets',
    resource: 'preset',
    namePrefix: 'preset',
    listQuery: { collection: z.string().optional() },
    createSchema: presetSchema.shape,
    updateSchema: presetSchema.partial().shape,
  });

  // Resolution endpoints — the effective default view (user > role-chain >
  // global) and the named bookmarks a principal can see for a collection.
  server.registerTool(
    'get_effective_preset',
    {
      description:
        'Resolve the effective default view for a collection (user > role-chain > global precedence).',
      inputSchema: { collection: z.string().min(1) },
    },
    async ({ collection }) =>
      run(() => client.get<unknown>(`/presets/effective?collection=${encodeURIComponent(collection)}`)),
  );

  server.registerTool(
    'list_preset_bookmarks',
    {
      description: 'List the named preset bookmarks visible to the principal for a collection (with scope).',
      inputSchema: { collection: z.string().min(1) },
    },
    async ({ collection }) =>
      run(() => client.get<unknown>(`/presets/bookmarks?collection=${encodeURIComponent(collection)}`)),
  );

  // ── Translations (i18n strings) ───────────────────────────────────────────
  registerCrud(server, client, {
    basePath: '/translations',
    resource: 'translation',
    namePrefix: 'translation',
    listQuery: {
      namespace: z.string().optional(),
      language: z.string().optional(),
    },
    createSchema: translationSchema.shape,
    updateSchema: translationSchema.partial().shape,
  });

  // ── Language registry (#1362) ─────────────────────────────────────────────
  // Both are governed (`GOVERNED_TOOLS`): `upsertLanguage` is a dangerous skill,
  // so it parks for approval and needs an admin. The REST handlers below are the
  // `auto`-mode fallback only.
  server.registerTool(
    'list_languages',
    {
      description:
        "List the site's language registry: languages in order (code, name, direction, enabled, fallback), the default language and the enabled codes.",
      inputSchema: {},
    },
    async () => run(() => client.get<unknown>('/languages')),
  );

  server.registerTool(
    'upsert_language',
    {
      description:
        'Add a language to the site registry, or change the given keys of a registered one. Name and direction default from the catalogue. Needs approval. The default language and the order stay in Settings → Languages.',
      inputSchema: {
        code: languageCodeSchema.describe('BCP-47 code, e.g. "vi" or "pt-BR".'),
        name: z.string().min(1).max(80).optional(),
        direction: z.enum(['ltr', 'rtl']).optional(),
        enabled: z.boolean().optional().describe('A disabled language is kept but not served.'),
        fallback: z.array(languageCodeSchema).max(8).optional().describe('Codes tried in order when this language has no value.'),
      },
    },
    async ({ code, ...patch }) =>
      run(async () => {
        const registry = await client.get<{ languages: Array<{ code: string }> }>('/languages');
        const known = registry.languages.find((language) => language.code.toLowerCase() === code.toLowerCase());
        return known
          ? client.patch<unknown>(`/languages/${encodePathSegment(known.code)}`, patch)
          : client.post<unknown>('/languages', { code, ...patch });
      }),
  );

  // ── Settings (site-scoped KV config; POST is upsert, keyed by `key`) ───────
  server.registerTool(
    'list_settings',
    {
      description: 'List site settings, optionally filtered by scope.',
      inputSchema: { scope: z.string().optional() },
    },
    async ({ scope }) =>
      run(() => client.get<unknown>(`/settings${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`)),
  );

  server.registerTool(
    'get_setting',
    {
      description: 'Get a single setting by key.',
      inputSchema: { key: idPathSegmentSchema },
    },
    async ({ key }) => run(() => client.get<unknown>(`/settings/${encodePathSegment(key)}`)),
  );

  server.registerTool(
    'upsert_setting',
    {
      description: 'Create or update a setting (upsert by key).',
      inputSchema: {
        key: idPathSegmentSchema,
        value: z.record(z.string(), z.unknown()).describe('Arbitrary JSON value object for the setting.'),
        scope: z.string().optional(),
      },
    },
    async (input) => run(() => client.post<unknown>('/settings', input)),
  );

  server.registerTool(
    'delete_setting',
    {
      description: 'Delete a setting by key. DESTRUCTIVE — warn the user first and pass confirm=true.',
      inputSchema: {
        key: idPathSegmentSchema,
        confirm: z.literal(true).describe(confirmDescription),
      },
    },
    async ({ key }) =>
      run(async () => {
        const response = await client.delete(`/settings/${encodePathSegment(key)}`);
        return okAfter(response, `Setting "${key}" deleted.`);
      }),
  );
}
