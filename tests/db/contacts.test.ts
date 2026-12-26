import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { contactActivity, contactName, getChat, listChats, listContactRows, upsertChat, upsertContacts, upsertMessage } from '../../src/db/repo.js';
import type { ContactInfo, NormalizedMessage } from '../../src/types.js';

const c = (over: Partial<ContactInfo>): ContactInfo => ({ id: '911@s.whatsapp.net', phoneJid: null, lid: null, savedName: null, pushName: null, ...over });
const msg = (over: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: 'm1', chatId: '911@s.whatsapp.net', chatType: 'individual', chatName: null,
  senderJid: '911@s.whatsapp.net', senderName: null, fromMe: false, ts: 2000,
  text: 'hi', mediaType: null, mediaCaption: null, quotedId: null, mentionsOwner: false, isHistory: false, ...over,
});

describe('contacts', () => {
  it('upsert merges without clearing', () => {
    const db = openDb(':memory:');
    upsertContacts(db, [c({ phoneJid: '911@s.whatsapp.net', savedName: 'Ravi Kumar' })], 1);
    upsertContacts(db, [c({ savedName: null, pushName: 'Ravi K', lid: '55@lid' })], 2);
    expect(listContactRows(db)).toEqual([
      { id: '911@s.whatsapp.net', phoneJid: '911@s.whatsapp.net', lid: '55@lid', savedName: 'Ravi Kumar', pushName: 'Ravi K', updatedAt: 2 },
    ]);
  });
  it('stores empty strings as NULL on first insert', () => {
    const db = openDb(':memory:');
    upsertContacts(db, [c({ phoneJid: '', lid: '', savedName: '', pushName: '' })], 1);
    expect(listContactRows(db)).toEqual([{ id: '911@s.whatsapp.net', phoneJid: null, lid: null, savedName: null, pushName: null, updatedAt: 1 }]);
  });
  it('skips groups, broadcast, newsletter, empty ids', () => {
    const db = openDb(':memory:');
    upsertContacts(db, ['1@g.us', 'status@broadcast', '2@broadcast', '3@newsletter', ''].map((id) => c({ id, pushName: 'x' })), 1);
    expect(listContactRows(db)).toEqual([]);
  });
  it('contactActivity counts messages since', () => {
    const db = openDb(':memory:');
    upsertMessage(db, msg({ id: 'a', ts: 1000 }));
    upsertMessage(db, msg({ id: 'b', ts: 2000 }));
    upsertMessage(db, msg({ id: 'c', ts: 3000 }));
    upsertMessage(db, msg({ id: 'd', ts: 3000, fromMe: true }));
    const act = contactActivity(db, 2000);
    expect(act.find((x) => x.id === '911@s.whatsapp.net')?.count).toBe(2);
  });
});

describe('contact names on chats and senders', () => {
  it('a one-to-one chat keyed by a LID shows the WhatsApp name from its messages', () => {
    const db = openDb(':memory:');
    upsertChat(db, { id: '55@lid', type: 'individual', name: null });
    upsertContacts(db, [c({ id: '55@lid', pushName: 'Priya' })], 1);
    expect(getChat(db, '55@lid')?.name).toBe('Priya');
  });

  it('a saved name wins over the WhatsApp name, found through the LID column of a phone row', () => {
    const db = openDb(':memory:');
    upsertChat(db, { id: '55@lid', type: 'individual', name: null });
    upsertContacts(db, [c({ id: '55@lid', pushName: 'Priya' })], 1);
    upsertContacts(db, [c({ id: '911@s.whatsapp.net', phoneJid: '911@s.whatsapp.net', lid: '55@lid', savedName: 'Priya Dental' })], 2);
    expect(getChat(db, '55@lid')?.name).toBe('Priya Dental');
    expect(listChats(db).find((x) => x.id === '55@lid')?.name).toBe('Priya Dental');
  });

  it('a phone chat uses the saved name; group names are never replaced', () => {
    const db = openDb(':memory:');
    upsertChat(db, { id: '911@s.whatsapp.net', type: 'individual', name: null });
    upsertChat(db, { id: '1@g.us', type: 'group', name: 'Interviews' });
    upsertContacts(db, [c({ savedName: 'Ravi Kumar' })], 1);
    expect(getChat(db, '911@s.whatsapp.net')?.name).toBe('Ravi Kumar');
    expect(getChat(db, '1@g.us')?.name).toBe('Interviews');
  });

  it('contactName gives the saved name, else the WhatsApp name, for a sender', () => {
    const db = openDb(':memory:');
    upsertContacts(db, [c({ id: '66@lid', pushName: 'Arun' })], 1);
    upsertContacts(db, [c({ id: '912@s.whatsapp.net', phoneJid: '912@s.whatsapp.net', lid: '77@lid', savedName: 'Suresh SEO' })], 1);
    expect(contactName(db, '66@lid')).toBe('Arun');
    expect(contactName(db, '77@lid')).toBe('Suresh SEO');
    expect(contactName(db, '912:3@s.whatsapp.net')).toBe('Suresh SEO');
    expect(contactName(db, '99@lid')).toBeNull();
  });
});
