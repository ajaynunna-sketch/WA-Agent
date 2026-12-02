import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { openDb } from '../../src/db/schema.js';
import {
  closeItem, deleteMessage, getChat, getMessage, insertEmbedding, insertExpectation, insertItem,
  digestEntries, digestIdForMessage, getDigest, getItem, insertDigest, insertDigestEntries, recordDigestMessage,
  listItems, listOpenExpectations, messagesBetween, setChatTracking, upsertChat, upsertMessage,
} from '../../src/db/repo.js';
import type { NormalizedMessage } from '../../src/types.js';

const msg = (over: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  id: 'm1', chatId: 'c1@s.whatsapp.net', chatType: 'individual', chatName: 'Ramesh',
  senderJid: 'c1@s.whatsapp.net', senderName: 'Ramesh', fromMe: false, ts: 1_700_000_000_000,
  text: 'please send the quote', mediaType: null, mediaCaption: null, quotedId: null,
  mentionsOwner: false, isHistory: false, ...over,
});

const count = (db: ReturnType<typeof openDb>, table: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('repo', () => {
  it('upsertMessage is idempotent by id', () => {
    const db = openDb(':memory:');
    expect(upsertMessage(db, msg())).toBe(true);
    expect(upsertMessage(db, msg())).toBe(false);
    expect(count(db, 'messages')).toBe(1);
  });

  it('deleteMessage removes vector and derived item', () => {
    const db = openDb(':memory:');
    upsertMessage(db, msg());
    insertEmbedding(db, 'm1', new Array(768).fill(0.1));
    insertItem(db, {
      chatId: 'c1@s.whatsapp.net', sourceMessageId: 'm1', kind: 'request', summary: 'quote', openedAt: 1,
    });
    expect(count(db, 'vec_messages')).toBe(1);
    deleteMessage(db, 'm1');
    expect(count(db, 'messages')).toBe(0);
    expect(count(db, 'vec_messages')).toBe(0);
    expect(count(db, 'items')).toBe(0);
  });

  it('upsertChat on rename keeps tracking', () => {
    const db = openDb(':memory:');
    upsertChat(db, { id: 'g1@g.us', type: 'group', name: 'Old' });
    setChatTracking(db, 'g1@g.us', true, 'Sharma Traders', 'seo');
    upsertChat(db, { id: 'g1@g.us', type: 'group', name: 'New' });
    const c = getChat(db, 'g1@g.us')!;
    expect(c.name).toBe('New');
    expect(c.tracked).toBe(1);
    expect(c.client).toBe('Sharma Traders');
    expect(c.purpose).toBe('seo');
  });
});

describe('repo contract', () => {
  it('stores the chat with the message so group type reads back', () => {
    const db = openDb(':memory:');
    upsertMessage(db, msg({ id: 'g', chatId: 'g1@g.us', chatType: 'group', chatName: 'Team' }));
    const m = getMessage(db, 'g')!;
    expect(m.chatType).toBe('group');
    expect(m.chatName).toBe('Team');
  });

  it('getMessage round-trips fields and booleans', () => {
    const db = openDb(':memory:');
    const orig = msg({
      fromMe: true, mentionsOwner: true, isHistory: true, mediaType: 'image', mediaCaption: 'cap',
      quotedId: 'q1', text: null,
    });
    upsertMessage(db, orig);
    expect(getMessage(db, 'm1')).toEqual(orig);
    upsertMessage(db, msg({ id: 'm2' }));
    const m2 = getMessage(db, 'm2')!;
    expect([m2.fromMe, m2.mentionsOwner, m2.isHistory]).toEqual([false, false, false]);
  });

  it('listItems filters and closeItem records closure', () => {
    const db = openDb(':memory:');
    const mk = (chatId: string, kind: 'request' | 'lead', openedAt: number) =>
      insertItem(db, { chatId, sourceMessageId: 's', kind, summary: 'x', openedAt });
    const a = mk('a', 'request', 10);
    const b = mk('b', 'lead', 20);
    mk('a', 'lead', 30);
    closeItem(db, a, 'owner_reply', 99);
    const closed = listItems(db, { status: 'closed' });
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ id: a, status: 'closed', closedAt: 99, closedBy: 'owner_reply' });
    expect(listItems(db, { status: 'open' })).toHaveLength(2);
    expect(listItems(db, { chatIds: ['b'] }).map((i) => i.id)).toEqual([b]);
    expect(listItems(db, { chatIds: [] })).toEqual([]);
    expect(listItems(db, { kind: 'lead' })).toHaveLength(2);
    expect(listItems(db, { since: 20 })).toHaveLength(2);
    expect(listItems(db)).toHaveLength(3);
  });

  it('deleteMessage also removes expectations', () => {
    const db = openDb(':memory:');
    upsertMessage(db, msg());
    insertExpectation(db, { chatId: 'c1@s.whatsapp.net', sourceMessageId: 'm1', summary: 's', createdAt: 1 });
    expect(listOpenExpectations(db, 'c1@s.whatsapp.net')).toHaveLength(1);
    deleteMessage(db, 'm1');
    expect(listOpenExpectations(db, 'c1@s.whatsapp.net')).toHaveLength(0);
  });
});

