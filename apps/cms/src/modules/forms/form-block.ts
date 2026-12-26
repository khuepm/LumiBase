/**
 * Form block (#925): a hidden `form_embed` collection, like the signup card
 * (#721), so an editor can place a form in a page. It only names the form;
 * the website renders it with a `@lumibase/*` form component.
 *
 * Install is idempotent: an existing collection keeps what was added to it.
 */

import { FORM_BLOCK } from '@lumibase/contracts/schemas';
import { FormError } from './errors';
import type { FieldInput, SchemaService } from '../../services/schema-service';

const BLOCK_NOTE = 'Block template: a form placed in a page.';
const FORM_BLOCK_FIELDS: readonly FieldInput[] = [
  { name: 'form', label: 'Form', type: 'string', interface: 'input', required: true, sortOrder: 1, note: 'Key of the form, from Settings → Forms.' },
  { name: 'heading', label: 'Heading', type: 'string', interface: 'input', nullable: true, sortOrder: 2 },
  { name: 'description', label: 'Description', type: 'text', interface: 'textarea', nullable: true, sortOrder: 3 },
];

export async function installFormBlock(schema: SchemaService): Promise<{ created: boolean; addedFields: string[] }> {
  const existing = await schema.getCollection(FORM_BLOCK);
  const fields = existing ? ((await schema.getCompiled(FORM_BLOCK))?.fields ?? []) : [];
  // Ours carries the note, or at least the field the block works with. Anything else is the site's own.
  if (existing && existing.note !== BLOCK_NOTE && !fields.some((f) => f.name === 'form' && f.type === 'string')) {
    throw new FormError('COLLECTION_EXISTS', 409, `This site already has a collection named "${FORM_BLOCK}". Rename or delete it first.`);
  }
  const created = !existing;
  if (created) {
    await schema.createCollection({ name: FORM_BLOCK, label: 'Form', icon: 'clipboard-list', hidden: true, note: BLOCK_NOTE });
  }
  const have = new Set(fields.map((f) => f.name));
  const missing = FORM_BLOCK_FIELDS.filter((f) => !have.has(f.name));
  for (const field of missing) await schema.createField(FORM_BLOCK, field);
  return { created, addedFields: missing.map((f) => f.name) };
}
