import { ROLE_LIBRARY } from './agent-role-service';
import type { SiteSkillInput } from './site-skill-service';

/**
 * Starter MCP prompts (#345), one per content role of the agent role library:
 * Planner, Writer, Translator, SEO, FactChecker.
 *
 * They are code, not seeded rows: nothing appears on a site until a
 * control-plane admin installs them (`SiteSkillService.installStarters`), and
 * an installed starter is an ordinary site skill — a draft the site owns, edits,
 * versions and activates like any other. A starter is therefore a suggestion,
 * never a default the platform can change under a site.
 *
 * Each one is an MCP-only template shared by capability: once activated it is
 * offered to callers that hold the role's content capabilities and hidden from
 * everyone else.
 */

/** Recorded as `sourceRef` on every skill installed from this set. */
export const STARTER_PROMPTS_REF = 'lumibase/role-library@1';

interface StarterTemplate {
  role: string;
  slug: string;
  name: string;
  arguments: SiteSkillInput['arguments'];
  body: string;
}

const TEMPLATES: readonly StarterTemplate[] = [
  {
    role: 'planner',
    slug: 'plan-content-work',
    name: 'Plan content work',
    arguments: [
      { name: 'goal', description: 'What should be true when the work is done.', required: true },
      { name: 'collection', description: 'Collection to focus on, if any.', required: false },
    ],
    body: [
      '# Plan content work',
      '',
      'Goal: {{goal}}',
      'Collection in focus (may be empty): {{collection}}',
      '',
      'Act as the planner for this site. Do not write or change content yourself.',
      '',
      '1. Read the schema of the collections involved and list a few existing items, so the plan fits what is there.',
      '2. Break the goal into the smallest steps that can each be checked on their own.',
      '3. For every step name the role that should do it (writer, translator, SEO, fact checker), the items it touches and how to tell it is done.',
      '4. List what you could not determine and needs a person to decide.',
      '',
      'Return the plan as a numbered list. Mark every step that changes published content.',
    ].join('\n'),
  },
  {
    role: 'writer',
    slug: 'draft-content',
    name: 'Draft content',
    arguments: [
      { name: 'collection', description: 'Collection the draft belongs to.', required: true },
      { name: 'brief', description: 'What the piece should say and to whom.', required: true },
    ],
    body: [
      '# Draft content',
      '',
      'Collection: {{collection}}',
      'Brief: {{brief}}',
      '',
      'Act as a writer for this site.',
      '',
      '1. Read the collection schema, then two or three existing items, and match their structure and tone.',
      '2. Draft one item that answers the brief. Fill every required field; leave fields you have no basis for empty.',
      '3. Create it as a draft. Never publish.',
      '4. Report the item id and anything in the brief you could not cover.',
      '',
      'State only what the brief or existing content supports. Do not invent facts, quotes or figures.',
    ].join('\n'),
  },
  {
    role: 'translator',
    slug: 'translate-content',
    name: 'Translate content',
    arguments: [
      { name: 'collection', description: 'Collection to translate.', required: true },
      { name: 'targetLocale', description: 'Locale to translate into, e.g. vi.', required: true },
      { name: 'sourceLocale', description: 'Locale to translate from. Defaults to the site default.', required: false },
    ],
    body: [
      '# Translate content',
      '',
      'Collection: {{collection}}',
      'Target locale: {{targetLocale}}',
      'Source locale (empty means the site default): {{sourceLocale}}',
      '',
      'Act as a translator for this site.',
      '',
      '1. Read the collection schema and find the localized fields.',
      '2. List the items that have no translation in the target locale, or whose source changed after it.',
      '3. Translate those fields. Keep names, product terms, links, markup and placeholders unchanged.',
      '4. Save each translation as a draft for review. Do not touch the source locale.',
      '',
      'Report what you translated, what you skipped and why.',
    ].join('\n'),
  },
  {
    role: 'seo',
    slug: 'review-seo',
    name: 'Review SEO',
    arguments: [
      { name: 'collection', description: 'Collection to review.', required: true },
      { name: 'focus', description: 'Topic or query to optimise for, if any.', required: false },
    ],
    body: [
      '# Review SEO',
      '',
      'Collection: {{collection}}',
      'Focus (may be empty): {{focus}}',
      '',
      'Act as the SEO editor for this site.',
      '',
      '1. Read the collection schema and find the title, description, slug and other metadata fields.',
      '2. Review the published items: missing or duplicated titles and descriptions, titles that do not say what the page is about, slugs that do not match the title.',
      '3. Propose a concrete new value for each problem. Change metadata only, never the body.',
      '4. Apply the proposals as drafts and list them as a table: item, field, old value, new value, reason.',
    ].join('\n'),
  },
  {
    role: 'fact_checker',
    slug: 'check-facts',
    name: 'Check facts',
    arguments: [
      { name: 'collection', description: 'Collection the item belongs to.', required: true },
      { name: 'itemId', description: 'Item to check.', required: true },
    ],
    body: [
      '# Check facts',
      '',
      'Collection: {{collection}}',
      'Item: {{itemId}}',
      '',
      'Act as the fact checker for this site. You review; you do not edit.',
      '',
      '1. Read the item.',
      '2. List every checkable claim in it: numbers, dates, names, quotes, comparisons.',
      '3. For each claim say whether other content on this site supports it, contradicts it, or says nothing about it. Name the items you relied on.',
      '4. Flag claims with no support as "unverified". Do not call a claim false without a source.',
      '',
      'Return the list of claims with a verdict and a source for each. Change nothing.',
    ].join('\n'),
  },
];

/** Capabilities of the role that a request token can actually hold. */
function contentCapabilities(role: string): string[] {
  const definition = ROLE_LIBRARY.find((entry) => entry.name === role);
  return (definition?.capabilities ?? []).filter((capability) => /^(items|schema):/.test(capability));
}

/** The starter set as site skill inputs, in a stable order. */
export function starterPrompts(): SiteSkillInput[] {
  return TEMPLATES.map((template) => ({
    slug: template.slug,
    name: template.name,
    description: ROLE_LIBRARY.find((entry) => entry.name === template.role)?.description ?? '',
    riskClass: 'low',
    priority: 0,
    triggers: [],
    surfaces: ['mcp'],
    tools: [],
    collections: [],
    requiredCapabilities: contentCapabilities(template.role),
    arguments: template.arguments,
    audience: 'capability',
    body: template.body,
  }));
}
