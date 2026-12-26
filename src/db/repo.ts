import type { Db } from './schema.js';
import type { ContactInfo, Item, ItemKind, NormalizedMessage } from '../types.js';
import { bareJid } from '../ingest/normalize.js';

export type ClassifyStatus = 'none' | 'pending' | 'done' | 'skipped';

export interface Chat {
  id: string;
  type: 'individual' | 'group';
  name: string | null;
  tracked: number;
  client: string | null;
  purpose: string | null;
  label: string | null;
  /** Phone JID of an individual chat keyed by LID, when known (wa.me links, profile labels). */
  phone_jid: string | null;
}

export interface Expectation {
  id: number;
  chatId: string;
  sourceMessageId: string;
  summary: string;
  status: 'open' | 'closed';
  createdAt: number;
  closedAt: number | null;
}

export interface Digest {
  id: number;
  sentAt: number;
  periodStart: number;
  periodEnd: number;
  trial: boolean;
  content: string;
}

export interface DigestEntry { n: number; itemId: number | null; messageId: string | null; chatId: string; line: string }

type Row = Record<string, any>;

// ---------- messages ----------

export function upsertMessage(db: Db, m: NormalizedMessage): boolean {
  return db.transaction(() => {
    upsertChat(db, { id: m.chatId, type: m.chatType, name: m.chatName, phoneJid: m.chatPhoneJid ?? null });
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO messages
         (id, chat_id, sender_jid, sender_name, from_me, ts, text, media_type, media_caption,
          quoted_id, mentions_owner, is_history)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        m.id, m.chatId, m.senderJid, m.senderName, m.fromMe ? 1 : 0, m.ts, m.text, m.mediaType,
        m.mediaCaption, m.quotedId, m.mentionsOwner ? 1 : 0, m.isHistory ? 1 : 0,
      );
    return res.changes > 0;
  })();
}

function toMessage(r: Row): NormalizedMessage {
  return {
    id: r.id, chatId: r.chat_id, chatType: r.chat_type ?? 'individual', chatName: r.chat_name ?? null,
    senderJid: r.sender_jid, senderName: r.sender_name, fromMe: !!r.from_me, ts: r.ts, text: r.text,
    mediaType: r.media_type, mediaCaption: r.media_caption, quotedId: r.quoted_id,
    mentionsOwner: !!r.mentions_owner, isHistory: !!r.is_history,
    ...(r.chat_phone_jid ? { chatPhoneJid: r.chat_phone_jid as string } : {}),
  };
}

const MESSAGE_SELECT = `SELECT m.*, c.type AS chat_type, c.name AS chat_name, c.phone_jid AS chat_phone_jid
  FROM messages m LEFT JOIN chats c ON c.id = m.chat_id`;

export function getMessage(db: Db, id: string): NormalizedMessage | undefined {
  const r = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id) as Row | undefined;
  return r && toMessage(r);
}

export function updateMessageText(db: Db, id: string, text: string): void {
  db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, id);
}

export function deleteMessage(db: Db, id: string): void {
  db.transaction(() => {
    const row = db.prepare('SELECT rowid AS rid FROM messages WHERE id = ?').get(id) as
      | { rid: number }
      | undefined;
    if (row) db.prepare('DELETE FROM vec_messages WHERE rowid = ?').run(BigInt(row.rid));
    db.prepare('DELETE FROM items WHERE source_message_id = ?').run(id);
    db.prepare('DELETE FROM expectations WHERE source_message_id = ?').run(id);
    db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  })();
}

export function setClassifyStatus(db: Db, id: string, s: ClassifyStatus): void {
  db.prepare('UPDATE messages SET classify_status = ? WHERE id = ?').run(s, id);
}

export function listPendingClassification(db: Db, limit: number): NormalizedMessage[] {
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.classify_status = 'pending' ORDER BY m.ts LIMIT ?`)
    .all(limit) as Row[];
  return rows.map(toMessage);
}

export type EmbedStatus = 'none' | 'pending' | 'done';

export function setEmbedStatus(db: Db, id: string, s: EmbedStatus): void {
  db.prepare('UPDATE messages SET embed_status = ? WHERE id = ?').run(s, id);
}

export function listPendingEmbeddings(db: Db, limit: number): NormalizedMessage[] {
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.embed_status = 'pending' ORDER BY m.ts LIMIT ?`)
    .all(limit) as Row[];
  return rows.map(toMessage);
}

