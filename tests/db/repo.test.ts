import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { openDb } from '../../src/db/schema.js';
import {
  deleteMessage, getChat, insertEmbedding, insertItem, setChatTracking, upsertChat, upsertMessage,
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

describe('loadConfig', () => {
  it('defaults', () => {
    const c = loadConfig({});
    expect(c.backfillDays).toBe(14);
    expect(c.groupBatchMs).toBe(120000);
    expect(c.embedModel).toBe('nomic-embed-text');
  });
});
