import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import { upsertMessage, insertItem, listItems, listOpenExpectations } from '../../src/db/repo.js';
import { classifyOwnMessage } from '../../src/items/close.js';
import { FakeLlm, makeMsg } from '../fakes.js';

const CHAT = '933333333333@s.whatsapp.net';
function setup() {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const profile = ProfileSchema.parse({ people: [{ name: 'Ravi', phone: '+91 99999 00001', label: 'team' }] });
  const src = makeMsg({ chatId: CHAT, senderJid: CHAT }); upsertMessage(db, src);
  const id = insertItem(db, { chatId: CHAT, sourceMessageId: src.id, kind: 'request', summary: 'Send quote', openedAt: src.ts });
  return { db, llm, profile, id };
}

describe('classifyOwnMessage', () => {
  it('owner reply closes addressed item with owner_reply', async () => {
    const { db, llm, profile, id } = setup();
    const m = makeMsg({ chatId: CHAT, fromMe: true, text: 'Sent the quote' });
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [id] });
    await classifyOwnMessage({ db, llm, profile }, m);
    expect(listItems(db)[0]).toMatchObject({ status: 'closed', closedBy: 'owner_reply', closedAt: m.ts });
    expect(llm.calls[0]!.user).toContain('Send quote');
  });
  it('team member reply closes item with team_reply', async () => {
    const { db, llm, profile, id } = setup();
    const m = makeMsg({ chatId: CHAT, fromMe: false, senderJid: '919999900001@s.whatsapp.net', text: 'Done' });
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [id] });
    await classifyOwnMessage({ db, llm, profile }, m);
    expect(listItems(db)[0]).toMatchObject({ status: 'closed', closedBy: 'team_reply' });
  });
  it('ignores hallucinated ids and ids from other chats', async () => {
    const { db, llm, profile } = setup();
    const other = makeMsg({ chatId: '944@s.whatsapp.net' }); upsertMessage(db, other);
    const oid = insertItem(db, { chatId: other.chatId, sourceMessageId: other.id, kind: 'lead', summary: 'o', openedAt: 1 });
    const m = makeMsg({ chatId: CHAT, fromMe: true });
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [9999, oid] });
    await classifyOwnMessage({ db, llm, profile }, m);
    expect(listItems(db, { status: 'open' })).toHaveLength(2);
  });
  it('inserts expectation when expectsReply', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg({ chatId: CHAT, fromMe: true, text: 'Can you confirm the address?' });
    upsertMessage(db, m);
    llm.queueJson({ expectsReply: true, summary: 'Address confirmation', addressesItemIds: [] });
    await classifyOwnMessage({ db, llm, profile }, m);
    const e = listOpenExpectations(db, CHAT);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ summary: 'Address confirmation', sourceMessageId: m.id, createdAt: m.ts });
  });
  it('does not close items opened after the message', async () => {
    const { db, llm, profile, id } = setup();
    const m = makeMsg({ chatId: CHAT, fromMe: true, ts: 1 });
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [id] });
    await classifyOwnMessage({ db, llm, profile }, m);
    expect(listItems(db)[0]!.status).toBe('open');
    expect(llm.calls[0]!.user).not.toContain('Send quote');
  });
  it('skips non-owner non-team senders without calling the LLM', async () => {
    const { db, llm, profile } = setup();
    const m = makeMsg({ chatId: CHAT, fromMe: false, senderJid: CHAT });
    await classifyOwnMessage({ db, llm, profile }, m);
    expect(llm.calls).toHaveLength(0);
  });
});