// ---------- chats ----------

export function upsertChat(
  db: Db, c: { id: string; type: 'individual' | 'group'; name: string | null; phoneJid?: string | null },
): void {
  db.prepare(
    `INSERT INTO chats (id, type, name, phone_jid) VALUES (?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET type = excluded.type, name = COALESCE(excluded.name, chats.name),
       phone_jid = COALESCE(excluded.phone_jid, chats.phone_jid)`,
  ).run(c.id, c.type, c.name, c.phoneJid ?? null);
}

/** The phone JID to use for labels / links of a chat: its stored phone JID, else the id unless it is a LID. */
export function chatPhoneJid(chat: { id: string; phone_jid?: string | null } | undefined, id: string): string | null {
  if (chat?.phone_jid) return chat.phone_jid;
  return id.endsWith('@lid') ? null : id;
}

export function setChatTracking(db: Db, id: string, tracked: boolean, client?: string, purpose?: string): void {
  db.prepare(
    `UPDATE chats SET tracked = ?, client = COALESCE(?, client), purpose = COALESCE(?, purpose) WHERE id = ?`,
  ).run(tracked ? 1 : 0, client ?? null, purpose ?? null, id);
}

/** Contacts rows that are the person behind any of `ids` (by id, phone JID or LID column). */
const SAME_PERSON = (ids: string) => `(k.id IN (${ids}) OR k.phone_jid IN (${ids}) OR k.lid IN (${ids}))`;
const contactCol = (col: 'saved_name' | 'push_name', ids: string): string =>
  `(SELECT k.${col} FROM contacts k WHERE k.${col} IS NOT NULL AND ${SAME_PERSON(ids)} ORDER BY k.updated_at DESC LIMIT 1)`;
/**
 * A one-to-one chat's name: the name saved in the owner's phone, else the stored chat name, else the
 * person's own WhatsApp name. Group names are the group subject, unchanged.
 */
const CHAT_SELECT = `SELECT c.id, c.type, c.tracked, c.client, c.purpose, c.label, c.phone_jid,
  CASE WHEN c.type = 'individual'
    THEN COALESCE(${contactCol('saved_name', 'c.id, c.phone_jid')}, c.name, ${contactCol('push_name', 'c.id, c.phone_jid')})
    ELSE c.name END AS name
  FROM chats c`;

export function getChat(db: Db, id: string): Chat | undefined {
  return db.prepare(`${CHAT_SELECT} WHERE c.id = ?`).get(id) as Chat | undefined;
}

export function listChats(db: Db): Chat[] {
  return db.prepare(`${CHAT_SELECT} ORDER BY name`).all() as Chat[];
}

/** The name of the person behind a sender JID: saved in the owner's phone, else their own WhatsApp name. */
export function contactName(db: Db, jid: string): string | null {
  const id = bareJid(jid);
  const row = db.prepare(`SELECT ${contactCol('saved_name', '?')} AS saved, ${contactCol('push_name', '?')} AS push`)
    .get(id, id, id, id, id, id) as { saved: string | null; push: string | null };
  return row.saved ?? row.push ?? null;
}

// ---------- embeddings ----------

export function insertEmbedding(db: Db, messageId: string, vec: number[]): void {
  const row = db.prepare('SELECT rowid AS rid FROM messages WHERE id = ?').get(messageId) as
    | { rid: number }
    | undefined;
  if (!row) throw new Error(`insertEmbedding: unknown message ${messageId}`);
  db.transaction(() => {
    db.prepare('DELETE FROM vec_messages WHERE rowid = ?').run(BigInt(row.rid));
    db.prepare('INSERT INTO vec_messages (rowid, embedding) VALUES (?, ?)').run(
      BigInt(row.rid),
      Buffer.from(new Float32Array(vec).buffer),
    );
  })();
}

