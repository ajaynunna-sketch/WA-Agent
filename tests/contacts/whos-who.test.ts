import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { latestPendingAction, upsertContacts, upsertMessage } from '../../src/db/repo.js';
import { ProfileSchema, saveProfile, type Profile } from '../../src/profile/profile.js';
import { NO_CONTACTS, WHO_INSTRUCTION, applyWhoAnswer, parseWhoAnswer, showWhosWho } from '../../src/contacts/whos-who.js';
import { pendingClarification } from '../../src/conversation/clarify.js';
import { executeCommand } from '../../src/commands/commands.js';
import type { ContactInfo, NormalizedMessage } from '../../src/types.js';
import { FakeLlm, FakeWa } from '../fakes.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const jid = (n: string) => `${n}@s.whatsapp.net`;
const c = (over: Partial<ContactInfo>): ContactInfo => ({ id: jid('1'), phoneJid: null, lid: null, savedName: null, pushName: null, ...over });
let seq = 0;
const msg = (from: string, ts = NOW - 1000): NormalizedMessage => ({
  id: `w${++seq}`, chatId: from, chatType: 'individual', chatName: null, senderJid: from, senderName: null, fromMe: false,
  ts, text: 'hi', mediaType: null, mediaCaption: null, quotedId: null, mentionsOwner: false, isHistory: false,
});

function setup(init: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const profilePath = join(mkdtempSync(join(tmpdir(), 'who-')), 'profile.yaml');
  let profile: Profile = ProfileSchema.parse({ onboarding: 'done', ...init });
  saveProfile(profilePath, profile);
  const deps = {
    db, llm: new FakeLlm(), wa: new FakeWa(), profilePath,
    getProfile: () => profile, setProfile: (p: Profile) => { profile = p; },
    runDigestNow: vi.fn(async () => {}), onDigestSettingsChanged: vi.fn(), now: NOW,
  };
  /** Contacts, most active first. */
  const people = (...xs: [string, string][]) => {
    upsertContacts(db, xs.map(([n, name]) => c({ id: jid(n), savedName: name })), NOW);
    xs.forEach(([n], i) => { for (let k = 0; k < xs.length - i; k++) upsertMessage(db, msg(jid(n))); });
  };
  return { db, deps, people, get profile() { return profile; } };
}

describe('parseWhoAnswer', () => {
  it('reads the instruction example clause by clause', () => {
    expect(parseWhoAnswer('1 and 3 are team, 1 designer, 3 SEO', 5)).toEqual([
      { numbers: [1, 3], label: 'team' }, { numbers: [1], label: null, role: 'designer' }, { numbers: [3], label: null, role: 'SEO' },
    ]);
  });
  it('"2 is a client"', () => {
    expect(parseWhoAnswer('2 is a client', 5)).toEqual([{ numbers: [2], label: 'client' }]);
  });
  it('"4 family"', () => {
    expect(parseWhoAnswer('4 family', 5)).toEqual([{ numbers: [4], label: 'family' }]);
  });
  it('the whole instruction line', () => {
    expect(parseWhoAnswer('1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family', 5)).toEqual([
      { numbers: [1, 3], label: 'team' }, { numbers: [1], label: null, role: 'designer' }, { numbers: [3], label: null, role: 'SEO' },
      { numbers: [2], label: 'client' }, { numbers: [4], label: 'family' },
    ]);
  });
  it('"1, 2 are clients and 5 is my sister"', () => {
    expect(parseWhoAnswer('1, 2 are clients and 5 is my sister', 5)).toEqual([
      { numbers: [1, 2], label: 'client' }, { numbers: [5], label: null, role: 'sister' },
    ]);
  });
  it('a bare "N words" reads only labels, known roles and family words', () => {
    for (const t of ['2 days ago', '1 paid', '3 sent invoice', '2 days digest', '5 mins', '1 call him', '1 later', '4 seen', '2 is a site engineer']) {
      expect(parseWhoAnswer(t, 5), t).toBeNull();
    }
    expect(parseWhoAnswer('1 designer', 5)).toEqual([{ numbers: [1], label: null, role: 'designer' }]);
    expect(parseWhoAnswer('3 SEO', 5)).toEqual([{ numbers: [3], label: null, role: 'SEO' }]);
    expect(parseWhoAnswer('4 family', 5)).toEqual([{ numbers: [4], label: 'family' }]);
    expect(parseWhoAnswer('2 client', 5)).toEqual([{ numbers: [2], label: 'client' }]);
    expect(parseWhoAnswer('5 sister', 5)).toEqual([{ numbers: [5], label: null, role: 'sister' }]);
    expect(parseWhoAnswer('1 is my site engineer', 5)).toEqual([{ numbers: [1], label: null, role: 'site engineer' }]);
  });

  it('is null for skip, questions, junk and numbers outside the list', () => {
    expect(parseWhoAnswer('skip', 5)).toBeNull();
    expect(parseWhoAnswer('what is 2', 5)).toBeNull();
    expect(parseWhoAnswer('2', 5)).toBeNull();
    expect(parseWhoAnswer('2 is a liar', 5)).toBeNull();
    expect(parseWhoAnswer('6 is a client', 5)).toBeNull();
    expect(parseWhoAnswer('0 is a client', 5)).toBeNull();
    expect(parseWhoAnswer('Ravi is a client', 5)).toBeNull();
  });
});

