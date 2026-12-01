import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { proto } from '@whiskeysockets/baileys';
import { normalize } from '../../src/ingest/normalize.js';
import { shouldClassify } from '../../src/ingest/prefilter.js';
import { makeMsg } from '../fakes.js';

const OWN = '910000000000:5@s.whatsapp.net';
const fx = (n: string): proto.IWebMessageInfo =>
  JSON.parse(readFileSync(new URL(`../fixtures/baileys/${n}.json`, import.meta.url), 'utf8'));
function msgOf(n: string, history = false) {
  const e = normalize(fx(n), OWN, history);
  if (e.kind !== 'message') throw new Error(`expected message, got ${e.kind}`);
  return e.msg;
}

describe('normalize: @lid addressing', () => {
  const base = (key: Record<string, unknown>) => ({
    key: { fromMe: false, id: 'L1', ...key }, pushName: 'Ravi', messageTimestamp: 1700000000,
    message: { conversation: 'Logo files sent to the client' },
  }) as unknown as proto.IWebMessageInfo;

  it('group message from an @lid participant uses participantAlt as the sender', () => {
    const e = normalize(base({ remoteJid: '1203@g.us', participant: '55555:3@lid', participantAlt: '919999911111:3@s.whatsapp.net' }), OWN, false);
    expect(e).toMatchObject({ kind: 'message', msg: { chatId: '1203@g.us', senderJid: '919999911111@s.whatsapp.net' } });
  });
  it('group message from an @lid participant without a PN keeps the LID', () => {
    const e = normalize(base({ remoteJid: '1203@g.us', participant: '55555:3@lid' }), OWN, false);
    expect(e).toMatchObject({ msg: { senderJid: '55555@lid' } });
  });
  it('@lid individual chat keeps the LID chat id but records the phone JID from remoteJidAlt', () => {
    const e = normalize(base({ remoteJid: '77777@lid', remoteJidAlt: '919812345678@s.whatsapp.net' }), OWN, false);
    expect(e).toMatchObject({ msg: { chatId: '77777@lid', senderJid: '919812345678@s.whatsapp.net', chatPhoneJid: '919812345678@s.whatsapp.net' } });
    const none = normalize(base({ remoteJid: '77777@lid' }), OWN, false);
    expect(none).toMatchObject({ msg: { chatId: '77777@lid', senderJid: '77777@lid' } });
    expect(none.kind === 'message' && none.msg.chatPhoneJid).toBeFalsy();
  });
  it('a phone-JID chat whose remoteJidAlt is a LID keeps the phone JID (alt is only used to replace LIDs)', () => {
    const e = normalize(base({ remoteJid: '919812345678@s.whatsapp.net', remoteJidAlt: '77777@lid' }), OWN, false);
    expect(e).toMatchObject({ msg: { chatId: '919812345678@s.whatsapp.net', senderJid: '919812345678@s.whatsapp.net' } });
    expect(e.kind === 'message' && e.msg.chatPhoneJid).toBeFalsy();
  });
  it('own message in an @lid chat does not take remoteJidAlt as the chat phone (it may be our own alt)', () => {
    const e = normalize(base({ remoteJid: '77777@lid', fromMe: true, remoteJidAlt: '910000000000@s.whatsapp.net' }), OWN, false);
    expect(e).toMatchObject({ msg: { chatId: '77777@lid', senderJid: '910000000000@s.whatsapp.net', fromMe: true } });
    expect(e.kind === 'message' && e.msg.chatPhoneJid).toBeFalsy();
  });
  it('ignores the Baileys 6 senderPn / participantPn fields', () => {
    const g = normalize(base({ remoteJid: '1203@g.us', participant: '55555:3@lid', participantPn: '919999911111@s.whatsapp.net' }), OWN, false);
    expect(g).toMatchObject({ msg: { senderJid: '55555@lid' } });
    const d = normalize(base({ remoteJid: '77777@lid', senderPn: '919812345678@s.whatsapp.net' }), OWN, false);
    expect(d).toMatchObject({ msg: { senderJid: '77777@lid' } });
  });
});