export function knnMessages(db: Db, vec: number[], limit: number): { id: string; distance: number }[] {
  return db
    .prepare(
      `SELECT m.id AS id, v.distance AS distance
       FROM (SELECT rowid, distance FROM vec_messages WHERE embedding MATCH ? AND k = ?) v
       JOIN messages m ON m.rowid = v.rowid
       ORDER BY v.distance`,
    )
    .all(Buffer.from(new Float32Array(vec).buffer), limit) as { id: string; distance: number }[];
}

/** Rank only the given chats' embedded messages by cosine distance (exact scan, no global KNN). */
export function searchScopedMessages(
  db: Db, vec: number[], chatIds: string[], since: number | undefined, limit: number,
): { id: string; distance: number }[] {
  if (chatIds.length === 0) return [];
  const args: unknown[] = [Buffer.from(new Float32Array(vec).buffer), ...chatIds];
  let tsClause = '';
  if (since !== undefined) { tsClause = ' AND m.ts >= ?'; args.push(since); }
  args.push(limit);
  return db
    .prepare(
      `SELECT m.id AS id, vec_distance_cosine(v.embedding, ?) AS distance
       FROM vec_messages v JOIN messages m ON m.rowid = v.rowid
       WHERE m.chat_id IN (${chatIds.map(() => '?').join(',')})${tsClause}
       ORDER BY distance LIMIT ?`,
    )
    .all(...args) as { id: string; distance: number }[];
}

export function recentMessages(db: Db, chatId: string, limit: number): NormalizedMessage[] {
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.chat_id = ? ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`)
    .all(chatId, limit) as Row[];
  return rows.map(toMessage);
}

export function messagesAfter(db: Db, chatId: string, ts: number, limit: number): NormalizedMessage[] {
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.chat_id = ? AND m.ts > ? ORDER BY m.ts, m.rowid LIMIT ?`)
    .all(chatId, ts, limit) as Row[];
  return rows.map(toMessage);
}

// ---------- items ----------

function toItem(r: Row): Item {
  return {
    id: r.id, chatId: r.chat_id, sourceMessageId: r.source_message_id, kind: r.kind, summary: r.summary,
    status: r.status, openedAt: r.opened_at, closedAt: r.closed_at, closedBy: r.closed_by,
  };
}

export function insertItem(db: Db, i: Omit<Item, 'id' | 'closedAt' | 'closedBy' | 'status'>): number {
  const res = db
    .prepare(
      `INSERT INTO items (chat_id, source_message_id, kind, summary, opened_at) VALUES (?,?,?,?,?)`,
    )
    .run(i.chatId, i.sourceMessageId, i.kind, i.summary, i.openedAt);
  return Number(res.lastInsertRowid);
}

export function getItem(db: Db, id: number): Item | undefined {
  const r = db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Row | undefined;
  return r && toItem(r);
}

export function listItems(
  db: Db,
  f: { status?: Item['status']; chatIds?: string[]; kind?: ItemKind; since?: number; openedBefore?: number; openedAtOrBefore?: number } = {},
): Item[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.status) { where.push('status = ?'); args.push(f.status); }
  if (f.kind) { where.push('kind = ?'); args.push(f.kind); }
  if (f.since !== undefined) { where.push('opened_at >= ?'); args.push(f.since); }
  if (f.openedBefore !== undefined) { where.push('opened_at < ?'); args.push(f.openedBefore); }
  if (f.openedAtOrBefore !== undefined) { where.push('opened_at <= ?'); args.push(f.openedAtOrBefore); }
  if (f.chatIds) {
    if (f.chatIds.length === 0) return [];
    where.push(`chat_id IN (${f.chatIds.map(() => '?').join(',')})`);
    args.push(...f.chatIds);
  }
  const sql = `SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY opened_at, id`;
  return (db.prepare(sql).all(...args) as Row[]).map(toItem);
}

export function hasItemForMessage(db: Db, sourceMessageId: string, kind: ItemKind): boolean {
  return db.prepare('SELECT 1 FROM items WHERE source_message_id = ? AND kind = ?').get(sourceMessageId, kind) !== undefined;
}

