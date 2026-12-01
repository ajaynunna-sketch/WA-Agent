import type { proto } from '@whiskeysockets/baileys';
import { bareJid, normalize, type MessageSource, type WaEvent } from '../ingest/normalize.js';

/** The owner's identities: phone JID (always) and LID (when WhatsApp gave us one), device suffixes stripped. */
export interface OwnIds { jid: string; lid: string | null }

export function ownIdsFrom(user: { id: string; lid?: string | null }): OwnIds {
  return { jid: bareJid(user.id), lid: user.lid ? bareJid(user.lid) : null };
}

const idList = (own: OwnIds): string[] => (own.lid ? [own.jid, own.lid] : [own.jid]);

/** True when the chat is the owner's own "message yourself" chat, addressed by phone JID or LID. */
export function isSelfChat(chatId: string, own: OwnIds): boolean {
  const c = bareJid(chatId);
  return c === own.jid || (own.lid !== null && c === own.lid);
}

/** Cached group subjects, filled from groupFetchAllParticipating and refreshed on groups.update. */
export class GroupNames {
  private names = new Map<string, string>();

  setAll(all: Record<string, { subject?: string | null }>): void {
    for (const [id, g] of Object.entries(all)) this.set(id, g.subject);
  }

  set(id: string, subject: string | null | undefined): void {
    if (subject) this.names.set(id, subject);
  }

  update(updates: { id?: string | null; subject?: string | null }[]): void {
    for (const u of updates) if (u.id) this.set(u.id, u.subject);
  }

  has(id: string): boolean { return this.names.has(id); }

  get(id: string): string | null { return this.names.get(id) ?? null; }
}

function convert(
  raws: proto.IWebMessageInfo[], own: OwnIds, names: GroupNames, source: MessageSource, skipIds?: ReadonlySet<string>,
): WaEvent[] {
  const isHistory = source !== 'live';
  const ids = idList(own);
  const out: WaEvent[] = [];
  for (const raw of raws) {
    if (raw.key?.id && skipIds?.has(raw.key.id)) continue; // echo of a message the agent just sent
    const e = normalize(raw, ids, isHistory);
    if (e.kind === 'ignore') continue;
    if (e.kind === 'message') {
      if (e.msg.chatType === 'group') e.msg.chatName = names.get(e.msg.chatId);
      out.push({ ...e, source });
      continue;
    }
    out.push(e);
  }
  return out;
}

/**
 * `messages.upsert`: `append` covers synced messages and offline-queue deliveries after a reconnect;
 * they count as history for the pipeline but carry source `offline` so the app can still answer
 * recent self-chat commands typed while it was down.
 */
export function handleUpsert(
  ev: { type: string; messages: proto.IWebMessageInfo[] }, own: OwnIds, names: GroupNames, skipIds?: ReadonlySet<string>,
): WaEvent[] {
  return convert(ev.messages, own, names, ev.type === 'append' ? 'offline' : 'live', skipIds);
}

/** `messaging-history.set`: everything is history; group names in the synced chats seed the cache. */
export function handleHistorySet(
  ev: { chats?: { id?: string | null; name?: string | null }[]; messages: proto.IWebMessageInfo[] }, own: OwnIds, names: GroupNames,
): WaEvent[] {
  for (const c of ev.chats ?? []) if (c.id?.endsWith('@g.us') && !names.has(c.id)) names.set(c.id, c.name);
  return convert(ev.messages, own, names, 'history');
}
