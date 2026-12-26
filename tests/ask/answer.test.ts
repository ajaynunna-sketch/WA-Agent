import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import { upsertMessage, insertEmbedding, insertItem, upsertChat, upsertContacts } from '../../src/db/repo.js';
import { searchMessages } from '../../src/search/search.js';
import { answerQuestion, chatPointer, buildNotFoundReply, isVagueAnswer } from '../../src/ask/answer.js';
import { chatIdsForClient, resolveClient } from '../../src/ask/answer.js';
import { FakeLlm, makeMsg, fakeEmbedding } from '../fakes.js';
import type { NormalizedMessage } from '../../src/types.js';

const G1 = '1201@g.us';
const G2 = '1202@g.us';
const DM = '919812345678@s.whatsapp.net';

function setup() {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const profile = ProfileSchema.parse({
    timezone: 'Asia/Kolkata',
    people: [{ name: 'Sharma Traders', phone: '+91 98123 45678', label: 'client' }],
    trackedGroups: [
      { jid: G1, name: 'Sharma Ops', client: 'Sharma Traders', purpose: 'ops' },
      { jid: G2, name: 'Sharma Billing', client: 'Sharma Traders', purpose: 'billing' },
    ],
  });
  return { db, llm, profile };
}
async function store(db: ReturnType<typeof openDb>, m: NormalizedMessage) {
  upsertMessage(db, m);
  insertEmbedding(db, m.id, fakeEmbedding(m.text ?? m.mediaCaption ?? 'media'));
}
const TS = Date.UTC(2026, 11, 3, 10, 12); // 3 Dec 15:42 IST

describe('roles and LIDs', () => {
  const RAVI_LID = '55555@lid';
  const withRavi = () => {
    const s = setup();
    const profile = ProfileSchema.parse({ ...s.profile, people: [...s.profile.people, { name: 'Ravi', phone: '', lid: '55555@lid', label: 'team', role: 'designer' }] });
    return { ...s, profile };
  };
  it('scopes "what did Ravi say" to his LID chat', async () => {
    const { db, llm, profile } = withRavi();
    await store(db, makeMsg({ id: 'r1', chatId: RAVI_LID, chatName: null, senderJid: RAVI_LID, text: 'logo draft ready', ts: TS }));
    await store(db, makeMsg({ id: 'r2', chatId: '9199@s.whatsapp.net', chatName: 'Other', senderJid: '9199@s.whatsapp.net', senderName: 'Zed', text: 'logo draft pending', ts: TS }));
    expect(resolveClient(db, profile, 'Ravi')).toEqual({ ids: [RAVI_LID] });
  });
  it('names the sender with the role in the sources', async () => {
    const { db, llm, profile } = withRavi();
    await store(db, makeMsg({ id: 'r1', chatId: RAVI_LID, chatName: null, senderJid: RAVI_LID, text: 'logo draft ready', ts: TS }));
    llm.queueJson({ intent: 'search', client: 'Ravi', sinceDays: null, kinds: [] });
    llm.queueText('Ready [1].');
    const out = await answerQuestion({ db, llm, profile }, 'what did Ravi say about the logo?');
    expect(out).toContain('Ravi (designer)');
  });
  it('names untagged people by their contact name, in questions and sources', async () => {
    const { db, llm, profile } = setup();
    const P = '77777@lid';
    upsertChat(db, { id: P, type: 'individual', name: null });
    upsertContacts(db, [{ id: P, phoneJid: null, lid: null, savedName: null, pushName: 'Priya' }], 1);
    await store(db, makeMsg({ id: 'p1', chatId: P, chatName: null, senderJid: P, senderName: null, text: 'need appointment monday', ts: TS }));
    expect(resolveClient(db, profile, 'Priya')).toEqual({ ids: [P] });
    llm.queueJson({ intent: 'search', client: 'Priya', sinceDays: null, kinds: [] });
    llm.queueText('She wants Monday [1].');
    const out = await answerQuestion({ db, llm, profile }, 'what did Priya ask?');
    expect(out).toContain('Priya');
    expect(out).not.toContain('@lid');
  });
});

