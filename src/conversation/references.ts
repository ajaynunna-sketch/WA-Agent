import type { Db } from '../db/schema.js';
import { digestEntries, digestIdForMessage, getDigest, lastDigest, type DigestEntry } from '../db/repo.js';

export interface DigestRef { digestId: number; sentAt: number; entries: DigestEntry[]; quoted: boolean }

/** The digest a quoted message belongs to, else the most recent digest; null when none exists. */
export function currentDigestRef(db: Db, quotedId: string | null): DigestRef | null {
  const quotedDigest = quotedId ? digestIdForMessage(db, quotedId) : undefined;
  const d = quotedDigest !== undefined ? getDigest(db, quotedDigest) : undefined;
  if (d) return { digestId: d.id, sentAt: d.sentAt, entries: digestEntries(db, d.id), quoted: true };
  const last = lastDigest(db);
  if (!last) return null;
  return { digestId: last.id, sentAt: last.sentAt, entries: digestEntries(db, last.id), quoted: false };
}

export const STOPWORDS = new Set([
  'the', 'one', 'item', 'about', 'from', 'that', 'this', 'what', 'did', 'ask',
  'is', 'was', 'a', 'an', 'and', 'for', 'to', 'of', 'me', 'my', 'it', 'they', 'he', 'she', 'on', 'in', 'with',
]);

/** Distinct lowercase words of at least 3 letters, minus stopwords. */
export function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w)));
}

/** Words that name an action or a label, not which item is meant ("I replied to Kumar" is about Kumar). */
export const ACTION_WORDS: ReadonlySet<string> = new Set([
  'done', 'handled', 'sorted', 'replied', 'reply', 'closed', 'finished', 'complete', 'completed',
  'lead', 'leads', 'request', 'requests', 'urgent', 'spam', 'ignore', 'genuine', 'not', 'important',
  'mark', 'marked', 'item', 'one',
]);

/** The message minus action and label words, so only words naming the item are matched. */
export function descriptiveText(text: string, label: string | undefined): string {
  const drop = new Set([...ACTION_WORDS, ...contentWords(label ?? '')]);
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !drop.has(w)).join(' ');
}

/** Entry line without number, markdown, emoji and the trailing "(age)". */
function entryText(line: string): string {
  return line
    .replace(/^\s*\d+\.\s*/, '')
    .replace(/_\([^)]*\)_\s*$/u, '')
    .replace(/[*_]/g, '')
    .replace(/[\p{Extended_Pictographic}️‍]/gu, '');
}

/** Entries whose label or summary shares a word (3+ letters, non-stopword) with the text. */
export function matchEntriesByText(ref: DigestRef, text: string): DigestEntry[] {
  const want = contentWords(text);
  if (want.size === 0) return [];
  return ref.entries.filter((e) => {
    for (const w of contentWords(entryText(e.line))) if (want.has(w)) return true;
    return false;
  });
}
