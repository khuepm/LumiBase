import type { Database } from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import { isEmailField, isSensitiveFormField, type FormField } from '@lumibase/contracts/schemas';
import { base64ToArrayBuffer, CryptoService } from '../../services/crypto-service';
import { readEnvelopeSetting } from '../../services/crypto/envelope-settings';
import { newEnvelopeRecordCipher, openEnvelopeRecordCipher, sharedRecordCipher, type RecordCipher } from '../../services/crypto/record-cipher';
import { FormError } from './errors';

/**
 * Personal data in submissions (ADR-870, decision 4 and 5). Sensitive answers
 * use the item field cipher, bound to `form:<id>`, the field and the
 * submission. Ciphertext cannot be searched, so a keyed hash of each email
 * address is stored next to it; erasure and subject access look people up by
 * that hash. The hash key is derived from the encryption key, and the key id is
 * part of the stored value, so a lookup still matches after a key rotation.
 */

export const formCryptoCollection = (formId: string): string => `form:${formId}`;

async function hmac(keyBytes: ArrayBuffer, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
}

const toHex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

async function subjectHash(keyId: string, base64Key: string, siteId: string, email: string): Promise<string> {
  const derived = await hmac(base64ToArrayBuffer(base64Key), 'lumibase:forms:subject:v1');
  return `${keyId}:${toHex(await hmac(derived, `${siteId}\u0000${email.trim().toLowerCase()}`))}`;
}

/** The hashes one address can be stored under: one per configured key. */
export async function subjectHashCandidates(keys: KeyProvider, siteId: string, email: string): Promise<string[]> {
  const out: string[] = [];
  for (const { keyId } of await keys.listKeys()) {
    const key = await keys.getKey(keyId).catch(() => null);
    if (key) out.push(await subjectHash(keyId, key, siteId, email));
  }
  return out;
}

/** Hashes of `emails` under the active key, without duplicates. */
export async function activeSubjectHashes(keys: KeyProvider, siteId: string, emails: string[]): Promise<string[]> {
  if (emails.length === 0) return [];
  const { keyId, key } = await keys.getActiveKey();
  return [...new Set(await Promise.all(emails.map((e) => subjectHash(keyId, key, siteId, e))))];
}

export interface SealedAnswers {
  data: Record<string, unknown>;
  sensitiveFields: string[];
  dekWrapped: string | null;
  subjectHashes: string[];
}

/** Encrypt the sensitive answers. Fails closed (503) when that is not possible. */
export async function sealAnswers(
  deps: { db: Database; keys: KeyProvider | undefined; siteId: string },
  input: { formId: string; submissionId: string; fields: readonly FormField[]; data: Record<string, unknown> },
): Promise<SealedAnswers> {
  const data = Object.fromEntries(Object.entries(input.data).filter(([, v]) => v !== undefined));
  const sensitiveFields = input.fields.filter((f) => isSensitiveFormField(f) && f.name in data).map((f) => f.name);
  if (sensitiveFields.length === 0) return { data, sensitiveFields, dekWrapped: null, subjectHashes: [] };

  const emails = input.fields.filter((f) => isEmailField(f) && typeof data[f.name] === 'string').map((f) => data[f.name] as string);
  try {
    if (!deps.keys) throw new Error('no key provider');
    const envelope = (await readEnvelopeSetting(deps.db, deps.siteId)).enabled;
    const cipher = envelope
      ? await newEnvelopeRecordCipher(deps.keys, deps.siteId, input.submissionId)
      : sharedRecordCipher(new CryptoService(deps.keys));
    const subjectHashes = await activeSubjectHashes(deps.keys, deps.siteId, emails);
    for (const field of sensitiveFields) {
      data[field] = await cipher.encrypt(data[field], { siteId: deps.siteId, collection: formCryptoCollection(input.formId), field, recordId: input.submissionId });
    }
    return { data, sensitiveFields, dekWrapped: cipher.wrappedDek, subjectHashes };
  } catch {
    throw new FormError('ENCRYPTION_UNAVAILABLE', 503, 'This form cannot accept answers right now. Please try again later.');
  }
}

export interface SealedRow {
  id: string;
  siteId: string;
  formId: string;
  data: unknown;
  sensitiveFields: unknown;
  dekWrapped: string | null;
}

export function rowCipher(keys: KeyProvider, row: Pick<SealedRow, 'id' | 'siteId' | 'dekWrapped'>): Promise<RecordCipher> {
  return row.dekWrapped
    ? openEnvelopeRecordCipher(keys, row.siteId, row.id, row.dekWrapped)
    : Promise.resolve(sharedRecordCipher(new CryptoService(keys)));
}

export const sensitiveNames = (row: Pick<SealedRow, 'sensitiveFields'>): string[] => (Array.isArray(row.sensitiveFields) ? (row.sensitiveFields as string[]) : []);

/** The answers in clear. Throws `DecryptionError` rather than returning a placeholder. */
export async function openAnswers(keys: KeyProvider | undefined, row: SealedRow): Promise<Record<string, unknown>> {
  const data = { ...(row.data as Record<string, unknown>) };
  const names = sensitiveNames(row).filter((n) => typeof data[n] === 'string');
  if (names.length === 0) return data;
  if (!keys) throw new FormError('ENCRYPTION_UNAVAILABLE', 503, 'The encryption key is not available.');
  const cipher = await rowCipher(keys, row);
  for (const field of names) {
    data[field] = await cipher.decrypt(data[field] as string, { siteId: row.siteId, collection: formCryptoCollection(row.formId), field, recordId: row.id });
  }
  return data;
}

export const MASKED_ANSWER = '[masked]';

type ClassifiedField = { name: string; classification?: string; validation?: { rules?: ReadonlyArray<{ rule: string }> } };

/**
 * The answers to hide: those stored as personal data, and those the form
 * classifies as personal data now. An answer given before the field was
 * classified is stored in clear, but nobody is shown it unasked (E07 R5.11).
 */
export function hiddenFields(row: Pick<SealedRow, 'sensitiveFields'>, fields: readonly ClassifiedField[]): Set<string> {
  return new Set([...sensitiveNames(row), ...fields.filter((f) => isSensitiveFormField({ classification: f.classification ?? 'none' }) || isEmailField(f)).map((f) => f.name)]);
}

/** The answers with every sensitive value replaced. `fields` are those of the form as it is now. */
export function maskAnswers(row: Pick<SealedRow, 'data' | 'sensitiveFields'>, fields: readonly ClassifiedField[]): Record<string, unknown> {
  const data = { ...(row.data as Record<string, unknown>) };
  for (const name of hiddenFields(row, fields)) if (name in data) data[name] = MASKED_ANSWER;
  return data;
}
