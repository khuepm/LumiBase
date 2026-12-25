/**
 * Form block (#925): a hidden `form_embed` collection, like the signup card
 * (#721), so an editor can place a form in a page. It only names the form;
 * the website renders it with a `@lumibase/*` form component.
 *
 * Install is idempotent: an existing collection keeps what was added to it.
 */

import { FORM_BLOCK } from '@lumibase/contracts/schemas';
import type { FieldInput, SchemaService } from '../../services/schema-service';

const FORM_BLOCK_FIELDS: readonly FieldInput[] = [
  { name: 'form', label: 'Form', type: 'string', interface: 'input', required: true, sortOrder: 1, note: 'Key of the form, from Settings → Forms.' },
  { name: 'heading', label: 'Heading', type: 'string', interface: 'input', nullable: true, sortOrder: 2 },
  { name: 'description', label: 'Description', type: 'text', interface: 'textarea', nullable: true, sortOrder: 3 },
];

export async function installFormBlock(schema: SchemaService): Promise<{ created: boolean; addedFields: string[] }> {
  const created = !(await schema.getCollection(FORM_BLOCK));
  if (created) {
    await schema.createCollection({ name: FORM_BLOCK, label: 'Form', icon: 'clipboard-list', hidden: true, note: 'Block template: a form placed in a page.' });
  }
  const have = new Set(((await schema.getCompiled(FORM_BLOCK))?.fields ?? []).map((f) => f.name));
  const missing = FORM_BLOCK_FIELDS.filter((f) => !have.has(f.name));
  for (const field of missing) await schema.createField(FORM_BLOCK, field);
  return { created, addedFields: missing.map((f) => f.name) };
}