describe('normalize', () => {
  it('plain text', () => {
    expect(msgOf('text')).toEqual({
      id: 'T001', chatId: '910000000001@s.whatsapp.net', chatType: 'individual', chatName: null,
      senderJid: '910000000001@s.whatsapp.net', senderName: 'Asha', fromMe: false, ts: 1700000100000,
      text: 'Can you send the keyword report?', mediaType: null, mediaCaption: null,
      quotedId: null, mentionsOwner: false, isHistory: false,
    });
  });
  it('extended text with quote and mention', () => {
    const m = msgOf('extended-quote-mention');
    expect(m.quotedId).toBe('Q001');
    expect(m.mentionsOwner).toBe(true);
    expect(m.text).toContain('please check');
  });
  it('quotedText is taken from contextInfo.quotedMessage', () => {
    expect(msgOf('extended-quote-mention').quotedText).toBe('digest text');
    expect(msgOf('quote-other').quotedText ?? null).toBeNull();
    const raw = fx('extended-quote-mention');
    raw.message!.extendedTextMessage!.contextInfo!.quotedMessage = { extendedTextMessage: { text: 'x'.repeat(5000) } };
    const e = normalize(raw, OWN, false);
    expect(e.kind === 'message' && e.msg.quotedText?.length).toBe(4000);
    raw.message!.extendedTextMessage!.contextInfo!.quotedMessage = { imageMessage: { caption: 'a photo' } };
    const e2 = normalize(raw, OWN, false);
    expect(e2.kind === 'message' && e2.msg.quotedText).toBe('a photo');
  });
  it('reply to owner message counts as mention (device suffix ignored)', () => {
    const raw = fx('quote-other');
    raw.message!.extendedTextMessage!.contextInfo!.participant = '910000000000@s.whatsapp.net';
    expect(normalize(raw, OWN, false)).toMatchObject({ msg: { mentionsOwner: true } });
  });
  it('reply to someone else is not a mention', () => {
    const m = msgOf('quote-other');
    expect(m.mentionsOwner).toBe(false);
    expect(m.quotedId).toBe('Q002');
  });
  it('image with caption', () => {
    const m = msgOf('image');
    expect(m).toMatchObject({ mediaType: 'image', mediaCaption: 'invoice attached, pls check', text: null });
  });
  it('document with caption wrapper', () => {
    expect(msgOf('document')).toMatchObject({ mediaType: 'document', mediaCaption: 'Quote for March', text: null });
  });
  it('audio', () => {
    expect(msgOf('audio')).toMatchObject({ mediaType: 'audio', mediaCaption: null, text: null, senderName: null });
  });
  it('sticker', () => {
    expect(msgOf('sticker')).toMatchObject({ mediaType: 'sticker', text: null });
  });
  it('reaction ignored', () => expect(normalize(fx('reaction'), OWN, false)).toEqual({ kind: 'ignore' }));
  it('revoke', () => expect(normalize(fx('protocol-revoke'), OWN, false)).toEqual({ kind: 'delete', id: 'T001' }));
  it('edit', () =>
    expect(normalize(fx('protocol-edit'), OWN, false)).toEqual({ kind: 'edit', id: 'T001', text: 'Can you send the updated keyword report?' }));
  it('status broadcast ignored', () => expect(normalize(fx('status-broadcast'), OWN, false)).toEqual({ kind: 'ignore' }));
  it('key-only stub ignored', () => expect(normalize(fx('stub'), OWN, false)).toEqual({ kind: 'ignore' }));
  it('group text: ephemeral unwrapped, participant sender, Long-like ts', () => {
    const raw = fx('group-text');
    (raw.messageTimestamp as unknown) = { toNumber: () => 1700001100 };
    const e = normalize(raw, OWN, true);
    expect(e).toMatchObject({ kind: 'message', msg: {
      chatId: '120363000000000001@g.us', chatType: 'group', chatName: null,
      senderJid: '910000000002@s.whatsapp.net', senderName: 'Ravi',
      ts: 1700001100000, text: 'Need the logo files today', isHistory: true } });
  });
  it('group ts as {low,high} object', () => {
    expect(msgOf('group-text').ts).toBe(1700001100000);
  });
  it('missing timestamp falls back to now', () => {
    const raw = fx('text');
    delete raw.messageTimestamp;
    const before = Math.floor(Date.now() / 1000) * 1000;
    const m = normalize(raw, OWN, false);
    if (m.kind !== 'message') throw new Error('x');
    expect(m.msg.ts).toBeGreaterThanOrEqual(before);
    expect(m.msg.ts).toBeLessThanOrEqual(Date.now());
  });
  it('fromMe uses ownJid without device suffix', () => {
    expect(msgOf('from-me')).toMatchObject({ fromMe: true, senderJid: '910000000000@s.whatsapp.net' });
  });
});

describe('shouldClassify', () => {
  const t = (text: string | null, extra = {}) => shouldClassify(makeMsg({ text, ...extra }));
  it.each([
    ['ok 👍', false], ['🙏🙏', false], ['Thanks!', false], ['thank you.', false], ['Noted', false],
    ['k', false], ['ok thanks', false], ['   ', false], ['Hmm...', false], ['Can you send the keyword report?', true],
    ['please call me', true], ['SEO?', true], ['GST', true], ['Fee?', true], ['Hi, need quote', true], ['pls call', true],
  ])('%j -> %s', (s, want) => expect(t(s)).toBe(want));
  it('ok 👍 composite and emoji-only are false', () => {
    expect(t('👍')).toBe(false);
    expect(t('😀😀😀😀')).toBe(false);
  });
  it('no text no caption false', () => expect(t(null)).toBe(false));
  it('sticker false', () => expect(t(null, { mediaType: 'sticker', mediaCaption: 'xxxxxxxxxx' })).toBe(false));
  it('image with caption true', () =>
    expect(t(null, { mediaType: 'image', mediaCaption: 'invoice attached, pls check' })).toBe(true));
  it('audio without caption false', () => expect(t(null, { mediaType: 'audio' })).toBe(false));
});

describe('missed calls', () => {
  const stub = (type: number, remoteJid = '910000000009@s.whatsapp.net') =>
    ({ key: { remoteJid, id: 'CALL1', fromMe: false }, messageTimestamp: 1_700_000_000, messageStubType: type }) as unknown as proto.IWebMessageInfo;
  it.each([
    [40, '📞 Missed voice call'], [41, '📞 Missed video call'],
    [45, '📞 Missed group voice call'], [46, '📞 Missed group video call'],
  ])('stub %i becomes a call message', (type, text) => {
    const e = normalize(stub(type), OWN, false);
    expect(e).toMatchObject({ kind: 'message', msg: { id: 'CALL1', text, mediaType: 'call', fromMe: false, senderJid: '910000000009@s.whatsapp.net', ts: 1_700_000_000_000 } });
  });
  it('other key-only stubs are still ignored', () => {
    expect(normalize(stub(20), OWN, false)).toEqual({ kind: 'ignore' });
  });
});
