import type { proto, WAMessageKey } from '@whiskeysockets/baileys';
import type { ContactInfo, MediaType, NormalizedMessage } from '../types.js';

export type MessageSource = 'live' | 'offline' | 'history';

export type WaEvent =
  /**
   * `source` (set by the WhatsApp adapter): `live` = upsert notify, `offline` = upsert append (also
   * offline-queue deliveries after a reconnect), `history` = messaging-history.set. `msg.isHistory`
   * is true for both `offline` and `history`, which is what the pipeline wants.
   */
  | { kind: 'message'; msg: NormalizedMessage; source?: MessageSource }
  | { kind: 'delete'; id: string }
  | { kind: 'edit'; id: string; text: string }
  | { kind: 'contacts'; contacts: ContactInfo[] }
  | { kind: 'ignore' };

const REVOKE = 0;
const MESSAGE_EDIT = 14;
const IGNORE: WaEvent = { kind: 'ignore' };
/** WAMessageStubType CALL_MISSED_VOICE / _VIDEO / _GROUP_VOICE / _GROUP_VIDEO. */
const MISSED_CALL_TEXT: Record<number, string> = {
  40: '📞 Missed voice call', 41: '📞 Missed video call',
  45: '📞 Missed group voice call', 46: '📞 Missed group video call',
};

/** Strip the device suffix: `91xxx:5@s.whatsapp.net` -> `91xxx@s.whatsapp.net`. */
export function bareJid(jid: string): string {
  return jid.replace(/:\d+(?=@)/, '');
}

function toSeconds(t: unknown): number {
  if (t == null) return Math.floor(Date.now() / 1000);
  if (typeof t === 'number') return t;
  if (t && typeof t === 'object') {
    const o = t as { toNumber?: () => number; low?: number; high?: number };
    if (typeof o.toNumber === 'function') return o.toNumber();
    if (typeof o.low === 'number') return (o.high ?? 0) * 4294967296 + (o.low >>> 0);
  }
  return 0;
}