export function closeItem(db: Db, id: number, closedBy: NonNullable<Item['closedBy']>, at: number): void {
  db.prepare(`UPDATE items SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?`).run(closedBy, at, id);
}

// ---------- expectations ----------

function toExpectation(r: Row): Expectation {
  return {
    id: r.id, chatId: r.chat_id, sourceMessageId: r.source_message_id, summary: r.summary,
    status: r.status, createdAt: r.created_at, closedAt: r.closed_at,
  };
}

export function insertExpectation(
  db: Db,
  e: { chatId: string; sourceMessageId: string; summary: string; createdAt: number },
): number {
  const res = db
    .prepare('INSERT INTO expectations (chat_id, source_message_id, summary, created_at) VALUES (?,?,?,?)')
    .run(e.chatId, e.sourceMessageId, e.summary, e.createdAt);
  return Number(res.lastInsertRowid);
}

export function listOpenExpectations(db: Db, chatId: string): Expectation[] {
  const rows = db
    .prepare(`SELECT * FROM expectations WHERE chat_id = ? AND status = 'open' ORDER BY created_at, id`)
    .all(chatId) as Row[];
  return rows.map(toExpectation);
}

export function closeExpectation(db: Db, id: number, at: number): void {
  db.prepare(`UPDATE expectations SET status = 'closed', closed_at = ? WHERE id = ?`).run(at, id);
}

// ---------- sent by agent ----------

export function recordSentByAgent(db: Db, id: string): void {
  db.prepare('INSERT OR IGNORE INTO sent_by_agent (message_id) VALUES (?)').run(id);
}

export function isSentByAgent(db: Db, id: string): boolean {
  return db.prepare('SELECT 1 FROM sent_by_agent WHERE message_id = ?').get(id) !== undefined;
}

// ---------- handled self-chat messages ----------

/** Marks a self-chat message as handled. False when it already was (a duplicate delivery). */
export function claimSelfChatMessage(db: Db, id: string): boolean {
  return db.prepare('INSERT OR IGNORE INTO handled_self_messages (message_id) VALUES (?)').run(id).changes > 0;
}

// ---------- digests ----------

export function insertDigest(db: Db, d: Omit<Digest, 'id'>): number {
  const res = db
    .prepare('INSERT INTO digests (sent_at, period_start, period_end, trial, content) VALUES (?,?,?,?,?)')
    .run(d.sentAt, d.periodStart, d.periodEnd, d.trial ? 1 : 0, d.content);
  return Number(res.lastInsertRowid);
}

function toDigest(r: Row): Digest {
  return {
    id: r.id, sentAt: r.sent_at, periodStart: r.period_start, periodEnd: r.period_end,
    trial: !!r.trial, content: r.content,
  };
}

export function lastDigest(db: Db): Digest | undefined {
  const r = db.prepare('SELECT * FROM digests ORDER BY sent_at DESC, id DESC LIMIT 1').get() as Row | undefined;
  return r && toDigest(r);
}

export function getDigest(db: Db, id: number): Digest | undefined {
  const r = db.prepare('SELECT * FROM digests WHERE id = ?').get(id) as Row | undefined;
  return r && toDigest(r);
}

export function insertDigestEntries(db: Db, digestId: number, entries: DigestEntry[]): void {
  const ins = db.prepare(
    'INSERT OR REPLACE INTO digest_entries (digest_id, n, item_id, message_id, chat_id, line) VALUES (?,?,?,?,?,?)',
  );
  db.transaction(() => {
    for (const e of entries) ins.run(digestId, e.n, e.itemId, e.messageId, e.chatId, e.line);
  })();
}

/** Stores a digest and its numbered entries together (all or nothing); returns the digest id. */
export function insertDigestWithEntries(db: Db, d: Omit<Digest, 'id'>, entries: DigestEntry[]): number {
  return db.transaction(() => {
    const id = insertDigest(db, d);
    insertDigestEntries(db, id, entries);
    return id;
  })();
}

