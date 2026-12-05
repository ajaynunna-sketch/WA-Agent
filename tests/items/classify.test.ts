import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, addRule } from '../../src/profile/profile.js';
import { upsertMessage, setChatTracking, listItems, getMessage, insertExpectation, listOpenExpectations, setClassifyStatus } from '../../src/db/repo.js';
import { classifyBatch, expireStale, isTeam } from '../../src/items/classify.js';
import { FakeLlm, makeMsg } from '../fakes.js';

const GROUP = '1203@g.us';
function setup() {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  let profile = ProfileSchema.parse({
    people: [{ name: 'Ravi', phone: '+91 99999 00001', label: 'team' }],
    trackedGroups: [{ jid: GROUP, name: 'Acme Ops', client: 'Acme', purpose: 'support' }],
  });
  profile = addRule(profile, 'Pricing questions are always leads');
  return { db, llm, profile };
}

describe('isTeam by LID', () => {
  it('treats a LID-only team member as team', () => {
    const profile = ProfileSchema.parse({ people: [{ name: 'Ravi', phone: '', label: 'team', lid: '55@lid' }] });
    expect(isTeam(profile, '55@lid')).toBe(true);
    expect(isTeam(profile, '66@lid')).toBe(false);
  });
});

describe('classifyBatch', () => {
  it('request in tracked group creates open item', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg({ chatId: GROUP, chatType: 'group', chatName: 'Acme Ops', text: 'Please send the invoice' });
    upsertMessage(db, m);
    setChatTracking(db, GROUP, true, 'Acme', 'support');
    llm.queueJson({ results: [{ messageId: m.id, kind: 'request', summary: 'Send invoice to Acme' }] });
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    const items = listItems(db, { status: 'open' });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'request', summary: 'Send invoice to Acme', sourceMessageId: m.id, openedAt: m.ts });
    expect(llm.calls[0]!.priority).toBe('classify');
    expect(llm.calls[0]!.user).toContain('Client Acme · support group');
  });
  it('none result creates no item and marks done', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg({ text: 'ok thanks' });
    upsertMessage(db, m);
    llm.queueJson({ results: [{ messageId: m.id, kind: 'none', summary: '' }] });
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    expect(listItems(db)).toHaveLength(0);
    const row = db.prepare('SELECT classify_status s FROM messages WHERE id=?').get(m.id) as { s: string };
    expect(row.s).toBe('done');
  });
  it('ignores unknown ids and marks missing messages done', async () => {
    const { db, llm, profile } = setup();
    const a = makeMsg(); const b = makeMsg();
    upsertMessage(db, a); upsertMessage(db, b);
    llm.queueJson({ results: [{ messageId: 'bogus', kind: 'request', summary: 'x' }, { messageId: a.id, kind: 'lead', summary: 'lead A' }] });
    await classifyBatch({ db, llm, profile }, [a, b], 'classify');
    expect(listItems(db).map((i) => i.summary)).toEqual(['lead A']);
    const st = (id: string) => (db.prepare('SELECT classify_status s FROM messages WHERE id=?').get(id) as { s: string }).s;
    expect(st(a.id)).toBe('done'); expect(st(b.id)).toBe('done');
  });
  it('client answer closes oldest expectation and records open expected_reply item', async () => {
    const { db, llm, profile } = setup();
    const chat = '922222222222@s.whatsapp.net';
    const q1 = makeMsg({ chatId: chat, fromMe: true }); const q2 = makeMsg({ chatId: chat, fromMe: true });
    upsertMessage(db, q1); upsertMessage(db, q2);
    const e1 = insertExpectation(db, { chatId: chat, sourceMessageId: q1.id, summary: 'first', createdAt: 1 });
    insertExpectation(db, { chatId: chat, sourceMessageId: q2.id, summary: 'second', createdAt: 2 });
    const m = makeMsg({ chatId: chat, senderJid: chat, text: 'Yes confirmed' });
    upsertMessage(db, m);
    llm.queueJson({ results: [{ messageId: m.id, kind: 'expected_reply', summary: 'Client confirmed' }] });
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    const open = listOpenExpectations(db, chat);
    expect(open).toHaveLength(1);
    expect(open.some((e) => e.id === e1)).toBe(false);
    const items = listItems(db, { kind: 'expected_reply' });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'open', summary: 'Client confirmed' });
  });
  it('expected_reply with no open expectation inserts nothing but marks done', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg(); upsertMessage(db, m);
    llm.queueJson({ results: [{ messageId: m.id, kind: 'expected_reply', summary: 's' }] });
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    expect(listItems(db)).toHaveLength(0);
    expect((db.prepare('SELECT classify_status s FROM messages WHERE id=?').get(m.id) as { s: string }).s).toBe('done');
  });
  it('prompt includes profile rules and sender label', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg({ senderJid: '919999900001@s.whatsapp.net' }); upsertMessage(db, m);
    llm.queueJson({ results: [] });
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    expect(llm.calls[0]!.system).toContain('Pricing questions are always leads');
    expect(llm.calls[0]!.user).toContain('team');
    expect(getMessage(db, m.id)).toBeTruthy();
  });
});

describe('classifyBatch robustness', () => {
  it('reprocessing the same batch yields one item', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg(); upsertMessage(db, m);
    for (let i = 0; i < 2; i++) llm.queueJson({ results: [{ messageId: m.id, kind: 'request', summary: 'x' }] });
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    await classifyBatch({ db, llm, profile }, [m], 'classify');
    expect(listItems(db)).toHaveLength(1);
  });
  it('LLM failure leaves no items and status unchanged', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg(); upsertMessage(db, m);
    setClassifyStatus(db, m.id, 'pending');
    llm.failNext(new Error('boom'));
    await expect(classifyBatch({ db, llm, profile }, [m], 'classify')).rejects.toThrow('boom');
    expect(listItems(db)).toHaveLength(0);
    expect((db.prepare('SELECT classify_status s FROM messages WHERE id=?').get(m.id) as { s: string }).s).toBe('pending');
  });
});

describe('expireStale / isTeam', () => {
  it('expireStale marks 8-day-old open item stale', async () => {
    const { db, profile } = setup();
    const { insertItem } = await import('../../src/db/repo.js');
    const now = 1_700_000_000_000; const day = 86_400_000;
    const m1 = makeMsg(); const m2 = makeMsg(); upsertMessage(db, m1); upsertMessage(db, m2);
    const old = insertItem(db, { chatId: m1.chatId, sourceMessageId: m1.id, kind: 'request', summary: 'old', openedAt: now - 8 * day });
    insertItem(db, { chatId: m2.chatId, sourceMessageId: m2.id, kind: 'request', summary: 'new', openedAt: now - 1 * day });
    expect(expireStale(db, { ...profile, staleAfterDays: 7 }, now)).toBe(1);
    const it = listItems(db).find((i) => i.id === old)!;
    expect(it).toMatchObject({ status: 'stale', closedBy: 'auto_expire', closedAt: now });
  });
  it('isTeam', () => {
    const { profile } = setup();
    expect(isTeam(profile, '919999900001@s.whatsapp.net')).toBe(true);
    expect(isTeam(profile, '911111111111@s.whatsapp.net')).toBe(false);
  });
});