function unwrap(m: proto.IMessage | null | undefined): proto.IMessage | null {
  let cur = m ?? null;
  for (let i = 0; i < 6 && cur; i++) {
    const inner =
      cur.ephemeralMessage?.message ?? cur.viewOnceMessage?.message ?? cur.viewOnceMessageV2?.message ??
      cur.viewOnceMessageV2Extension?.message ?? cur.documentWithCaptionMessage?.message ??
      cur.editedMessage?.message;
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

function ctxOf(m: proto.IMessage): proto.IContextInfo | null {
  return (
    m.extendedTextMessage?.contextInfo ?? m.imageMessage?.contextInfo ?? m.videoMessage?.contextInfo ??
    m.documentMessage?.contextInfo ?? m.audioMessage?.contextInfo ?? m.stickerMessage?.contextInfo ?? null
  );
}

const QUOTED_MAX = 4000;

function quotedTextOf(ctx: proto.IContextInfo | null): string | null {
  const q = ctx?.quotedMessage ? unwrap(ctx.quotedMessage) : null;
  if (!q) return null;
  const t =
    q.conversation || q.extendedTextMessage?.text || q.imageMessage?.caption || q.videoMessage?.caption ||
    q.documentMessage?.caption || null;
  return t ? t.slice(0, QUOTED_MAX) : null;
}

/**
 * `ownJid` may be a single id or several (phone JID first, then e.g. the LID). The first one is used
 * as the sender of the owner's own messages; all of them count for mention detection.
 */
export function normalize(raw: proto.IWebMessageInfo, ownJid: string | readonly string[], isHistory: boolean): WaEvent {
  const key = raw.key;
  const id = key?.id;
  const chatId = key?.remoteJid;
  if (!key || !id || !chatId || chatId === 'status@broadcast') return IGNORE;
  const callText = raw.message ? undefined : MISSED_CALL_TEXT[raw.messageStubType ?? -1];
  if (callText) {
    // Baileys turns an unanswered call into a key-only stub message (Socket/messages-recv.js 'call' handler).
    const isGroup = chatId.endsWith('@g.us');
    const alt = (key as WAMessageKey).remoteJidAlt;
    const altPn = alt && !bareJid(alt).endsWith('@lid') ? bareJid(alt) : null;
    const callPhone = !isGroup && bareJid(chatId).endsWith('@lid') ? altPn : null;
    const sender = callPhone ?? bareJid(isGroup ? key.participant ?? chatId : chatId);
    return {
      kind: 'message',
      msg: {
        id, chatId, chatType: isGroup ? 'group' : 'individual', chatName: null,
        senderJid: sender, senderName: raw.pushName ?? null, fromMe: !!key.fromMe,
        ts: toSeconds(raw.messageTimestamp) * 1000,
        text: callText, mediaType: 'call', mediaCaption: null,
        quotedId: null, mentionsOwner: false, isHistory,
        ...(callPhone ? { chatPhoneJid: callPhone } : {}),
      },
    };
  }
  const m = unwrap(raw.message);
  if (!m) return IGNORE;

  if (m.reactionMessage) return IGNORE;
  if (m.protocolMessage) {
    const p = m.protocolMessage;
    if (p.type === REVOKE && p.key?.id) return { kind: 'delete', id: p.key.id };
    if (p.type === MESSAGE_EDIT && p.key?.id) {
      const em = unwrap(p.editedMessage);
      const text = em?.conversation ?? em?.extendedTextMessage?.text ?? null;
      return text ? { kind: 'edit', id: p.key.id, text } : IGNORE;
    }
    return IGNORE;
  }

  let text: string | null = null;
  let mediaType: MediaType = null;
  let mediaCaption: string | null = null;
  if (m.conversation) text = m.conversation;
  else if (m.extendedTextMessage) text = m.extendedTextMessage.text ?? null;
  else if (m.imageMessage) { mediaType = 'image'; mediaCaption = m.imageMessage.caption || null; }
  else if (m.videoMessage) { mediaType = 'video'; mediaCaption = m.videoMessage.caption || null; }
  else if (m.documentMessage) { mediaType = 'document'; mediaCaption = m.documentMessage.caption || null; }
  else if (m.audioMessage) mediaType = 'audio';
  else if (m.stickerMessage) mediaType = 'sticker';
  else return IGNORE;

  const ownIds = (typeof ownJid === 'string' ? [ownJid] : ownJid).map(bareJid);
  const own = ownIds[0] ?? '';
  const isOwn = (j: string): boolean => ownIds.includes(bareJid(j));
  const fromMe = !!key.fromMe;
  const isGroup = chatId.endsWith('@g.us');
  // WhatsApp may address people by LID (`…@lid`); Baileys 7 then gives the phone JID as
  // key.participantAlt (groups) / key.remoteJidAlt (individual chats) — both are the *sender's*
  // alternate id (Utils/decode-wa-message.js decodeMessageNode). Prefer the phone JID for the sender
  // so profile labels (team, client, …) match. The chat id stays as Baileys keys it.
  const k = key as WAMessageKey;
  const isLid = (j: string | null | undefined): boolean => !!j && bareJid(j).endsWith('@lid');
  const pn = (j: string | null | undefined): string | null => (j && !isLid(j) ? bareJid(j) : null);
  const chatPhoneJid = !isGroup && isLid(chatId) && !fromMe ? pn(k.remoteJidAlt) : null;
  let senderJid: string;
  if (fromMe) senderJid = own;
  else if (isGroup) {
    const participant = key.participant ?? chatId;
    senderJid = (isLid(participant) ? pn(k.participantAlt) : null) ?? bareJid(participant);
  } else senderJid = chatPhoneJid ?? bareJid(chatId);
  const ctx = ctxOf(m);
  const mentionsOwner =
    (ctx?.mentionedJid ?? []).some(isOwn) ||
    (!!ctx?.participant && isOwn(ctx.participant));

  return {
    kind: 'message',
    msg: {
      id, chatId, chatType: isGroup ? 'group' : 'individual', chatName: null,
      senderJid, senderName: raw.pushName ?? null, fromMe,
      ts: toSeconds(raw.messageTimestamp) * 1000,
      text, mediaType, mediaCaption,
      quotedId: ctx?.stanzaId ?? null, mentionsOwner, isHistory,
      ...(ctx?.quotedMessage ? { quotedText: quotedTextOf(ctx) } : {}),
      ...(chatPhoneJid ? { chatPhoneJid } : {}),
    },
  };
}