/** Removes a digest that never reached the owner, with its entries and chunk ids. */
export function deleteDigest(db: Db, id: number): void {
  db.transaction(() => {
    db.prepare('DELETE FROM digest_entries WHERE digest_id = ?').run(id);
    db.prepare('DELETE FROM digest_messages WHERE digest_id = ?').run(id);
    db.prepare('DELETE FROM digests WHERE id = ?').run(id);
  })();
}

export function digestEntries(db: Db, digestId: number): DigestEntry[] {
  const rows = db.prepare('SELECT * FROM digest_entries WHERE digest_id = ? ORDER BY n').all(digestId) as Row[];
  return rows.map((r) => ({ n: r.n, itemId: r.item_id, messageId: r.message_id, chatId: r.chat_id, line: r.line }));
}

/** Remembers that a sent WhatsApp message id is a chunk of the given digest (for quoted replies). */
export function recordDigestMessage(db: Db, messageId: string, digestId: number): void {
  db.prepare('INSERT OR REPLACE INTO digest_messages (message_id, digest_id) VALUES (?,?)').run(messageId, digestId);
}

export function digestIdForMessage(db: Db, messageId: string): number | undefined {
  const r = db.prepare('SELECT digest_id FROM digest_messages WHERE message_id = ?').get(messageId) as Row | undefined;
  return r?.digest_id;
}

export function markItemStale(db: Db, id: number, at: number): void {
  db.prepare(`UPDATE items SET status = 'stale', closed_by = 'auto_expire', closed_at = ? WHERE id = ? AND status = 'open'`).run(at, id);
}

/**
 * Incoming (not from_me) messages with start <= ts <= end, newest first, leaving out `excludeChatIds`
 * (e.g. muted chats). Filtering happens before the LIMIT so excluded rows never crowd others out.
 */
export function messagesBetween(
  db: Db, start: number, end: number, limit: number, opts: { excludeChatIds?: readonly string[] } = {},
): NormalizedMessage[] {
  const ex = [...new Set(opts.excludeChatIds ?? [])];
  const exClause = ex.length ? ` AND m.chat_id NOT IN (${ex.map(() => '?').join(',')})` : '';
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.ts >= ? AND m.ts <= ? AND m.from_me = 0${exClause} ORDER BY m.ts DESC, m.rowid DESC LIMIT ?`)
    .all(start, end, ...ex, limit) as Row[];
  return rows.map(toMessage);
}

/** Incoming messages received at or after `since` (for the daily heartbeat). */
export function countMessagesSince(db: Db, since: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE from_me = 0 AND ts >= ?').get(since) as { n: number }).n;
}

/** Missed-call records (media_type 'call') in a time range, oldest first. */
export function listCalls(db: Db, start: number, end: number, limit = 200): NormalizedMessage[] {
  const rows = db
    .prepare(`${MESSAGE_SELECT} WHERE m.media_type = 'call' AND m.from_me = 0 AND m.ts >= ? AND m.ts <= ? ORDER BY m.ts LIMIT ?`)
    .all(start, end, limit) as Row[];
  return rows.map(toMessage);
}

// ---------- pending actions & undo log ----------

function insertJsonRow(db: Db, table: 'pending_actions' | 'undo_log', at: number, payload: unknown): number {
  return Number(db.prepare(`INSERT INTO ${table} (created_at, payload_json) VALUES (?,?)`).run(at, JSON.stringify(payload)).lastInsertRowid);
}
export interface JsonRow<T> { id: number; createdAt: number; payload: T }
function latestJsonRow<T>(db: Db, table: 'pending_actions' | 'undo_log', since?: number): JsonRow<T> | undefined {
  const r = db.prepare(
    `SELECT * FROM ${table} ${since !== undefined ? 'WHERE created_at >= ?' : ''} ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(...(since !== undefined ? [since] : [])) as Row | undefined;
  return r ? { id: r.id, createdAt: r.created_at, payload: JSON.parse(r.payload_json) as T } : undefined;
}

