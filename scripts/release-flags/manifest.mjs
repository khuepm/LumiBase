#!/usr/bin/env node
/**
 * Release manifest tool (#869) — what LumiBase runs to "give the command".
 *
 *   node scripts/release-flags/manifest.mjs keygen  --out <dir> [--key-id lumibase-release-v1] [--hybrid]
 *   node scripts/release-flags/manifest.mjs sign    (--key <private.pem> | --key-env <VAR>) --key-id <id>
 *        --flags key=on,other=off [--audience id1,id2] [--not-after 2026-12-31T00:00:00Z]
 *        [--issued-at <iso>] [--out manifest.json] [--allow-empty]
 *   node scripts/release-flags/manifest.mjs verify  --in manifest.json --public-keys '<json>' [--audience <instance id>]
 *
 * `keygen` writes an Ed25519 key pair and prints the JSON line to put in
 * `LUMIBASE_RELEASE_PUBLIC_KEYS`. Keep the private key out of the repository.
 * `keygen --hybrid` writes an Ed25519 + ML-DSA-65 pair instead (two PEM blocks
 * per file). The key decides the scheme: `sign` with a hybrid key emits
 * `"alg": "ed25519+ml-dsa-65"`, and an instance accepts only hybrid envelopes
 * under a hybrid key. Hybrid needs Node 24.7+ (ML-DSA in node:crypto), and an
 * instance older than hybrid support refuses such an envelope — publish the
 * hybrid key under a NEW key id and keep signing with the Ed25519 key until
 * the instances on that channel have upgraded. Format: the mirror of
 * `packages/contracts/src/extensions/hybrid.ts`.
 * `sign` prints (or writes) the envelope accepted by
 * `PUT /api/v1/release-flags/manifest` and served at `LUMIBASE_RELEASE_MANIFEST_URL`.
 * `--key-env` reads the PEM from an environment variable so CI never writes
 * the private key to disk (#897). `verify` checks an envelope against the
 * public keys the way an instance does (trusted key, signature, payload shape,
 * audience) and prints its payload — the publish workflow runs it before
 * uploading anything.
 *
 * Every manifest replaces the previous one as a whole and must be issued later
 * than it: include every flag you want released, not only the one that changed.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HYBRID_ALG = 'ed25519+ml-dsa-65';
const ED25519_SIGNATURE_BYTES = 64;
const ML_DSA_65_SIGNATURE_BYTES = 3309;
/** Both components sign this prefix followed by the payload bytes. */
const HYBRID_DOMAIN = Buffer.from(`LumiBase hybrid signature v1\0${HYBRID_ALG}\0`, 'utf8');

/** PEM blocks of one kind (`PUBLIC KEY` / `PRIVATE KEY`), as KeyObjects by algorithm. */
function pemKeys(pem, label, create) {
  const blocks = String(pem).match(new RegExp(`-----BEGIN ${label}-----[\\s\\S]+?-----END ${label}-----`, 'g')) ?? [];
  const keys = {};
  for (const block of blocks) {
    let key;
    try {
      key = create(block);
    } catch (err) {
      if (blocks.length > 1) fail(`cannot read a ${label} block (hybrid keys need Node 24.7+ for ML-DSA): ${err.message}`);
      throw err;
    }
    if (keys[key.asymmetricKeyType]) fail(`two ${key.asymmetricKeyType} ${label} blocks in one key`);
    keys[key.asymmetricKeyType] = key;
  }
  return { count: blocks.length, keys };
}

/** `{ hybrid, ed25519, mlDsa }` for a private or public PEM; exits on a malformed hybrid key. */
function readKey(pem, label, create) {
  const { count, keys } = pemKeys(pem, label, create);
  if (count <= 1 && !keys['ml-dsa-65']) return { hybrid: false, ed25519: create(pem) };
  if (count !== 2 || !keys.ed25519 || !keys['ml-dsa-65']) {
    fail(`a hybrid key holds exactly one Ed25519 and one ML-DSA-65 ${label} block`);
  }
  return { hybrid: true, ed25519: keys.ed25519, mlDsa: keys['ml-dsa-65'] };
}

function signEnvelopeBytes(bytes, privatePem) {
  const key = readKey(privatePem, 'PRIVATE KEY', createPrivateKey);
  if (!key.hybrid) return { signature: sign(null, bytes, key.ed25519) };
  const bound = Buffer.concat([HYBRID_DOMAIN, bytes]);
  return {
    alg: HYBRID_ALG,
    signature: Buffer.concat([sign(null, bound, key.ed25519), sign(null, bound, key.mlDsa)]),
  };
}

function verifyEnvelopeBytes(bytes, envelope, publicPem) {
  const key = readKey(publicPem, 'PUBLIC KEY', createPublicKey);
  const signature = Buffer.from(String(envelope.signature ?? ''), 'base64');
  const alg = envelope.alg ?? 'ed25519';
  if (!key.hybrid) return alg === 'ed25519' && verify(null, bytes, key.ed25519, signature);
  // A hybrid key accepts hybrid envelopes only (downgrade guard).
  if (alg !== HYBRID_ALG || signature.length !== ED25519_SIGNATURE_BYTES + ML_DSA_65_SIGNATURE_BYTES) return false;
  const bound = Buffer.concat([HYBRID_DOMAIN, bytes]);
  const edOk = verify(null, bound, key.ed25519, signature.subarray(0, ED25519_SIGNATURE_BYTES));
  const pqOk = verify(null, bound, key.mlDsa, signature.subarray(ED25519_SIGNATURE_BYTES));
  return edOk && pqOk;
}

