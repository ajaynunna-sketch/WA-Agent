import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { insertDigest, insertDigestEntries, recordDigestMessage } from '../../src/db/repo.js';
import { currentDigestRef, matchEntriesByText } from '../../src/conversation/references.js';

function seed() {
  const db = openDb(':memory:');
  const e = (n: number, line: string) => ({ n, itemId: n, messageId: null, chatId: `c${n}`, line });
  const d1 = insertDigest(db, { sentAt: 100, periodStart: 1, periodEnd: 100, trial: false, content: 'old' });
  insertDigestEntries(db, d1, [e(1, '1. *Old* — thing  _(1d)_')]);
  const d2 = insertDigest(db, { sentAt: 200, periodStart: 100, periodEnd: 200, trial: false, content: 'new' });
  insertDigestEntries(db, d2, [
    e(1, '1. *Priya* — wants the quote  _(2h)_'),
    e(2, '2. *Sharma Traders* — invoice pending  _(3h)_'),
    e(3, '3. 🔴 *Sharma Steel* — call back about pricing  _(1d)_'),
  ]);
  return { db, d1, d2 };
}

describe('currentDigestRef', () => {
  it('swipe-reply to chunk 2 resolves the whole digest', () => {
    const { db, d1 } = seed();
    recordDigestMessage(db, 'chunk1', d1);
    recordDigestMessage(db, 'chunk2', d1);
    const ref = currentDigestRef(db, 'chunk2')!;
    expect(ref.digestId).toBe(d1);
    expect(ref.quoted).toBe(true);
    expect(ref.sentAt).toBe(100);
    expect(ref.entries).toHaveLength(1);
  });
  it('number with quote of a non-digest message uses latest digest', () => {
    const { db, d2 } = seed();
    const ref = currentDigestRef(db, 'agent-answer')!;
    expect(ref.digestId).toBe(d2);
    expect(ref.quoted).toBe(false);
    expect(currentDigestRef(db, null)!.digestId).toBe(d2);
  });
  it('returns null with no digests', () => {
    expect(currentDigestRef(openDb(':memory:'), null)).toBeNull();
  });
});

describe('matchEntriesByText', () => {
  it('"the Priya one" matches Priya, "the Sharma one" matches both Sharma entries', () => {
    const { db } = seed();
    const ref = currentDigestRef(db, null)!;
    expect(matchEntriesByText(ref, 'the Priya one').map((x) => x.n)).toEqual([1]);
    expect(matchEntriesByText(ref, 'the Sharma one').map((x) => x.n)).toEqual([2, 3]);
    expect(matchEntriesByText(ref, 'what did the thing ask').map((x) => x.n)).toEqual([]);
  });
  it('ignores the age and numbering', () => {
    const { db } = seed();
    const ref = currentDigestRef(db, null)!;
    expect(matchEntriesByText(ref, 'the 2h one')).toEqual([]);
  });
});
