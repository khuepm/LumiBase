import { and, arrayOverlaps, asc, eq, gt, sql, type SQL } from 'drizzle-orm';
import { formConsentVersions, formDefinitions, formSubmissions, type Database } from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';
import { CryptoService } from '../../services/crypto-service';
import { parseEnvelope } from '../../services/crypto/envelope-codec';
import { unwrapDek, wrapDek } from '../../services/crypto/envelope-encryption';
import { AuditLogger } from '../audit/logger';
import { activeSubjectHashes, formCryptoCollection, maskAnswers, openAnswers, sensitiveNames, subjectHashCandidates } from './crypto';

/**
 * Data rights on submissions (#923): retention, erasure, subject access and
 * key rotation. A person is found by the keyed hash of their email address.
 */

/** Spam is kept for at most this long, whatever the form's own retention is. */
export const SPAM_RETENTION_DAYS = 30;
const SWEEP_BATCH = 1_000;
const SWEEP_BUDGET_MS = 20_000;
const SWEEP_MAX_BATCHES = 50;

/**
 * Delete submissions older than their form's retention. Returns how many. One
 * pass stops after `budgetMs` or `maxBatches`; the next pass of the scheduler
 * goes on, so a large backlog cannot keep the other retention work waiting.
 */
export async function sweepFormRetention(
  deps: { db: Database; scope?: SiteScope },
  now = new Date(),
  opts: { budgetMs?: number; maxBatches?: number } = {},
): Promise<number> {
  const started = Date.now();
  const days = sql`coalesce((${formDefinitions.settings}->>'retentionDays')::int, 365)`;
  const cutoff = sql`${now.toISOString()}::timestamptz - make_interval(days => case when ${formSubmissions.status} = 'spam' then least(${SPAM_RETENTION_DAYS}, ${days}) else ${days} end)`;
  let total = 0;
  for (let batch = 0; ; batch += 1) {
    if (batch >= (opts.maxBatches ?? SWEEP_MAX_BATCHES) || Date.now() - started > (opts.budgetMs ?? SWEEP_BUDGET_MS)) return total;
    const due = deps.db
      .select({ id: formSubmissions.id })
      .from(formSubmissions)
      .innerJoin(formDefinitions, and(eq(formDefinitions.id, formSubmissions.formId), eq(formDefinitions.siteId, formSubmissions.siteId)))
      .where(and(sql`${formSubmissions.createdAt} < ${cutoff}`, siteScopeWhere(formSubmissions.siteId, deps.scope)))
      .limit(SWEEP_BATCH);
    const gone = await deps.db
      .delete(formSubmissions)
      .where(sql`${formSubmissions.id} in ${due}`)
      .returning({ siteId: formSubmissions.siteId, formId: formSubmissions.formId });
    const byForm = new Map<string, { siteId: string; formId: string; count: number }>();
    for (const g of gone) {
      const hit = byForm.get(g.formId) ?? { ...g, count: 0 };
      hit.count += 1;
      byForm.set(g.formId, hit);
    }
    for (const { siteId, formId, count } of byForm.values()) {
      await new AuditLogger({ db: deps.db, siteId }).write({
        event: 'retention_applied',
        requestId: null,
        metadata: { siteId, collection: formCryptoCollection(formId), action: 'hard_delete', recordCount: count },
      });
    }
    total += gone.length;
    if (gone.length < SWEEP_BATCH) return total;
  }
}

/** The email in a `forms:submissions` scope, or `null` when the filter is anything else. */
export function subjectEmail(filter: Record<string, unknown>): string | null {
  const keys = Object.keys(filter);
  const email = filter.email;
  return keys.length === 1 && typeof email === 'string' && email.includes('@') ? email : null;
}

async function bySubject(keys: KeyProvider, siteId: string, email: string): Promise<SQL> {
  const hashes = await subjectHashCandidates(keys, siteId, email);
  if (hashes.length === 0) throw new Error('No encryption key is configured, so submissions cannot be searched by email.');
  return and(eq(formSubmissions.siteId, siteId), arrayOverlaps(formSubmissions.subjectHashes, hashes))!;
}

/** Delete every submission of the site that carries this address. */
export async function eraseSubmissions(deps: { db: Database; siteId: string; keys: KeyProvider }, email: string): Promise<number> {
  const gone = await deps.db
    .delete(formSubmissions)
    .where(await bySubject(deps.keys, deps.siteId, email))
    .returning({ id: formSubmissions.id });
  return gone.length;
}

const SAR_PAGE = 50;
const SAR_MAX_BYTES = 10 * 1024 * 1024;

/**
 * What the site holds on this address in its forms, in clear. Anyone can send a
 * form under somebody's address, so one call is bounded: it continues at
 * `nextCursor`. A row that cannot be decrypted is listed as `unreadable`
 * instead of failing the person's whole request.
 */
