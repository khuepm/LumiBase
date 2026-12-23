/**
 * Realistic translation-memory fixtures for the fuzzy-recall tests: short UI
 * strings built from a fixed vocabulary with a seeded generator, so every run
 * sees the same memory and the same queries.
 */
import { codePointLength, lengthCeiling, similarity, type TmEntry } from '../translation-memory';

const WORDS = [
  'save', 'cancel', 'delete', 'edit', 'open', 'close', 'new', 'item', 'items', 'page', 'pages', 'post', 'posts',
  'draft', 'publish', 'published', 'settings', 'account', 'profile', 'password', 'email', 'name', 'title', 'body',
  'search', 'filter', 'sort', 'by', 'date', 'author', 'your', 'the', 'a', 'this', 'all', 'selected', 'changes',
  'upload', 'file', 'files', 'image', 'images', 'folder', 'move', 'to', 'copy', 'link', 'share', 'with', 'team',
  'members', 'invite', 'role', 'roles', 'access', 'denied', 'loading', 'failed', 'try', 'again', 'later', 'now',
  'price', 'per', 'month', 'year', 'plan', 'upgrade', 'free', 'trial', 'ends', 'in', 'days', 'language', 'languages',
  'translate', 'translation', 'memory', 'review', 'approve', 'reject', 'comment', 'comments', 'reply', 'send',
];

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` distinct UI strings of 2–6 words. */
export function uiStrings(n: number, seed = 1): string[] {
  const next = rng(seed);
  const out = new Set<string>();
  while (out.size < n) {
    const words = 2 + Math.floor(next() * 5);
    const phrase = Array.from({ length: words }, () => WORDS[Math.floor(next() * WORDS.length)]!).join(' ');
    out.add(phrase.charAt(0).toUpperCase() + phrase.slice(1));
  }
  return [...out];
}

export function tmEntries(sources: readonly string[]): TmEntry[] {
  return sources.map((sourceText, i) => ({ id: `e${String(i).padStart(6, '0')}`, sourceText, targetText: `t:${sourceText}`, quality: 100 }));
}

export type Mutation = 'appended-word' | 'typo';

/** A near-miss of `text`: one word appended, or one character replaced. */
export function mutate(text: string, kind: Mutation, next: () => number): string {
  if (kind === 'appended-word') return `${text} ${WORDS[Math.floor(next() * WORDS.length)]!}`;
  const at = Math.floor(next() * text.length);
  const replacement = text[at] === 'x' ? 'z' : 'x';
  return text.slice(0, at) + replacement + text.slice(at + 1);
}

/** Entries grouped by length in code points, built once per entry list. */
const byLength = new WeakMap<readonly TmEntry[], Map<number, TmEntry[]>>();
function lengthBuckets(entries: readonly TmEntry[]): Map<number, TmEntry[]> {
  let buckets = byLength.get(entries);
  if (!buckets) {
    buckets = new Map();
    for (const entry of entries) {
      const n = codePointLength(entry.sourceText);
      const list = buckets.get(n) ?? [];
      list.push(entry);
      buckets.set(n, list);
    }
    byLength.set(entries, buckets);
  }
  return buckets;
}

/**
 * Best similarity over EVERY entry, exact whenever it reaches `floor`.
 *
 * Edit distance is at least the length difference, so an entry's similarity is
 * at most its length bound ({@link lengthCeiling}, code points). Entries are
 * visited by growing length difference, and the scan stops once that bound is
 * below `floor` or cannot beat the best found so far: the bound only falls as
 * the difference grows. This is a plain length argument, independent of the
 * multiset bound the matcher under test uses, so the reference stays a full
 * scan for every answer that can reach the threshold.
 */
export function fullScanBest(query: string, entries: readonly TmEntry[], floor = 0): number {
  const buckets = lengthBuckets(entries);
  const la = codePointLength(query);
  let longest = 0;
  for (const n of buckets.keys()) longest = Math.max(longest, n);
  let best = 0;
  for (let d = 0; la - d >= 0 || la + d <= longest; d++) {
    // The longer side has the higher bound at the same difference.
    const bound = lengthCeiling(la, la + d);
    if (bound < floor || bound <= best) break;
    for (const n of d === 0 ? [la] : [la - d, la + d]) {
      if (lengthCeiling(la, n) < floor || lengthCeiling(la, n) <= best) continue;
      for (const entry of buckets.get(n) ?? []) best = Math.max(best, similarity(query, entry.sourceText));
    }
  }
  return best;
}
