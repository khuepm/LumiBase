#!/usr/bin/env -S npx tsx
/**
 * lumibase reindex — rebuild MeiliSearch indexes from the database.
 *
 * Search indexes are tenant-scoped as `{siteId}__{collection}` (see
 * `searchIndexName`). This command walks the DB directly (not the HTTP API),
 * applies the default index settings (Vietnamese stop words, typo tolerance,
 * searchable attributes), bulk-indexes enriched documents, and removes the
 * documents whose item is deleted, erased or in the trash. Use it to:
 *   - bootstrap indexes for an instance that predates auto-indexing, or
 *   - rebuild after the index-name scheme changed (old bare-named indexes are
 *     orphaned and should be dropped manually in MeiliSearch).
 *
 * Usage:
 *   lumibase reindex                 # every collection of every site
 *   lumibase reindex --site <id>     # one site
 *   lumibase reindex --site <id> --collection posts
 *   lumibase reindex --retrieval [--site <id>] [--collection posts]
 *
 * `--retrieval` rebuilds the governed-retrieval chunk index instead (needs
 * LUMIBASE_RETRIEVAL_INDEX; Meilisearch or LUMIBASE_RETRIEVAL_ENGINE=pgvector).
 * It is the recovery path for items whose vectors an embedding budget refusal
 * left out (`dropped` / `exhausted` deferrals): unchanged chunks reuse their
 * cached vectors, and every new provider call is charged to the site's
 * embedding budget like any other. Items still refused are listed as deferred;
 * run it again once the budget has room.
 *
 * Requires the same env as the server (DATABASE_URL, MEILISEARCH_HOST/_API_KEY,
 * LUMIBASE_RUNTIME).
 */

export {};

import { drizzle } from 'drizzle-orm/postgres-js';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
// Node CLI — `createRuntime` lives behind the `/node` subpath so it stays out
// of the Cloudflare Worker bundle. See `packages/runtime/src/index.ts`.
import { createRuntime } from '@lumibase/runtime/node';
import {
  searchIndexName,
  defaultIndexSettings,
  type SearchProvider,
} from '@lumibase/runtime';
import { schema, collections, items, fields as fieldsTable } from '@lumibase/database';
import { buildSearchDocument, encryptedFieldNames, withoutFields } from '../src/services/search-document';
import { ORPHAN_SCAN_START, sweepOrphanedDocuments } from '../src/services/search-orphans';
import { searchLocalizationFor } from '../src/services/search-localization';
import { SchemaService } from '../src/services/schema-service';
import type { Database } from '@lumibase/database';
import { rebuildRetrievalIndex } from '../src/services/retrieval-index';
import { retrievalIndexerFor } from '../src/services/retrieval-indexer';

interface ReindexArgs {
  site?: string;
  collection?: string;
  retrieval?: boolean;
}

function parseArgs(argv: string[]): ReindexArgs {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg?.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      const value = next && !next.startsWith('--') ? argv[++i]! : 'true';
      args[key] = value;
    }
  }
  return { site: args.site, collection: args.collection, retrieval: args.retrieval === 'true' };
}

const BATCH_SIZE = 500;