describe('showWhosWho', () => {
  it('lists 20 most active, marks tagged', () => {
    const s = setup({ people: [{ name: 'P2', phone: '+2', label: 'team', role: 'designer' }] });
    s.people(...Array.from({ length: 22 }, (_, i) => [String(i + 1), `P${i + 1}`] as [string, string]));
    const r = showWhosWho(s.deps);
    const lines = r.split('\n').filter((l) => /^\d+\. /.test(l));
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe('1. P1 (+1)');
    expect(lines[1]).toBe('2. P2 (+2) — team, designer');
    expect(r).not.toContain('P21');
    expect(r.trim().endsWith(WHO_INSTRUCTION)).toBe(true);
    expect(WHO_INSTRUCTION).toBe('Reply like: "1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family". Or say "skip".');
    const row = latestPendingAction<{ kind: string; entries: unknown[] }>(s.db)!;
    expect(row.payload.kind).toBe('people_list');
    expect(row.payload.entries).toHaveLength(20);
    // A people list is not a clarification.
    expect(pendingClarification(s.db, NOW)).toBeNull();
  });

  it('skips people with neither a name nor a number', () => {
    const s = setup();
    upsertContacts(s.db, [c({ id: '77@lid' })], NOW);
    upsertMessage(s.db, msg('77@lid'));
    s.people(['1', 'Ravi']);
    const r = showWhosWho(s.deps);
    expect(r).toContain('1. Ravi (+1)');
    expect(r).not.toMatch(/^2\. /m);
  });

  it('links persona people first and says so', () => {
    const s = setup({ people: [{ name: 'Sharma', phone: '', label: 'client' }] });
    s.people(['919000000001', 'Sharma Clinic']);
    const r = showWhosWho(s.deps);
    expect(r).toContain('I matched: Sharma → Sharma Clinic (+91 90000 00001)');
    expect(s.profile.people[0]).toMatchObject({ name: 'Sharma', phone: '+919000000001', label: 'client' });
    expect(r).toContain('1. Sharma Clinic (+91 90000 00001) — client');
  });

  it('linking persona people is one undo entry', async () => {
    const s = setup({ people: [{ name: 'Sharma', phone: '', label: 'client' }, { name: 'Gupta', phone: '', label: 'client' }] });
    s.people(['919000000001', 'Sharma Clinic'], ['919000000002', 'Gupta Sweets']);
    showWhosWho(s.deps);
    expect(s.profile.people.map((p) => p.phone)).toEqual(['+919000000001', '+919000000002']);
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW + 1000)).toBe('Undone.');
    expect(s.profile.people.map((p) => [p.name, p.phone]).sort()).toEqual([['Gupta', ''], ['Sharma', '']]);
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW + 2000)).toBe('Nothing to undo.');
  });

  it('empty contacts skips who\'s who', () => {
    const s = setup();
    expect(showWhosWho(s.deps)).toBe(NO_CONTACTS);
    expect(NO_CONTACTS).toBe('I haven\'t seen any contact names yet — they arrive a few minutes after linking. Say "who\'s who" later.');
    expect(latestPendingAction(s.db)).toBeUndefined();
  });
});

