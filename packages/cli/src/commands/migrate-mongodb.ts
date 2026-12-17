import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import {
  MongoExportError,
  parseMongoExport,
  type MongoExportOptions,
  type SourceExport,
  type SourceFieldKind,
} from '@lumibase/contracts/migrate';
import { CliError } from '../errors.js';
import { stringFlag, type ParsedArgs } from '../utils/args.js';
import { log } from '../utils/log.js';

/**
 * Input for `lumibase migrate mongodb`: either a directory of
 * `mongoexport --jsonArray` files (offline) or a live database whose
 * connection string comes from `MONGODB_URI` — never from a flag, because a
 * URI carries credentials and a flag value lands in shell history and `ps`.
 */

export const MONGODB_URI_ENV = 'MONGODB_URI';
const BATCH_SIZE = 500;

const FIELD_KINDS: readonly SourceFieldKind[] = [
  'shortText',
  'longText',
  'integer',
  'number',
  'boolean',
  'date',
  'location',
  'object',
  'shortTextList',
  'entryLink',
  'entryLinks',
  'assetLink',
  'assetLinks',
];

/** Replace any MongoDB connection string (and its credentials) in a message. */
export function redactMongoUri(text: string): string {
  return text.replace(/mongodb(?:\+srv)?:\/\/[^\s'"`]+/gi, 'mongodb://<redacted>').replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//<redacted>@');
}

const list = (raw: string | undefined): string[] | undefined =>
  raw
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** `posts.body=longText,authors.bio=object` → overrides. */
export function parseFieldKinds(raw: string | undefined): Record<string, SourceFieldKind> | undefined {
  if (!raw) return undefined;
  const out: Record<string, SourceFieldKind> = {};
  for (const pair of raw.split(',')) {
    const [key, kind] = pair.split('=').map((s) => s.trim());
    if (!key || !key.includes('.') || !kind || !(FIELD_KINDS as readonly string[]).includes(kind)) {
      throw new CliError(`Invalid --field-kind entry "${pair}".`, `Use collection.field=kind with kind one of ${FIELD_KINDS.join(', ')}.`);
    }
    out[key] = kind as SourceFieldKind;
  }
  return out;
}

/**
 * Read `<collection>.json` files: a JSON array (`mongoexport --jsonArray`) or
 * one document per line (plain `mongoexport`).
 */
export function readMongoExportDir(dir: string): Record<string, unknown[]> {
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) throw new Error('not a directory');
    names = readdirSync(dir).filter((f) => extname(f).toLowerCase() === '.json').sort();
  } catch (err) {
    throw new CliError(`Could not read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!names.length) {
    throw new CliError(`No <collection>.json files in ${dir}.`, 'Create them with `mongoexport --db <db> --collection <name> --jsonArray --out <dir>/<name>.json`.');
  }
  const collections: Record<string, unknown[]> = {};
  for (const name of names) {
    const file = join(dir, name);
    const text = readFileSync(file, 'utf8').trim();
    try {
      collections[basename(name, extname(name))] = text.startsWith('[')
        ? (JSON.parse(text) as unknown[])
        : text
            .split('\n')
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line) as unknown);
    } catch (err) {
      throw new CliError(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return collections;
}

/** Database name from the URI path (`mongodb://host/<db>?…`), if any. */
function dbFromUri(uri: string): string | undefined {
  const match = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/i.exec(uri);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

export interface ReadMongoDatabaseOptions {
  uri: string;
  db?: string;
  /** Only these collections; default every collection of the database. */
  collections?: string[];
  batchSize?: number;
}

/**
 * Read every document of the selected collections as canonical Extended
 * JSON (ints and doubles stay distinct). The cursor streams in batches; the
 * adapter still needs the whole export in memory to infer the schema.
 */
export async function readMongoDatabase(opts: ReadMongoDatabaseOptions): Promise<{ db: string; collections: Record<string, unknown[]> }> {
  const dbName = opts.db ?? dbFromUri(opts.uri);
  if (!dbName) throw new CliError('Missing --db <name>.', 'Pass the database name, or put it in the MONGODB_URI path.');
  let driver: typeof import('mongodb');
  try {
    driver = await import('mongodb');
  } catch {
    throw new CliError('The MongoDB driver is not installed.', 'Install it next to the CLI: npm install mongodb');
  }
  const client = new driver.MongoClient(opts.uri, { serverSelectionTimeoutMS: 15_000, appName: 'lumibase-migrate' });
  try {
    await client.connect();
    const db = client.db(dbName);
    const names =
      opts.collections ??
      (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()).map((c) => c.name).sort();
    const collections: Record<string, unknown[]> = {};
    for (const name of names) {
      const docs: unknown[] = [];
      const cursor = db
        .collection(name)
        .find({}, { batchSize: opts.batchSize ?? BATCH_SIZE, promoteValues: false, promoteLongs: false });
      for await (const doc of cursor) {
        docs.push(driver.BSON.EJSON.serialize(doc, { relaxed: false }));
        if (docs.length % 10_000 === 0) log.dim(`  … ${name}: ${docs.length} documents`);
      }
      collections[name] = docs;
    }
    return { db: dbName, collections };
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`MongoDB read failed: ${redactMongoUri(err instanceof Error ? err.message : String(err))}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export interface LoadMongoOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Build the source export for `lumibase migrate mongodb` from `--dir` or `MONGODB_URI`. */
export async function loadMongoSource(args: ParsedArgs, { cwd, env }: LoadMongoOptions): Promise<SourceExport> {
  for (const flag of ['uri', 'mongodb-uri', 'connection-string']) {
    if (args[flag] !== undefined) {
      throw new CliError(
        `--${flag} is not accepted: a connection string carries credentials and leaks into shell history and the process list.`,
        `Set it in the environment instead: ${MONGODB_URI_ENV}='mongodb://…' lumibase migrate mongodb --db <name>`,
      );
    }
  }
  const sampleRaw = stringFlag(args, 'sample');
  const sampleSize = sampleRaw === undefined ? undefined : Number(sampleRaw);
  if (sampleSize !== undefined && (!Number.isInteger(sampleSize) || sampleSize < 1)) {
    throw new CliError(`Invalid --sample "${sampleRaw}".`, 'Use a positive integer, e.g. --sample 5000');
  }
  const options: MongoExportOptions = {
    include: list(stringFlag(args, 'collections')),
    exclude: list(stringFlag(args, 'exclude')),
    fieldKinds: parseFieldKinds(stringFlag(args, 'field-kind')),
    ...(sampleSize ? { sampleSize } : {}),
    ...(stringFlag(args, 'locale') ? { locale: stringFlag(args, 'locale') } : {}),
    ...(stringFlag(args, 'asset-base-url') ? { assetBaseUrl: stringFlag(args, 'asset-base-url') } : {}),
  };

  const dir = stringFlag(args, 'dir');
  let collections: Record<string, unknown[]>;
  if (dir) {
    const abs = resolve(cwd, dir);
    collections = readMongoExportDir(abs);
    options.sourceId = abs;
  } else {
    const uri = env[MONGODB_URI_ENV];
    if (!uri) {
      throw new CliError(
        'Nothing to read: pass --dir <folder> of mongoexport files, or set MONGODB_URI to read a live database.',
        `Example: ${MONGODB_URI_ENV}='mongodb://…' lumibase migrate mongodb --db cms`,
      );
    }
    const db = stringFlag(args, 'db');
    log.info(`Reading MongoDB database ${db ?? '(from MONGODB_URI)'}…`);
    const read = await readMongoDatabase({ uri, ...(db ? { db } : {}), ...(options.include ? { collections: options.include } : {}) });
    collections = read.collections;
    options.sourceId = read.db;
  }
  try {
    return parseMongoExport({ collections }, options);
  } catch (err) {
    if (err instanceof MongoExportError) throw new CliError(err.message);
    throw err;
  }
}
