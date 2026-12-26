import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import { upsertChat, upsertContacts, upsertMessage } from '../../src/db/repo.js';
import { detectCallQuestion, missedCallsReply, dedupeCalls } from '../../src/conversation/calls.js';
import { makeMsg } from '../fakes.js';

const NOW = Date.UTC(2026, 11, 3, 10, 0); // Thu 3 Dec, 15:30 IST
const ctx = { now: NOW, timezone: 'Asia/Kolkata' };

describe('detectCallQuestion', () => {
  it.each([
    ['any missed calls in the last 2 days?', 48, 'in the last 2 days'],
    ['Are there any missed calls today?', 16, 'today'],
    ['missed calls since Monday', 88, 'since Monday'],
    ['who called me yesterday?', 40, 'yesterday'],
    ['did anyone call?', 168, 'in the last 7 days'],
    ['any calls this morning', 16, 'this morning'],
    ['who called?', 168, 'in the last 7 days'],
  ])('%s', (text, hours, label) => {
    expect(detectCallQuestion(text, ctx)).toEqual({ sinceHours: hours, label });
  });

  it.each([
    "I'll call you back", 'who called the meeting?', 'who called about the invoice?',
    'did anyone call the plumber', 'any calls for the plumber', 'any call back numbers',
    'mark the missed call from Gupta as done', '2 is done',
  ])('does not match: %s', (text) => {
    expect(detectCallQuestion(text, ctx)).toBeNull();
  });
});

describe('missedCallsReply', () => {
  const profile = ProfileSchema.parse({ timezone: 'Asia/Kolkata' });
  it('reads naturally for today and names unknown LID callers', () => {
    const db = openDb(':memory:');
    expect(missedCallsReply(db, profile, NOW, { sinceHours: 16, label: 'today' })).toBe('No missed calls today.');
    upsertChat(db, { id: '77777@lid', type: 'individual', name: null });
    upsertMessage(db, makeMsg({ id: 'L1', chatId: '77777@lid', senderJid: '77777@lid', text: '📞 Missed voice call', mediaType: 'call', ts: NOW - 3_600_000 }));
    const r = missedCallsReply(db, profile, NOW, { sinceHours: 16, label: 'today' });
    expect(r).toMatch(/^📞 Missed calls today \(1\):/);
    expect(r).toContain('Unknown contact');
    expect(r).not.toContain('@lid');
    expect(r).not.toContain('wa.me');
  });

  it('names a caller by the name saved in the phone', () => {
    const db = openDb(':memory:');
    upsertChat(db, { id: '77777@lid', type: 'individual', name: null });
    upsertContacts(db, [{ id: '919000@s.whatsapp.net', phoneJid: '919000@s.whatsapp.net', lid: '77777@lid', savedName: 'Dr Rao', pushName: null }], 1);
    upsertMessage(db, makeMsg({ id: 'L1', chatId: '77777@lid', senderJid: '77777@lid', text: '📞 Missed voice call', mediaType: 'call', ts: NOW - 3_600_000 }));
    expect(missedCallsReply(db, profile, NOW, { sinceHours: 16, label: 'today' })).toContain('*Dr Rao*');
  });

  it('collapses duplicate records of the same call', () => {
    const a = makeMsg({ id: 'A', chatId: 'x@s.whatsapp.net', text: '📞 Missed voice call', mediaType: 'call', ts: NOW });
    const b = makeMsg({ id: 'B', chatId: 'x@s.whatsapp.net', text: '📞 Missed voice call', mediaType: 'call', ts: NOW + 20_000 });
    const c = makeMsg({ id: 'C', chatId: 'x@s.whatsapp.net', text: '📞 Missed voice call', mediaType: 'call', ts: NOW + 600_000 });
    expect(dedupeCalls([a, b, c]).map((m) => m.id)).toEqual(['A', 'C']);
  });
});

describe('more natural missed-call phrasings', () => {
  it.each([
    ['show missed calls', 168], ['show me missed calls today', 16], ['list missed calls', 168],
    ['did I miss any calls today', 16], ['any missed calls last week, thanks', 168],
    ['any missed calls in the last 2 days please', 48],
  ])('%s', (text, hours) => {
    expect(detectCallQuestion(text, ctx)?.sinceHours).toBe(hours);
  });
});
