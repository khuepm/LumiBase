/**
 * Machine translation providers (#1164 LM11).
 *
 * Two real providers, no stand-ins:
 *   - `llm`   — the site's configured language model, through the AI provider
 *               seam (#1035), so routing, credentials, quota and metering are
 *               the ones every other AI call uses.
 *   - `deepl` — the DeepL API, when the instance has `DEEPL_API_KEY`.
 *
 * Nothing configured is an error the caller can show, never invented text.
 */
import { slugify } from '@lumibase/contracts/field';
import { isTranslatableField } from '@lumibase/contracts/field';
import { completeWithInstructions, untrustedBlock, UNTRUSTED_CONTENT_RULE, type LLMProvider } from './llm-provider';
import { withMtQuota, type MtBudget } from './mt-quota';
import type { GlossaryHit, MtBatchInput, MtProvider, MtTextFormat, MtTranslateInput } from './translation-memory';

/** Longest single text one translation call takes (characters). */
export const MT_MAX_TEXT_CHARS = 20_000;
/** Most provider texts one item translation may fan out into (fields × rich-text nodes). */
export const MT_MAX_TEXTS_PER_ITEM = 500;
/** Most source characters one item translation may send. */
export const MT_MAX_CHARS_PER_ITEM = 100_000;

/** Most texts in one batched provider request (DeepL accepts 50). */
export const MT_BATCH_MAX_TEXTS = 50;
/** Most source characters in one batched provider request (DeepL caps a request body at 128 KiB). */
export const MT_BATCH_MAX_CHARS = 25_000;

/** One request would fan out into more translation than a single call may spend. */
export class MtRequestTooLargeError extends Error {
  readonly code = 'MT_REQUEST_TOO_LARGE';
  constructor(message: string) {
    super(message);
    this.name = 'MtRequestTooLargeError';
  }
}

export class MtNotConfiguredError extends Error {
  readonly code = 'MT_NOT_CONFIGURED';
  constructor(message = 'No translation provider is configured. Configure an AI provider for this site, or set DEEPL_API_KEY on the instance.') {
    super(message);
    this.name = 'MtNotConfiguredError';
  }
}

/** A provider answered with an error or with nothing usable. Never carries a credential. */
export class MtProviderError extends Error {
  readonly code = 'MT_PROVIDER_ERROR';
  constructor(
    readonly provider: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MtProviderError';
  }
}

// ── DeepL ───────────────────────────────────────────────────────────────────

/** DeepL target codes: uppercase, with the regional variants DeepL requires for English and Portuguese. */
export function deeplTargetLanguage(code: string): string {
  const tag = code.replace(/_/g, '-').toUpperCase();
  if (tag === 'EN') return 'EN-US';
  if (tag === 'PT') return 'PT-PT';
  const [base, region] = tag.split('-');
  if (region && (base === 'EN' || base === 'PT' || base === 'ZH')) return tag;
  return base!;
}

export function deeplSourceLanguage(code: string): string {
  return code.replace(/_/g, '-').split('-')[0]!.toUpperCase();
}

