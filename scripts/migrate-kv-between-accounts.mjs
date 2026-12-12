#!/usr/bin/env node
// Copy every key of a Workers KV namespace from one Cloudflare account to
// another (values, metadata and expiration), through the Cloudflare REST API.
//
// Usage (each account needs its own API token with "Workers KV Storage: Edit"):
//
//   SRC_ACCOUNT_ID=... SRC_API_TOKEN=... SRC_NAMESPACE_ID=... \
//   DST_ACCOUNT_ID=... DST_API_TOKEN=... DST_NAMESPACE_ID=... \
//   node scripts/migrate-kv-between-accounts.mjs [--dry-run] [--prefix <p>] [--overwrite]
//
// --dry-run    list and read the source, write nothing
// --prefix     copy only keys starting with <p>
// --overwrite  also write keys that already exist in the destination
//              (default: existing destination keys are left untouched)
//
// Tokens are read from the environment and never printed.

const API = process.env.CF_API_BASE ?? 'https://api.cloudflare.com/client/v4';
const BULK_GET = 100; // max keys per bulk/get call
const BULK_PUT = 1000; // max 10,000 per call; smaller batches keep retries cheap
const MIN_TTL_S = 60; // KV rejects expirations less than 60 s in the future

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const overwrite = args.includes('--overwrite');
const prefixIdx = args.indexOf('--prefix');
const prefix = prefixIdx >= 0 ? args[prefixIdx + 1] : undefined;

function need(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing environment variable ${name}`);
    process.exit(2);
  }
  return v;
}

const src = { account: need('SRC_ACCOUNT_ID'), token: need('SRC_API_TOKEN'), ns: need('SRC_NAMESPACE_ID') };
const dst = dryRun
  ? null
  : { account: need('DST_ACCOUNT_ID'), token: need('DST_API_TOKEN'), ns: need('DST_NAMESPACE_ID') };

if (dst && dst.account === src.account && dst.ns === src.ns) {
  console.error('Source and destination are the same namespace; refusing.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cf(side, method, path, { body, raw } = {}) {
  const url = `${API}/accounts/${side.account}/storage/kv/namespaces/${side.ns}${path}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${side.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 6) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1000 * 2 ** attempt;
      console.warn(`  ${method} ${path.split('?')[0]} → ${res.status}, retrying in ${wait} ms`);
      await sleep(wait);
      continue;
    }
    if (raw) return res;
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      const errs = (json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join('; ');
      throw new Error(`${method} ${path.split('?')[0]} failed (${res.status}) ${errs}`);
    }
    return json;
  }
}

async function listKeys(side) {
  const keys = [];
  let cursor;
  do {
    const q = new URLSearchParams({ limit: '1000' });
    if (cursor) q.set('cursor', cursor);
    if (prefix) q.set('prefix', prefix);
    const json = await cf(side, 'GET', `/keys?${q}`);
    keys.push(...json.result);
    cursor = json.result_info?.cursor || undefined;
    process.stdout.write(`\r  listed ${keys.length} keys`);
  } while (cursor);
  process.stdout.write('\n');
  return keys;
}

// Read one value as bytes; used when bulk/get cannot return a key as text.
async function getOne(side, name) {
  const res = await cf(side, 'GET', `/values/${encodeURIComponent(name)}`, { raw: true });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET value "${name}" failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

async function readValues(side, names) {
  const out = new Map();
  for (let i = 0; i < names.length; i += BULK_GET) {
    const chunk = names.slice(i, i + BULK_GET);
    let values;
    try {
      const json = await cf(side, 'POST', '/bulk/get', { body: { keys: chunk, type: 'text' } });
      values = json.result?.values ?? {};
    } catch (err) {
      console.warn(`  bulk get failed (${err.message}); reading this chunk key by key`);
      values = null;
    }
    for (const name of chunk) {
      const v = values ? values[name] : undefined;
      if (typeof v === 'string') {
        out.set(name, Buffer.from(v, 'utf8'));
      } else {
        // Missing from the bulk answer (deleted meanwhile, or not text): read raw bytes.
        const buf = await getOne(side, name);
        if (buf) out.set(name, buf);
      }
    }
    process.stdout.write(`\r  read ${Math.min(i + BULK_GET, names.length)}/${names.length}`);
  }
  process.stdout.write('\n');
  return out;
}

async function main() {
  console.log(`Source namespace ${src.ns}${prefix ? ` (prefix "${prefix}")` : ''}`);
  const srcKeys = await listKeys(src);

  const now = Math.floor(Date.now() / 1000);
  const expired = srcKeys.filter((k) => k.expiration && k.expiration < now + MIN_TTL_S);
  let todo = srcKeys.filter((k) => !(k.expiration && k.expiration < now + MIN_TTL_S));

  let skippedExisting = 0;
  if (dst && !overwrite) {
    console.log(`Destination namespace ${dst.ns}`);
    const existing = new Set((await listKeys(dst)).map((k) => k.name));
    const before = todo.length;
    todo = todo.filter((k) => !existing.has(k.name));
    skippedExisting = before - todo.length;
  }

  console.log(
    `${srcKeys.length} keys in source, ${expired.length} expiring within ${MIN_TTL_S}s (skipped), ` +
      `${skippedExisting} already in destination (skipped), ${todo.length} to copy`,
  );
  if (todo.length === 0) return;

  const values = await readValues(src, todo.map((k) => k.name));
  const pairs = [];
  let vanished = 0;
  for (const k of todo) {
    const buf = values.get(k.name);
    if (!buf) {
      vanished++;
      continue;
    }
    const pair = { key: k.name, value: buf.toString('base64'), base64: true };
    if (k.expiration) pair.expiration = k.expiration;
    if (k.metadata !== undefined) pair.metadata = k.metadata;
    pairs.push(pair);
  }
  if (vanished) console.log(`${vanished} keys disappeared from the source while reading (skipped)`);

  if (dryRun) {
    const bytes = pairs.reduce((n, p) => n + Buffer.byteLength(p.value, 'base64'), 0);
    console.log(`[dry-run] would write ${pairs.length} keys (${(bytes / 1024).toFixed(1)} KiB). Nothing written.`);
    return;
  }

  let written = 0;
  for (let i = 0; i < pairs.length; i += BULK_PUT) {
    const batch = pairs.slice(i, i + BULK_PUT);
    const json = await cf(dst, 'PUT', '/bulk', { body: batch });
    const failed = json.result?.unsuccessful_keys ?? [];
    if (failed.length) throw new Error(`${failed.length} keys failed to write, e.g. ${failed.slice(0, 5).join(', ')}`);
    written += batch.length;
    process.stdout.write(`\r  wrote ${written}/${pairs.length}`);
  }
  process.stdout.write('\n');

  // Verify: every copied key is now listed in the destination.
  const dstNames = new Set((await listKeys(dst)).map((k) => k.name));
  const missing = pairs.filter((p) => !dstNames.has(p.key)).map((p) => p.key);
  if (missing.length) {
    console.error(`Verification: ${missing.length} copied keys are not listed in the destination yet, e.g. ${missing.slice(0, 5).join(', ')}`);
    console.error('KV listing is eventually consistent; re-run in a minute (existing keys are skipped).');
    process.exit(1);
  }
  console.log(`Done: ${written} keys copied and verified.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