describe('messagesBetween', () => {
  it('returns only incoming messages outside excluded chats, filtering before the LIMIT', () => {
    const db = openDb(':memory:');
    const T = 1_700_000_000_000;
    upsertMessage(db, msg({ id: 'in1', ts: T + 1 }));
    upsertMessage(db, msg({ id: 'in2', ts: T + 2 }));
    for (let i = 0; i < 5; i++) upsertMessage(db, msg({ id: `me${i}`, fromMe: true, ts: T + 10 + i }));
    for (let i = 0; i < 5; i++) upsertMessage(db, msg({ id: `mu${i}`, chatId: 'muted@g.us', chatType: 'group', ts: T + 20 + i }));
    const got = messagesBetween(db, T, T + 100, 2, { excludeChatIds: ['muted@g.us'] });
    expect(got.map((m) => m.id)).toEqual(['in2', 'in1']);
    expect(messagesBetween(db, T, T + 100, 100).every((m) => !m.fromMe)).toBe(true);
  });
});

describe('digest entries', () => {
  it('digest entries and chunk ids round-trip', () => {
    const db = openDb(':memory:');
    const id = insertDigest(db, { sentAt: 5, periodStart: 1, periodEnd: 5, trial: false, content: 'c' });
    insertDigestEntries(db, id, [
      { n: 2, itemId: null, messageId: 'mm', chatId: 'c1', line: '2. b' },
      { n: 1, itemId: 7, messageId: null, chatId: 'c1', line: '1. a' },
    ]);
    recordDigestMessage(db, 'chunk1', id);
    recordDigestMessage(db, 'chunk2', id);
    expect(digestIdForMessage(db, 'chunk2')).toBe(id);
    expect(digestIdForMessage(db, 'nope')).toBeUndefined();
    expect(digestEntries(db, id).map((e) => e.n)).toEqual([1, 2]);
    expect(digestEntries(db, id)[0]).toEqual({ n: 1, itemId: 7, messageId: null, chatId: 'c1', line: '1. a' });
    expect(getDigest(db, id)?.content).toBe('c');
    expect(getDigest(db, 999)).toBeUndefined();
  });
  it('getItem returns an item or undefined', () => {
    const db = openDb(':memory:');
    upsertMessage(db, msg());
    const id = insertItem(db, { chatId: 'c1@s.whatsapp.net', sourceMessageId: 'm1', kind: 'request', summary: 's', openedAt: 1 });
    expect(getItem(db, id)?.summary).toBe('s');
    expect(getItem(db, id + 1)).toBeUndefined();
  });
});

describe('loadConfig', () => {
  it('modelUnderstand defaults to modelSmall and can be overridden', () => {
    expect(loadConfig({}).modelUnderstand).toBe(loadConfig({}).modelSmall);
    expect(loadConfig({ LLM_MODEL_UNDERSTAND: 'qwen-u' }).modelUnderstand).toBe('qwen-u');
    expect(loadConfig({ LLM_MODEL_SMALL: 'sm' }).modelUnderstand).toBe('sm');
  });
  it('defaults', () => {
    const c = loadConfig({});
    expect(c.backfillDays).toBe(14);
    expect(c.groupBatchMs).toBe(120000);
    expect(c.embedModel).toBe('nomic-embed-text');
  });

  it('rejects bad numeric env', () => {
    expect(() => loadConfig({ GROUP_BATCH_MS: 'abc' })).toThrow(/GROUP_BATCH_MS/);
    expect(() => loadConfig({ CLASSIFY_BACKFILL_DAYS: '0' })).toThrow(/CLASSIFY_BACKFILL_DAYS/);
  });
});

import { describe as d2, it as it2, expect as ex2 } from 'vitest';
d2('heartbeat config and message count', () => {
  it2('HEARTBEAT_TIME defaults to 08:00, accepts off, rejects garbage', async () => {
    const { loadConfig } = await import('../../src/config.js');
    ex2(loadConfig({}).heartbeatTime).toBe('08:00');
    ex2(loadConfig({ HEARTBEAT_TIME: 'off' }).heartbeatTime).toBe('off');
    ex2(loadConfig({ HEARTBEAT_TIME: '7:05' }).heartbeatTime).toBe('07:05');
    ex2(() => loadConfig({ HEARTBEAT_TIME: 'soon' })).toThrow(/HEARTBEAT_TIME/);
  });
  it2('countMessagesSince counts only incoming messages after the time', async () => {
    const { openDb } = await import('../../src/db/schema.js');
    const { upsertMessage, countMessagesSince } = await import('../../src/db/repo.js');
    const { makeMsg } = await import('../fakes.js');
    const db = openDb(':memory:');
    upsertMessage(db, makeMsg({ id: 'a', ts: 100 }));
    upsertMessage(db, makeMsg({ id: 'b', ts: 200 }));
    upsertMessage(db, makeMsg({ id: 'c', ts: 300, fromMe: true }));
    ex2(countMessagesSince(db, 150)).toBe(1);
  });
});