describe('chatPointer fallbacks', () => {
  it('a chat with no name shows Unknown contact for a LID, +number for a phone', () => {
    expect(chatPointer({ id: '88@lid', type: 'individual', name: null }, TS, 'Asia/Kolkata')).toMatch(/^Unknown contact · /);
    expect(chatPointer({ id: '916381239308@s.whatsapp.net', type: 'individual', name: null }, TS, 'Asia/Kolkata')).toMatch(/^\+916381239308 · /);
  });
});

describe('answerQuestion', () => {
  it('client question spans one-to-one and tracked groups', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'proposal looks good', ts: TS }));
    await store(db, makeMsg({ id: 'b', chatId: G1, chatType: 'group', chatName: 'Sharma Ops', senderJid: '1@s.whatsapp.net', senderName: 'Asha', text: 'proposal sent to client', ts: TS + 1 }));
    await store(db, makeMsg({ id: 'c', chatId: G2, chatType: 'group', chatName: 'Sharma Billing', senderJid: '2@s.whatsapp.net', senderName: 'Bob', text: 'proposal invoice raised', ts: TS + 2 }));
    await store(db, makeMsg({ id: 'd', chatId: '9199@s.whatsapp.net', chatName: 'Other', senderJid: '9199@s.whatsapp.net', text: 'proposal for someone else', ts: TS + 3 }));
    llm.queueJson({ intent: 'search', client: 'Sharma Traders', sinceDays: null, kinds: [] });
    llm.queueText('Yes, see [1].');
    const out = await answerQuestion({ db, llm, profile }, 'Has Sharma Traders responded on the proposal?');
    const textCall = llm.calls.filter((c) => c.kind === 'text')[0]!;
    expect(textCall.user).toContain('proposal looks good');
    expect(textCall.user).toContain('proposal sent to client');
    expect(textCall.user).toContain('proposal invoice raised');
    expect(textCall.user).not.toContain('someone else');
    expect(textCall.system).toMatch(/\[n\]/);
    expect(llm.calls.filter((c) => c.kind !== 'embed').every((c) => c.priority === 'ask')).toBe(true);
    expect(out).toContain('Sources:');
  });

  it('answer includes Sources block with wa.me link only for individual chats', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'proposal approved', ts: TS }));
    await store(db, makeMsg({ id: 'b', chatId: G1, chatType: 'group', chatName: 'Sharma Ops', senderJid: '1@s.whatsapp.net', senderName: 'Asha', text: 'proposal approved by sharma', ts: TS + 60_000 }));
    llm.queueJson({ intent: 'search', client: 'Sharma', sinceDays: null, kinds: [] });
    llm.queueText('Approved [1][2].');
    const out = await answerQuestion({ db, llm, profile }, 'proposal?');
    expect(out.startsWith('Approved [1][2].')).toBe(true);
    const sources = out.slice(out.indexOf('Sources:'));
    const lines = sources.split('\n');
    const dm = lines.find((l) => l.includes('Mr Sharma · Sharma Traders'))!;
    expect(dm).toContain('· 3 Dec, 15:42');
    expect(dm).toContain('https://wa.me/919812345678');
    const grp = lines.find((l) => l.includes('Sharma Ops'))!;
    expect(grp).toContain('Asha');
    expect(grp).not.toContain('wa.me');
  });

  it('returns a helpful not-found reply (scope, window, try) when nothing matches', async () => {
    const { db, llm, profile } = setup();
    llm.queueJson({ intent: 'search', client: null, sinceDays: null, kinds: [] });
    const out = await answerQuestion({ db, llm, profile }, 'anything?');
    expect(out).toContain('I looked through all your chats');
    expect(out).toContain('didn\'t find anything about "anything"');
    expect(out).toContain('Try: "');
    expect(out).toContain('in the last 7 days');
    expect(llm.calls.some((c) => c.kind === 'text')).toBe(false);
  });

  it('not-found reply shows older closest messages, labelled as older, when the window found nothing', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'old', chatId: '9199@s.whatsapp.net', chatName: 'Other', senderJid: '9199@s.whatsapp.net', senderName: 'Ravi', text: 'refund pending', ts: TS - 90 * 86_400_000 }));
    llm.queueJson({ intent: 'search', client: null, sinceDays: 3, kinds: [] });
    const out = await answerQuestion({ db, llm, profile, now: () => TS }, 'refund pending?');
    expect(out).toContain('from the last 3 days');
    expect(out).toContain('Older messages:');
    expect(out).not.toContain('Closest messages:');
    expect(out).toContain('• Ravi in Other');
    expect(out).toContain('"refund pending"');
    expect(out).toContain('in the last 30 days');
  });

  it('closest messages respect the time window when one was set', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'new', chatId: '9199@s.whatsapp.net', chatName: 'Other', senderJid: '9199@s.whatsapp.net', senderName: 'Ravi', text: 'refund pending', ts: TS - 86_400_000 }));
    await store(db, makeMsg({ id: 'old', chatId: '9198@s.whatsapp.net', chatName: 'Old chat', senderJid: '9198@s.whatsapp.net', senderName: 'Mohan', text: 'refund pending please', ts: TS - 90 * 86_400_000 }));
    // open_items with no open items: nothing picked, so the reply lists the closest messages in the window.
    llm.queueJson({ intent: 'open_items', client: null, sinceDays: 3, kinds: [] });
    const out = await answerQuestion({ db, llm, profile, now: () => TS }, 'refund pending?');
    expect(out).toContain('Closest messages:');
    expect(out).toContain('• Ravi in Other');
    expect(out).not.toContain('Mohan');
  });

  it('closest messages for a client come from that client; others are labelled as elsewhere', async () => {
    const { db, llm, profile } = setup();
    // Sharma's chats have nothing; another chat mentions the topic.
    await store(db, makeMsg({ id: 'x', chatId: '9199@s.whatsapp.net', chatName: 'Other', senderJid: '9199@s.whatsapp.net', senderName: 'Ravi', text: 'refund pending', ts: TS }));
    llm.queueJson({ intent: 'search', client: 'Sharma Traders', sinceDays: null, kinds: [] });
    const out = await answerQuestion({ db, llm, profile, now: () => TS }, 'refund pending?');
    expect(out).toContain('I looked through your chats with Sharma Traders');
    expect(out).toContain('Elsewhere in your chats:');
    expect(out).not.toContain('Closest messages:');
    expect(out).toContain('• Ravi in Other');
  });

  it('replaces a vague model answer with the built reply and keeps Sources', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'hello there', ts: TS }));
    llm.queueJson({ intent: 'search', client: null, sinceDays: null, kinds: [] });
    llm.queueText('I cannot answer this question from the provided sources.');
    const out = await answerQuestion({ db, llm, profile }, 'what is the gst number?');
    expect(out).not.toMatch(/cannot answer/);
    expect(out).toContain("didn't find anything about");
    expect(out).not.toContain('Closest messages:');
    expect(out).toContain('Sources:');
  });

  it('keeps a partial (non-vague) answer', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'hello there', ts: TS }));
    llm.queueJson({ intent: 'search', client: null, sinceDays: null, kinds: [] });
    llm.queueText('Sharma only said hello [1]. No price was mentioned.');
    const out = await answerQuestion({ db, llm, profile }, 'what price did he quote?');
    expect(out).toContain('Sharma only said hello [1]');
    expect(out).toContain('Sources:');
  });

  it('answer prompt forbids "cannot answer"', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'hello there', ts: TS }));
    llm.queueJson({ intent: 'search', client: null, sinceDays: null, kinds: [] });
    llm.queueText('ok [1]');
    await answerQuestion({ db, llm, profile }, 'hello?');
    expect(llm.calls.filter((c) => c.kind === 'text')[0]!.system).toContain("Never say the sources don't contain the answer");
  });

  it('media-only source renders as "sent a document — open chat"', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: null, mediaType: 'document', ts: TS }));
    insertItem(db, { chatId: DM, sourceMessageId: 'a', kind: 'request', summary: 'Review contract', openedAt: TS });
    llm.queueJson({ intent: 'open_items', client: 'Sharma', sinceDays: null, kinds: [] });
    llm.queueText('He sent a contract [1].');
    const out = await answerQuestion({ db, llm, profile }, 'what does Sharma need?');
    expect(out).toMatch(/\[1\] Mr Sharma · Sharma Traders · 3 Dec, 15:42 · https:\/\/wa\.me\/919812345678 · sent a document — open chat/);
  });

  it('open_items scoped by kinds and caps sources at 12', async () => {
    const { db, llm, profile } = setup();
    for (let i = 0; i < 15; i++) {
      await store(db, makeMsg({ id: `x${i}`, chatId: G1, chatType: 'group', chatName: 'Sharma Ops', senderName: 'Asha', text: `lead ${i}`, ts: TS + i }));
      insertItem(db, { chatId: G1, sourceMessageId: `x${i}`, kind: 'lead', summary: `lead ${i}`, openedAt: TS + i });
    }
    await store(db, makeMsg({ id: 'r', chatId: G1, chatType: 'group', chatName: 'Sharma Ops', text: 'a request', ts: TS }));
    insertItem(db, { chatId: G1, sourceMessageId: 'r', kind: 'request', summary: 'a request', openedAt: TS });
    llm.queueJson({ intent: 'open_items', client: null, sinceDays: null, kinds: ['lead'] });
    llm.queueText('Leads.');
    const out = await answerQuestion({ db, llm, profile }, 'any new leads?');
    expect((out.match(/^\[\d+\]/gm) ?? []).length).toBe(12);
    expect(out).not.toContain('a request');
  });
});

