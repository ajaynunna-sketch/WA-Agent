import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { upsertContacts, upsertMessage } from '../../src/db/repo.js';
import { candidateLine, findContacts, linkPeople, rankContacts, topContacts } from '../../src/contacts/match.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import type { ContactInfo, NormalizedMessage } from '../../src/types.js';

const NOW = 1_700_000_000_000;
const c = (over: Partial<ContactInfo>): ContactInfo => ({ id: '911@s.whatsapp.net', phoneJid: null, lid: null, savedName: null, pushName: null, ...over });
const jid = (n: string) => `${n}@s.whatsapp.net`;
const dbWith = (...cs: ContactInfo[]) => { const db = openDb(':memory:'); upsertContacts(db, cs, NOW); return db; };
let seq = 0;
const msg = (from: string, ts = NOW - 1000): NormalizedMessage => ({
  id: `m${++seq}`, chatId: from, chatType: 'individual', chatName: null, senderJid: from, senderName: null, fromMe: false,
  ts, text: 'hi', mediaType: null, mediaCaption: null, quotedId: null, mentionsOwner: false, isHistory: false,
});

describe('findContacts', () => {
  const three = () => dbWith(
    c({ id: jid('1'), phoneJid: jid('1'), savedName: 'Ravi Kumar' }),
    c({ id: jid('2'), phoneJid: jid('2'), savedName: 'Ravi Supplier' }),
    c({ id: jid('3'), phoneJid: jid('3'), savedName: 'Kumar Ravi Shankar' }),
  );
  it('exact name ranks first', () => {
    expect(findContacts(three(), 'ravi kumar', NOW)[0].name).toBe('Ravi Kumar');
  });
  it('first name returns all Ravis', () => {
    expect(findContacts(three(), 'Ravi', NOW)).toHaveLength(3);
  });
  it('diacritics and punctuation', () => {
    const db = dbWith(c({ id: jid('4'), phoneJid: jid('4'), savedName: 'Dr. Rão' }));
    expect(findContacts(db, 'dr rao', NOW).map((x) => x.name)).toEqual(['Dr. Rão']);
  });
  it('dedupes PN and LID rows of one person', () => {
    const db = dbWith(
      c({ id: '911@s.whatsapp.net', lid: '55@lid', savedName: 'Ravi' }),
      c({ id: '55@lid', phoneJid: '911@s.whatsapp.net', pushName: 'Ravi K' }),
    );
    const r = findContacts(db, 'ravi', NOW);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ name: 'Ravi', phone: '+911', lid: '55@lid', savedName: 'Ravi', pushName: 'Ravi K' });
  });
  it('treats a push-name row keyed by a phone JID as that phone', () => {
    const db = dbWith(c({ id: jid('922'), pushName: 'Sam' }));
    expect(findContacts(db, 'sam', NOW)[0]).toMatchObject({ phone: '+922', lid: null });
  });
  it('query under 2 letters matches nothing', () => {
    expect(findContacts(three(), 'r', NOW)).toEqual([]);
    expect(findContacts(three(), ' . ', NOW)).toEqual([]);
  });
  it('LID-only contact has no phone', () => {
    const db = dbWith(c({ id: '77@lid', pushName: 'Mystery' }));
    const [x] = findContacts(db, 'mystery', NOW);
    expect(x.phone).toBe('');
    expect(candidateLine(x)).toBe('Mystery (number not shared)');
  });
  it('ties break by saved name then activity', () => {
    const db = dbWith(
      c({ id: jid('5'), pushName: 'Anil' }),
      c({ id: jid('6'), savedName: 'Anil' }),
      c({ id: jid('7'), savedName: 'Anil' }),
    );
    upsertMessage(db, msg(jid('7')));
    expect(findContacts(db, 'anil', NOW).map((x) => x.phone)).toEqual(['+7', '+6', '+5']);
  });
  it('limits results', () => {
    expect(findContacts(three(), 'ravi', NOW, 2)).toHaveLength(2);
  });
  it('an inner substring is never a match ("Ravi" is not "Gravity Builders")', () => {
    const db = dbWith(c({ id: jid('1'), savedName: 'Gravity Builders' }), c({ id: jid('2'), pushName: 'Bravia TVs' }));
    expect(findContacts(db, 'Ravi', NOW)).toEqual([]);
  });
  it('tiers: whole words are 2, word starts are 1', () => {
    const db = dbWith(
      c({ id: jid('1'), savedName: 'Ravi Kumar' }), c({ id: jid('2'), savedName: 'Ravindra Kumar' }), c({ id: jid('3'), savedName: 'Kumar' }),
    );
    expect(rankContacts(db, 'Ravi', NOW).map((x) => [x.c.name, x.score])).toEqual([['Ravi Kumar', 2], ['Ravindra Kumar', 1]]);
    expect(rankContacts(db, 'ravikumar', NOW).map((x) => [x.c.name, x.score])).toEqual([['Ravi Kumar', 1]]);
    expect(rankContacts(db, 'ravi kumar', NOW).map((x) => [x.c.name, x.score])).toEqual([['Ravi Kumar', 3], ['Ravindra Kumar', 1]]);
    expect(rankContacts(db, 'umar', NOW)).toEqual([]);
  });
  it('a LID-keyed DM message counts once for its person', () => {
    const db = dbWith(c({ id: jid('911'), phoneJid: jid('911'), lid: '55@lid', savedName: 'Ravi' }));
    upsertMessage(db, { ...msg('55@lid'), senderJid: jid('911') });
    expect(findContacts(db, 'ravi', NOW)[0].activity).toBe(1);
    expect(topContacts(db, ProfileSchema.parse({}), NOW)[0].activity).toBe(1);
  });
});