const ON = new Set(['on', 'true', '1', 'yes']);
const OFF = new Set(['off', 'false', '0', 'no']);

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return out;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseFlags(raw) {
  const flags = {};
  for (const entry of (raw ?? '').split(/[\s,]+/).filter(Boolean)) {
    const parts = entry.split('=');
    const [key, value = ''] = parts;
    const v = value.toLowerCase();
    if (parts.length !== 2 || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(key ?? '') || (!ON.has(v) && !OFF.has(v))) {
      fail(`bad flag entry "${entry}" (expected key=on|off)`);
    }
    flags[key] = ON.has(v);
  }
  return flags;
}

function isoOrFail(value, name) {
  if (Number.isNaN(Date.parse(value))) fail(`--${name} is not a date: ${value}`);
  return new Date(value).toISOString();
}

const [command, ...rest] = process.argv.slice(2);
const opt = args(rest);

if (command === 'keygen') {
  const dir = opt.out ?? fail('--out <dir> is required');
  const keyId = opt['key-id'] ?? 'lumibase-release-v1';
  const pairs = [generateKeyPairSync('ed25519')];
  if (opt.hybrid === 'true') {
    try {
      pairs.push(generateKeyPairSync('ml-dsa-65'));
    } catch {
      fail('--hybrid needs ML-DSA in node:crypto (Node 24.7 or newer)');
    }
  }
  mkdirSync(dir, { recursive: true });
  const pub = pairs.map((p) => p.publicKey.export({ type: 'spki', format: 'pem' }).toString()).join('');
  const priv = pairs.map((p) => p.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).join('');
  writeFileSync(join(dir, `${keyId}.private.pem`), priv, { mode: 0o600 });
  writeFileSync(join(dir, `${keyId}.public.pem`), pub);
  console.log(`wrote ${join(dir, `${keyId}.private.pem`)} (keep secret) and ${keyId}.public.pem`);
  console.log(`LUMIBASE_RELEASE_PUBLIC_KEYS='${JSON.stringify({ [keyId]: pub })}'`);
} else if (command === 'sign') {
  let privatePem;
  if (opt['key-env']) {
    privatePem = process.env[opt['key-env']] ?? fail(`environment variable ${opt['key-env']} is not set`);
  } else {
    privatePem = readFileSync(opt.key ?? fail('--key <private.pem> or --key-env <VAR> is required'));
  }
  const keyId = opt['key-id'] ?? fail('--key-id is required');
  const payload = {
    v: 1,
    issuedAt: opt['issued-at'] ? isoOrFail(opt['issued-at'], 'issued-at') : new Date().toISOString(),
    ...(opt['not-after'] ? { notAfter: isoOrFail(opt['not-after'], 'not-after') } : {}),
    audience: opt.audience ? opt.audience.split(',').map((s) => s.trim()).filter(Boolean) : '*',
    flags: parseFlags(opt.flags),
  };
  // A manifest replaces the previous one as a whole, so an empty one withdraws
  // every released feature. Refuse it unless that is explicitly intended.
  if (Object.keys(payload.flags).length === 0 && opt['allow-empty'] !== 'true') {
    fail('no flags given (--flags key=on,...). An empty manifest withdraws every released feature; pass --allow-empty if that is intended.');
  }
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const { signature, alg } = signEnvelopeBytes(bytes, privatePem);
  const envelope = {
    keyId,
    payload: bytes.toString('base64'),
    signature: signature.toString('base64'),
    ...(alg ? { alg } : {}),
  };
  const text = `${JSON.stringify(envelope, null, 2)}\n`;
  if (opt.out) {
    writeFileSync(opt.out, text);
    console.error(`wrote ${opt.out} (issuedAt ${payload.issuedAt}, ${Object.keys(payload.flags).length} flag(s))`);
  } else process.stdout.write(text);
} else if (command === 'verify') {
  const envelope = JSON.parse(readFileSync(opt.in ?? fail('--in <manifest.json> is required'), 'utf8'));
  let keys;
  try {
    keys = JSON.parse(opt['public-keys'] ?? fail('--public-keys <json> is required'));
  } catch {
    fail('--public-keys is not JSON ({ "keyId": "<PEM>" })');
  }
  const pem = keys?.[envelope?.keyId];
  if (typeof pem !== 'string') fail(`key "${envelope?.keyId}" is not in --public-keys`);
  const bytes = Buffer.from(String(envelope.payload ?? ''), 'base64');
  if (!verifyEnvelopeBytes(bytes, envelope, pem.replace(/\\n/g, '\n'))) {
    fail('signature does not verify');
  }
  let payload;
  try {
    payload = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('payload is not JSON');
  }
  if (payload?.v !== 1 || Number.isNaN(Date.parse(payload.issuedAt)) || typeof payload.flags !== 'object' || payload.flags === null) {
    fail('payload is not a v1 manifest');
  }
  for (const [key, value] of Object.entries(payload.flags)) {
    if (typeof value !== 'boolean') fail(`flag "${key}" is not a boolean`);
  }
  if (opt.audience && payload.audience !== '*' && !(Array.isArray(payload.audience) && payload.audience.includes(opt.audience))) {
    fail(`audience ${JSON.stringify(payload.audience)} does not include ${opt.audience}`);
  }
  process.stdout.write(`${JSON.stringify({ keyId: envelope.keyId, ...payload }, null, 2)}\n`);
} else {
  console.error('usage: manifest.mjs keygen --out <dir> [--key-id id] [--hybrid] | sign (--key <pem> | --key-env VAR) --key-id <id> --flags k=on,... | verify --in <file> --public-keys <json>');
  process.exit(command ? 1 : 0);
}