async function reindexCollection(
  search: SearchProvider,
  db: ReturnType<typeof drizzle>,
  siteId: string,
  collectionId: string,
  collectionName: string,
): Promise<number> {
  const indexName = searchIndexName(siteId, collectionName);

  // Index settings: boost _title, keep this collection's searchable fields.
  const searchableFields = (
    await db
      .select({ name: fieldsTable.name })
      .from(fieldsTable)
      .where(and(eq(fieldsTable.collectionId, collectionId), eq(fieldsTable.searchable, true)))
  ).map((r) => r.name);
  await search.configureIndex(indexName, defaultIndexSettings(searchableFields));

  // Per-language text (#1164 LM7): null when the collection has nothing translatable.
  const schemaService = new SchemaService({ db: db as unknown as Database, siteId });
  const compiled = await schemaService.getCompiled(collectionName);
  const l10n = compiled
    ? await searchLocalizationFor(db as unknown as Database, siteId, compiled.fields, (name) => schemaService.getCompiled(name))
    : null;

  // Encrypted fields are not part of the search document.
  if (!compiled) throw new Error('the schema of the collection is not available.');
  const encrypted = encryptedFieldNames(compiled.fields);

  let after = '';
  let total = 0;
  for (;;) {
    const rows = await db
      .select({ id: items.id, data: items.data })
      .from(items)
      .where(
        and(
          eq(items.siteId, siteId),
          eq(items.collectionId, collectionId),
          isNull(items.deletedAt),
          after ? gt(items.id, after) : undefined,
        ),
      )
      .orderBy(asc(items.id))
      .limit(BATCH_SIZE);
    if (rows.length === 0) break;

    const docs = rows.map((r) =>
      buildSearchDocument(collectionName, r.id, withoutFields(r.data as Record<string, unknown>, encrypted), l10n),
    );
    await search.index(indexName, docs);
    total += rows.length;
    after = rows[rows.length - 1]!.id;
    if (rows.length < BATCH_SIZE) break;
  }
  console.log(`  [${indexName}] indexed ${total} document(s)`);

  if (!search.documentIds) throw new Error(`this search provider cannot list documents: those of deleted items were not removed.`);
  const sweepDeps = { search: search as SearchProvider & Required<Pick<SearchProvider, 'documentIds'>>, db: db as unknown as Database, siteId };
  let removed = 0;
  let cursor: string | null = ORPHAN_SCAN_START;
  while (cursor) {
    const page = await sweepOrphanedDocuments(sweepDeps, collectionName, cursor, BATCH_SIZE);
    removed += page.removed;
    cursor = page.nextCursor;
    if (page.orphanScan === 'partial') {
      throw new Error(`the index kept changing: documents of deleted items may be left. Run it again.`);
    }
  }
  console.log(`  [${indexName}] removed ${removed} document(s) without a live item`);
  return total;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const runtime = createRuntime(process.env as unknown as Record<string, unknown>);
  const search = runtime.search;
  if (args.retrieval) {
    await rebuildRetrieval(args, runtime);
    return;
  }
  if (!search) {
    console.error('Search provider is not configured (set MEILISEARCH_HOST/_API_KEY).');
    process.exit(1);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = drizzle(runtime.database.getConnection() as any, { schema });

  const collRows = await db
    .select({ id: collections.id, name: collections.name, siteId: collections.siteId })
    .from(collections)
    .where(
      and(
        args.site ? eq(collections.siteId, args.site) : undefined,
        args.collection ? eq(collections.name, args.collection) : undefined,
      ),
    );

  if (collRows.length === 0) {
    console.error('No collections matched the given filters.');
    process.exit(1);
  }

  console.log(`Reindexing ${collRows.length} collection(s)…`);
  let grand = 0;
  const failed: string[] = [];
  for (const c of collRows) {
    try {
      grand += await reindexCollection(search, db, c.siteId, c.id, c.name);
    } catch (err) {
      failed.push(searchIndexName(c.siteId, c.name));
      console.error(`  [${searchIndexName(c.siteId, c.name)}] failed`, err);
    }
  }
  console.log(`Done. ${grand} document(s) across ${collRows.length - failed.length} collection(s).`);
  if (failed.length > 0) console.error(`Not complete, run it again for: ${failed.join(', ')}`);
  process.exit(failed.length > 0 ? 1 : 0);
}

async function rebuildRetrieval(args: ReindexArgs, runtime: ReturnType<typeof createRuntime>): Promise<void> {
  const env = process.env as unknown as Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = drizzle(runtime.database.getConnection() as any, { schema }) as unknown as Database;
  const indexer = retrievalIndexerFor({ db, search: runtime.search, env, runtime });
  if (!indexer) {
    console.error('Retrieval indexing is off or its engine is unavailable (LUMIBASE_RETRIEVAL_INDEX, LUMIBASE_RETRIEVAL_ENGINE).');
    process.exit(1);
  }
  const collRows = await db
    .select({ name: collections.name, siteId: collections.siteId })
    .from(collections)
    .where(and(
      args.site ? eq(collections.siteId, args.site) : undefined,
      args.collection ? eq(collections.name, args.collection) : undefined,
    ));
  let deferred = 0;
  for (const c of collRows) {
    const result = await rebuildRetrievalIndex(indexer, c.siteId, c.name);
    deferred += result.deferred.length;
    console.log(`  [${c.siteId}/${c.name}] ${result.items} item(s), ${result.deferred.length} still without vectors (budget)`);
  }
  console.log(`Done. ${collRows.length} collection(s); ${deferred} item(s) deferred by the embedding budget.`);
  process.exit(0);
}

void main().catch((err) => {
  console.error('[reindex] failed', err);
  process.exit(1);
});