export const insertPendingAction = (db: Db, at: number, payload: unknown): number => insertJsonRow(db, 'pending_actions', at, payload);
export const latestPendingAction = <T>(db: Db, since?: number): JsonRow<T> | undefined => latestJsonRow<T>(db, 'pending_actions', since);
export function clearPendingActions(db: Db): void { db.prepare('DELETE FROM pending_actions').run(); }
/** Replaces a pending action's payload, keeping its id and time. */
export function updatePendingAction(db: Db, id: number, payload: unknown): void {
  db.prepare('UPDATE pending_actions SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), id);
}

export const insertUndo = (db: Db, at: number, payload: unknown): number => insertJsonRow(db, 'undo_log', at, payload);
export const latestUndo = <T>(db: Db, since?: number): JsonRow<T> | undefined => latestJsonRow<T>(db, 'undo_log', since);
export function deleteUndo(db: Db, id: number): void { db.prepare('DELETE FROM undo_log WHERE id = ?').run(id); }

export function setItemKind(db: Db, id: number, kind: ItemKind): void {
  db.prepare('UPDATE items SET kind = ? WHERE id = ?').run(kind, id);
}

export function reopenItem(db: Db, id: number): void {
  db.prepare(`UPDATE items SET status = 'open', closed_by = NULL, closed_at = NULL WHERE id = ?`).run(id);
}

/**
 * Makes the chats table match the profile's tracked groups exactly: each listed group is upserted and
 * tracked with its client/purpose; any other tracked chat is untracked and its client/purpose cleared.
 */
export function reconcileTrackedChats(db: Db, groups: readonly { jid: string; name: string; client: string; purpose: string }[]): void {
  db.transaction(() => {
    const set = db.prepare('UPDATE chats SET tracked = 1, client = ?, purpose = ? WHERE id = ?');
    for (const g of groups) {
      upsertChat(db, { id: g.jid, type: 'group', name: g.name || null });
      set.run(g.client, g.purpose, g.jid);
    }
    const keep = groups.map((g) => g.jid);
    db.prepare(
      `UPDATE chats SET tracked = 0, client = NULL, purpose = NULL
       WHERE (tracked = 1 OR client IS NOT NULL OR purpose IS NOT NULL)${keep.length ? ` AND id NOT IN (${keep.map(() => '?').join(',')})` : ''}`,
    ).run(...keep);
  })();
}

/** Exact restore of a chat's tracking columns (unlike setChatTracking, can set NULLs). */
export function restoreChatTracking(db: Db, id: string, s: { tracked: number; client: string | null; purpose: string | null }): void {
  db.prepare('UPDATE chats SET tracked = ?, client = ?, purpose = ? WHERE id = ?').run(s.tracked, s.client, s.purpose, id);
}

// ---------- intent matching ----------

/** Cached embeddings of intent example texts, keyed by (embed model, sha1 of the text). */
export function getIntentVectors(db: Db, model: string, hashes: readonly string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  const CHUNK = 500;
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const part = hashes.slice(i, i + CHUNK);
    const rows = db
      .prepare(`SELECT text_hash, vector FROM intent_vectors WHERE model = ? AND text_hash IN (${part.map(() => '?').join(',')})`)
      .all(model, ...part) as { text_hash: string; vector: Buffer }[];
    for (const r of rows) {
      const b = r.vector;
      out.set(r.text_hash, new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
    }
  }
  return out;
}

export function putIntentVectors(db: Db, model: string, rows: readonly { hash: string; vector: Float32Array }[]): void {
  const ins = db.prepare('INSERT OR REPLACE INTO intent_vectors (model, text_hash, vector) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const r of rows) ins.run(model, r.hash, Buffer.from(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength));
  })();
}

export const INTENT_EXAMPLES_CAP = 500;

export interface IntentExample { id: number; intent: string; text: string; createdAt: number }

/**
 * Stores a learned example phrasing; only the newest 500 are kept. The same (intent, text) again only
 * refreshes its created_at.
 */
export function addIntentExample(db: Db, intent: string, text: string, at: number): number {
  return db.transaction(() => {
    const existing = db.prepare('SELECT id FROM intent_examples WHERE intent = ? AND text = ? ORDER BY id LIMIT 1').get(intent, text) as Row | undefined;
    let id: number;
    if (existing) {
      id = existing.id as number;
      db.prepare('UPDATE intent_examples SET created_at = ? WHERE id = ?').run(at, id);
    } else {
      id = Number(db.prepare('INSERT INTO intent_examples (intent, text, created_at) VALUES (?, ?, ?)').run(intent, text, at).lastInsertRowid);
    }
    db.prepare(
      `DELETE FROM intent_examples WHERE id NOT IN
         (SELECT id FROM intent_examples ORDER BY created_at DESC, id DESC LIMIT ?)`,
    ).run(INTENT_EXAMPLES_CAP);
    return id;
  })();
}