describe('recency', () => {
  it('includes the newest short reply even with low similarity, in chronological order', async () => {
    const { db, llm, profile } = setup();
    for (let i = 0; i < 20; i++) await store(db, makeMsg({ id: `p${i}`, chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: `proposal details pricing scope ${i}`, ts: TS + i }));
    await store(db, makeMsg({ id: 'ok', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'ok will confirm tomorrow', ts: TS + 1000 }));
    llm.queueJson({ intent: 'search', client: 'Sharma Traders', sinceDays: null, kinds: [] });
    llm.queueText('He will confirm [n].');
    const out = await answerQuestion({ db, llm, profile }, 'has Sharma responded on the proposal?');
    const user = llm.calls.find((c) => c.kind === 'text')!.user;
    expect(user).toContain('ok will confirm tomorrow');
    expect(user.indexOf('proposal details pricing scope 0')).toBeLessThan(user.indexOf('ok will confirm tomorrow'));
    expect((out.match(/^\[\d+\]/gm) ?? []).length).toBeLessThanOrEqual(12);
  });
});

describe('helpers', () => {
  it('chatIdsForClient: DM by phone + tracked groups; 10-digit phone suffix-matches', () => {
    const { db, profile } = setup();
    upsertMessage(db, makeMsg({ chatId: DM, text: 'x' }));
    expect(chatIdsForClient(db, profile, 'sharma').sort()).toEqual([DM, G1, G2].sort());
    const p2 = ProfileSchema.parse({ people: [{ name: 'Mr Sharma', phone: '9812345678', label: 'client' }] });
    expect(chatIdsForClient(db, p2, 'Sharma')).toEqual([DM]);
    expect(chatIdsForClient(db, p2, 'Nobody')).toEqual([]);
  });
  it('chatPointer formats name, date and wa.me for individual only', () => {
    expect(chatPointer({ id: '919812345678:12@s.whatsapp.net', type: 'individual', name: 'Mr Sharma' }, TS, 'Asia/Kolkata'))
      .toBe('Mr Sharma · 3 Dec, 15:42 · https://wa.me/919812345678');
    expect(chatPointer({ id: G1, type: 'group', name: 'Sharma Ops' }, TS, 'Asia/Kolkata')).toBe('Sharma Ops · 3 Dec, 15:42');
  });
  it('searchMessages filters by chat and since', async () => {
    const { db, llm } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, text: 'budget approval', ts: 1000 }));
    await store(db, makeMsg({ id: 'b', chatId: G1, chatType: 'group', text: 'budget approval', ts: 5000 }));
    const r = await searchMessages(db, llm, { text: 'budget approval', chatIds: [G1] });
    expect(r.map((m) => m.id)).toEqual(['b']);
    const r2 = await searchMessages(db, llm, { text: 'budget approval', since: 2000 });
    expect(r2.map((m) => m.id)).toEqual(['b']);
  });
  it('scoped search finds scoped messages among many unrelated ones', async () => {
    const { db, llm } = setup();
    for (let i = 0; i < 100; i++) await store(db, makeMsg({ id: `n${i}`, chatId: DM, text: `budget approval number ${i}`, ts: 1000 + i }));
    await store(db, makeMsg({ id: 's1', chatId: G1, chatType: 'group', text: 'totally different words', ts: 5000 }));
    await store(db, makeMsg({ id: 's2', chatId: G1, chatType: 'group', text: 'another unrelated line', ts: 5001 }));
    const r = await searchMessages(db, llm, { text: 'budget approval', chatIds: [G1], k: 12 });
    expect(r.map((m) => m.id).sort()).toEqual(['s1', 's2']);
  });
  it('client matching does not leak across clients and asks to disambiguate', async () => {
    const { db, llm } = setup();
    const profile = ProfileSchema.parse({
      people: [{ name: 'Rajesh Sharma', phone: '911111111111', label: 'client' }],
      trackedGroups: [
        { jid: G1, name: 'Sharma Ops', client: 'Sharma Traders', purpose: 'ops' },
        { jid: G2, name: 'Gupta Ops', client: 'Gupta Traders', purpose: 'ops' },
      ],
    });
    expect(chatIdsForClient(db, profile, 'Sharma Traders')).toEqual([G1]);
    llm.queueJson({ intent: 'search', client: 'Sharma', sinceDays: null, kinds: [] });
    const out = await answerQuestion({ db, llm, profile }, 'sharma?');
    expect(out).toBe('I found more than one match for "Sharma": Sharma Traders, Rajesh Sharma. Which one did you mean?');
    expect(llm.calls.some((c) => c.kind === 'text')).toBe(false);
  });
  it('matches stored chat names, and reports unknown clients without calling the LLM', async () => {
    const { db, llm, profile } = setup();
    upsertMessage(db, makeMsg({ chatId: '9177@s.whatsapp.net', chatName: 'Kapoor Clinic', text: 'hi' }));
    expect(chatIdsForClient(db, profile, 'Kapoor Clinic')).toEqual(['9177@s.whatsapp.net']);
    llm.queueJson({ intent: 'search', client: 'Mehta', sinceDays: null, kinds: [] });
    const out = await answerQuestion({ db, llm, profile }, 'mehta?');
    expect(out).toBe('I couldn\'t find any chats for "Mehta". Check the name, or tag them with: tag <number> as client Mehta');
    expect(llm.calls.some((c) => c.kind === 'text')).toBe(false);
  });
  it('entities without chat ids (no phone) never cause ambiguity or "not found"; falls back to chat names', async () => {
    const { db, llm } = setup();
    const profile = ProfileSchema.parse({
      people: [{ name: 'Sharma', phone: '', label: 'client' }, { name: 'Ramesh', phone: '', label: 'client' }],
      trackedGroups: [{ jid: G1, name: 'Sharma Ops', client: 'Sharma Traders', purpose: 'ops' }],
    });
    expect(resolveClient(db, profile, 'Sharma')).toEqual({ ids: [G1] });
    upsertMessage(db, makeMsg({ chatId: '9188@s.whatsapp.net', chatName: 'Ramesh', text: 'hi' }));
    expect(resolveClient(db, profile, 'Ramesh')).toEqual({ ids: ['9188@s.whatsapp.net'] });
    llm.queueJson({ intent: 'search', client: 'Sharma', sinceDays: null, kinds: [] });
    llm.queueText('answer');
    const out = await answerQuestion({ db, llm, profile }, 'sharma?');
    expect(out).not.toMatch(/more than one match|couldn't find any chats/);
  });
  it('@lid individual chat: wa.me link uses the stored phone JID; no phone JID means no link', async () => {
    expect(chatPointer({ id: '77777@lid', type: 'individual', name: 'Asha' }, TS, 'Asia/Kolkata')).toBe('Asha · 3 Dec, 15:42');
    expect(chatPointer({ id: '77777@lid', type: 'individual', name: 'Asha', phoneJid: '919812345678@s.whatsapp.net' }, TS, 'Asia/Kolkata'))
      .toBe('Asha · 3 Dec, 15:42 · https://wa.me/919812345678');
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'L1', chatId: '77777@lid', chatName: null, senderJid: '919812345678@s.whatsapp.net', chatPhoneJid: '919812345678@s.whatsapp.net', text: 'proposal looks good', ts: TS }));
    await store(db, makeMsg({ id: 'L2', chatId: '88888@lid', chatName: 'No Phone', senderJid: '88888@lid', senderName: 'Zed', text: 'proposal question', ts: TS + 1 }));
    // the client saved by phone resolves to the @lid chat via its phone JID
    expect(chatIdsForClient(db, profile, 'Sharma Traders')).toContain('77777@lid');
    llm.queueJson({ intent: 'search', client: null, sinceDays: null, kinds: [] });
    llm.queueText('See [1].');
    const out = await answerQuestion({ db, llm, profile }, 'proposal?');
    expect(out).toContain('https://wa.me/919812345678');
    expect(out).toContain('Sharma Traders'); // sender labelled from the phone JID
    expect(out).not.toContain('wa.me/88888');
    expect(out).not.toContain('wa.me/77777');
  });
});