describe('applyWhoAnswer', () => {
  it('tags everyone in one undo entry and confirms each', async () => {
    const s = setup();
    s.people(['1', 'Ravi'], ['2', 'Sharma'], ['3', 'Suresh'], ['4', 'Lakshmi']);
    showWhosWho(s.deps);
    const r = applyWhoAnswer(s.deps, '1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family', NOW + 1000)!;
    expect(r).toContain('• Ravi (+1) — team, designer');
    expect(r).toContain('• Suresh (+3) — team, SEO');
    expect(r).toContain('• Sharma (+2) — client');
    expect(r).toContain('• Lakshmi (+4) — family');
    expect(s.profile.people.map((p) => [p.name, p.phone, p.label, p.role])).toEqual([
      ['Ravi', '+1', 'team', 'designer'], ['Suresh', '+3', 'team', 'SEO'], ['Sharma', '+2', 'client', undefined], ['Lakshmi', '+4', 'family', undefined],
    ]);
    await executeCommand(s.deps, { type: 'undo' }, NOW + 2000);
    expect(s.profile.people).toEqual([]);
  });

  it('a role alone implies team, or family for family words', () => {
    const s = setup();
    s.people(['1', 'Ravi'], ['2', 'Lakshmi']);
    showWhosWho(s.deps);
    applyWhoAnswer(s.deps, '1 designer, 2 sister', NOW);
    expect(s.profile.people.map((p) => [p.name, p.label, p.role])).toEqual([['Ravi', 'team', 'designer'], ['Lakshmi', 'family', 'sister']]);
  });

  it('business roles are labelled other ("2 supplier")', () => {
    const s = setup();
    s.people(['1', 'Ravi'], ['2', 'Gupta']);
    showWhosWho(s.deps);
    expect(applyWhoAnswer(s.deps, '1 designer, 2 supplier', NOW)).toContain('• Gupta (+2) — other, supplier');
    expect(s.profile.people.map((p) => [p.name, p.label, p.role])).toEqual([['Ravi', 'team', 'designer'], ['Gupta', 'other', 'supplier']]);
  });

  it('"N is not a …" is left to the digest-item path', () => {
    const s = setup();
    s.people(['1', 'Ravi'], ['2', 'Sharma'], ['3', 'Suresh']);
    showWhosWho(s.deps);
    for (const t of ['3 is not a lead', "2 isn't a client", '1 is no longer a client']) expect(applyWhoAnswer(s.deps, t, NOW), t).toBeNull();
  });

  it('once an answer is applied, the list stays for 30 more minutes only', () => {
    const s = setup();
    s.people(['1', 'Ravi'], ['2', 'Sharma'], ['3', 'Suresh']);
    showWhosWho(s.deps);
    expect(applyWhoAnswer(s.deps, '1 is a client', NOW + HOUR)).toContain('Ravi');
    expect(applyWhoAnswer(s.deps, '2 is a client', NOW + HOUR + 20 * 60_000)).toContain('Sharma');
    // The 30 minutes run from the first answer, not the latest.
    expect(applyWhoAnswer(s.deps, '3 is a client', NOW + HOUR + 31 * 60_000)).toBeNull();
    expect(s.profile.people.map((p) => p.name)).toEqual(['Ravi', 'Sharma']);
  });

  it('is null with no fresh list or no assignment', () => {
    const s = setup();
    s.people(['1', 'Ravi']);
    expect(applyWhoAnswer(s.deps, '1 is a client', NOW)).toBeNull();
    showWhosWho(s.deps);
    expect(applyWhoAnswer(s.deps, 'hello there', NOW)).toBeNull();
    expect(applyWhoAnswer(s.deps, '1 is a client', NOW + 25 * HOUR)).toBeNull();
    expect(s.profile.people).toEqual([]);
  });

  it('a number-led reply it cannot read asks again instead of guessing', () => {
    const s = setup();
    s.people(['1', 'Ravi'], ['2', 'Sharma']);
    showWhosWho(s.deps);
    expect(applyWhoAnswer(s.deps, '7 is a client', NOW)).toContain('1 to 2');
    expect(applyWhoAnswer(s.deps, '2 is a liar', NOW)).toContain(WHO_INSTRUCTION);
    // Not an attempt at an answer: left to the normal pipeline.
    for (const t of ['9am digest please', '2 days ago Sharma asked about the invoice', '3 is done', '1 paid']) {
      expect(applyWhoAnswer(s.deps, t, NOW), t).toBeNull();
    }
    expect(s.profile.people).toEqual([]);
  });
});