export async function exportSubmissions(deps: { db: Database; siteId: string; keys: KeyProvider }, email: string, opts: { cursor?: string; maxBytes?: number } = {}) {
  const person = await bySubject(deps.keys, deps.siteId, email);
  const records = [];
  let cursor = opts.cursor;
  let bytes = 0;
  for (;;) {
    const rows = await deps.db
      .select({ row: formSubmissions, formKey: formDefinitions.key, formName: formDefinitions.name, consentText: formConsentVersions.text, consentVersion: formConsentVersions.version })
      .from(formSubmissions)
      .innerJoin(formDefinitions, and(eq(formDefinitions.id, formSubmissions.formId), eq(formDefinitions.siteId, formSubmissions.siteId)))
      .leftJoin(formConsentVersions, and(eq(formConsentVersions.id, formSubmissions.consentVersionId), eq(formConsentVersions.siteId, formSubmissions.siteId)))
      .where(and(person, cursor ? gt(formSubmissions.id, cursor) : undefined))
      .orderBy(asc(formSubmissions.id))
      .limit(SAR_PAGE);
    for (const { row, formKey, formName, consentText, consentVersion } of rows) {
      const data = await openAnswers(deps.keys, row).catch(() => null);
      const record = {
        id: row.id,
        form: { key: formKey, name: formName },
        submittedAt: row.createdAt.toISOString(),
        status: row.status,
        data: data ?? maskAnswers(row, []),
        unreadable: data === null,
        consent: row.consentAccepted === null ? null : { accepted: row.consentAccepted, version: consentVersion, text: consentText },
      };
      records.push(record);
      bytes += JSON.stringify(record).length;
    }
    cursor = rows.at(-1)?.row.id;
    if (rows.length < SAR_PAGE || cursor === undefined) return { records, nextCursor: null };
    if (bytes >= (opts.maxBytes ?? SAR_MAX_BYTES)) return { records, nextCursor: cursor };
  }
}

/** Rows with a value, a wrapped data key or a subject hash under another key. */
function staleWhere(activeKeyId: string): SQL {
  const prefix = `${activeKeyId}:`;
  const { data, sensitiveFields, dekWrapped, subjectHashes } = formSubmissions;
  return sql`(
    exists (select 1 from unnest(${subjectHashes}) h where not starts_with(h, ${prefix}))
    or not starts_with(${dekWrapped}, ${prefix})
    or (${dekWrapped} is null and exists (
      select 1 from jsonb_array_elements_text(${sensitiveFields}) f where not starts_with(${data}->>f, ${prefix})
    ))
  )`;
}

/**
 * Move one batch of submissions to the active key: values, wrapped data key and
 * subject hashes. Idempotent; resumes after `cursor`. Answers never change
 * after they are stored, so there is no concurrent edit to lose.
 */
export async function rewrapSubmissions(
  deps: { db: Database; siteId: string; keyProvider: KeyProvider },
  opts: { cursor?: string | null; batchSize?: number } = {},
): Promise<{ scanned: number; rewrapped: number; unreadable: number; nextCursor: string | null }> {
  const { db, siteId, keyProvider: keys } = deps;
  const batchSize = Math.min(opts.batchSize ?? 100, 500);
  const { keyId: active } = await keys.getActiveKey();
  const rows = await db
    .select()
    .from(formSubmissions)
    .where(and(eq(formSubmissions.siteId, siteId), staleWhere(active), opts.cursor ? gt(formSubmissions.id, opts.cursor) : undefined))
    .orderBy(asc(formSubmissions.id))
    .limit(batchSize);

  const onActive = (value: string) => {
    const { keyId, legacy } = parseEnvelope(value);
    return !legacy && keyId === active;
  };
  let rewrapped = 0;
  let unreadable = 0;
  for (const row of rows) {
    const data = { ...(row.data as Record<string, unknown>) };
    const names = sensitiveNames(row).filter((n) => typeof data[n] === 'string');
    const values = row.dekWrapped ? [row.dekWrapped] : names.map((n) => data[n] as string);
    const staleHashes = row.subjectHashes.some((h) => !h.startsWith(`${active}:`));
    if (values.every(onActive) && !staleHashes) continue;

    let plain: Record<string, unknown>;
    try {
      plain = await openAnswers(keys, row);
    } catch (err) {
      // One damaged row must not keep the rows after it on the old key.
      unreadable += 1;
      console.error('[forms] submission cannot be moved to the active key', { submissionId: row.id, err: formatSafeError(err) });
      continue;
    }
    // The definition may have changed since; a value is an address of this row
    // when its hash is among the stored ones.
    const emails: string[] = [];
    for (const n of names) {
      const v = plain[n];
      if (typeof v !== 'string' || !v.includes('@')) continue;
      if ((await subjectHashCandidates(keys, siteId, v)).some((h) => row.subjectHashes.includes(h))) emails.push(v);
    }
    const subjectHashes = await activeSubjectHashes(keys, siteId, emails);
    let dekWrapped = row.dekWrapped;
    if (dekWrapped) {
      if (!onActive(dekWrapped)) dekWrapped = await wrapDek(keys, await unwrapDek(keys, dekWrapped, siteId, row.id), siteId, row.id);
    } else {
      const crypto = new CryptoService(keys);
      for (const field of names) data[field] = await crypto.encrypt(plain[field], { siteId, collection: formCryptoCollection(row.formId), field, recordId: row.id });
    }
    await db.update(formSubmissions).set({ data, dekWrapped, subjectHashes }).where(and(eq(formSubmissions.siteId, siteId), eq(formSubmissions.id, row.id)));
    rewrapped += 1;
  }
  return { scanned: rows.length, rewrapped, unreadable, nextCursor: rows.length < batchSize ? null : rows.at(-1)!.id };
}