describe('candidateLine', () => {
  it('formats phone and missing number', () => {
    const base = { lid: null, savedName: null, pushName: null, activity: 0 };
    expect(candidateLine({ ...base, name: 'Ravi Kumar', phone: '+919876543210' })).toBe('Ravi Kumar (+91 98765 43210)');
    expect(candidateLine({ ...base, name: 'Ravi Kumar', phone: '' })).toBe('Ravi Kumar (number not shared)');
  });
});

describe('topContacts', () => {
  it('orders by activity and excludes own and muted', () => {
    const db = dbWith(
      c({ id: jid('1'), savedName: 'Low' }), c({ id: jid('2'), savedName: 'High' }), c({ id: jid('3'), savedName: 'Me' }),
      c({ id: jid('4'), savedName: 'Muted Person' }), c({ id: jid('5'), savedName: 'Muted Id' }), c({ id: jid('6'), savedName: 'Quiet' }),
    );
    for (const [n, k] of [['1', 1], ['2', 3], ['3', 9], ['4', 8], ['5', 7]] as const) for (let i = 0; i < k; i++) upsertMessage(db, msg(jid(n)));
    upsertMessage(db, msg(jid('1'), NOW - 40 * 86_400_000));
    const profile = ProfileSchema.parse({
      people: [{ name: 'Muted Person', phone: '+4', label: 'muted' }],
      muted: [jid('5')],
    });
    const r = topContacts(db, profile, NOW, 20, [jid('3')]);
    expect(r.map((x) => x.name)).toEqual(['High', 'Low']);
    expect(r[0].activity).toBe(3);
  });
  it('respects limit', () => {
    const db = dbWith(c({ id: jid('1'), savedName: 'A1' }), c({ id: jid('2'), savedName: 'B2' }));
    upsertMessage(db, msg(jid('1'))); upsertMessage(db, msg(jid('2')));
    expect(topContacts(db, ProfileSchema.parse({}), NOW, 1)).toHaveLength(1);
  });
});

describe('linkPeople', () => {
  it('links a unique match only', () => {
    const db = dbWith(
      c({ id: jid('1'), phoneJid: jid('1'), lid: '9@lid', savedName: 'Sharma Clinic' }),
      c({ id: jid('2'), savedName: 'Ravi One' }), c({ id: jid('3'), savedName: 'Ravi Two' }),
    );
    const profile = ProfileSchema.parse({ people: [
      { name: 'Sharma', phone: '', label: 'client' },
      { name: 'Ravi', phone: '', label: 'team' },
      { name: 'Done', phone: '+5', label: 'team' },
    ] });
    const { profile: out, linked } = linkPeople(db, profile, NOW);
    expect(linked.map((l) => l.name)).toEqual(['Sharma']);
    expect(out.people[0]).toMatchObject({ phone: '+1', lid: '9@lid' });
    expect(out.people[1].phone).toBe('');
    expect(out.people[2].phone).toBe('+5');
    expect(profile.people[0].phone).toBe('');
  });
  it('a push name is not an exact match', () => {
    const db = dbWith(c({ id: jid('1'), pushName: 'Ravi' }), c({ id: jid('2'), savedName: 'Ravi Kumar' }));
    const { linked } = linkPeople(db, ProfileSchema.parse({ people: [{ name: 'Ravi', phone: '', label: 'team' }] }), NOW);
    expect(linked).toEqual([]);
  });
  it('a word-start match alone is not linked', () => {
    const db = dbWith(c({ id: jid('1'), savedName: 'Ravindra Kumar' }));
    const { linked } = linkPeople(db, ProfileSchema.parse({ people: [{ name: 'Ravi', phone: '', label: 'team' }] }), NOW);
    expect(linked).toEqual([]);
  });
  it('prefers a single exact match over several partial ones', () => {
    const db = dbWith(c({ id: jid('1'), savedName: 'Ravi' }), c({ id: jid('2'), savedName: 'Ravi Kumar' }));
    const { linked } = linkPeople(db, ProfileSchema.parse({ people: [{ name: 'ravi', phone: '', label: 'team' }] }), NOW);
    expect(linked[0].to.phone).toBe('+1');
  });
});
