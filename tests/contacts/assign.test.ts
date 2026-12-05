import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { upsertContacts } from '../../src/db/repo.js';
import { ProfileSchema, saveProfile, type Profile } from '../../src/profile/profile.js';
import { assignPeople, parseAssignment, tagContact } from '../../src/contacts/assign.js';
import { pendingClarification } from '../../src/conversation/clarify.js';
import { executeCommand } from '../../src/commands/commands.js';
import type { ContactInfo } from '../../src/types.js';
import { FakeLlm, FakeWa } from '../fakes.js';

const NOW = 1_800_000_000_000;
const jid = (n: string) => `${n}@s.whatsapp.net`;
const c = (over: Partial<ContactInfo>): ContactInfo => ({ id: jid('1'), phoneJid: null, lid: null, savedName: null, pushName: null, ...over });

describe('parseAssignment', () => {
  it('"Ravi and Suresh are my team" gives two people, label team', () => {
    expect(parseAssignment('Ravi and Suresh are my team')).toEqual({ people: [{ name: 'Ravi' }, { name: 'Suresh' }], label: 'team' });
  });
  it('"X, Y, Z are team"', () => {
    expect(parseAssignment('Ravi, Suresh, Priya are team')).toEqual({
      people: [{ name: 'Ravi' }, { name: 'Suresh' }, { name: 'Priya' }], label: 'team',
    });
  });
  it('"Ravi is my designer" gives a role and label team', () => {
    expect(parseAssignment('Ravi is my designer')).toEqual({ people: [{ name: 'Ravi', role: 'designer' }], label: 'team' });
  });
  it('"Sharma is a client" gives client', () => {
    expect(parseAssignment('Sharma is a client')).toEqual({ people: [{ name: 'Sharma' }], label: 'client' });
  });
  it('"Lakshmi is my sister" gives family with role sister', () => {
    expect(parseAssignment('Lakshmi is my sister')).toEqual({ people: [{ name: 'Lakshmi', role: 'sister' }], label: 'family' });
  });
  it('"X does SEO" gives role SEO', () => {
    expect(parseAssignment('Suresh does SEO')).toEqual({ people: [{ name: 'Suresh', role: 'SEO' }], label: 'team' });
  });
  it('"tag X as client"', () => {
    expect(parseAssignment('tag Ravi Kumar as client')).toEqual({ people: [{ name: 'Ravi Kumar' }], label: 'client' });
  });
  it('"Ravi is my designer and Suresh does SEO" gives two people with roles', () => {
    expect(parseAssignment('Ravi is my designer and Suresh does SEO')).toEqual({
      people: [{ name: 'Ravi', role: 'designer' }, { name: 'Suresh', role: 'SEO' }], label: 'team',
    });
  });
  it('clauses joined by ";" or "." with different labels leave the label to each role', () => {
    expect(parseAssignment('Ravi is my designer; Lakshmi is my sister.')).toEqual({
      people: [{ name: 'Ravi', role: 'designer' }, { name: 'Lakshmi', role: 'sister' }], label: null,
    });
  });
  it('trailing adverbs are not part of the role', () => {
    expect(parseAssignment('Ravi is our customer now')).toEqual({ people: [{ name: 'Ravi' }], label: 'client' });
    expect(parseAssignment('Ravi is my designer from today')).toEqual({ people: [{ name: 'Ravi', role: 'designer' }], label: 'team' });
  });
  it('"does X" takes a short role only', () => {
    expect(parseAssignment('Ravi does the payments late')).toBeNull();
    expect(parseAssignment('Ravi does accounts')).toEqual({ people: [{ name: 'Ravi', role: 'accounts' }], label: 'team' });
    expect(parseAssignment('Ravi does our designs')).toEqual({ people: [{ name: 'Ravi', role: 'designs' }], label: 'team' });
  });
  it('company names are not split', () => {
    expect(parseAssignment('Sharma and co is a client')).toEqual({ people: [{ name: 'Sharma and co' }], label: 'client' });
    expect(parseAssignment('Sharma & Sons is a client')).toEqual({ people: [{ name: 'Sharma & Sons' }], label: 'client' });
  });
  it('junk is not a role', () => {
    expect(parseAssignment('add Ravi to the group')).toBeNull();
    expect(parseAssignment('Ravi is a liar')).toBeNull();
    expect(parseAssignment('Ravi is my priority')).toBeNull();
    expect(parseAssignment('Ravi is a pain')).toBeNull();
    expect(parseAssignment('Ravi is a designer')).toEqual({ people: [{ name: 'Ravi', role: 'designer' }], label: 'team' });
    expect(parseAssignment('put Ravi in the team')).toEqual({ people: [{ name: 'Ravi' }], label: 'team' });
  });
  it('business roles are labelled other, staff roles team, family words family', () => {
    for (const r of ['supplier', 'vendor', 'partner', 'dealer', 'distributor', 'contractor', 'consultant', 'agency']) {
      expect(parseAssignment(`Ravi is my ${r}`), r).toEqual({ people: [{ name: 'Ravi', role: r }], label: 'other' });
    }
    expect(parseAssignment('Gupta is a supplier')).toEqual({ people: [{ name: 'Gupta', role: 'supplier' }], label: 'other' });
    for (const r of ['designer', 'accountant', 'driver', 'receptionist']) {
      expect(parseAssignment(`Ravi is my ${r}`)?.label, r).toBe('team');
    }
    expect(parseAssignment('Lakshmi is my akka')?.label).toBe('family');
  });
  it('questions and numbered items are not assignments', () => {
    expect(parseAssignment('is anyone asking for an appointment')).toBeNull();
    expect(parseAssignment('2 is a lead')).toBeNull();
    expect(parseAssignment('who is my designer?')).toBeNull();
    expect(parseAssignment('Ravi is late')).toBeNull();
    expect(parseAssignment('it is a client')).toBeNull();
  });
});

