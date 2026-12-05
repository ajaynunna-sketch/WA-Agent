import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { contactActivity, listContactRows, upsertContacts, upsertMessage } from '../../src/db/repo.js';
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