export function listIntentExamples(db: Db): IntentExample[] {
  const rows = db.prepare('SELECT id, intent, text, created_at FROM intent_examples ORDER BY created_at, id').all() as Row[];
  return rows.map((r) => ({ id: r.id, intent: r.intent, text: r.text, createdAt: r.created_at }));
}

export type ContactRow = ContactInfo & { updatedAt: number };

const isStorableContactId = (id: string): boolean =>
  id !== '' && !id.endsWith('@g.us') && !id.endsWith('@broadcast') && !id.endsWith('@newsletter');

/** Merges contacts by id: only non-empty values overwrite, nothing is ever cleared. Groups/broadcast/newsletter are skipped. */
export function upsertContacts(db: Db, rows: readonly ContactInfo[], at: number): void {
  const stmt = db.prepare(
    `INSERT INTO contacts (id, phone_jid, lid, saved_name, push_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       phone_jid = COALESCE(NULLIF(excluded.phone_jid, ''), phone_jid),
       lid = COALESCE(NULLIF(excluded.lid, ''), lid),
       saved_name = COALESCE(NULLIF(excluded.saved_name, ''), saved_name),
       push_name = COALESCE(NULLIF(excluded.push_name, ''), push_name),
       updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const r of rows) {
      const id = r.id ? bareJid(r.id) : '';
      if (!isStorableContactId(id)) continue;
      stmt.run(id, r.phoneJid ? bareJid(r.phoneJid) : null, r.lid ? bareJid(r.lid) : null, r.savedName || null, r.pushName || null, at);
    }
  })();
}

export function listContactRows(db: Db): ContactRow[] {
  const rows = db.prepare('SELECT id, phone_jid, lid, saved_name, push_name, updated_at FROM contacts ORDER BY id').all() as Row[];
  return rows.map((r) => ({
    id: r.id, phoneJid: r.phone_jid, lid: r.lid, savedName: r.saved_name, pushName: r.push_name, updatedAt: r.updated_at,
  }));
}

/**
 * The ids each incoming (not fromMe) message since `since` (ms) is keyed by: its sender JID and its individual chat
 * id, one row per (message, id). `key` is the message id, so a person known by several ids
 * can count each message once.
 */
export function contactMessageKeys(db: Db, since: number): { key: string; id: string }[] {
  const rows = db.prepare(
    `SELECT id AS key, sender_jid AS id FROM messages WHERE from_me = 0 AND ts >= ? AND sender_jid NOT LIKE '%@g.us'
     UNION
     SELECT id AS key, chat_id AS id FROM messages WHERE from_me = 0 AND ts >= ? AND chat_id NOT LIKE '%@g.us'`,
  ).all(since, since) as { key: string; id: string }[];
  return rows.map((r) => ({ key: r.key, id: r.id }));
}

/** Incoming (not fromMe) message counts since `since` (ms), per sender JID and per individual chat id. Groups never appear as ids. */
export function contactActivity(db: Db, since: number): { id: string; count: number }[] {
  // UNION (not ALL) so a message whose sender and chat are the same id counts once for it.
  const rows = db.prepare(
    `SELECT id, COUNT(*) AS count FROM (
       SELECT id AS mid, sender_jid AS id FROM messages WHERE from_me = 0 AND ts >= ? AND sender_jid NOT LIKE '%@g.us'
       UNION
       SELECT id AS mid, chat_id AS id FROM messages WHERE from_me = 0 AND ts >= ? AND chat_id NOT LIKE '%@g.us'
     ) GROUP BY id ORDER BY count DESC, id`,
  ).all(since, since) as Row[];
  return rows.map((r) => ({ id: r.id, count: r.count }));
}