function setup(contacts: ContactInfo[], people: Profile['people'] = []) {
  const db = openDb(':memory:');
  upsertContacts(db, contacts, NOW);
  const profilePath = join(mkdtempSync(join(tmpdir(), 'as-')), 'profile.yaml');
  let profile: Profile = ProfileSchema.parse({ onboarding: 'done', people });
  saveProfile(profilePath, profile);
  const deps = {
    db, llm: new FakeLlm(), wa: new FakeWa(), profilePath,
    getProfile: () => profile, setProfile: (p: Profile) => { profile = p; },
    runDigestNow: vi.fn(async () => {}), onDigestSettingsChanged: vi.fn(), now: NOW,
  };
  return { db, deps, get profile() { return profile; } };
}

const RAVI_K = c({ id: jid('911'), phoneJid: jid('911'), lid: '55@lid', savedName: 'Ravi Kumar' });
const RAVI_S = c({ id: jid('912'), phoneJid: jid('912'), savedName: 'Ravi Supplier' });
const SURESH = c({ id: jid('913'), phoneJid: jid('913'), savedName: 'Suresh' });

describe('assignPeople', () => {
  it('unique match tags with phone and lid', () => {
    const s = setup([RAVI_K, SURESH]);
    const r = assignPeople(s.deps, { people: [{ name: 'Ravi', role: 'designer' }], label: 'team' });
    expect(s.profile.people).toEqual([{ name: 'Ravi Kumar', phone: '+911', lid: '55@lid', label: 'team', role: 'designer' }]);
    expect(r).toContain('• Ravi Kumar (+911) — team, designer');
    expect(r).toContain('Ravi Kumar (+91');
    expect(r).toContain('Say "undo"');
  });

  it('infers each label from the role when none is given', () => {
    const s = setup([RAVI_K, c({ id: jid('914'), phoneJid: jid('914'), savedName: 'Lakshmi' })]);
    assignPeople(s.deps, { people: [{ name: 'Ravi', role: 'designer' }, { name: 'Lakshmi', role: 'sister' }], label: null });
    expect(s.profile.people.map((p) => [p.name, p.label, p.role])).toEqual([['Ravi Kumar', 'team', 'designer'], ['Lakshmi', 'family', 'sister']]);
  });

  it('replaces an earlier tag of the same person', () => {
    const s = setup([RAVI_K], [{ name: 'Ravi', phone: '911', label: 'client', notes: 'pays late' }]);
    assignPeople(s.deps, { people: [{ name: 'Ravi' }], label: 'team' });
    expect(s.profile.people).toEqual([{ name: 'Ravi Kumar', phone: '+911', lid: '55@lid', label: 'team', notes: 'pays late' }]);
  });

  it('ambiguous name asks which one', () => {
    const s = setup([RAVI_K, RAVI_S]);
    const r = assignPeople(s.deps, { people: [{ name: 'Ravi' }], label: 'team' });
    expect(r.startsWith('Which Ravi?')).toBe(true);
    expect(r).toContain('1) Ravi Kumar (+911)');
    expect(r).toContain('2) Ravi Supplier (+912)');
    expect(s.profile.people).toEqual([]);
    const pending = pendingClarification(s.db, NOW);
    expect(pending?.options).toHaveLength(2);
    const second = pending!.options[1]!.action;
    expect(second).toEqual({ t: 'tag_contact', name: 'Ravi Supplier', phone: '+912', lid: null, label: 'team' });
    if (second.t !== 'tag_contact') throw new Error('unexpected');
    expect(tagContact(s.deps, second)).toContain('Ravi Supplier (+912) — team');
    expect(s.profile.people).toEqual([{ name: 'Ravi Supplier', phone: '+912', label: 'team' }]);
  });

  it('a push name is never an exact match', () => {
    const s = setup([c({ id: jid('911'), phoneJid: jid('911'), savedName: 'Ravi Kumar', pushName: 'Ravi' }), RAVI_S]);
    expect(assignPeople(s.deps, { people: [{ name: 'Ravi' }], label: 'team' })).toMatch(/^Which Ravi\?/);
    expect(s.profile.people).toEqual([]);
  });

  it('a one-word name with several matches always asks, even with an exact saved name', () => {
    const s = setup([c({ id: jid('918'), phoneJid: jid('918'), savedName: 'Ravi' }), RAVI_K]);
    expect(assignPeople(s.deps, { people: [{ name: 'Ravi' }], label: 'team' })).toMatch(/^Which Ravi\?/);
    expect(s.profile.people).toEqual([]);
    expect(assignPeople(s.deps, { people: [{ name: 'Ravi Kumar' }], label: 'team' })).toContain('• Ravi Kumar (+911) — team');
  });

  it('an exact name among several matches is picked', () => {
    const s = setup([RAVI_K, c({ id: jid('915'), phoneJid: jid('915'), savedName: 'Ravi Kumar Shah' })]);
    assignPeople(s.deps, { people: [{ name: 'ravi kumar' }], label: 'client' });
    expect(s.profile.people.map((p) => p.name)).toEqual(['Ravi Kumar']);
  });

  it('tags the clear ones, asks about the first ambiguous one and mentions the rest', () => {
    const s = setup([RAVI_K, RAVI_S, SURESH, c({ id: jid('916'), phoneJid: jid('916'), savedName: 'Priya A' }), c({ id: jid('917'), phoneJid: jid('917'), savedName: 'Priya B' })]);
    const r = assignPeople(s.deps, { people: [{ name: 'Ravi' }, { name: 'Suresh' }, { name: 'Priya' }], label: 'team' });
    expect(s.profile.people.map((p) => p.name)).toEqual(['Suresh']);
    expect(r).toContain('• Suresh (+913) — team');
    expect(r).toContain('Which Ravi?');
    expect(r).toContain('Priya');
    expect(pendingClarification(s.db, NOW)?.question).toBe('Which Ravi?');
  });

  it('a word-start match alone is asked about, never tagged ("Ravi" vs "Ravindra Kumar")', async () => {
    const s = setup([c({ id: jid('931'), phoneJid: jid('931'), savedName: 'Ravindra Kumar' })]);
    const r = assignPeople(s.deps, { people: [{ name: 'Ravi', role: 'designer' }], label: 'team' });
    expect(r).toMatch(/^Did you mean Ravindra Kumar \(\+931\)\?/);
    expect(s.profile.people).toEqual([]);
    const pending = pendingClarification(s.db, NOW);
    expect(pending?.options.map((o) => o.action)).toEqual([
      { t: 'tag_contact', name: 'Ravindra Kumar', phone: '+931', lid: null, label: 'team', role: 'designer' },
    ]);
  });

  it('a whole-word match among word-start ones still asks which', () => {
    const s = setup([RAVI_K, c({ id: jid('931'), phoneJid: jid('931'), savedName: 'Ravindra Shah' })]);
    expect(assignPeople(s.deps, { people: [{ name: 'Ravi' }], label: 'team' })).toMatch(/^Which Ravi\?/);
    expect(s.profile.people).toEqual([]);
  });

  it('unknown name asks for the number', () => {
    const s = setup([RAVI_K]);
    const r = assignPeople(s.deps, { people: [{ name: 'Gopal' }], label: 'client' });
    expect(r).toContain("couldn't find");
    expect(r).toContain('Gopal');
    expect(s.profile.people).toEqual([]);
  });

  it('undo removes all people tagged by one message', async () => {
    const s = setup([RAVI_K, SURESH], [{ name: 'Old', phone: '+911', label: 'other' }]);
    assignPeople(s.deps, { people: [{ name: 'Ravi' }, { name: 'Suresh' }], label: 'team' });
    expect(s.profile.people.map((p) => p.name)).toEqual(['Ravi Kumar', 'Suresh']);
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW + 1000)).toBe('Undone.');
    expect(s.profile.people).toEqual([{ name: 'Old', phone: '+911', label: 'other' }]);
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW + 2000)).toBe('Nothing to undo.');
  });
});
