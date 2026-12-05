import type { proto } from '@whiskeysockets/baileys';
import { bareJid, normalize, type MessageSource, type WaEvent } from '../ingest/normalize.js';
import type { ContactInfo } from '../types.js';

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

interface RawContact {
  id?: string | null; lid?: string | null; phoneNumber?: string | null; name?: string | null; notify?: string | null;
}

const isIndividualJid = (j: string): boolean => j.endsWith('@s.whatsapp.net') || j.endsWith('@lid');

/** Baileys contacts to ContactInfo: bare JIDs, `name` is the saved name, `notify` their own name. Drops the owner, groups, broadcast and newsletters. */
export function contactsFrom(list: readonly RawContact[], own: OwnIds): ContactInfo[] {
  const mine = new Set(idList(own));
  const out: ContactInfo[] = [];
  for (const c of list) {
    if (!c.id) continue;
    const id = bareJid(c.id);
    if (!isIndividualJid(id)) continue;
    const phoneJid = id.endsWith('@lid') ? (c.phoneNumber ? bareJid(c.phoneNumber) : null) : id;
    const lid = id.endsWith('@lid') ? id : (c.lid ? bareJid(c.lid) : null);
    if (mine.has(id) || (phoneJid && mine.has(phoneJid)) || (lid && mine.has(lid))) continue;
    out.push({
      id, phoneJid: phoneJid && phoneJid.endsWith('@s.whatsapp.net') ? phoneJid : null, lid,
      savedName: c.name || null, pushName: c.notify || null,
    });
  }
  return out;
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
  ev: { chats?: { id?: string | null; name?: string | null }[]; contacts?: RawContact[]; messages: proto.IWebMessageInfo[] },
  own: OwnIds, names: GroupNames,
): WaEvent[] {
  for (const c of ev.chats ?? []) if (c.id?.endsWith('@g.us') && !names.has(c.id)) names.set(c.id, c.name);
  // Names on individual chats and in the contact list are the owner's saved names.
  const chatContacts = (ev.chats ?? []).filter((c) => c.name && c.id && isIndividualJid(bareJid(c.id)));
  const contacts = contactsFrom([...(ev.contacts ?? []), ...chatContacts], own);
  const out = convert(ev.messages, own, names, 'history');
  return contacts.length ? [{ kind: 'contacts', contacts }, ...out] : out;
}