describe('answerQuestion is forgiving about the intent step', () => {
  it('accepts sloppy intent JSON from a small model (missing fields, strings, unknown kinds)', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'proposal looks good', ts: TS }));
    llm.queueJson({ intent: 'search', client: 'Sharma Traders', sinceDays: '7', kinds: ['requests', 'lead'] });
    llm.queueText('Yes [1].');
    const out = await answerQuestion({ db, llm, profile, now: () => TS + 1000 }, 'has sharma traders replied?');
    expect(out).toContain('Sources:');
  });

  it('falls back to a plain search when the intent step returns unusable output', async () => {
    const { db, llm, profile } = setup();
    await store(db, makeMsg({ id: 'a', chatId: DM, chatName: 'Mr Sharma', senderJid: DM, text: 'proposal looks good', ts: TS }));
    const { LlmFormatError } = await import('../../src/llm/client.js');
    llm.failNext(new LlmFormatError('LLM returned unusable output twice (invalid JSON)'));
    llm.queueText('Yes [1].');
    const out = await answerQuestion({ db, llm, profile, now: () => TS + 1000 }, 'proposal looks good?');
    expect(out).toContain('Sources:');
  });
});

describe('isVagueAnswer / buildNotFoundReply', () => {
  it('detects vague phrasings', () => {
    for (const t of [
      "I'm unable to determine this from the provided information.", 'The provided sources do not mention it.',
      'No relevant information is available.', 'This is not mentioned in the sources.', "I can't find the answer in the sources.",
      'The provided messages do not contain information about X.', 'There is no information about X in the sources.',
      "I'm sorry, but I couldn't find anything about X.", 'Based on the sources, it is not possible to determine X.',
      "The sources don't mention X.", "I don't have enough information to answer.",
      'There is no mention of X in the provided sources.', "Unfortunately I couldn't find this in the provided messages.",
      'I cannot find any mention of the price',
    ]) expect(isVagueAnswer(t), t).toBe(true);
  });
  it('keeps useful partial answers', () => {
    for (const t of [
      "Sharma hasn't replied yet [2]. I can't tell whether he paid from the sources.",
      "Sharma hasn't replied yet. I can't tell whether he paid from the sources.",
      "He agreed to the quote [1]. I can't determine the delivery date from the messages provided.",
      'The sources do not mention a price, but Sharma said hello [1].',
      'Sharma approved the quote.',
    ]) expect(isVagueAnswer(t), t).toBe(false);
  });
  it('treats a long answer as vague only when every sentence is a refusal', () => {
    const r = "I couldn't find anything about the price in the sources. ".repeat(5);
    expect(isVagueAnswer(r)).toBe(true);
    expect(isVagueAnswer(r + 'Sharma was last online on Monday and asked about the delivery schedule for next week.')).toBe(false);
  });
  it('builds the reply with a named scope and window', () => {
    const profile = ProfileSchema.parse({ timezone: 'Asia/Kolkata' });
    const out = buildNotFoundReply({ question: 'Has Sharma replied?', scopeNames: ['Sharma', 'Gupta'], sinceDays: 7, closest: [], timezone: 'Asia/Kolkata', profile });
    expect(out).toContain('I looked through your chats with Sharma, Gupta from the last 7 days and didn\'t find anything about "Has Sharma replied".');
    expect(out).not.toContain('Closest');
    expect(out).toContain('in the last 30 days');
  });
});
