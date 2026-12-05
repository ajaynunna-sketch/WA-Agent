import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';

export type Db = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('individual','group')),
    name TEXT,
    tracked INTEGER NOT NULL DEFAULT 0,
    client TEXT,
    purpose TEXT,
    label TEXT
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    sender_jid TEXT NOT NULL,
    sender_name TEXT,
    from_me INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    text TEXT,
    media_type TEXT,
    media_caption TEXT,
    quoted_id TEXT,
    mentions_owner INTEGER NOT NULL DEFAULT 0,
    is_history INTEGER NOT NULL DEFAULT 0,
    classify_status TEXT NOT NULL DEFAULT 'none'
      CHECK (classify_status IN ('none','pending','done','skipped'))
  );
  CREATE INDEX idx_messages_chat_ts ON messages (chat_id, ts);
  CREATE INDEX idx_messages_classify ON messages (classify_status, ts);
  CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('request','lead','expected_reply')),
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','stale')),
    opened_at INTEGER NOT NULL,
    closed_at INTEGER,
    closed_by TEXT CHECK (closed_by IN ('owner_reply','team_reply','command','auto_expire'))
  );
  CREATE INDEX idx_items_status ON items (status, chat_id);
  CREATE INDEX idx_items_source ON items (source_message_id);
  CREATE TABLE expectations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    created_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX idx_expectations_chat ON expectations (chat_id, status);
  CREATE TABLE digests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sent_at INTEGER NOT NULL,
    period_start INTEGER NOT NULL,
    period_end INTEGER NOT NULL,
    trial INTEGER NOT NULL,
    content TEXT NOT NULL
  );
  CREATE TABLE sent_by_agent (message_id TEXT PRIMARY KEY);
  CREATE TABLE pending_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE undo_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE vec_messages USING vec0(embedding float[768]);
  `,
  `
  ALTER TABLE messages ADD COLUMN embed_status TEXT NOT NULL DEFAULT 'none'
    CHECK (embed_status IN ('none','pending','done'));
  CREATE INDEX idx_messages_embed ON messages (embed_status, ts);
  `,
  `
  CREATE TABLE handled_self_messages (message_id TEXT PRIMARY KEY);
  `,
  `
  ALTER TABLE chats ADD COLUMN phone_jid TEXT;
  `,
  `
  CREATE TABLE digest_messages (message_id TEXT PRIMARY KEY, digest_id INTEGER NOT NULL);
  CREATE TABLE digest_entries (
    digest_id INTEGER NOT NULL,
    n INTEGER NOT NULL,
    item_id INTEGER,
    message_id TEXT,
    chat_id TEXT NOT NULL,
    line TEXT NOT NULL,
    PRIMARY KEY (digest_id, n)
  );
  `,
  `
  CREATE TABLE intent_vectors (
    model TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    vector BLOB NOT NULL,
    PRIMARY KEY (model, text_hash)
  );
  CREATE TABLE intent_examples (
    id INTEGER PRIMARY KEY,
    intent TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE contacts (
    id TEXT PRIMARY KEY,
    phone_jid TEXT,
    lid TEXT,
    saved_name TEXT,
    push_name TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_contacts_phone ON contacts(phone_jid);
  CREATE INDEX idx_contacts_lid ON contacts(lid);
  `,
];

export function openDb(path: string): Db {
  const db = new Database(path);
  sqliteVec.load(db);
  db.pragma('journal_mode = WAL');
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}