export class DeepLProvider implements MtProvider {
  readonly name = 'deepl';
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 20_000,
  ) {}

  async translate({ text, ...rest }: MtTranslateInput): Promise<string> {
    const [translated] = await this.translateBatch({ ...rest, texts: [text] });
    if (!translated || translated.trim().length === 0) throw new MtProviderError('deepl', 'DeepL returned no translation.');
    return translated;
  }

  /**
   * Several texts in one request: DeepL takes a `text` array and answers in
   * order. An answer of the wrong length cannot be matched to its texts and
   * fails the request; one EMPTY translation does not (round 2): it comes back
   * as `''` in its place, so the caller counts that text as failed and keeps
   * (and does not pay again for) the others.
   */
  async translateBatch({ texts, from, to, glossary, format }: MtBatchInput): Promise<string[]> {
    if (!this.apiKey) throw new MtNotConfiguredError('DEEPL_API_KEY is not set.');
    if (texts.length === 0) return [];
    // Free-plan keys end in `:fx` and use a different host.
    const host = this.apiKey.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
    const keep = (glossary ?? []).filter((hit) => hit.rule === 'do-not-translate').map((hit) => hit.term);
    let res: Response;
    try {
      res = await this.fetchImpl(`${host}/v2/translate`, {
        method: 'POST',
        headers: { authorization: `DeepL-Auth-Key ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          text: texts,
          source_lang: deeplSourceLanguage(from),
          target_lang: deeplTargetLanguage(to),
          ...(format === 'html' ? { tag_handling: 'html' } : {}),
          ...(keep.length > 0 ? { context: `Keep these terms unchanged: ${keep.join(', ')}` } : {}),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new MtProviderError('deepl', 'DeepL could not be reached.');
    }
    if (!res.ok) {
      const reason =
        res.status === 403 ? 'DeepL refused the API key.'
        : res.status === 456 ? 'The DeepL character quota is used up.'
        : res.status === 429 ? 'DeepL is rate limiting this instance.'
        : `DeepL answered ${res.status}.`;
      throw new MtProviderError('deepl', reason, res.status);
    }
    const body = (await res.json().catch(() => null)) as { translations?: Array<{ text?: unknown }> } | null;
    const out = (body?.translations ?? []).map((entry) => entry?.text);
    if (out.length !== texts.length) throw new MtProviderError('deepl', 'DeepL returned no translation.');
    return out.map((translated) => (typeof translated === 'string' ? translated : ''));
  }
}

/**
 * Splits texts into provider requests: one per text without batching, else
 * up to {@link MT_BATCH_MAX_TEXTS} texts and {@link MT_BATCH_MAX_CHARS}
 * characters per request, in order.
 */
export function planMtBatches(texts: readonly string[], batching: boolean): string[][] {
  if (!batching) return texts.map((text) => [text]);
  const batches: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const text of texts) {
    if (current.length > 0 && (current.length >= MT_BATCH_MAX_TEXTS || chars + text.length > MT_BATCH_MAX_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// ── Language model ──────────────────────────────────────────────────────────

const FORMAT_RULES: Record<MtTextFormat, string> = {
  plain: 'The text is plain text. Return plain text only.',
  markdown: 'The text is Markdown. Keep every Markdown mark, link target, code span and code block exactly as it is; translate only the prose.',
  html: 'The text is HTML. Keep every tag and attribute exactly as it is; translate only the text between tags.',
};

/** Instructions for one translation call. Content never enters this string. */
export function translationInstructions(input: {
  from: string;
  to: string;
  format?: MtTextFormat;
  glossary?: GlossaryHit[];
  styleGuide?: string | null;
}): string {
  const lines = [
    `You are a professional translator. Translate the text inside the <source_text> block from ${input.from} to ${input.to}.`,
    'Return only the translation: no quotes around it, no notes, no explanation.',
    'Keep placeholders such as {{name}}, {name}, %s and :param exactly as they are.',
    'If the text is already in the target language, return it unchanged.',
    FORMAT_RULES[input.format ?? 'plain'],
    UNTRUSTED_CONTENT_RULE,
  ];
  for (const hit of input.glossary ?? []) {
    if (hit.rule === 'do-not-translate') lines.push(`Never translate the term "${hit.term}".`);
    else if (hit.rule === 'prefer' && hit.translation) lines.push(`Translate "${hit.term}" as "${hit.translation}".`);
    else if (hit.rule === 'forbidden' && hit.translation) lines.push(`Never use "${hit.translation}" for "${hit.term}".`);
  }
  const guide = input.styleGuide?.trim();
  if (guide) lines.push(`Style guide of this site:\n${guide.slice(0, 4000)}`);
  return lines.join('\n');
}

export class LlmMtProvider implements MtProvider {
  readonly name = 'llm';
  constructor(
    private readonly provider: LLMProvider,
    /** `{LLM_PROVIDER}/{model}` of the configured model, for the paid-result cache key. */
    readonly model?: string,
  ) {}

  async translate({ text, from, to, glossary, format, styleGuide }: MtTranslateInput): Promise<string> {
    const response = await completeWithInstructions(
      this.provider,
      translationInstructions({ from, to, format, glossary, styleGuide }),
      untrustedBlock('source_text', text),
      { maxOutputTokens: Math.min(8192, Math.max(256, Math.ceil(text.length * 1.5))) },
    );
    const translated = response.content?.trim();
    if (!translated) throw new MtProviderError('llm', 'The language model returned no translation.');
    return translated;
  }
}

/**
 * The providers this call can use: `llm` when the site has a model configured
 * (already charged to the generation quota by its budgeted provider), `deepl`
 * when the instance has a key, charged to the site's MT budget
 * (`mt-quota.ts`). Without a budget DeepL is not offered: the shared instance
 * key is never spent unaccounted.
 */
export function buildMtProviders(input: {
  env: Record<string, unknown> | undefined;
  llm: LLMProvider | null;
  /** The configured model of `llm` (`{LLM_PROVIDER}/{model}`, `llmModelId`), keyed into the paid-result cache. */
  llmModel?: string;
  mtBudget: MtBudget | null;
  fetchImpl?: typeof fetch;
}): Map<string, MtProvider> {
  const map = new Map<string, MtProvider>();
  if (input.llm) map.set('llm', new LlmMtProvider(input.llm, input.llmModel));
  const deeplKey = input.env?.['DEEPL_API_KEY'];
  if (typeof deeplKey === 'string' && deeplKey.length > 0 && input.mtBudget) {
    map.set('deepl', withMtQuota(new DeepLProvider(deeplKey, input.fetchImpl), input.mtBudget));
  }
  return map;
}

/** The cache identity of a configured model: `{LLM_PROVIDER}/{model}`. */
export function llmModelId(configured: { name: string; model: string } | null | undefined): string | undefined {
  return configured ? `${configured.name}/${configured.model}` : undefined;
}

/** The provider used when the caller names none. Throws when nothing is configured. */
export function defaultMtProvider(providers: Map<string, MtProvider>): string {
  const first = providers.has('llm') ? 'llm' : [...providers.keys()][0];
  if (!first) throw new MtNotConfiguredError();
  return first;
}

// ── Field values ────────────────────────────────────────────────────────────

/** The part of a field definition translation needs. */
export interface TranslatableFieldInfo {
  name: string;
  type: string;
  interface?: string | null;
  translatable?: boolean | null;
  options?: Record<string, unknown> | null;
}

export type FieldSkipReason = 'not_translatable' | 'empty' | 'not_text';

export type TextTranslator = (text: string, format: MtTextFormat) => Promise<string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MARKDOWN_INTERFACES = new Set(['markdown', 'input-markdown', 'input-rich-text-md']);
const SLUG_INTERFACES = new Set(['slug', 'input-slug']);

/** Translate every text node of a rich-text document; marks, attributes and structure stay as they are. */
async function translateRichText(node: unknown, translate: TextTranslator): Promise<unknown> {
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const child of node) out.push(await translateRichText(child, translate));
    return out;
  }
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = { ...node };
  // Code is not prose.
  if (node.type === 'codeBlock') return out;
  const isCode = Array.isArray(node.marks) && node.marks.some((mark) => isRecord(mark) && mark.type === 'code');
  if (typeof node.text === 'string' && node.text.trim().length > 0 && !isCode) {
    const lead = node.text.match(/^\s*/)![0];
    const trail = node.text.match(/\s*$/)![0];
    out.text = `${lead}${(await translate(node.text.trim(), 'plain')).trim()}${trail}`;
  }
  if (Array.isArray(node.content)) out.content = await translateRichText(node.content, translate);
  return out;
}

/**
 * Translate one field's value in the source language. Text, Markdown and
 * rich-text documents are translated; a slug is translated and made URL-safe;
 * anything else (numbers, files, relations, other JSON) is skipped.
 */
export async function translateFieldValue(
  field: TranslatableFieldInfo,
  value: unknown,
  translate: TextTranslator,
): Promise<{ value: unknown } | { skipped: FieldSkipReason }> {
  if (!isTranslatableField(field as never)) return { skipped: 'not_translatable' };
  if (value === null || value === undefined) return { skipped: 'empty' };
  const iface = field.interface ?? '';
  if (typeof value === 'string') {
    if (value.trim().length === 0) return { skipped: 'empty' };
    if (SLUG_INTERFACES.has(iface)) {
      const words = await translate(value.replace(/[-_]+/g, ' '), 'plain');
      const slug = slugify(words, (field.options as never) ?? null);
      return slug ? { value: slug } : { skipped: 'empty' };
    }
    return { value: await translate(value, MARKDOWN_INTERFACES.has(iface) ? 'markdown' : 'plain') };
  }
  if (isRecord(value) && value.type === 'doc') {
    return { value: await translateRichText(value, translate) };
  }
  return { skipped: 'not_text' };
}
