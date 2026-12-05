export type Priority = 'ask' | 'digest' | 'classify' | 'backfill';
/** 'call' marks a missed-call record (WhatsApp sends these as message stubs). */
export type MediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'call' | null;
export interface NormalizedMessage {
  id: string; chatId: string; chatType: 'individual' | 'group'; chatName: string | null;
  senderJid: string; senderName: string | null; fromMe: boolean; ts: number; // unix ms
  text: string | null; mediaType: MediaType; mediaCaption: string | null;
  quotedId: string | null; mentionsOwner: boolean; isHistory: boolean;
  /** For an individual chat addressed by LID (`…@lid`): the contact's phone JID, when WhatsApp gave it. */
  chatPhoneJid?: string | null;
  /** Text of the message this one quotes (`contextInfo.quotedMessage`), cut to 4000 chars. */
  quotedText?: string | null;
}
export type ItemKind = 'request' | 'lead' | 'expected_reply';
export interface Item { id: number; chatId: string; sourceMessageId: string; kind: ItemKind;
  summary: string; status: 'open' | 'closed' | 'stale'; openedAt: number; closedAt: number | null;
  closedBy: 'owner_reply' | 'team_reply' | 'command' | 'auto_expire' | null; }
export type LlmSize = 'small' | 'large' | 'understand';
export interface LlmClient {
  json<T>(o: { system: string; user: string; schema: import('zod').ZodType<T>; priority: Priority; size: LlmSize }): Promise<T>;
  text(o: { system: string; user: string; priority: Priority; size: LlmSize }): Promise<string>;
  embed(texts: string[], priority: Priority): Promise<number[][]>;
}
export interface WaPort {
  ownJid: string;
  sendToSelf(text: string): Promise<string>;            // returns sent message id
  listGroups(): Promise<{ id: string; name: string }[]>;
}

/** A contact from the owner's address book (or a push name seen in chats). */
export interface ContactInfo {
  id: string; phoneJid: string | null; lid: string | null; savedName: string | null; pushName: string | null;
}
