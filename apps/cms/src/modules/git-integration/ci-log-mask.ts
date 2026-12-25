/**
 * Secret masking for CI logs before they reach a prompt (#351).
 *
 * CI logs are written by whatever ran in the pipeline, so they can carry
 * tokens a step echoed, credentials in URLs, private keys or `NAME=value`
 * lines from a dumped environment. Providers mask the secrets they know
 * about, but not values derived from them or secrets the workflow fetched
 * itself. Everything that looks like a credential is replaced before the log
 * is assembled into model input; the stored copy is left as the provider
 * served it.
 */

const MASK = '[masked]';

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // PEM private keys (whole block).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, `[masked-private-key]`],
  // GitHub tokens: classic (ghp_/gho_/ghu_/ghs_/ghr_) and fine-grained.
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, MASK],
  // GitLab personal/project/deploy/runner tokens.
  [/\bgl(?:pat|dt|rt|cbt|ptt|ft|oas)-[A-Za-z0-9_-]{16,}\b/g, MASK],
  // AWS access key ids.
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  // Slack tokens.
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, MASK],
  // Generic `sk-`/`sk_`/`pk_`/`rk_` and LumiBase `lb_`/`lbo_`/`lbs_` keys.
  [/\b(?:lb[a-z]?_|sk-|sk_|pk_|rk_)[A-Za-z0-9_-]{12,}/g, MASK],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, MASK],
  // Authorization headers.
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  // Credentials in URLs: scheme://user:password@host.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)[^@\s]+@/gi, `$1${MASK}@`],
  // NAME=value / NAME: value where the name says it is a secret.
  [
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|AUTH)[A-Z0-9_]*)(\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"']+)/gi,
    `$1$2${MASK}`,
  ],
];

/**
 * Mask everything credential-shaped in `text`, plus any exact `knownSecrets`
 * (values the caller holds, e.g. a decrypted integration token). Pure.
 */
export function maskCiLog(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret.length >= 6) out = out.split(secret).join(MASK);
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** The last `maxChars` of a log (failures are at the end), cut at a line start. */
export function tailOfLog(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = text.slice(text.length - maxChars);
  const nl = tail.indexOf('\n');
  return `[… ${text.length - maxChars} earlier characters omitted …]\n${nl >= 0 ? tail.slice(nl + 1) : tail}`;
}
