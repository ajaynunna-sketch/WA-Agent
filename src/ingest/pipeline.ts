import type { Db } from '../db/schema.js';
import type { Config } from '../config.js';
import type { LlmClient, NormalizedMessage, Priority } from '../types.js';
import type { Profile } from '../profile/profile.js';
import type { WaEvent } from './normalize.js';
import { shouldClassify } from './prefilter.js';
import { GroupBatcher } from './batcher.js';
import { classifyBatch, isTeam } from '../items/classify.js';
import { classifyOwnMessage } from '../items/close.js';
import {
  deleteMessage, getChat, getMessage, insertEmbedding, listPendingClassification, listPendingEmbeddings,
  setClassifyStatus, setEmbedStatus, updateMessageText, upsertChat, upsertContacts, upsertMessage,
} from '../db/repo.js';

export interface PipelineDeps {
  db: Db;
  llm: LlmClient;
  profile: () => Profile;
  cfg: Config;
  batcher?: GroupBatcher;
  now?: () => number;
}

const DAY_MS = 86_400_000;
const RETRY_LIMIT = 50;

type Route = 'own' | 'single' | 'batch' | 'skip';

/** History (synced or offline-queue) work runs below live classification in the LLM queue. */
const priorityOf = (msgs: NormalizedMessage[]): 'classify' | 'backfill' =>
  msgs.every((m) => m.isHistory) ? 'backfill' : 'classify';

export function createPipeline(deps: PipelineDeps): {
  handle(e: WaEvent): Promise<void>;
  retryPending(): Promise<number>;
} {
  const { db, llm, cfg } = deps;
  const now = deps.now ?? Date.now;
  const log = (msg: string, err: unknown): void => console.error(`[pipeline] ${msg}`, err);

  async function embed(m: { id: string; text: string | null; mediaCaption: string | null }, priority: Priority): Promise<boolean> {
    const text = m.text ?? m.mediaCaption;
    if (!text) return false;
    try {
      const [vec] = await llm.embed([text], priority);
      if (!vec) throw new Error('empty embedding response');
      insertEmbedding(db, m.id, vec);
      setEmbedStatus(db, m.id, 'done');
      return true;
    } catch (err) {
      log(`embedding failed for ${m.id}`, err);
      setEmbedStatus(db, m.id, 'pending');
      return false;
    }
  }

  function route(m: NormalizedMessage): Route {
    const profile = deps.profile();
    if (profile.muted.includes(m.chatId) || (m.chatPhoneJid && profile.muted.includes(m.chatPhoneJid))) return 'skip';
    if (!shouldClassify(m)) return 'skip';
    if (m.isHistory && m.ts < now() - cfg.backfillDays * DAY_MS) return 'skip';
    if (m.fromMe || isTeam(profile, m.senderJid)) return 'own';
    if (m.chatType === 'individual') return 'single';
    if (getChat(db, m.chatId)?.tracked === 1) return 'batch';
    return m.mentionsOwner ? 'single' : 'skip';
  }

  async function classifyOne(m: NormalizedMessage, kind: 'own' | 'single'): Promise<void> {
    const d = { db, llm, profile: deps.profile() };
    const priority = priorityOf([m]);
    if (kind === 'own') {
      await classifyOwnMessage(d, m, priority);
      setClassifyStatus(db, m.id, 'done');
    } else {
      await classifyBatch(d, [m], priority);
    }
  }

  async function flushGroup(chatId: string, held: NormalizedMessage[]): Promise<void> {
    // Re-read: drop deleted messages, use current (possibly edited) text.
    const msgs = held.map((m) => getMessage(db, m.id)).filter((m): m is NormalizedMessage => m !== undefined);
    if (msgs.length === 0) return;
    try {
      await classifyBatch({ db, llm, profile: deps.profile() }, msgs, priorityOf(msgs));
    } catch (err) {
      log(`batch classification failed for ${chatId}`, err);
      for (const m of msgs) setClassifyStatus(db, m.id, 'pending');
    }
  }

  const batcher: GroupBatcher = deps.batcher ?? new GroupBatcher(cfg.groupBatchMs, flushGroup, undefined, log);

  async function handleMessage(m: NormalizedMessage): Promise<void> {
    upsertChat(db, { id: m.chatId, type: m.chatType, name: m.chatName, phoneJid: m.chatPhoneJid ?? null });
    if (!upsertMessage(db, m)) return; // duplicate
    if (!m.fromMe && m.senderName && m.chatType !== 'group' && m.senderJid) {
      upsertContacts(db, [{ id: m.senderJid, phoneJid: null, lid: null, savedName: null, pushName: m.senderName }], now());
    }
    const r = route(m);
    await embed(m, m.isHistory ? 'backfill' : 'classify');
    if (r === 'skip') { setClassifyStatus(db, m.id, 'skipped'); return; }
    if (r === 'batch') {
      setClassifyStatus(db, m.id, 'pending'); // survives a restart; retryPending skips ids still held in the batcher
      batcher.add(m);
      return;
    }
    try {
      await classifyOne(m, r);
    } catch (err) {
      log(`classification failed for ${m.id}`, err);
      setClassifyStatus(db, m.id, 'pending');
    }
  }

  async function handle(e: WaEvent): Promise<void> {
    switch (e.kind) {
      case 'message': return handleMessage(e.msg);
      case 'contacts': upsertContacts(db, e.contacts, now()); return;
      case 'delete': deleteMessage(db, e.id); return;
      case 'edit': {
        const m = getMessage(db, e.id);
        if (!m) return;
        updateMessageText(db, e.id, e.text);
        await embed({ id: e.id, text: e.text, mediaCaption: null }, 'classify');
        return;
      }
      default: return;
    }
  }

  async function retryPending(): Promise<number> {
    let done = 0;
    for (const m of listPendingEmbeddings(db, RETRY_LIMIT)) {
      if (await embed(m, m.isHistory ? 'backfill' : 'classify')) done++;
    }
    const groups = new Map<string, NormalizedMessage[]>();
    for (const m of listPendingClassification(db, RETRY_LIMIT)) {
      if (batcher.has(m.id)) continue;
      const r = route(m);
      if (r === 'skip') { setClassifyStatus(db, m.id, 'skipped'); done++; continue; }
      if (r === 'batch') {
        const g = groups.get(m.chatId);
        if (g) g.push(m); else groups.set(m.chatId, [m]);
        continue;
      }
      try {
        await classifyOne(m, r === 'own' ? 'own' : 'single');
        done++;
      } catch (err) {
        log(`retry classification failed for ${m.id}`, err);
      }
    }
    for (const [chatId, msgs] of groups) {
      try {
        await classifyBatch({ db, llm, profile: deps.profile() }, msgs, priorityOf(msgs));
        done += msgs.length;
      } catch (err) {
        log(`retry batch classification failed for ${chatId}`, err);
      }
    }
    return done;
  }

  return { handle, retryPending };
}
